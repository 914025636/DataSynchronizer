import * as ccxt from 'ccxt';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { recoverBinanceTrades, TradeCheckpoint } from '../exchange/trade_recovery';

const trade = (id: number) => ({ id: String(id), timestamp: id, symbol: 'BTC/USDT' } as never);
const trades = (...ids: number[]) => ids.map(trade);

// Requests the IDs between `previous` and `next`
const recover = async (client: unknown, symbol: string, previous: number, next: number, recovered: number[] = []) => {
  await recoverBinanceTrades(client as never, symbol, { fromId: previous + 1, toId: next - 1 }, async (page) => {
    recovered.push(...page.map((item) => Number(item.id)));
  });
  return recovered;
};

const withDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), 'trade-recovery-'));
  try {
    await run(directory);
  } finally {
    readdirSync(directory).forEach((name) => unlinkSync(join(directory, name)));
    rmdirSync(directory);
  }
};

it('restores the latest checkpoint after restart and isolates markets', () => withDirectory(async (directory) => {
  const checkpoint = new TradeCheckpoint('binance', 'BTC/USDT', directory);
  expect(checkpoint.load()).toBeUndefined();
  await checkpoint.save(trade(10));
  await checkpoint.save(trade(11));
  expect(new TradeCheckpoint('binance', 'BTC/USDT', directory).load()).toEqual(trade(11));
  expect(new TradeCheckpoint('binance', 'BTC/USDT:USDT', directory).load()).toBeUndefined();
}));

it.each(['', '{"id":', 'null', '{}'])('sets an unreadable checkpoint aside instead of failing forever: %p', (content) => withDirectory(async (directory) => {
  const checkpoint = new TradeCheckpoint('binance', 'BTC/USDT', directory);
  await checkpoint.save(trade(10));
  const [filename] = readdirSync(directory);
  writeFileSync(join(directory, filename), content);
  expect(checkpoint.load()).toBeUndefined();
  expect(readdirSync(directory)).toEqual([`${filename}.corrupt`]);
  await checkpoint.save(trade(11));
  expect(checkpoint.load()).toEqual(trade(11));
}));

it('fills a raw trade gap from recent trades without mixing aggregate IDs', async () => {
  const client = { fetchTrades: jest.fn().mockResolvedValue(trades(11, 12, 13)) };
  expect(await recover(client, 'BTC/USDT', 10, 13)).toEqual([11, 12]);
  expect(client.fetchTrades).toHaveBeenCalledWith('BTC/USDT', undefined, 1000, { fetchTradesMethod: 'publicGetTrades' });
});

it('paginates historical raw futures trades when the recent window is insufficient', async () => {
  const client = { fetchTrades: jest.fn().mockResolvedValueOnce(trades(20)).mockResolvedValueOnce(trades(11)).mockResolvedValueOnce(trades(12)) };
  expect(await recover(client, 'BTC/USDT:USDT', 10, 13)).toEqual([11, 12]);
  expect(client.fetchTrades).toHaveBeenLastCalledWith('BTC/USDT:USDT', undefined, 1000, { fetchTradesMethod: 'fapiPublicGetHistoricalTrades', fromId: '12' });
});

it('accepts contract IDs that REST omits as non-market trades', async () => {
  const client = { fetchTrades: jest.fn().mockResolvedValue(trades(11, 13, 14, 16)) };
  expect(await recover(client, 'BTC/USDT:USDT', 10, 16)).toEqual([11, 13, 14]);
  expect(client.fetchTrades).toHaveBeenCalledTimes(1);
});

it.each([
  ['no trades', []],
  ['only trades after it', trades(5000, 5001)],
])('leaves a contract gap open when the exchange returns %s', async (_answer, page) => {
  const client = { fetchTrades: jest.fn().mockResolvedValueOnce(trades(9000)).mockResolvedValueOnce(page) };
  const recovered: number[] = [];
  await expect(recover(client, 'BTC/USDT:USDT', 10, 20, recovered)).rejects.toThrow('does not serve');
  expect(recovered).toEqual([]);
});

it('stores the part of a contract gap that the exchange still serves', async () => {
  const client = { fetchTrades: jest.fn().mockResolvedValueOnce(trades(9000)).mockResolvedValueOnce(trades(5000, 5001, 5003)) };
  const stored: unknown[] = [];
  await expect(recoverBinanceTrades(client as never, 'BTC/USDT:USDT', { fromId: 11, toId: 5002 }, async (page, first, last) => {
    stored.push([page.map(({ id }) => Number(id)), first, last]);
  })).rejects.toThrow('does not serve');
  expect(stored).toEqual([[[5000, 5001], 5000, 5002]]);
});

it('rejects a noncontiguous spot response instead of claiming recovery', async () => {
  const client = { fetchTrades: jest.fn().mockResolvedValue(trades(11, 13)) };
  await expect(recover(client, 'BTC/USDT', 10, 14)).rejects.toThrow('gap unresolved');
});

it('retries later when REST has not caught up with the stream', async () => {
  const client = { fetchTrades: jest.fn().mockResolvedValue(trades(9, 10)) };
  await expect(recover(client, 'BTC/USDT', 10, 12)).rejects.toThrow('gap unresolved');
});

it('stores what the recent trades cover before it asks for older ones', async () => {
  const client = {
    fetchTrades: jest.fn()
      .mockResolvedValueOnce(trades(15, 16, 17, 18, 19, 20))
      .mockRejectedValueOnce(new ccxt.AuthenticationError('historicalTrades requires apiKey')),
  };
  const recovered: number[] = [];
  await expect(recover(client, 'BTC/USDT:USDT', 10, 20, recovered)).rejects.toThrow('requires apiKey');
  expect(recovered).toEqual([15, 16, 17, 18, 19]);
});

it.each([
  new ccxt.NetworkError('timeout'),
  new ccxt.RateLimitExceeded('429'),
  new ccxt.DDoSProtection('418'),
])('leaves transient history failures to a later retry: %s', async (error) => {
  const client = { fetchTrades: jest.fn().mockResolvedValueOnce(trades(20)).mockRejectedValueOnce(error) };
  await expect(recover(client, 'BTC/USDT:USDT', 10, 13)).rejects.toBe(error);
});

it('requests spot history unsigned when no API key is configured', async () => {
  const client = {
    fetchTrades: jest.fn().mockResolvedValue(trades(20)),
    market: () => ({ id: 'BTCUSDT' }),
    api: { public: { get: { historicalTrades: 2 } } },
    urls: { api: { public: 'https://api.binance.com/api/v3' } },
    throttle: jest.fn().mockResolvedValue(undefined),
    urlencode: (params: Record<string, string>) => new URLSearchParams(params).toString(),
    fetch: jest.fn().mockResolvedValue([{ raw: true }]),
    parseTrades: jest.fn(() => trades(11, 12)),
  };
  expect(await recover(client, 'BTC/USDT', 10, 13)).toEqual([11, 12]);
  expect(client.fetch).toHaveBeenCalledWith('https://api.binance.com/api/v3/historicalTrades?symbol=BTCUSDT&fromId=11&limit=1000');
  expect(client.throttle).toHaveBeenCalledWith(2);
});