jest.mock('../redis/market_stream_client', () => ({}));
import { RedisStreamEntry, serializeMarketEvent } from '../redis/market_streams';
import { reviewDeadLetters } from '../workers/dead_letters';

const stream = 'market:trades:v1';

const trade = (tradeId: string, price = '100'): string[] =>
  serializeMarketEvent({
    schemaVersion: 1,
    eventType: 'trade',
    exchange: 'binance',
    symbol: 'BTC/USDT',
    eventTime: 1,
    ingestedAt: 1,
    side: 'buy',
    price,
    quantity: '1',
    tradeId,
  });
const book = (ask: number, bid: number): string[] =>
  serializeMarketEvent({
    schemaVersion: 3,
    eventType: 'orderbook',
    exchange: 'binance',
    symbol: 'BTC/USDT',
    eventTime: 1,
    ingestedAt: 1,
    asks: [[ask, 1]],
    bids: [[bid, 1]],
    updateType: 'snapshot',
    sourceUpdateCount: 1,
  });

// Two streams with IDs 1-0, 1-1, 1-2, …
class FakeRedis {
  readonly stream: string[][] = [];

  onReplay?: (fields: string[]) => void;

  constructor(private deadLetters: RedisStreamEntry[] = []) {}

  static with(...rejected: string[][]): FakeRedis {
    const redis = new FakeRedis();
    rejected.forEach((fields) => redis.reject(fields));
    return redis;
  }

  reject(fields: string[]): void {
    const last = this.deadLetters[this.deadLetters.length - 1];
    const sequence = last ? Number(last[0].split('-')[1]) + 1 : 0;
    this.deadLetters.push([
      `1-${sequence}`,
      ['sourceStream', stream, 'sourceId', '5-0', 'reason', 'Quality check failed', 'fields', JSON.stringify(fields)],
    ]);
  }

  get remaining(): string[] {
    return this.deadLetters.map(([id]) => id);
  }

  async xrevrange(): Promise<RedisStreamEntry[]> {
    return this.deadLetters.slice(-1);
  }

  async xrange(_key: string, start: string, end: string, _count: string, limit: number): Promise<RedisStreamEntry[]> {
    const position = (id: string): number => Number(id.split('-')[1]);
    return this.deadLetters
      .filter(([id]) => (start === '-' || position(id) >= position(start)) && position(id) <= position(end))
      .slice(0, limit);
  }

  multi() {
    const commands: Array<() => void> = [];
    const transaction = {
      xadd: (_key: string, _id: string, ...fields: string[]) => commands.push(() => {
        this.stream.push(fields);
        this.onReplay?.(fields);
      }),
      xdel: (_key: string, ...ids: string[]) => commands.push(() => {
        this.deadLetters = this.deadLetters.filter(([id]) => !ids.includes(id));
      }),
      exec: async () => commands.map((command) => [null, command()]),
    };
    return transaction;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const review = (redis: FakeRedis, options = {}) => reviewDeadLetters(redis as any, stream, options);

describe('reviewDeadLetters', () => {
  it('changes nothing unless it is asked to', async () => {
    const redis = FakeRedis.with(trade('1'), trade('2', '0'), book(101, 100), book(100, 101));

    await expect(review(redis)).resolves.toEqual({
      valid: 2,
      invalid: new Map([
        ['Redis stream payload has invalid trade values', 1],
        ['orderbook-inverted-spread', 1],
      ]),
    });
    expect(redis.remaining).toHaveLength(4);
    expect(redis.stream).toEqual([]);
  });

  it('moves valid events back into the stream and keeps the others', async () => {
    const redis = FakeRedis.with(trade('1'), trade('2', '0'), trade('3'));

    await review(redis, { replay: true });

    expect(redis.stream).toEqual([trade('1'), trade('3')]);
    expect(redis.remaining).toEqual(['1-1']);
    await review(redis, { discard: true });
    expect(redis.remaining).toEqual([]);
  });

  it('processes every page once, even if the writer rejects everything again', async () => {
    const redis = FakeRedis.with(...Array.from({ length: 450 }, (_, index) => trade(String(index + 1))));
    redis.onReplay = (fields) => redis.reject(fields);

    await expect(review(redis, { replay: true })).resolves.toMatchObject({ valid: 450 });

    expect(redis.stream.map(([, payload]) => JSON.parse(payload).tradeId)).toEqual(
      Array.from({ length: 450 }, (_, index) => String(index + 1)),
    );
    expect(redis.remaining).toHaveLength(450);
  });

  it('has nothing to do without rejected events', async () => {
    await expect(review(new FakeRedis(), { replay: true })).resolves.toEqual({ valid: 0, invalid: new Map() });
  });
});
