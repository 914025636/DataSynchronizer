const questDBWriter = {
  writeTrade: jest.fn(),
  writeOrderbookDelta: jest.fn(),
  flush: jest.fn(),
  close: jest.fn(),
};

jest.mock('../questdb', () => ({ QuestDBWriter: questDBWriter }));
jest.mock('../logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { MarketStreamWorker } from '../workers/market_stream_worker';

const fields = [
  'payload',
  JSON.stringify({
    schemaVersion: 1,
    eventType: 'trade',
    exchange: 'binance',
    symbol: 'BTC/USDT',
    eventTime: 1000,
    ingestedAt: 1001,
    side: 'buy',
    price: '100',
    quantity: '1',
    tradeId: 'trade-1',
  }),
];

describe('MarketStreamWorker acknowledgements', () => {
  beforeEach(() => jest.clearAllMocks());

  it('acknowledges only after QuestDB flush succeeds', async () => {
    questDBWriter.writeTrade.mockResolvedValue(undefined);
    questDBWriter.flush.mockResolvedValue(undefined);
    const client = { acknowledge: jest.fn().mockResolvedValue(1) };
    const worker = new MarketStreamWorker({ client: client as never });
    const processEntries = (worker as unknown as {
      process: (results: { stream: string; entries: [string, string[]][] }[]) => Promise<void>;
    }).process.bind(worker);

    await processEntries([{ stream: 'market:trades:v1', entries: [['1001-0', fields]] }]);

    expect(questDBWriter.writeTrade).toHaveBeenCalled();
    expect(questDBWriter.flush).toHaveBeenCalled();
    expect(client.acknowledge).toHaveBeenCalledWith(
      'market:trades:v1',
      ['1001-0'],
      'questdb-writers-v1',
    );
    expect(questDBWriter.flush.mock.invocationCallOrder[0]).toBeLessThan(client.acknowledge.mock.invocationCallOrder[0]);
  });

  it('leaves an entry pending when QuestDB write fails', async () => {
    questDBWriter.writeTrade.mockRejectedValue(new Error('QuestDB unavailable'));
    const client = { acknowledge: jest.fn(), deadLetter: jest.fn() };
    const worker = new MarketStreamWorker({ client: client as never });
    const processEntries = (worker as unknown as {
      process: (results: { stream: string; entries: [string, string[]][] }[]) => Promise<void>;
    }).process.bind(worker);

    await expect(
      processEntries([{ stream: 'market:trades:v1', entries: [['1001-0', fields]] }]),
    ).rejects.toThrow('QuestDB unavailable');

    expect(questDBWriter.flush).not.toHaveBeenCalled();
    expect(client.acknowledge).not.toHaveBeenCalled();
  });

  it('writes and acknowledges trades when quality checks only report warnings', async () => {
    questDBWriter.writeTrade.mockResolvedValue(undefined);
    questDBWriter.flush.mockResolvedValue(undefined);
    const client = { acknowledge: jest.fn().mockResolvedValue(2), deadLetter: jest.fn() };
    const worker = new MarketStreamWorker({ client: client as never });
    const processEntries = (worker as unknown as {
      process: (results: { stream: string; entries: [string, string[]][] }[]) => Promise<void>;
    }).process.bind(worker);
    const invalidTrade = JSON.parse(fields[1]);
    invalidTrade.tradeId = 'trade-2';
    invalidTrade.eventTime = Date.now() + 120000;

    await processEntries([{
      stream: 'market:trades:v1',
      entries: [['1001-0', fields], ['1001-1', ['payload', JSON.stringify(invalidTrade)]]],
    }]);

    expect(questDBWriter.writeTrade).toHaveBeenCalledTimes(2);
    expect(client.deadLetter).not.toHaveBeenCalled();
    expect(client.acknowledge).toHaveBeenCalledWith('market:trades:v1', ['1001-0', '1001-1'], 'questdb-writers-v1');
  });

  it('writes a batch that is retried after QuestDB was unavailable', async () => {
    const book = {
      schemaVersion: 3,
      eventType: 'orderbook',
      exchange: 'binance',
      symbol: 'BTC/USDT',
      ingestedAt: 1001,
      asks: [[101, 1]],
      bids: [[99, 1]],
      updateType: 'snapshot',
      sourceUpdateCount: 1,
    };
    const entries: [string, string[]][] = [
      ['1001-0', fields],
      ['1002-0', ['payload', JSON.stringify({ ...book, eventTime: 1000, sequence: 1 })]],
      ['1003-0', ['payload', JSON.stringify({ ...book, eventTime: 2000, sequence: 2 })]],
    ];
    const client = { acknowledge: jest.fn().mockResolvedValue(3), deadLetter: jest.fn() };
    const worker = new MarketStreamWorker({ client: client as never });
    const processEntries = (worker as unknown as {
      process: (results: { stream: string; entries: [string, string[]][] }[]) => Promise<void>;
    }).process.bind(worker);

    questDBWriter.writeTrade.mockRejectedValue(new Error('QuestDB unavailable'));
    questDBWriter.writeOrderbookDelta.mockRejectedValue(new Error('QuestDB unavailable'));
    await expect(processEntries([{ stream: 'market:v1', entries }])).rejects.toThrow('QuestDB unavailable');

    questDBWriter.writeTrade.mockReset().mockResolvedValue(undefined);
    questDBWriter.writeOrderbookDelta.mockReset().mockResolvedValue(undefined);
    questDBWriter.flush.mockResolvedValue(undefined);
    await processEntries([{ stream: 'market:v1', entries }]);

    expect(questDBWriter.writeTrade).toHaveBeenCalledTimes(1);
    expect(questDBWriter.writeOrderbookDelta.mock.calls.map((call) => call[4])).toEqual([1000, 2000]);
    expect(client.deadLetter).not.toHaveBeenCalled();
    expect(client.acknowledge).toHaveBeenCalledWith('market:v1', ['1001-0', '1002-0', '1003-0'], 'questdb-writers-v1');
  });

  it('logs a repeated quality warning once per interval', async () => {
    questDBWriter.writeTrade.mockResolvedValue(undefined);
    questDBWriter.flush.mockResolvedValue(undefined);
    const client = { acknowledge: jest.fn().mockResolvedValue(1) };
    const worker = new MarketStreamWorker({ client: client as never });
    const processEntries = (worker as unknown as {
      process: (results: { stream: string; entries: [string, string[]][] }[]) => Promise<void>;
    }).process.bind(worker);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await processEntries([{ stream: 'market:trades:v1', entries: [['1001-0', fields]] }]);
    }

    const { logger } = require('../logger');
    expect(questDBWriter.writeTrade).toHaveBeenCalledTimes(5);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('trade-id-duplicate'));
  });

  it('dead-letters events with error-level validation failures', async () => {
    questDBWriter.writeTrade.mockResolvedValue(undefined);
    questDBWriter.flush.mockResolvedValue(undefined);
    const client = { acknowledge: jest.fn().mockResolvedValue(1), deadLetter: jest.fn().mockResolvedValue('dead-1') };
    const worker = new MarketStreamWorker({ client: client as never });
    const processEntries = (worker as unknown as {
      process: (results: { stream: string; entries: [string, string[]][] }[]) => Promise<void>;
    }).process.bind(worker);
    const invalidTrade = JSON.parse(fields[1]);
    invalidTrade.tradeId = 'trade-invalid';
    invalidTrade.side = 'unknown';

    await processEntries([{ stream: 'market:trades:v1', entries: [['1001-0', ['payload', JSON.stringify(invalidTrade)]]] }]);

    expect(questDBWriter.writeTrade).not.toHaveBeenCalled();
    expect(client.deadLetter).toHaveBeenCalledWith('market:trades:v1', ['1001-0', ['payload', JSON.stringify(invalidTrade)]], expect.stringContaining('trade-side-invalid'));
    expect(client.acknowledge).toHaveBeenCalledWith('market:trades:v1', ['1001-0'], 'questdb-writers-v1');
  });

  it('recreates the consumer groups after Redis restarts empty', async () => {
    const client = {
      ensureGroup: jest.fn().mockResolvedValue(undefined),
      claimPending: jest
        .fn()
        .mockRejectedValueOnce(new Error("NOGROUP No such key 'market:trades:v1' or consumer group 'questdb-writers-v1'"))
        .mockResolvedValue([]),
      read: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const worker = new MarketStreamWorker({ client: client as never, streams: ['market:trades:v1'] });
    client.read.mockImplementation(async () => {
      await worker.stop();
      return [];
    });

    await worker.start();

    expect(client.ensureGroup.mock.calls).toEqual([
      ['market:trades:v1', 'questdb-writers-v1'],
      ['market:trades:v1', 'questdb-writers-v1'],
    ]);
  });
});
