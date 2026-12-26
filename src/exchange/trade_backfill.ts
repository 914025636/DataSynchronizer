import * as ccxt from 'ccxt';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';
import { logger } from '../logger';
import { sleep } from '../utils/sleep';
import { readStateFile, writeStateFile } from '../utils/state_file';
import { isRateLimitError, rateLimitDelayMs, untilNextMinuteMs, usedRequestLimit } from './ccxt_client';
import { QueuedGap, tradeGapDirectory } from './trade_gaps';
import { isPermanentError, recoverBinanceTrades, TradeGap } from './trade_recovery';

// One page of up to 1000 trades per second uses less than half of Binance's request limits
const pageDelay = 1000;
// A long gap is interrupted after this many pages to let more urgent ones go first
const pagesPerRound = 30;
// An order book that loses its stream records nothing until it can be downloaded again, so the rest of the request
// limit stays free for that. Other programs on this address use the same limit.
const maxLimitShare = 0.5;
const retryBaseDelay = 2 * 1000;
const retryMaxDelay = 10 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;
// Binance serves contract trades for one month and spot trades without a limit
const contractHistory = 30 * day;
// Filling about 40 million contract trades takes this long
const expiryNotice = 10 * day;

class RoundFinished extends Error {}

// When the exchange stops serving a trade of the gap that was made at this time
const expiresAt = ({ symbol, recordedAt }: QueuedGap, time = recordedAt): number =>
  symbol.includes(':') ? time + contractHistory : Infinity;

/**
 * Durable queue of missing trade ranges, and the loop that fills them in the background while live streams continue.
 */
export class TradeBackfill {
  private readonly filename: string;

  private queue: QueuedGap[];

