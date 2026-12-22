const mockPublish = jest.fn().mockResolvedValue(1);
const mockRedisGet = jest.fn().mockResolvedValue(JSON.stringify({ asks: [[200, 9]], bids: [[1, 9]] }));
const mockRedisSet = jest.fn().mockResolvedValue('OK');
const mockOrderbookReplace = jest.fn().mockResolvedValue(undefined);

jest.mock('../redis/redis', () => ({ Redis: { get: mockRedisGet, set: mockRedisSet }, RedisPub: { publish: mockPublish } }));
jest.mock('../redis/market_stream_client', () => ({ MarketStreamProducer: jest.fn(() => ({ append: jest.fn() })) }));
jest.mock('../database/queries', () => ({
  DBQueries: { tableCheck: jest.fn().mockResolvedValue(true), orderbookReplace: mockOrderbookReplace, createNewTableFromTemplate: jest.fn() },
}));
jest.mock('../tradepairs/tradepairs', () => ({ TradepairQueries: { idToSymbol: jest.fn(async (_exchange, symbol) => symbol) } }));
jest.mock('../logger', () => ({ logger: { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { Emitter } from '../emitter/emitter';
import { EMITTER_EVENTS } from '../constants';
import { logger } from '../logger';
import '../emitter/events/orderbook_emitter';

const settle = async () => { for (let index = 0; index < 30; index += 1) await Promise.resolve(); };

describe('OrderbookEmitter', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('replaces state on full-book updates and publishes only changed best prices', async () => {
    const update = (asks: number[][], bids: number[][]) =>
      Emitter.emit(EMITTER_EVENTS.OrderBookUpdate, 'Binance', { symbol: 'BTC/USDT', asks, bids, updateType: 'snapshot' });

    update([[101, 1]], [[99, 1]]);
    await settle();
    update([[101, 2]], [[99, 1]]);
    await settle();
    update([[102, 1]], [[99, 1]]);
    await settle();

    expect(mockPublish).toHaveBeenCalledTimes(2);
    expect(mockRedisGet).not.toHaveBeenCalled();

    Emitter.emit(EMITTER_EVENTS.OrderBookSnapshot, 60000);
    await settle();
    expect(mockOrderbookReplace).toHaveBeenCalledWith(expect.stringContaining('binance'), {
      time: 60000,
      orderbook: { asks: [[102, 1]], bids: [[99, 1]] },
    });
  });

  it('leaves a minute without a snapshot when the feed is interrupted', async () => {
    Emitter.emit(EMITTER_EVENTS.OrderBookUpdate, 'okx', { symbol: 'BTC/USDT', asks: [[101, 1]], bids: [[99, 1]], updateType: 'snapshot' });
    await settle();
    const snapshots = () => mockOrderbookReplace.mock.calls.filter(([tableName]) => tableName.includes('okx')).length;

    const updatedAt = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(updatedAt + 9000);
    Emitter.emit(EMITTER_EVENTS.OrderBookSnapshot, 60000);
    await settle();
    expect(snapshots()).toBe(1);

    jest.spyOn(Date, 'now').mockReturnValue(updatedAt + 11000);
    Emitter.emit(EMITTER_EVENTS.OrderBookSnapshot, 120000);
    await settle();
    expect(snapshots()).toBe(1);
  });

  it('handles Redis being unavailable without repeating the error for every update', async () => {
    const failure = new Error('Reached the max retries per request limit');
    mockPublish.mockRejectedValue(failure);
    mockRedisSet.mockRejectedValue(failure);
    for (let price = 101; price < 106; price += 1) {
      Emitter.emit(EMITTER_EVENTS.OrderBookUpdate, 'bybit', { symbol: 'BTC/USDT', asks: [[price, 1]], bids: [[99, 1]], updateType: 'snapshot' });
      await settle();
    }
    Emitter.emit(EMITTER_EVENTS.OrderBookSnapshot, 60000);
    await settle();
    mockPublish.mockResolvedValue(1);
    mockRedisSet.mockResolvedValue('OK');

    expect((logger.error as jest.Mock).mock.calls).toEqual([
      ['Orderbook update error', failure],
      ['Orderbook cache error', failure],
    ]);
  });

  it('seeds delta-only feeds from the cached Redis snapshot', async () => {
    Emitter.emit(EMITTER_EVENTS.OrderBookUpdate, 'kucoin', { symbol: 'ETH-USDT', asks: [[201, 1]], bids: [[2, 1]] });
    await settle();

    expect(mockRedisGet).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledWith('OrderBookUpdate', JSON.stringify({ exchange: 'kucoin', symbol: 'ETH-USDT', ask: 200, bid: 2 }));
  });
});
