import * as ccxt from 'ccxt';
import { mkdirSync } from 'fs';
import { createHash } from 'crypto';
import { join, resolve } from 'path';
import { readStateFile, writeStateFile } from '../utils/state_file';

export class TradeCheckpoint {
  private readonly filename: string;

  constructor(exchange: string, symbol: string, directory = resolve(process.env.MARKET_OUTBOX_DIRECTORY || '.market-outbox', 'checkpoints')) {
    mkdirSync(directory, { recursive: true });
    this.filename = join(directory, `${createHash('sha256').update(`${exchange}:${symbol}`).digest('hex')}.json`);
  }

  load(): ccxt.Trade | undefined {
    return readStateFile<ccxt.Trade>(this.filename, (trade) => Number(trade?.id) > 0);
  }

  async save(trade: ccxt.Trade): Promise<void> {
    await writeStateFile(this.filename, { id: trade.id, timestamp: trade.timestamp, symbol: trade.symbol });
  }
}

export type TradeGap = {
  fromId: number;
  toId: number;
  // Last trade before and first trade after the missing range
  fromTimestamp?: number;
  toTimestamp?: number;
  // Why a retry cannot fill it
  reason?: string;
};

// A page holds every market trade with an ID from lowerBound to upperBound
type TradePage = { trades: ccxt.Trade[]; lowerBound: number; upperBound: number };

const toPage = (trades: ccxt.Trade[], lowerBound?: number): TradePage => {
  const sorted = [...trades].sort((left, right) => Number(left.id) - Number(right.id));
  return {
    trades: sorted,
    lowerBound: lowerBound ?? (sorted.length ? Number(sorted[0].id) : Infinity),
    upperBound: sorted.length ? Number(sorted[sorted.length - 1].id) : -Infinity,
  };
};

const covers = (page: TradePage, id: number): boolean => page.lowerBound <= id && id <= page.upperBound;

// REST leaves out the non-market IDs of contract streams. The longest run of them in December 2026 was 9 IDs
const maxNonMarketRun = 1000;

// Retrying cannot fix missing credentials, unsupported endpoints or rejected parameters
export const isPermanentError = (error: unknown): boolean =>
  error instanceof ccxt.AuthenticationError
  || error instanceof ccxt.NotSupported
  || error instanceof ccxt.BadRequest
  || error instanceof ccxt.OperationRejected;

async function fetchHistoricalTrades(client: ccxt.Exchange, symbol: string, prefix: string, fromId: number): Promise<ccxt.Trade[]> {
  if (prefix === 'public' && !client.apiKey) {
    // Binance serves spot historicalTrades without a key, but CCXT refuses to send it unsigned
    const market = client.market(symbol);
    await client.throttle(client.api.public.get.historicalTrades);
    const query = client.urlencode({ symbol: market.id, fromId, limit: 1000 });
    const { public: baseUrl } = client.urls.api as Record<string, string>;
    return client.parseTrades(await client.fetch(`${baseUrl}/historicalTrades?${query}`), market);
  }
  return client.fetchTrades(symbol, undefined, 1000, { fetchTradesMethod: `${prefix}GetHistoricalTrades`, fromId: String(fromId) });
}

// Fetches the trades of a gap page by page; `store` receives them with the first and last ID they complete
export async function recoverBinanceTrades(
  client: ccxt.Exchange,
  symbol: string,
  gap: TradeGap,
  store: (trades: ccxt.Trade[], fromId: number, toId: number) => Promise<void>,
): Promise<void> {
  // Contract streams carry non-market IDs that REST never returns, so contract pages may skip IDs
  const contract = symbol.includes(':');
  const prefix = contract ? 'fapiPublic' : 'public';
  const unresolved = (id: number): Error => new Error(`Binance trade gap unresolved: ${symbol} fromId=${id}`);
  const notServed = (id: number): Error => new ccxt.ExchangeError(`Binance does not serve ${symbol} trade ${id}`);
  let { fromId, toId } = gap;

  // Returns the last ID that the page completes
  const storePage = async (page: TradePage, first: number): Promise<number> => {
    const last = Math.min(page.upperBound, toId);
    const trades = page.trades.filter(({ id }) => Number(id) >= first && Number(id) <= last);
    const contiguous = trades.length === last - first + 1 && trades.every(({ id }, index) => Number(id) === first + index);
    if (!contract && !contiguous) throw unresolved(first);
    await store(trades, first, last);
    return last;
  };

  const latest = toPage(await client.fetchTrades(symbol, undefined, 1000, { fetchTradesMethod: `${prefix}GetTrades` }));
  // Every host serves the newest trades, even without a key, but they soon move on, so these come first
  if (fromId < latest.lowerBound && covers(latest, toId)) {
    await storePage(latest, latest.lowerBound);
    toId = latest.lowerBound - 1;
  }
  while (fromId <= toId) {
    // The stream can run ahead of REST; a later retry sees the missing trades
    if (fromId > latest.upperBound) throw unresolved(fromId);
    const page = covers(latest, fromId)
      ? latest
      : toPage(await fetchHistoricalTrades(client, symbol, prefix, fromId), fromId);
    if (page.upperBound < fromId) throw notServed(fromId);
    const first = Number(page.trades[0].id);
    if (contract && first - fromId > maxNonMarketRun) {
      // Only what is still served gets stored; the trades before it stay in the queue
      if (first <= toId) await storePage(page, first);
      throw notServed(fromId);
    }
    fromId = (await storePage(page, fromId)) + 1;
  }
}
