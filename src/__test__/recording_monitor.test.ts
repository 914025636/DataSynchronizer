const mockQuery = jest.fn();
const mockFetch = jest.fn();
const mockStatfs = jest.fn();
jest.mock('../questdb/query', () => ({ queryQuestDB: mockQuery }));
jest.mock('node-fetch', () => mockFetch);
jest.mock('fs', () => {
  const fs = jest.requireActual('fs');
  return { ...fs, promises: { ...fs.promises, statfs: mockStatfs } };
});
jest.mock('../logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RecordingMonitor } from '../alerts/recording_monitor';
import { logger } from '../logger';

// Newer than the installed type definitions
const { rmSync } = jest.requireActual('fs');
const minute = 60 * 1000;
const hour = 60 * minute;

describe('RecordingMonitor', () => {
  const start = 1700000000000;
  const redis = { xlen: jest.fn() };
  const notify = jest.fn();
  let directory: string;
  let now: number;
  let latest: Record<string, number>;
  let suspended: string[];
  let clockOffset: number;
  let monitor: RecordingMonitor;

  const checkAt = async (time: number): Promise<string[]> => {
    now = start + time;
    notify.mockClear();
    await monitor.check();
    return notify.mock.calls.map(([title, text]) => `${title}\n${text}`);
  };
  const receiveData = () => Object.keys(latest).forEach((table) => { latest[table] = now; });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'recording-monitor-'));
    process.env.MARKET_OUTBOX_DIRECTORY = directory;
    now = start;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    latest = { binance_btc_usdt_spot_trades: start, binance_btc_usdt_spot_orderbook_delta: start };
    suspended = [];
    clockOffset = 0;
    mockQuery.mockImplementation(async (query: string) => {
      if (query.includes('wal_tables')) return suspended.map((name) => [name]);
      const [, table] = query.match(/FROM "(.+)"/) || [];
      if (!latest[table]) throw new Error(`table does not exist [table=${table}]`);
      return [[new Date(latest[table]).toISOString().replace('Z', '000Z')]];
    });
    mockFetch.mockImplementation(async () => ({ json: async () => ({ serverTime: now - clockOffset }) }));
    mockStatfs.mockResolvedValue({ bavail: 100 * 1024 ** 2, bsize: 1024 });
    redis.xlen.mockResolvedValue(0);
    notify.mockResolvedValue(undefined);
    monitor = new RecordingMonitor([{ exchange: 'binance', symbol: 'BTC/USDT' }], redis, notify);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.MARKET_OUTBOX_DIRECTORY;
    rmSync(directory, { recursive: true });
  });

  it('stays quiet while data arrives', async () => {
    for (let time = minute; time <= 10 * minute; time += minute) {
      now = start + time;
      receiveData();
      await expect(checkAt(time)).resolves.toEqual([]);
    }
  });

  it('reports only the interrupted feed, reminds hourly and announces the recovery', async () => {
    const tradesStopped = async (time: number) => {
      latest.binance_btc_usdt_spot_orderbook_delta = start + time;
      return checkAt(time);
    };
    await expect(tradesStopped(2 * minute)).resolves.toEqual([]);
    const [alert, ...others] = await tradesStopped(3 * minute);
    expect(others).toEqual([]);
    expect(alert).toMatch(/^行情采集异常\n异常：\nbinance BTC\/USDT 成交：没有新数据，最新一条：[^\n]+$/);

    await expect(tradesStopped(4 * minute)).resolves.toEqual([]);
    await expect(tradesStopped(62 * minute)).resolves.toEqual([]);
    await expect(tradesStopped(63 * minute)).resolves.toEqual([alert]);

    latest.binance_btc_usdt_spot_trades = start + 70 * minute;
    await expect(tradesStopped(70 * minute)).resolves.toEqual([
      '行情采集恢复\n已恢复：\nbinance BTC/USDT 成交（异常约 70 分钟）',
    ]);
    await expect(tradesStopped(71 * minute)).resolves.toEqual([]);
  });

  it('gives a computer that was off time to resume', async () => {
    latest = { binance_btc_usdt_spot_trades: start - 9 * hour };
    await expect(checkAt(2 * minute)).resolves.toEqual([]);
    const [alert] = await checkAt(3 * minute);
    expect(alert).toContain('成交：没有新数据');
    // Its table has never been created
    expect(alert).toContain('盘口：没有新数据，最新一条：无');
  });

  it('reports a database that cannot be queried instead of guessing about the feeds', async () => {
    await checkAt(minute);
    mockQuery.mockRejectedValue(Object.assign(new Error('request to http://127.0.0.1:9000 failed'), { code: 'ECONNREFUSED' }));
    await expect(checkAt(2 * minute)).resolves.toEqual([]);
    await expect(checkAt(5 * minute)).resolves.toEqual(['行情采集异常\n异常：\nQuestDB：无法查询（ECONNREFUSED）']);
  });

  it('names the cause when QuestDB stops applying writes', async () => {
    suspended = ['binance_btc_usdt_spot_trades'];
    await checkAt(minute);
    receiveData();
    now += 3 * minute;
    receiveData();
    await expect(checkAt(4 * minute)).resolves.toEqual([
      '行情采集异常\n异常：\nQuestDB 写入：已暂停，表：binance_btc_usdt_spot_trades',
    ]);
  });

  it('sends an undelivered alert again with the next check', async () => {
    latest.binance_btc_usdt_spot_orderbook_delta = start + 24 * hour;
    notify.mockRejectedValue(new Error('rejected'));
    await expect(checkAt(3 * minute)).resolves.toHaveLength(1);
    await expect(checkAt(4 * minute)).resolves.toHaveLength(1);
    notify.mockResolvedValue(undefined);
    await expect(checkAt(5 * minute)).resolves.toHaveLength(1);
    await expect(checkAt(6 * minute)).resolves.toHaveLength(0);

    latest.binance_btc_usdt_spot_trades = start + 24 * hour;
    notify.mockRejectedValue(new Error('rejected'));
    await expect(checkAt(7 * minute)).resolves.toHaveLength(1);
    notify.mockResolvedValue(undefined);
    await expect(checkAt(8 * minute)).resolves.toEqual([expect.stringContaining('行情采集恢复')]);
  });

  it('reports rejected events, unfilled gaps, a full disk and a wrong clock once a day', async () => {
    redis.xlen.mockImplementation(async (key: string) => (key === 'market:trades:v1:dead-letter' ? 1795 : 0));
    mkdirSync(join(directory, 'gaps'));
    writeFileSync(join(directory, 'gaps', 'binance_pending.json'), JSON.stringify([
      { symbol: 'BTC/USDT', fromId: 1, toId: 2, recordedAt: start - 7 * hour, reason: 'historicalTrades requires apiKey' },
      { symbol: 'BTC/USDT', fromId: 5, toId: 6, recordedAt: start },
    ]));
    mockStatfs.mockResolvedValue({ bavail: 5 * 1024 ** 2, bsize: 1024 });
    clockOffset = 3500;
    const alerts: string[] = [];
    for (let time = minute; time < 25 * hour; time += minute) {
      now = start + time;
      receiveData();
      alerts.push(...(await checkAt(time)));
    }
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatch(new RegExp([
      '^行情采集异常', '异常：', '成交死信：1795 条数据被拒收，没有写入 QuestDB，运行 node build/replay_dead_letters.js 查看',
      'binance 成交缺口：1 段超过 6 小时还没补上（historicalTrades requires apiKey）',
      '磁盘 .+：只剩 5.0 GB', '电脑时钟：比交易所快 3.5 秒，请开启自动对时$',
    ].join('\n')));
  });

  it('reports gaps that the exchange no longer serves once, and again when there are more', async () => {
    const gaps = [1, 2].map((id) => ({
      symbol: 'BTC/USDT:USDT', fromId: id, toId: id, recordedAt: start - 31 * 24 * hour, reason: 'not served', expired: true,
    }));
    mkdirSync(join(directory, 'gaps'));
    const alerts: string[] = [];
    for (let time = hour; time < 60 * hour; time += hour) {
      now = start + time;
      receiveData();
      const lost = gaps.slice(0, time < 30 * hour ? 1 : 2);
      writeFileSync(join(directory, 'gaps', 'binance_pending.json'), JSON.stringify(lost));
      alerts.push(...(await checkAt(time)));
    }
    expect(alerts).toEqual([1, 2].map((count) => (
      `行情采集异常\n异常：\nbinance 成交缺口 ${count} 段：交易所不再提供这么旧的成交，无法自动补上`
    )));
  });

  it('keeps checking the rest when one check fails', async () => {
    mockStatfs.mockRejectedValue(new Error('statfs failed'));
    mockFetch.mockRejectedValue(new Error('offline'));
    redis.xlen.mockRejectedValue(new Error('Connection is closed.'));
    await checkAt(minute);
    const [alert] = await checkAt(4 * minute);
    expect(alert).toContain('Redis：无法连接（Connection is closed.）');
    expect(alert).toContain('成交：没有新数据');
    expect(logger.error).toHaveBeenCalledWith('Recording check failed', expect.any(Error));
  });
});
