import { existsSync, promises as fsp, readdirSync, readFileSync } from 'fs';
import fetch from 'node-fetch';
import { join, parse, resolve } from 'path';
import { logger } from '../logger';
import { QueuedGap, tradeGapDirectory } from '../exchange/trade_gaps';
import { queryQuestDB } from '../questdb/query';
import { questdbMarketTables } from '../questdb/table_names';
import { MARKET_STREAMS } from '../redis/market_streams';
import { WatchPair } from '../warden/watch_pair';

const minute = 60 * 1000;
const hour = 60 * minute;
// The collector reconnects on its own within this time
const maxProblemAge = Number(process.env.ALERT_DATA_AGE_SECONDS || 180) * 1000;
const remindInterval = Number(process.env.ALERT_REPEAT_MINUTES || 60) * minute;
const minFreeDisk = Number(process.env.ALERT_MIN_FREE_DISK_GB || 20);
const maxClockOffset = Number(process.env.ALERT_MAX_CLOCK_OFFSET_MS || 2000);
const dayInterval = 24 * hour;
// Filling the gap of a day-long outage takes hours
const maxGapAge = 6 * hour;
const redisTimeout = 10 * 1000;

type Finding = {
  subject: string;
  // Missing while the subject is healthy
  problem?: string;
  since?: number;
  remindAfter?: number;
};

type Feed = { subject: string; table: string };

type RedisClient = { xlen: (key: string) => Promise<number> };

// The message of a failed request contains the whole address
const describeError = (error: { code?: string; type?: string; message: string }): string =>
  error.code || error.type || error.message;

const localTime = (time: number): string => new Date(time).toLocaleString('zh-CN', { hour12: false });

