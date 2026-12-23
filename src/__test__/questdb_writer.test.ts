const tableCalls: string[] = [];
const queries: string[] = [];
// Deduplication keys that QuestDB reports for a table
const dedupKeys = new Map<string, string[]>();

jest.mock('node-fetch', () =>
  jest.fn(async (url: string) => {
    const query = decodeURIComponent(url.split('query=')[1]);
    queries.push(query);
    const [, table] = /table_columns\('(\w+)'\)/.exec(query) || [];
    return { ok: true, json: async () => ({ dataset: (dedupKeys.get(table) || []).map((key) => [key]) }) };
  }),
);

type MockSender = {
  connect: jest.Mock;
  close: jest.Mock;
  flush: jest.Mock;
  table: jest.Mock;
  symbol: jest.Mock;
  floatColumn: jest.Mock;
  stringColumn: jest.Mock;
  at: jest.Mock;
};

const sender: MockSender = {
  // Matches @questdb/nodejs-client, which rejects connect() on HTTP transport
  connect: jest.fn().mockRejectedValue(new Error("'connect()' is not required for HTTP transport")),
  close: jest.fn().mockResolvedValue(undefined),
  flush: jest.fn().mockResolvedValue(undefined),
  table: jest.fn((tableName: string) => {
    tableCalls.push(tableName);
    return sender;
  }),
  symbol: jest.fn(() => sender),
  floatColumn: jest.fn(() => sender),
  stringColumn: jest.fn(() => sender),
  at: jest.fn().mockResolvedValue(undefined),
};

jest.mock('@questdb/nodejs-client', () => ({
  Sender: {
    fromConfig: jest.fn().mockResolvedValue(sender),
  },
}));

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

process.env.QUESTDB_PROTOCOL = 'http';
process.env.QUESTDB_FLUSH_TIMEOUT_MS = '20';

import { QuestDBWriter } from '../questdb';

