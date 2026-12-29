type MockClient = {
  config: { options: { fetchMarkets: { types: string[] } } };
  urls: { api: { public: string; ws: { spot: string } } };
  orderbooks: Record<string, unknown>;
  fetchRestOrderBookSafe: (symbol: string) => Promise<unknown>;
  close: jest.Mock;
};
const mockClients: MockClient[] = [];
const mockLoadMarkets = jest.fn();
const mockWatchTrades = jest.fn();
const mockWatchOrderBook = jest.fn();
const mockDownload = jest.fn();
const mockCheckpointSave = jest.fn();
const mockBackfillAdd = jest.fn();
const mockBackfillRun = jest.fn();
jest.mock('ccxt', () => ({ pro: { binance: jest.fn((config) => {
  const client = {
    has: { watchTrades: true, watchOrderBook: true },
    config,
    urls: { api: { public: 'https://api.binance.com/api/v3', ws: { spot: 'wss://stream.binance.com:9443/ws' } } },
    loadMarkets: () => mockLoadMarkets(client),
    watchTrades: (symbol: string) => mockWatchTrades(symbol, client),
    watchOrderBook: (symbol: string, limit: number) => mockWatchOrderBook(symbol, limit, client),
    orderbooks: {},
    fetchRestOrderBookSafe: mockDownload,
    close: jest.fn().mockResolvedValue(undefined),
  };
  mockClients.push(client);
  return client;
}) } }));
jest.mock('../exchange/trade_recovery', () => ({
  TradeCheckpoint: jest.fn(() => ({ load: () => undefined, save: mockCheckpointSave })),
}));
jest.mock('../exchange/trade_backfill', () => ({
  TradeBackfill: jest.fn(() => ({ add: mockBackfillAdd, run: mockBackfillRun })),
}));
jest.mock('../logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
import { openSocket } from '../exchange/ws_exchanges/ccxt_ws';
import { Emitter } from '../emitter/emitter';
import { EMITTER_EVENTS } from '../constants';
import { logger } from '../logger';

const settle = async () => { for (let index = 0; index < 60; index += 1) await Promise.resolve(); };
const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
const pending = () => new Promise(() => undefined);
const levels = (count: number, best: number, step: number) =>
  Array.from({ length: count }, (_, index) => [best + index * step, 1]);

describe('active CCXT websocket reliability', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockClients.length = 0;
    mockLoadMarkets.mockReset().mockResolvedValue(undefined);
    mockWatchTrades.mockReset().mockImplementation(pending);
    mockWatchOrderBook.mockReset().mockImplementation(pending);
    mockBackfillAdd.mockReset().mockResolvedValue(undefined);
    mockBackfillRun.mockReset().mockResolvedValue(undefined);
    mockCheckpointSave.mockReset().mockResolvedValue(undefined);
    Emitter.removeAllListeners();
  });
  afterEach(() => { Emitter.removeAllListeners(); jest.clearAllTimers(); jest.useRealTimers(); });

  it('retains the snapshot baseline when durable enqueue fails', async () => {
    mockWatchOrderBook.mockResolvedValueOnce({ asks: [[101, 1]], bids: [[99, 1]], nonce: 1 });
    const persist = jest.fn((_exchange, _depth, acknowledge) => acknowledge(new Error('disk unavailable')));
    Emitter.on(EMITTER_EVENTS.OrderBookPersist, persist);
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      await advance(1000);
      await advance(1000);
      expect(persist).toHaveBeenCalledTimes(2);
      expect(persist.mock.calls[0][1].updateType).toBe('snapshot');
      expect(persist.mock.calls[1][1].updateType).toBe('snapshot');
    } finally { close(); }
  });

  it('emits full books in real time and persists one delta per interval only when updated', async () => {
    let release: (book: unknown) => void = () => undefined;
    mockWatchOrderBook
      .mockResolvedValueOnce({ asks: [[101, 1], [102, 1]], bids: [[99, 1]], nonce: 1 })
      .mockResolvedValueOnce({ asks: [[101, 2], [102, 1]], bids: [[99, 1]], nonce: 2 })
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const updates = jest.fn();
    const persist = jest.fn((_exchange, _depth, acknowledge) => acknowledge());
    Emitter.on(EMITTER_EVENTS.OrderBookUpdate, updates);
    Emitter.on(EMITTER_EVENTS.OrderBookPersist, persist);
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      expect(updates).toHaveBeenCalledTimes(2);
      expect(updates.mock.calls[1][1]).toMatchObject({ asks: [[101, 2], [102, 1]], bids: [[99, 1]], updateType: 'snapshot' });

      await advance(1000);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(persist.mock.calls[0][1]).toMatchObject({ updateType: 'snapshot', sourceUpdateCount: 2 });

      await advance(1000);
      expect(persist).toHaveBeenCalledTimes(1);

      release({ asks: [[101, 3]], bids: [[99, 1]], nonce: 3 });
      await settle();
      await advance(1000);
      expect(persist).toHaveBeenCalledTimes(2);
      expect(persist.mock.calls[1][1]).toMatchObject({
        updateType: 'delta',
        asks: [[101, 3], [102, 0]],
        bids: [],
        sourceUpdateCount: 1,
      });
    } finally { close(); }
  });

  it('stamps books with the exchange time of their last update and never repeats a stamp', async () => {
    const releases: ((book: unknown) => void)[] = [];
    mockWatchOrderBook.mockImplementation(() => new Promise((resolve) => { releases.push(resolve); }));
    const persist = jest.fn((_exchange, _depth, acknowledge) => acknowledge());
    Emitter.on(EMITTER_EVENTS.OrderBookPersist, persist);
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      for (const [quantity, timestamp] of [[1, 5432], [2, 5432], [3, 7350]]) {
        releases[releases.length - 1]({ asks: [[101, quantity]], bids: [[99, 1]], timestamp });
        await settle();
        await advance(1000);
      }
      expect(persist.mock.calls.map(([, depth]) => depth.timestamp)).toEqual([5432, 5433, 7350]);
    } finally { close(); }
  });

  it('does not record a silent book again when a full snapshot is due', async () => {
    mockWatchOrderBook.mockResolvedValueOnce({ asks: [[101, 1]], bids: [[99, 1]], nonce: 1 });
    const persist = jest.fn((_exchange, _depth, acknowledge) => acknowledge());
    Emitter.on(EMITTER_EVENTS.OrderBookPersist, persist);
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      for (let second = 0; second < 130; second += 1) await advance(1000);
      expect(persist).toHaveBeenCalledTimes(1);
    } finally { close(); }
  });

  it('subscribes to more levels than it stores', async () => {
    mockWatchOrderBook.mockResolvedValueOnce({ asks: levels(60, 101, 1), bids: levels(60, 99, -1), nonce: 1 });
    const persist = jest.fn((_exchange, _depth, acknowledge) => acknowledge());
    Emitter.on(EMITTER_EVENTS.OrderBookPersist, persist);
    const close = openSocket('binance', ['BTC/USDT', 'BTC/USDT:USDT']);
    try {
      await settle();
      expect(mockWatchOrderBook).toHaveBeenCalledWith('BTC/USDT', 5000, expect.anything());
      expect(mockWatchOrderBook).toHaveBeenCalledWith('BTC/USDT:USDT', 1000, expect.anything());
      await advance(1000);
      expect(persist.mock.calls[0][1].asks).toHaveLength(50);
      expect(persist.mock.calls[0][1].bids).toHaveLength(50);
    } finally { close(); }
  });

  it('downloads the book again before the stored levels leave the known range', async () => {
    // CCXT updates one book object in place
    const book = { asks: levels(1000, 101, 1), bids: levels(1000, 5000, -1), nonce: 1 };
    let release: (update: unknown) => void = () => undefined;
    mockWatchOrderBook
      .mockResolvedValueOnce(book)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const close = openSocket('binance', ['BTC/USDT:USDT']);
    try {
      await settle();
      const connections = mockClients.length;
      book.asks = levels(1000, 990, 1);
      release(book);
      await settle();
      expect(mockClients).toHaveLength(connections + 1);
      const sources = mockWatchOrderBook.mock.calls.map(([, , client]) => client);
      expect(sources.filter((client) => client === mockClients[connections])).toHaveLength(1);
    } finally { close(); }
  });

  describe('while it downloads the book again', () => {
    type Request = { client: MockClient; answer: (book: unknown) => void; fail: (error: Error) => void };
    let requests: Request[];
    let books: Map<MockClient, unknown>;
    const requestOf = (client: MockClient) => requests.filter((request) => request.client === client).pop() as Request;
    // CCXT has one book for each connection and updates it in place
    const answer = async (client: MockClient, nonce: number, asks = levels(1000, 990, 1)) => {
      const book = Object.assign(books.get(client) || { bids: levels(1000, 5000, -1) }, { asks, nonce });
      books.set(client, book);
      requestOf(client).answer(book);
      await settle();
    };

    beforeEach(() => {
      requests = [];
      books = new Map();
      mockWatchOrderBook.mockImplementation((_symbol, _limit, client) =>
        new Promise((resolve, reject) => { requests.push({ client, answer: resolve, fail: reject }); }));
      (logger.error as jest.Mock).mockClear();
    });

    const startRefresh = async () => {
      const close = openSocket('binance', ['BTC/USDT:USDT']);
      await settle();
      const current = requests[0].client;
      await answer(current, 1, levels(1000, 101, 1));
      await answer(current, 2);
      const next = mockClients[mockClients.length - 1];
      expect(requestOf(next)).toBeDefined();
      expect(next).not.toBe(current);
      return { close, current, next };
    };

    it('uses the old connection until a change has connected to the new book', async () => {
      const { close, current, next } = await startRefresh();
      const updates = jest.fn();
      Emitter.on(EMITTER_EVENTS.OrderBookUpdate, updates);
      try {
        await answer(next, 0);
        await answer(current, 3);
        expect(current.close).not.toHaveBeenCalled();

        await answer(next, 4);
        await answer(current, 4);
        expect(current.close).toHaveBeenCalledTimes(1);
        await answer(next, 5);
        expect(updates.mock.calls.map(([, update]) => update.sequence)).toEqual([3, 4, 5]);
      } finally { close(); }
    });

    it('stays with the old connection when no change connects to the new book', async () => {
      const { close, current, next } = await startRefresh();
      try {
        await answer(next, 0);
        requestOf(next).fail(new Error('orderbook data checksum validation failed'));
        await settle();
        expect(next.close).toHaveBeenCalledTimes(1);
        for (let nonce = 3; nonce < 32; nonce += 1) {
          await answer(current, nonce);
          await advance(1000);
        }
        expect(current.close).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect((logger.error as jest.Mock).mock.calls[0][0]).toBe('binance orderbook BTC/USDT:USDT refresh failed');

        // It tries again later
        const connections = mockClients.length;
        await advance(1000);
        await answer(current, 40);
        expect(mockClients).toHaveLength(connections + 1);
      } finally { close(); }
    });
  });

  it('judges a new book by its downloaded levels, not by single changes beyond them', async () => {
    const downloaded = { asks: levels(1000, 101, 1), bids: levels(1000, 5000, -1), nonce: 1 };
    // The price rose before the changes connected; beyond 1100 only the levels are there that changed since
    const merged = { asks: [...levels(150, 951, 1), ...levels(850, 2000, 10)], bids: downloaded.bids, nonce: 9 };
    mockDownload.mockResolvedValue(downloaded);
    mockWatchOrderBook.mockImplementationOnce(async (symbol: string, _limit: number, client: MockClient) => {
      client.orderbooks[symbol] = Object.assign(merged, { cache: [{ U: 1, u: 9, pu: 0 }] });
      await client.fetchRestOrderBookSafe(symbol);
      return merged;
    });
    const close = openSocket('binance', ['BTC/USDT:USDT']);
    try {
      await settle();
      expect(mockWatchOrderBook.mock.calls.map(([, , client]) => mockClients.indexOf(client))).toEqual([2, 3, 2]);
    } finally { close(); }
  });

  it('reconnects only the stream that went silent', async () => {
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      const [, trades, orderbook] = mockClients;
      expect(mockWatchTrades.mock.calls[0][1]).toBe(trades);
      expect(mockWatchOrderBook.mock.calls[0][2]).toBe(orderbook);

      await advance(30000);
      expect(orderbook.close).toHaveBeenCalledTimes(1);
      expect(trades.close).not.toHaveBeenCalled();
      await advance(2000);
      expect(mockClients).toHaveLength(4);
      expect(mockWatchOrderBook.mock.calls[1][2]).toBe(mockClients[3]);
    } finally { close(); }
  });

  it('switches spot streams to the public hosts when the main ones keep failing', async () => {
    mockWatchTrades.mockImplementation(async (_symbol, client: MockClient) => {
      if (client.urls.api.ws.spot.includes('stream.binance.com')) throw new Error('connect ETIMEDOUT');
      return pending();
    });
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      for (let second = 0; second < 12; second += 1) await advance(1000);
      const urls = mockWatchTrades.mock.calls.map(([, client]) => client.urls.api.ws.spot);
      expect(urls).toEqual([
        'wss://stream.binance.com:9443/ws',
        'wss://stream.binance.com:9443/ws',
        'wss://stream.binance.com:9443/ws',
        'wss://data-stream.binance.vision/ws',
      ]);
      expect(mockWatchTrades.mock.calls[3][1].urls.api.public).toBe('https://data-api.binance.vision/api/v3');
    } finally { close(); }
  });

  it('starts through the public hosts as soon as the main ones fail', async () => {
    mockLoadMarkets.mockImplementation(async (client: MockClient) => {
      if (client.urls.api.public.includes('api.binance.com')) throw new Error('request timed out');
    });
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      expect(mockWatchTrades).not.toHaveBeenCalled();
      await advance(2000);
      expect(mockWatchTrades.mock.calls.map(([, client]) => client.urls.api.ws.spot)).toEqual([
        'wss://data-stream.binance.vision/ws',
      ]);
    } finally { close(); }
  });

  it('starts spot streams while the contract hosts are unreachable', async () => {
    mockLoadMarkets.mockImplementation(async (client: MockClient) => {
      if (client.config.options.fetchMarkets.types.includes('linear')) throw new Error('fapi unreachable');
    });
    const close = openSocket('binance', ['BTC/USDT:USDT', 'BTC/USDT']);
    try {
      await settle();
      expect(mockWatchTrades.mock.calls.map(([symbol]) => symbol)).toEqual(['BTC/USDT']);
      mockLoadMarkets.mockResolvedValue(undefined);
      await advance(2000);
      expect(mockWatchTrades.mock.calls.map(([symbol]) => symbol)).toEqual(['BTC/USDT', 'BTC/USDT:USDT']);
    } finally { close(); }
  });

  it('queues missing trades before the checkpoint passes them and keeps streaming', async () => {
    const first = { id: '1', timestamp: 1, symbol: 'BTC/USDT', side: 'buy', price: 100, amount: 1 };
    const next = { ...first, id: '5', timestamp: 5 };
    mockWatchTrades.mockResolvedValueOnce([first]).mockResolvedValueOnce([next]);
    const events: string[] = [];
    mockBackfillAdd.mockImplementation(async (symbol, gap) => { events.push(`queue ${symbol} ${JSON.stringify(gap)}`); });
    mockCheckpointSave.mockImplementation(async (trade) => { events.push(`checkpoint ${trade.id}`); });
    Emitter.on('Trades', (_exchange, trade, acknowledge) => { events.push(`trade ${trade.tradeId}`); acknowledge(); });
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      expect(events).toEqual([
        'trade 1',
        'checkpoint 1',
        'queue BTC/USDT {"fromId":2,"toId":4,"fromTimestamp":1,"toTimestamp":5}',
        'trade 5',
        'checkpoint 5',
      ]);
      expect(mockBackfillRun).toHaveBeenCalledTimes(1);
    } finally { close(); }
  });

  it('keeps the checkpoint and the connection when a gap cannot be queued', async () => {
    const first = { id: '1', timestamp: 1, symbol: 'BTC/USDT', side: 'buy', price: 100, amount: 1 };
    mockWatchTrades.mockResolvedValueOnce([first]).mockResolvedValueOnce([{ ...first, id: '5', timestamp: 5 }]);
    mockBackfillAdd.mockRejectedValueOnce(new Error('disk full'));
    Emitter.on('Trades', (_exchange, _trade, acknowledge) => acknowledge());
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      expect(mockCheckpointSave.mock.calls.map(([saved]) => saved.id)).toEqual(['1']);
      await advance(2000);
      expect(mockBackfillAdd).toHaveBeenCalledTimes(2);
      expect(mockCheckpointSave.mock.calls.map(([saved]) => saved.id)).toEqual(['1', '5']);
      mockClients.forEach((client) => expect(client.close).not.toHaveBeenCalled());
    } finally { close(); }
  });

  it('does not checkpoint a batch until every trade is accepted', async () => {
    const first = { id: '1', timestamp: 1, symbol: 'BTC/USDT', side: 'buy', price: 100, amount: 1 };
    const second = { ...first, id: '2', timestamp: 2 };
    mockWatchTrades.mockResolvedValueOnce([first, second]);
    const acknowledgements: ((error?: unknown) => void)[] = [];
    Emitter.on('Trades', (_exchange, _trade, acknowledge) => acknowledgements.push(acknowledge));
    const close = openSocket('binance', ['BTC/USDT']);
    try {
      await settle();
      expect(acknowledgements).toHaveLength(2);
      acknowledgements[1]();
      await settle();
      expect(mockCheckpointSave).not.toHaveBeenCalled();
      acknowledgements[0]();
      await settle();
      expect(mockCheckpointSave).toHaveBeenCalledTimes(1);
      expect(mockCheckpointSave.mock.calls[0][0].id).toBe('2');
    } finally { close(); }
  });

  it('skips placeholder fills but still advances the checkpoint past them', async () => {
    const first = { id: '1', timestamp: 1, symbol: 'BTC/USDT:USDT', side: 'buy', price: 100, amount: 1 };
    const placeholder = { ...first, id: '2', timestamp: 2, price: 0, amount: 0 };
    const third = { ...first, id: '3', timestamp: 3 };
    mockWatchTrades.mockResolvedValueOnce([first, placeholder, third]);
    const ids: string[] = [];
    Emitter.on('Trades', (_exchange, trade, acknowledge) => { ids.push(trade.tradeId); acknowledge(); });
    const close = openSocket('binance', ['BTC/USDT:USDT']);
    try {
      await settle();
      expect(ids).toEqual(['1', '3']);
      expect(mockBackfillAdd).not.toHaveBeenCalled();
      expect(mockCheckpointSave.mock.calls.map(([saved]) => saved.id)).toEqual(['3']);
    } finally { close(); }
  });
});
