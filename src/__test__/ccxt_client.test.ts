import { rateLimitDelayMs, usedRequestLimit } from '../exchange/ccxt_client';

const refused = (message: string) =>
  Object.assign(new Error(`binance 429 Too Many Requests {"code":-1003,"msg":"${message}"}`), {
    name: 'DDoSProtection',
  });
const limitReached = refused('Too many requests; current limit of IP(1.2.3.4) is 2400 requests per minute.');

describe('request limits', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('2026-12-24T07:49:23.400Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('ends with the minute on Binance', () => {
    expect(rateLimitDelayMs(limitReached)).toBe(37600);
  });

  it('follows the clock of the exchange', () => {
    expect(rateLimitDelayMs(limitReached, { Date: 'Thu, 24 Dec 2026 07:49:50 GMT' })).toBe(11000);
  });

  it('ends when the exchange says so', () => {
    expect(rateLimitDelayMs(limitReached, { 'Retry-After': '12' })).toBe(13000);
  });

  it('waits for the end of a ban, but no longer than ten minutes, because the address may change', () => {
    const bannedFor = (ms: number) => refused(`Way too many requests; IP(1.2.3.4) banned until ${Date.now() + ms}.`);
    expect(rateLimitDelayMs(bannedFor(120000))).toBe(121000);
    expect(rateLimitDelayMs(bannedFor(24 * 3600 * 1000))).toBe(601000);
    expect(rateLimitDelayMs(limitReached, { 'Retry-After': '259200' })).toBe(601000);
  });

  it('lasts at least a minute on exchanges that do not tell its end', () => {
    const delay = rateLimitDelayMs(new Error('okx {"code":"50011","msg":"Too Many Requests"}'));
    expect(delay).toBeGreaterThanOrEqual(60000);
    expect(delay).toBeLessThanOrEqual(75000);
  });

  it('knows how much of it is used', () => {
    expect(usedRequestLimit(true, { 'X-Mbx-Used-Weight-1m': '1200' })).toBe(0.5);
    expect(usedRequestLimit(false, { 'X-Mbx-Used-Weight-1m': '1200' })).toBe(0.2);
    expect(usedRequestLimit(true)).toBe(0);
  });
});