describe('QuestDBWriter market routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    tableCalls.length = 0;
    queries.length = 0;
  });

  afterAll(async () => {
    await QuestDBWriter.close();
  });

  it('registers a market before routing trades to its table', async () => {
    await QuestDBWriter.writeTrade('binance', 'BTC/USDT', 'buy', '100', '1', 'trade-1', 1000);

    expect(tableCalls).toEqual(['market_data_catalog', 'binance_btc_usdt_spot_trades']);
    expect(sender.flush).toHaveBeenCalled();
    expect(sender.stringColumn).toHaveBeenCalledWith(
      'orderbook_delta_table',
      'binance_btc_usdt_spot_orderbook_delta',
    );
  });

  it('reuses the catalog registration and routes orderbook rows by market', async () => {
    await QuestDBWriter.writeOrderbookDelta('binance', 'BTC/USDT', [[101, 2]], [[99, 3]], 1100, 10);
    await QuestDBWriter.writeTrade('okx', 'BTC/USDT:USDT', 'sell', '100', '1', 'trade-2', 1200);

    expect(tableCalls.slice(0, 2)).toEqual([
      'binance_btc_usdt_spot_orderbook_delta',
      'binance_btc_usdt_spot_orderbook_delta',
    ]);
    expect(tableCalls[2]).toBe('market_data_catalog');
    expect(tableCalls[3]).toBe('okx_btc_usdt_swap_trades');
  });

  it('records the update type and source update count on delta rows', async () => {
    await QuestDBWriter.writeOrderbookDelta('bybit', 'BTC/USDT', [[101, 2]], [[99, 0]], 1200, 12, 'snapshot', 42);

    expect(tableCalls).toContain('bybit_btc_usdt_spot_orderbook_delta');
    expect(sender.symbol).toHaveBeenCalledWith('update_type', 'snapshot');
    expect(sender.floatColumn).toHaveBeenCalledWith('source_update_count', 42);
  });

  it('flushes writes enqueued in the same turn as one batch', async () => {
    await Promise.all([
      QuestDBWriter.writeTrade('binance', 'BTC/USDT', 'buy', '100', '1', 'batch-1', 1250),
      QuestDBWriter.writeTrade('binance', 'BTC/USDT', 'sell', '100', '2', 'batch-2', 1251),
      QuestDBWriter.writeOrderbookDelta('binance', 'BTC/USDT', [[101, 2]], [[99, 3]], 1252, 11),
    ]);

    expect(sender.flush).toHaveBeenCalledTimes(1);
  });

  it('resets the sender and retries when an HTTP flush stalls', async () => {
    sender.flush.mockImplementationOnce(() => new Promise(() => undefined));

    await QuestDBWriter.writeTrade('bybit', 'ETH/USDT', 'buy', '2000', '1', 'trade-3', 1300);

    expect(sender.close).toHaveBeenCalled();
    expect(jest.requireMock('@questdb/nodejs-client').Sender.fromConfig).toHaveBeenCalledTimes(1);
    expect(sender.connect).not.toHaveBeenCalled();
    expect(sender.flush).toHaveBeenCalledTimes(2);
  });

  it('propagates an explicit flush failure to prevent acknowledgement', async () => {
    await QuestDBWriter.flush();
    sender.flush.mockRejectedValueOnce(new Error('flush failed'));

    await expect(QuestDBWriter.flush()).rejects.toThrow('flush failed');
  });

  it('creates tables that deduplicate on natural keys without writing a hashed record key', async () => {
    await QuestDBWriter.writeTrade('kraken', 'SOL/USDT', 'buy', '100', '1', 'dedup-1', 2000);
    await QuestDBWriter.writeOrderbookDelta('kraken', 'SOL/USDT', [[100, 1]], [[99, 0]], 3000, 20);
    const [trades, orderbook] = queries.filter((query) => query.startsWith('CREATE TABLE'));

    expect(trades).toMatch(/ kraken_sol_usdt_spot_trades .* WAL DEDUP UPSERT KEYS\(ts, exchange, symbol, trade_id\)$/);
    expect(orderbook).toMatch(
      / kraken_sol_usdt_spot_orderbook_delta .* WAL DEDUP UPSERT KEYS\(ts, exchange, symbol, update_type, side, price\)$/,
    );
    expect(queries.join('\n')).not.toContain('record_key');
    expect(sender.symbol.mock.calls.map(([name]) => name)).not.toContain('record_key');
  });

  it('does not alter a table that already has the natural keys', async () => {
    // QuestDB lists them in the order of the columns
    dedupKeys.set('kraken_ada_usdt_spot_trades', ['ts', 'exchange', 'symbol', 'trade_id']);
    dedupKeys.set('kraken_ada_usdt_spot_orderbook_delta', ['ts', 'exchange', 'symbol', 'side', 'update_type', 'price']);

    await QuestDBWriter.writeTrade('kraken', 'ADA/USDT', 'buy', '100', '1', 'dedup-2', 2000);
    await QuestDBWriter.writeOrderbookDelta('kraken', 'ADA/USDT', [[100, 1]], [[99, 0]], 3000, 20);

    expect(tableCalls).toContain('kraken_ada_usdt_spot_trades');
    expect(tableCalls).toContain('kraken_ada_usdt_spot_orderbook_delta');
    expect(queries.filter((query) => query.startsWith('ALTER TABLE'))).toEqual([]);
  });

  it('replaces legacy keys and enables missing deduplication once', async () => {
    dedupKeys.set('kraken_dot_usdt_spot_trades', ['ts', 'record_key']);
    dedupKeys.set('kraken_dot_usdt_spot_orderbook_delta', []);

    await QuestDBWriter.writeTrade('kraken', 'DOT/USDT', 'buy', '100', '1', 'dedup-3', 2000);
    await QuestDBWriter.writeTrade('kraken', 'DOT/USDT', 'buy', '100', '1', 'dedup-4', 2001);
    await QuestDBWriter.writeOrderbookDelta('kraken', 'DOT/USDT', [[100, 1]], [[99, 0]], 3000, 20);

    expect(queries.filter((query) => query.startsWith('ALTER TABLE'))).toEqual([
      'ALTER TABLE kraken_dot_usdt_spot_trades DEDUP ENABLE UPSERT KEYS(ts, exchange, symbol, trade_id)',
      'ALTER TABLE kraken_dot_usdt_spot_orderbook_delta DEDUP ENABLE UPSERT KEYS(ts, exchange, symbol, update_type, side, price)',
    ]);
  });
});
