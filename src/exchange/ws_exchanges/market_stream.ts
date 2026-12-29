import { logger } from '../../logger';
import { sleep } from '../../utils/sleep';
import { ConnectionRoute, isRateLimitError, ProExchange, rateLimitDelayMs } from '../ccxt_client';

const retryBaseDelay = Number(process.env.CCXT_WEBSOCKET_RETRY_BASE_MS || 1000);
const retryMaxDelay = Number(process.env.CCXT_WEBSOCKET_RETRY_MAX_MS || 30 * 1000);
const retryJitter = Number(process.env.CCXT_WEBSOCKET_RETRY_JITTER || 0.25);
const errorLogWindow = Number(process.env.CCXT_WEBSOCKET_ERROR_WINDOW_MS || 30 * 1000);
const idleExitEnabled = process.env.CCXT_WEBSOCKET_IDLE_EXIT === '1';
const refreshInterval = Number(process.env.ORDERBOOK_REFRESH_INTERVAL_MS || 15 * 1000);
const refreshMaxInterval = 10 * 60 * 1000;
const failuresPerRoute = 3;
const stableConnectionTime = 60 * 1000;
const loggedErrorTimes = new Map<string, number>();

// `headers` came with the last response, which a rate limit error needs to tell when the limit ends
export const retryDelayMs = (failures: number, error?: unknown, headers?: Record<string, string>): number => {
  // Every second counts for an order book, but requests sent while rate limited can lead to a ban
  if (isRateLimitError(error)) return rateLimitDelayMs(error, headers);
  const delay = Math.min(retryBaseDelay * 2 ** failures, retryMaxDelay);
  return Math.round(delay * (1 + retryJitter * Math.random()));
};

export const logRecoverableError = (key: string, message: string, error: unknown): void => {
  const now = Date.now();
  if (now - (loggedErrorTimes.get(key) || 0) < errorLogWindow) return;
  loggedErrorTimes.set(key, now);
  logger.error(message, error);
};

class SilentStreamError extends Error {}

/**
 * One exchange stream on a connection of its own, so resetting it when it stalls does not interrupt the others.
 */
export class MarketStream {
  private client?: ProExchange;

  private replacement?: ProExchange;

  private refreshing = false;

  private refreshFailures = 0;

  private nextRefreshAt = 0;

  private failures = 0;

  private connectedAt = 0;

  private closed = false;

  constructor(
    private readonly label: string,
    private readonly connect: (route: ConnectionRoute) => ProExchange,
    private readonly routes: ConnectionRoute[],
    private route: number,
    private readonly idleTimeout: number,
  ) {}

  // Resolves with the next update; rejects when the stream fails or stays silent for too long
  async next<T>(request: (client: ProExchange) => Promise<T>): Promise<T> {
    if (this.replacement) {
      this.drop(this.client);
      this.client = this.replacement;
      this.replacement = undefined;
    }
    if (!this.client) this.client = this.connect(this.routes[this.route]);
    const update = await this.withinIdleTimeout(request(this.client));
    if (!this.connectedAt) {
      this.connectedAt = Date.now();
      logger.info(`${this.label} connected through ${this.routes[this.route].name}`);
    }
    return update;
  }

  // Drops the connection and waits before the next attempt
  async failed(error: unknown): Promise<void> {
    // A connection that drops again right after its first update must not be retried every second
    if (this.connectedAt && Date.now() - this.connectedAt >= stableConnectionTime) this.failures = 0;
    this.connectedAt = 0;
    logRecoverableError(this.label, `${this.label} websocket error`, error);
    if (idleExitEnabled && error instanceof SilentStreamError) {
      logger.error(`${this.label} idle watchdog is configured to exit the process`);
      process.exit(1);
    }
    const delay = retryDelayMs(this.failures, error, this.client?.last_response_headers);
    // The error itself is not logged when it closely follows the one that dropped the connection
    if (isRateLimitError(error)) {
      logger.warn(`${this.label} hit the request limit; reconnecting in ${Math.ceil(delay / 1000)}s`);
    }
    this.drop(this.client);
    this.client = undefined;
    this.failures += 1;
    if (this.routes.length > 1 && this.failures % failuresPerRoute === 0) {
      this.route = (this.route + 1) % this.routes.length;
      logger.warn(`${this.label} failed ${this.failures} times in a row; switching to ${this.routes[this.route].name}`);
    }
    await sleep(delay);
  }

  // Opens a second connection and switches to it once it works, so downloading a new book leaves no hole
  refresh(request: (client: ProExchange) => Promise<unknown>): void {
    if (this.closed || this.refreshing || this.replacement || Date.now() < this.nextRefreshAt) return;
    const client = this.connect(this.routes[this.route]);
    const finish = (failures: number, delay = Math.min(refreshInterval * 2 ** failures, refreshMaxInterval)): void => {
      this.refreshing = false;
      this.refreshFailures = failures;
      this.nextRefreshAt = Date.now() + delay;
    };

    this.refreshing = true;
    const update = (): Promise<unknown> => this.withinIdleTimeout(request(client));
    // The first result can be just the downloaded book; the second one proves that the changes of the stream connect
    const connected = update().then(update);
    connected.then(
      () => {
        finish(0);
        if (this.closed) this.drop(client);
        else this.replacement = client;
      },
      (error) => {
        if (isRateLimitError(error)) {
          finish(this.refreshFailures, rateLimitDelayMs(error, client.last_response_headers));
        } else {
          finish(this.refreshFailures + 1);
        }
        this.drop(client);
        if (!this.closed) logRecoverableError(`${this.label}:refresh`, `${this.label} refresh failed`, error);
      },
    );
  }

  close(): void {
    this.closed = true;
    this.drop(this.client);
    this.drop(this.replacement);
  }

  private async withinIdleTimeout<T>(update: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const silence = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new SilentStreamError(`No update for ${this.idleTimeout}ms; reconnecting`)),
        this.idleTimeout,
      );
    });
    try {
      return await Promise.race([update, silence]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // A stalled connection can take half a minute to close, so nothing waits for it
  private drop(client?: ProExchange): void {
    client?.close().catch((error: unknown) => logger.warn(`${this.label} websocket close error`, error));
  }
}
