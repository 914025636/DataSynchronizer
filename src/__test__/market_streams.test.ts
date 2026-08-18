import {
  MARKET_STREAM_SCHEMA_VERSION,
  ORDERBOOK_STREAM_SCHEMA_VERSION,
  OrderbookStreamEvent,
  parseMarketEvent,
  serializeMarketEvent,
  TradeStreamEvent,
} from '../redis/market_streams';

describe('market stream event contract', () => {
  it('round-trips a trade event', () => {
    const event: TradeStreamEvent = {
      schemaVersion: MARKET_STREAM_SCHEMA_VERSION,
      eventType: 'trade',
      exchange: 'binance',
      symbol: 'BTC/USDT',
      eventTime: 1000,
      ingestedAt: 1001,
      side: 'buy',
      price: '100',
      quantity: '2',
      tradeId: 'trade-1',
    };

    expect(parseMarketEvent(serializeMarketEvent(event))).toEqual(event);
  });

  it('round-trips an orderbook event', () => {
    const event: OrderbookStreamEvent = {
      schemaVersion: ORDERBOOK_STREAM_SCHEMA_VERSION,
      eventType: 'orderbook',
      exchange: 'okx',
      symbol: 'BTC/USDT:USDT',
      eventTime: 2000,
      ingestedAt: 2001,
      asks: [[101, 3]],
      bids: [[99, 0]],
      sequence: 12,
      updateType: 'delta',
      sourceUpdateCount: 42,
    };

    expect(parseMarketEvent(serializeMarketEvent(event))).toEqual(event);
  });

  it('rejects malformed stream entries', () => {
    expect(() => parseMarketEvent(['other', '{}'])).toThrow('missing payload');
    expect(() => parseMarketEvent(['payload', '{"eventType":"trade"}'])).toThrow('invalid common fields');
  });

  it('rejects trade events with non-positive price or quantity values', () => {
    const invalidTrade: TradeStreamEvent = {
      schemaVersion: MARKET_STREAM_SCHEMA_VERSION,
      eventType: 'trade',
      exchange: 'binance',
      symbol: 'BTC/USDT',
      eventTime: 3000,
      ingestedAt: 3001,
      side: 'buy',
      price: '0',
      quantity: '0',
      tradeId: 'trade-zero',
    };

    expect(() => parseMarketEvent(serializeMarketEvent(invalidTrade))).toThrow('invalid trade values');

    const negativeTrade: TradeStreamEvent = {
      ...invalidTrade,
      price: '-1',
      quantity: '2',
      tradeId: 'trade-negative',
    };

    expect(() => parseMarketEvent(serializeMarketEvent(negativeTrade))).toThrow('invalid trade values');
  });
});