const mockSleep = jest.fn();
jest.mock('../utils/sleep', () => ({ sleep: mockSleep }));
jest.mock('../logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
import * as ccxt from 'ccxt';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TradeBackfill } from '../exchange/trade_backfill';
import { logger } from '../logger';

const trades = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => ({ id: String(from + index), timestamp: from + index } as never));

describe('TradeBackfill', () => {
  let directory: string;
  let now: number;
  const pendingFile = () => join(directory, 'binance_pending.json');
  const pending = () => JSON.parse(readFileSync(pendingFile(), 'utf8'));

  // Runs the loop on a virtual clock until the queue is empty or the time is over
  const run = async (backfill: TradeBackfill, clients: unknown[], symbols = ['BTC/USDT'], seconds = 300) => {
    const emitted: number[] = [];
    const end = now + seconds * 1000;
    await backfill.run(
      symbols,
      clients.map((client) => () => client as never),
      async (trade) => { emitted.push(Number(trade.id)); },
      () => now >= end || pending().length === 0,
    );
    return emitted;
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'trade-backfill-'));
    now = 1700000000000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockSleep.mockImplementation(async (ms: number) => { now += ms; });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    readdirSync(directory).forEach((name) => unlinkSync(join(directory, name)));
    rmdirSync(directory);
  });

  it('keeps a gap on disk until its trades are stored', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 12, fromTimestamp: 10, toTimestamp: 13 });
    expect(pending()).toMatchObject([{ symbol: 'BTC/USDT', fromId: 11, toId: 12 }]);

    const client = { fetchTrades: jest.fn().mockResolvedValue(trades(5, 20)) };
    await expect(run(backfill, [client])).resolves.toEqual([11, 12]);
    expect(pending()).toEqual([]);
  });

  it('continues after a restart where the previous run stopped', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 14 });
    const failing = {
      apiKey: 'key',
      fetchTrades: jest.fn()
        .mockResolvedValueOnce(trades(100, 101))
        .mockResolvedValueOnce(trades(11, 12))
        .mockRejectedValue(new ccxt.NetworkError('connection lost')),
    };
    await expect(run(backfill, [failing], undefined, 2)).resolves.toEqual([11, 12]);
    expect(pending()).toMatchObject([{ fromId: 13, toId: 14, fromTimestamp: 12 }]);

    const recovered = { fetchTrades: jest.fn().mockResolvedValue(trades(1, 20)) };
    await expect(run(new TradeBackfill('binance', directory), [recovered])).resolves.toEqual([13, 14]);
  });

  it('continues with the next full minute after a rate limit, however often it happens', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT:USDT', { fromId: 11, toId: 12 });
    const requests: number[] = [];
    const client = {
      fetchTrades: jest.fn(async () => {
        requests.push(now);
        if (requests.length <= 12) throw new ccxt.DDoSProtection('binance 429 Too Many Requests {"code":-1003}');
        return trades(5, 20);
      }),
    };
    await expect(run(backfill, [client], ['BTC/USDT:USDT'], 3600)).resolves.toEqual([11, 12]);
    const minutes = requests.map((time) => Math.floor(time / 60000));
    expect(minutes).toEqual(Array.from({ length: 13 }, (_, index) => minutes[0] + index));
    requests.slice(1).forEach((time) => expect(time % 60000).toBeLessThan(3000));
  });

  it.each([
    ['BTC/USDT:USDT', 1200],
    ['BTC/USDT', 3000],
  ])('leaves half of the request limit for %s to other requests', async (symbol, half) => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add(symbol, { fromId: 1, toId: 6000 });
    const used = new Map<number, number>();
    const client = {
      apiKey: 'key',
      last_response_headers: {},
      fetchTrades: jest.fn(async (_symbol, _since, _limit, { fromId }) => {
        const minute = Math.floor(now / 60000);
        // Other programs have used most of the half when the minute begins
        used.set(minute, (used.get(minute) || half - 100) + 20);
        client.last_response_headers = { 'X-Mbx-Used-Weight-1m': String(used.get(minute)) };
        return fromId ? trades(Number(fromId), Number(fromId) + 499) : trades(90001, 91000);
      }),
    };
    const emitted = await run(backfill, [client], [symbol], 600);
    expect(emitted).toEqual(Array.from({ length: 6000 }, (_, index) => index + 1));
    // In every minute the most recent trades and four pages fit into the half
    expect([...used.values()]).toEqual([half, half, half]);
    expect([...used.keys()].map((minute, _index, all) => minute - all[0])).toEqual([0, 1, 2]);
    expect(logger.info).toHaveBeenLastCalledWith(`binance trade gap for ${symbol} finished up to ID 6000`);
  });

  it('requests at most one page per second', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT:USDT', { fromId: 1, toId: 5000 });
    const requests: number[] = [];
    const client = {
      fetchTrades: jest.fn(async (_symbol, _since, _limit, { fromId }) => {
        requests.push(now);
        return fromId ? trades(Number(fromId), Number(fromId) + 499) : trades(90001, 91000);
      }),
    };
    const emitted = await run(backfill, [client], ['BTC/USDT:USDT']);
    expect(emitted).toEqual(Array.from({ length: 5000 }, (_, index) => index + 1));
    // The most recent trades are requested once in front of the ten pages
    expect(requests).toHaveLength(11);
    expect(requests[10] - requests[1]).toBeGreaterThanOrEqual(9000);
  });

  it('lets a new gap go before the rest of a long one', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT:USDT', { fromId: 1, toId: 20000 });
    let pages = 0;
    const client = {
      fetchTrades: jest.fn(async (_symbol, _since, _limit, { fromId }) => {
        if (!fromId) return trades(90001, 91000);
        pages += 1;
        if (pages === 2) await backfill.add('BTC/USDT:USDT', { fromId: 90500, toId: 90501 });
        return trades(Number(fromId), Number(fromId) + 499);
      }),
    };
    const emitted = await run(backfill, [client], ['BTC/USDT:USDT']);
    expect(emitted).toHaveLength(20002);
    expect(new Set(emitted).size).toBe(20002);
    expect(emitted.indexOf(90500)).toBe(15000);
  });

  it('keeps a gap that a retry cannot fill for the next start and continues with the others', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDC:USDC', { fromId: 50, toId: 51 });
    await backfill.add('BTC/USDT:USDT', { fromId: 11, toId: 14 });
    const client = {
      fetchTrades: jest.fn(async (symbol, _since, _limit, { fromId }) => {
        if (fromId) throw new ccxt.AuthenticationError('historicalTrades requires apiKey');
        return symbol === 'BTC/USDC:USDC' ? trades(40, 60) : trades(13, 60);
      }),
    };
    const symbols = ['BTC/USDC:USDC', 'BTC/USDT:USDT'];
    await expect(run(backfill, [client], symbols)).resolves.toEqual([13, 14, 50, 51]);
    expect(pending()).toMatchObject([{ symbol: 'BTC/USDT:USDT', fromId: 11, toId: 12, reason: 'historicalTrades requires apiKey' }]);
    expect(client.fetchTrades).toHaveBeenCalledTimes(3);

    const withKey = { fetchTrades: jest.fn().mockResolvedValue(trades(1, 60)) };
    await expect(run(new TradeBackfill('binance', directory), [withKey], symbols)).resolves.toEqual([11, 12]);
    expect(pending()).toEqual([]);
  });

  it('tries the next route after a failure and stays on it', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 12 });
    await backfill.add('BTC/USDT', { fromId: 14, toId: 15 });
    const blocked = { fetchTrades: jest.fn().mockRejectedValue(new ccxt.RequestTimeout('timed out')) };
    const working = { fetchTrades: jest.fn().mockResolvedValue(trades(5, 20)) };
    await expect(run(backfill, [blocked, working])).resolves.toEqual([11, 12, 14, 15]);
    expect(blocked.fetchTrades).toHaveBeenCalledTimes(1);
  });

  it('takes the end of a gap from a host without history and leaves only the rest to the other one', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 20, fromTimestamp: 10, toTimestamp: 21 });
    const recentOnly = {
      apiKey: 'key',
      fetchTrades: jest.fn(async (_symbol, _since, _limit, { fromId }) => {
        if (fromId) throw new ccxt.ExchangeNotAvailable('404 Not Found');
        return trades(14, 60);
      }),
    };
    const blocked = { fetchTrades: jest.fn().mockRejectedValue(new ccxt.RequestTimeout('timed out')) };
    await expect(run(backfill, [recentOnly, blocked], undefined, 60)).resolves.toEqual([14, 15, 16, 17, 18, 19, 20]);
    expect(pending()).toMatchObject([{ fromId: 11, toId: 13, fromTimestamp: 10, toTimestamp: 14 }]);

    const complete = {
      apiKey: 'key',
      fetchTrades: jest.fn(async (_symbol, _since, _limit, { fromId }) => (fromId ? trades(11, 60) : trades(5000, 6000))),
    };
    await expect(run(backfill, [complete], undefined, 3600)).resolves.toEqual([11, 12, 13]);
    expect(pending()).toEqual([]);
  });

  it('completes a gap that grows while it is being filled', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 20 });
    const client = {
      apiKey: 'key',
      fetchTrades: jest.fn(async (_symbol, _since, _limit, { fromId }) => {
        if (fromId) return trades(Number(fromId), 60);
        // After a crash the first live trade reports the same gap with a later end
        if (client.fetchTrades.mock.calls.length === 1) await backfill.add('BTC/USDT', { fromId: 11, toId: 30 });
        return trades(15, 60);
      }),
    };
    const emitted = await run(backfill, [client]);
    expect(emitted.sort((left, right) => left - right)).toEqual(Array.from({ length: 20 }, (_, index) => 11 + index));
    expect(pending()).toEqual([]);
  });

  it('merges repeated reports of one range', async () => {
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 12, fromTimestamp: 10, toTimestamp: 13 });
    await backfill.add('BTC/USDT', { fromId: 11, toId: 30, fromTimestamp: 10, toTimestamp: 31 });
    await backfill.add('BTC/USDC', { fromId: 11, toId: 12 });
    expect(pending()).toMatchObject([
      { symbol: 'BTC/USDC', fromId: 11, toId: 12 },
      { symbol: 'BTC/USDT', fromId: 11, toId: 30, fromTimestamp: 10, toTimestamp: 31 },
    ]);
  });

  it('takes over the gaps that earlier versions only logged', async () => {
    const log = join(directory, 'trade_gaps.jsonl');
    writeFileSync(log, [
      '{"exchange":"binance","symbol":"BTC/USDT","fromId":11,"toId":12,"reason":"binance 429","recordedAt":1}',
      'damaged line',
      '{"exchange":"binance","symbol":"BTC/USDT","fromId":15,"toId":16,"reason":"binance 429","recordedAt":2}',
      '',
    ].join('\n'));
    const backfill = new TradeBackfill('binance', directory);
    await backfill.add('BTC/USDT', { fromId: 18, toId: 18 });
    expect(existsSync(log)).toBe(false);
    expect(existsSync(`${log}.imported`)).toBe(true);

    const client = { fetchTrades: jest.fn().mockResolvedValue(trades(5, 20)) };
    await expect(run(backfill, [client])).resolves.toEqual([18, 15, 16, 11, 12]);
    expect(pending()).toEqual([]);
  });

  it('starts with an empty queue when the file is unreadable', async () => {
    writeFileSync(pendingFile(), '[{"symbol":');
    const backfill = new TradeBackfill('binance', directory);
    expect(existsSync(`${pendingFile()}.corrupt`)).toBe(true);
    await backfill.add('BTC/USDT', { fromId: 11, toId: 12 });
    expect(pending()).toHaveLength(1);
  });
});
