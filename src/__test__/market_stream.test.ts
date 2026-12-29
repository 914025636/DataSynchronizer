jest.mock('../logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
import { MarketStream } from '../exchange/ws_exchanges/market_stream';

const settle = async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); };

type Connection = { name: string; close: jest.Mock; deliver: (update: string) => void; watch: () => Promise<string> };

const createConnections = () => {
  const connections: Connection[] = [];
  const connect = jest.fn(() => {
    let resolveUpdate: (update: string) => void = () => undefined;
    const connection: Connection = {
      name: `connection ${connections.length + 1}`,
      close: jest.fn().mockResolvedValue(undefined),
      deliver: (update) => resolveUpdate(update),
      watch: () => new Promise((resolve) => { resolveUpdate = resolve; }),
    };
    connections.push(connection);
    return connection as never;
  });
  return { connections, connect };
};
const routes = [{ name: 'main', publicHosts: false, proxied: true }];
const watch = (client: unknown) => (client as Connection).watch();
const rateLimited = () => Object.assign(
  new Error('binance 429 Too Many Requests {"code":-1003,"msg":"Too many requests"}'),
  { name: 'DDoSProtection' },
);

describe('MarketStream', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  it('keeps the old connection until a refreshed one has delivered more than its book', async () => {
    const { connections, connect } = createConnections();
    const stream = new MarketStream('test refresh', connect, routes, 0, 30000);
    const first = stream.next(watch);
    connections[0].deliver('old 1');
    await expect(first).resolves.toBe('old 1');

    stream.refresh(watch);
    stream.refresh(watch);
    expect(connections).toHaveLength(2);
    const second = stream.next(watch);
    connections[0].deliver('old 2');
    await expect(second).resolves.toBe('old 2');
    expect(connections[0].close).not.toHaveBeenCalled();

    connections[1].deliver('new book');
    await settle();
    const third = stream.next(watch);
    connections[0].deliver('old 3');
    await expect(third).resolves.toBe('old 3');
    expect(connections[0].close).not.toHaveBeenCalled();

    connections[1].deliver('new 1');
    await settle();
    const fourth = stream.next(watch);
    expect(connections[0].close).toHaveBeenCalledTimes(1);
    connections[1].deliver('new 2');
    await expect(fourth).resolves.toBe('new 2');
  });

  it('keeps recording when a refresh fails and spaces the attempts out', async () => {
    const { connections, connect } = createConnections();
    const stream = new MarketStream('test failed refresh', connect, routes, 0, 30000);
    const first = stream.next(watch);
    connections[0].deliver('old 1');
    await first;

    stream.refresh(() => Promise.reject(new Error('limit reached')));
    await settle();
    expect(connections[1].close).toHaveBeenCalledTimes(1);
    expect(connections[0].close).not.toHaveBeenCalled();
    jest.advanceTimersByTime(29000);
    stream.refresh(watch);
    expect(connections).toHaveLength(2);
    jest.advanceTimersByTime(2000);
    stream.refresh(watch);
    expect(connections).toHaveLength(3);
  });

  it('lengthens the retry delay until a connection has been stable', async () => {
    const { connections, connect } = createConnections();
    const stream = new MarketStream('test retries', connect, routes, 0, 30000);
    const delays: number[] = [];
    const failAfter = async (uptime: number) => {
      const update = stream.next(watch);
      connections[connections.length - 1].deliver('update');
      await update;
      jest.advanceTimersByTime(uptime);
      const started = Date.now();
      let finished = false;
      stream.failed(new Error('connection lost')).then(() => { finished = true; });
      while (!finished) { jest.advanceTimersByTime(250); await settle(); }
      delays.push(Date.now() - started);
    };
    await failAfter(1000);
    await failAfter(1000);
    await failAfter(1000);
    await failAfter(60000);
    expect(delays[1]).toBeGreaterThanOrEqual(2000);
    expect(delays[2]).toBeGreaterThanOrEqual(4000);
    expect(delays[3]).toBeLessThan(2000);
  });

  it('reconnects with the next full minute after a rate limit, however often it happens', async () => {
    jest.setSystemTime(Date.parse('2026-12-24T07:49:23Z'));
    const { connections, connect } = createConnections();
    const stream = new MarketStream('test rate limit', connect, routes, 0, 30000);
    const reconnectedAt: string[] = [];
    const failLimited = async (headers = {}) => {
      const update = stream.next(watch);
      Object.assign(connections[connections.length - 1], { last_response_headers: headers }).deliver('update');
      await update;
      let finished = false;
      stream.failed(rateLimited()).then(() => { finished = true; });
      while (!finished) { jest.advanceTimersByTime(250); await settle(); }
      reconnectedAt.push(new Date().toISOString().slice(11, 19));
    };
    await failLimited();
    await failLimited();
    await failLimited({ 'Retry-After': '20' });
    expect(reconnectedAt).toEqual(['07:50:01', '07:51:01', '07:51:22']);
  });

  it('refreshes with the next full minute after a rate limit, however often it happens', async () => {
    jest.setSystemTime(Date.parse('2026-12-24T07:49:48Z'));
    const { connections, connect } = createConnections();
    const stream = new MarketStream('test limited refresh', connect, routes, 0, 30000);
    const first = stream.next(watch);
    connections[0].deliver('old 1');
    await first;

    const refreshedAt: string[] = [];
    for (let second = 0; second < 150; second += 1) {
      stream.refresh(() => {
        refreshedAt.push(new Date().toISOString().slice(11, 19));
        return Promise.reject(rateLimited());
      });
      await settle();
      jest.advanceTimersByTime(1000);
    }
    expect(refreshedAt).toEqual(['07:49:48', '07:50:01', '07:51:01', '07:52:01']);
    expect(connections[0].close).not.toHaveBeenCalled();
  });
});