const withTimeout = async <T>(operation: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${ms / 1000} 秒内没有响应`)), ms);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Checks whether market data keeps arriving in QuestDB and reports every problem that does not resolve by itself.
 */
export class RecordingMonitor {
  private readonly startedAt = Date.now();

  private readonly feeds: Feed[] = [];

  private readonly problems = new Map<string, { since: number; notifiedAt?: number }>();

  constructor(
    watchPairs: WatchPair[],
    private readonly redis: RedisClient,
    private readonly notify: (title: string, text: string) => Promise<void>,
  ) {
    watchPairs.forEach(({ exchange, symbol }) => {
      const { tradesTable, orderbookDeltaTable } = questdbMarketTables(exchange, symbol);
      this.feeds.push(
        { subject: `${exchange} ${symbol} 成交`, table: tradesTable },
        { subject: `${exchange} ${symbol} 盘口`, table: orderbookDeltaTable },
      );
    });
  }

  async check(): Promise<void> {
    const checks = [
      this.checkQuestDB(),
      this.checkRedis(),
      this.checkTradeGaps(),
      this.checkDisks(),
      this.checkClock(),
    ];
    const findings = await Promise.all(
      checks.map((check) =>
        check.catch((error): Finding[] => {
          logger.error('Recording check failed', error);
          return [];
        }),
      ),
    );
    await this.report(([] as Finding[]).concat(...findings));
  }

  private async checkQuestDB(): Promise<Finding[]> {
    let suspended: unknown[][];
    try {
      suspended = await queryQuestDB('SELECT name FROM wal_tables() WHERE suspended');
    } catch (error) {
      // How old the data is stays unknown, so the feeds keep their state
      return [{ subject: 'QuestDB', problem: `无法查询（${describeError(error)}）` }];
    }
    const tables = suspended.map(([name]) => name).join('、');
    return [
      { subject: 'QuestDB' },
      { subject: 'QuestDB 写入', problem: tables ? `已暂停，表：${tables}` : undefined },
      ...(await Promise.all(this.feeds.map((feed) => this.checkFeed(feed)))),
    ];
  }

  private async checkFeed({ subject, table }: Feed): Promise<Finding> {
    let latest = 0;
    try {
      const [row] = await queryQuestDB(`SELECT ts FROM "${table}" LIMIT -1`);
      if (row) latest = Date.parse(String(row[0]));
    } catch (error) {
      // The table is created together with its first row
      if (!/does not exist/i.test(error.message)) return { subject, problem: `无法查询（${describeError(error)}）` };
    }
    // A computer that was off for hours gets the time to catch up
    const since = Math.max(latest, this.startedAt);
    const interrupted = Date.now() - since >= maxProblemAge;
    return {
      subject,
      since,
      problem: interrupted ? `没有新数据，最新一条：${latest ? localTime(latest) : '无'}` : undefined,
    };
  }

  private async checkRedis(): Promise<Finding[]> {
    const streams = [
      { subject: '成交死信', key: MARKET_STREAMS.trades },
      { subject: '盘口死信', key: MARKET_STREAMS.orderbook },
    ];
    try {
      const counts = await withTimeout(
        Promise.all(streams.map(({ key }) => this.redis.xlen(`${key}:dead-letter`))),
        redisTimeout,
      );
      return [
        { subject: 'Redis' },
        ...streams.map(({ subject }, index) => ({
          subject,
          problem:
            counts[index] > 0
              ? `${counts[index]} 条数据被拒收，没有写入 QuestDB，运行 node build/replay_dead_letters.js 查看`
              : undefined,
          remindAfter: dayInterval,
        })),
      ];
    } catch (error) {
      return [{ subject: 'Redis', problem: `无法连接（${error.message}）` }];
    }
  }

  private async checkTradeGaps(): Promise<Finding[]> {
    const directory = tradeGapDirectory();
    const files = existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith('_pending.json')) : [];
    const findings = files.map((name): Finding[] => {
      const gaps: QueuedGap[] = JSON.parse(readFileSync(join(directory, name), 'utf8'));
      const subject = `${name.replace('_pending.json', '')} 成交缺口`;
      const old = gaps.filter(({ expired, recordedAt }) => !expired && Date.now() - recordedAt >= maxGapAge);
      const reason = old.find((gap) => gap.reason)?.reason;
      const lost = gaps.filter(({ expired }) => expired).length;
      return [
        {
          subject,
          problem:
            old.length > 0
              ? `${old.length} 段超过 ${maxGapAge / hour} 小时还没补上${reason ? `（${reason.slice(0, 100)}）` : ''}`
              : undefined,
          remindAfter: dayInterval,
        },
        // Nothing can be done about these, so only a change of their number is reported
        {
          subject: `${subject} ${lost} 段`,
          problem: lost > 0 ? '交易所不再提供这么旧的成交，无法自动补上' : undefined,
          remindAfter: Infinity,
        },
      ];
    });
    return ([] as Finding[]).concat(...findings);
  }

  private async checkDisks(): Promise<Finding[]> {
    const directories = ['.', process.env.DATASYNCHRONIZER_HOME, process.env.QUESTDB_DATA_DIR];
    const roots = new Set(
      directories.filter(Boolean).map((directory) => parse(resolve(directory as string)).root.toUpperCase()),
    );
    return Promise.all(
      Array.from(roots, async (root) => {
        // The installed type definitions predate statfs
        const { bavail, bsize } = await ((fsp as unknown) as {
          statfs: (path: string) => Promise<{ bavail: number; bsize: number }>;
        }).statfs(root);
        const free = (bavail * bsize) / 1024 ** 3;
        return {
          subject: `磁盘 ${root}`,
          problem: free < minFreeDisk ? `只剩 ${free.toFixed(1)} GB` : undefined,
          remindAfter: dayInterval,
        };
      }),
    );
  }

  private async checkClock(): Promise<Finding[]> {
    let offset: number;
    try {
      const sentAt = Date.now();
      const response = await fetch('https://data-api.binance.vision/api/v3/time', { timeout: 5000 });
      const { serverTime } = await response.json();
      offset = (sentAt + Date.now()) / 2 - serverTime;
    } catch (error) {
      return []; // An interrupted network shows up as missing data
    }
    if (!Number.isFinite(offset)) return [];
    const direction = offset > 0 ? '快' : '慢';
    return [
      {
        subject: '电脑时钟',
        problem:
          Math.abs(offset) > maxClockOffset
            ? `比交易所${direction} ${(Math.abs(offset) / 1000).toFixed(1)} 秒，请开启自动对时`
            : undefined,
        remindAfter: dayInterval,
      },
    ];
  }

  private async report(findings: Finding[]): Promise<void> {
    const now = Date.now();
    const alerts: string[] = [];
    const recoveries: string[] = [];
    const delivered: Array<() => void> = [];

    findings.forEach(({ subject, problem, since = now, remindAfter = remindInterval }) => {
      const known = this.problems.get(subject);
      if (!problem) {
        if (known?.notifiedAt) {
          recoveries.push(`${subject}（异常约 ${Math.max(1, Math.round((now - known.since) / minute))} 分钟）`);
          delivered.push(() => this.problems.delete(subject));
        } else {
          this.problems.delete(subject);
        }
        return;
      }
      const state = known || { since };
      this.problems.set(subject, state);
      if (now - state.since < maxProblemAge) return;
      if (state.notifiedAt && now - state.notifiedAt < remindAfter) return;
      alerts.push(`${subject}：${problem}`);
      delivered.push(() => {
        state.notifiedAt = now;
      });
    });

    if (alerts.length > 0) logger.error(`Recording problem: ${alerts.join('; ')}`);
    if (recoveries.length > 0) logger.info(`Recording recovered: ${recoveries.join('; ')}`);
    if (delivered.length === 0) return;

    const sections = [
      ...(alerts.length > 0 ? ['异常：', ...alerts] : []),
      ...(recoveries.length > 0 ? ['已恢复：', ...recoveries] : []),
    ];
    try {
      await this.notify(alerts.length > 0 ? '行情采集异常' : '行情采集恢复', sections.join('\n'));
      delivered.forEach((confirm) => confirm());
    } catch (error) {
      logger.error('Alert was not delivered; the next check sends it again', error);
    }
  }
}