  // In memory only, so every gap gets a new chance after a restart
  private readonly retries = new Map<QueuedGap, { failures: number; at: number }>();

  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly exchange: string, directory = tradeGapDirectory()) {
    mkdirSync(directory, { recursive: true });
    this.filename = join(directory, `${exchange}_pending.json`);
    this.queue = readStateFile<QueuedGap[]>(this.filename, Array.isArray) || [];
    this.importGapLog(join(directory, 'trade_gaps.jsonl'));
    const open = this.queue.filter((gap) => !gap.expired).length;
    if (open > 0) logger.warn(`${exchange} continues filling ${open} trade gap(s)`);
  }

  // Resolves once the gap is on disk; only then may the live checkpoint move past it
  async add(symbol: string, gap: TradeGap): Promise<void> {
    logger.warn(`${this.exchange} trade gap queued for ${symbol}: IDs ${gap.fromId}-${gap.toId}`);
    this.enqueue(symbol, gap);
    await this.save();
  }

  // `clients` reach the exchange through different routes; a failure moves on to the next one
  async run(
    symbols: string[],
    clients: Array<() => ccxt.Exchange>,
    emit: (trade: ccxt.Trade) => Promise<void>,
    isClosed: () => boolean,
  ): Promise<void> {
    let route = 0;
    let pausedUntil = 0;
    while (!isClosed()) {
      const gap = this.nextGap(symbols);
      if (gap && pausedUntil <= Date.now()) {
        let client: ccxt.Exchange | undefined;
        try {
          client = clients[route]();
          pausedUntil = await this.fill(client, gap, emit);
          this.retries.delete(gap);
        } catch (error) {
          const range = `${this.exchange} trade gap for ${gap.symbol}, IDs ${gap.fromId}-${gap.toId}`;
          const failures = (this.retries.get(gap)?.failures || 0) + 1;
          const { message } = error as Error;
          // The exchange answered, so the request used the limit. Missing credentials say nothing about the trades
          const refused = error instanceof ccxt.ExchangeError && !(error instanceof ccxt.AuthenticationError);
          const expired = refused && expiresAt(gap, gap.toTimestamp) <= Date.now();
          route = (route + 1) % clients.length;
          if (client && refused) pausedUntil = this.requestPause(client, gap.symbol);
          if (isRateLimitError(error)) {
            // Says nothing about the gap, so it does not count as a failed attempt
            const pause = rateLimitDelayMs(error, client?.last_response_headers);
            pausedUntil = Date.now() + pause;
            logger.warn(`${range}: request limit reached, continues in ${Math.ceil(pause / 1000)}s: ${message}`);
          } else if (expired || isPermanentError(error)) {
            this.retries.set(gap, { failures, at: Infinity });
            logger.error(`${range} cannot be filled ${expired ? 'any more' : 'until the next start'}`, error);
            // If this is not saved, the gap is only requested once more after a restart
            Object.assign(gap, { reason: message, expired });
            await this.save().catch(() => undefined);
          } else {
            const delay = Math.min(retryBaseDelay * 2 ** (failures - 1), retryMaxDelay);
            this.retries.set(gap, { failures, at: Date.now() + delay });
            // REST lags behind the stream, so the first attempts at a fresh gap often fail
            if (failures < 3) logger.info(`${range}: attempt ${failures} failed: ${message}`);
            else logger.error(`${range}: attempt ${failures} failed`, error);
          }
        }
      }
      await sleep(pageDelay);
    }
  }

  // New gaps go first: recent data matters most, and hosts without history serve only the last trades. Then come the
  // gaps that expire soon, the oldest first, and then the others, the newest first. Those that the exchange probably
  // no longer serves wait until the end.
  private nextGap(symbols: string[]): QueuedGap | undefined {
    const now = Date.now();
    const due = this.queue.filter(
      (gap) => symbols.includes(gap.symbol) && !gap.expired && (this.retries.get(gap)?.at || 0) <= now,
    );
    const served = due.filter((gap) => expiresAt(gap, gap.toTimestamp) > now);
    const [expiring] = served
      .filter((gap) => expiresAt(gap, gap.fromTimestamp) < now + expiryNotice)
      .sort((left, right) => expiresAt(left, left.fromTimestamp) - expiresAt(right, right.fromTimestamp));
    return due.find((gap) => now - gap.recordedAt < day) || expiring || served[0] || due[0];
  }

  // Returns the time before which no further request may be sent, or 0
  private requestPause(client: ccxt.Exchange, symbol: string): number {
    const contract = symbol.includes(':');
    const headers = client.last_response_headers;
    const share = usedRequestLimit(contract, headers);
    if (share < maxLimitShare) return 0;
    const pause = untilNextMinuteMs(headers);
    const market = `${this.exchange} ${contract ? 'contract' : 'spot'}`;
    const used = `${Math.round(share * 100)}% of the request limit is used`;
    logger.info(`${market} trade backfill pauses for ${Math.ceil(pause / 1000)}s: ${used}`);
    return Date.now() + pause;
  }

  // Returns the end of the pause that the request limit calls for, or 0
  private async fill(
    client: ccxt.Exchange,
    gap: QueuedGap,
    emit: (trade: ccxt.Trade) => Promise<void>,
  ): Promise<number> {
    const { symbol, toId } = gap;
    let pages = 0;
    let pausedUntil = 0;

    try {
      await recoverBinanceTrades(client, symbol, gap, async (trades, first, last) => {
        pausedUntil = this.requestPause(client, symbol);
        await Promise.all(trades.map(emit));
        await this.markStored(gap, trades, first, last);
        await sleep(pageDelay);
        pages += 1;
        if (gap.fromId <= gap.toId && (pausedUntil > 0 || pages >= pagesPerRound)) throw new RoundFinished();
      });
    } catch (error) {
      if (error instanceof RoundFinished) return pausedUntil;
      throw error;
    }
    logger.info(`${this.exchange} trade gap for ${symbol} finished up to ID ${toId}`);
    return pausedUntil;
  }

  // The gap can grow while its trades are requested, so the stored range is cut out of its present bounds
  private async markStored(gap: QueuedGap, trades: ccxt.Trade[], first: number, last: number): Promise<void> {
    const newest = trades[trades.length - 1];
    const later = { ...gap, fromId: last + 1, fromTimestamp: newest ? newest.timestamp : gap.fromTimestamp };
    if (first <= gap.fromId) {
      Object.assign(gap, later);
    } else {
      Object.assign(gap, { toId: first - 1, toTimestamp: trades.length > 0 ? trades[0].timestamp : gap.toTimestamp });
      if (later.fromId <= later.toId) this.queue.unshift(later);
    }
    this.queue = this.queue.filter((item) => item.fromId <= item.toId);
    await this.save();
  }

  private enqueue(symbol: string, gap: TradeGap, recordedAt = Date.now()): void {
    // A batch that is stored again, or a crash before its checkpoint, reports the same range twice
    const known = this.queue.find(
      (item) => item.symbol === symbol && item.fromId <= gap.toId && gap.fromId <= item.toId,
    );
    if (!known) {
      // Newest first
      this.queue.unshift({ symbol, ...gap, recordedAt });
      return;
    }
    if (gap.fromId < known.fromId) Object.assign(known, { fromId: gap.fromId, fromTimestamp: gap.fromTimestamp });
    if (gap.toId > known.toId) Object.assign(known, { toId: gap.toId, toTimestamp: gap.toTimestamp });
  }

  private save(): Promise<void> {
    const write = (): Promise<void> => writeStateFile(this.filename, this.queue);
    const saved = this.saving.then(write, write);
    this.saving = saved.catch(() => undefined);
    return saved;
  }

  // Earlier versions only logged the gaps they skipped
  private importGapLog(filename: string): void {
    if (!existsSync(filename)) return;
    for (const line of readFileSync(filename, 'utf8')
      .split('\n')
      .filter((item) => item.trim())) {
      try {
        const { exchange, symbol, fromId, toId, fromTimestamp, toTimestamp, recordedAt } = JSON.parse(line);
        if (exchange === this.exchange && symbol && fromId <= toId) {
          this.enqueue(symbol, { fromId, toId, fromTimestamp, toTimestamp }, recordedAt);
        }
      } catch (error) {
        logger.warn(`Unreadable line in ${filename}`, error);
      }
    }
    this.save()
      .then(() => renameSync(filename, `${filename}.imported`))
      .catch((error) => logger.error('Trade gap log could not be imported', error));
  }
}
