import * as ccxt from 'ccxt';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';
import { logger } from '../logger';
import { sleep } from '../utils/sleep';
import { readStateFile, writeStateFile } from '../utils/state_file';
import { isRateLimitError } from './ccxt_client';
import { QueuedGap, tradeGapDirectory } from './trade_gaps';
import { isPermanentError, recoverBinanceTrades, TradeGap } from './trade_recovery';

// One page of up to 1000 trades per second uses less than half of Binance's request limits
const pageDelay = 1000;
// A long gap is interrupted after this many pages to let newer ones go first
const pagesPerRound = 30;
const retryBaseDelay = 2 * 1000;
const retryMaxDelay = 10 * 60 * 1000;
const rateLimitDelay = 60 * 1000;

class RoundFinished extends Error {}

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
    if (this.queue.length > 0) logger.warn(`${exchange} continues filling ${this.queue.length} trade gap(s)`);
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
      const now = Date.now();
      const gap = this.queue.find((item) => symbols.includes(item.symbol) && (this.retries.get(item)?.at || 0) <= now);
      if (gap && pausedUntil <= now) {
        try {
          await this.fill(clients[route](), gap, emit);
          this.retries.delete(gap);
        } catch (error) {
          const range = `${this.exchange} trade gap for ${gap.symbol}, IDs ${gap.fromId}-${gap.toId}`;
          const failures = (this.retries.get(gap)?.failures || 0) + 1;
          const delay = Math.min(retryBaseDelay * 2 ** (failures - 1), retryMaxDelay);
          route = (route + 1) % clients.length;
          if (isPermanentError(error)) {
            this.retries.set(gap, { failures, at: Infinity });
            logger.error(`${range} cannot be filled until the next start`, error);
            // Only the monitor reads the reason, so failing to save it changes nothing
            Object.assign(gap, { reason: (error as Error).message });
            await this.save().catch(() => undefined);
          } else {
            this.retries.set(gap, { failures, at: Date.now() + delay });
            if (isRateLimitError(error)) pausedUntil = Date.now() + Math.max(delay, rateLimitDelay);
            // REST lags behind the stream, so the first attempts at a fresh gap often fail
            if (failures < 3) logger.info(`${range}: attempt ${failures} failed: ${(error as Error).message}`);
            else logger.error(`${range}: attempt ${failures} failed`, error);
          }
        }
      }
      await sleep(pageDelay);
    }
  }

  private async fill(client: ccxt.Exchange, gap: QueuedGap, emit: (trade: ccxt.Trade) => Promise<void>): Promise<void> {
    const { symbol, toId } = gap;
    let pages = 0;

    try {
      await recoverBinanceTrades(client, symbol, gap, async (trades, first, last) => {
        await Promise.all(trades.map(emit));
        await this.markStored(gap, trades, first, last);
        await sleep(pageDelay);
        pages += 1;
        if (pages >= pagesPerRound) throw new RoundFinished();
      });
    } catch (error) {
      if (error instanceof RoundFinished) return;
      throw error;
    }
    logger.info(`${this.exchange} trade gap for ${symbol} finished up to ID ${toId}`);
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
      // Newest first: the exchange serves its most recent trades even without a key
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
