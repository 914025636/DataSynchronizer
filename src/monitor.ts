import 'dotenv/config';
import { RecordingMonitor } from './alerts/recording_monitor';
import { alertWebhookUrl, sendAlert } from './alerts/webhook';
import { exitOnUnexpectedError, logger } from './logger';
import { createMarketStreamRedis } from './redis/market_stream_client';
import { sleep } from './utils/sleep';
import { parseWatchPair } from './warden/watch_pair';

const checkInterval = 60 * 1000;

exitOnUnexpectedError();

const main = async (): Promise<void> => {
  if (process.argv.includes('--test')) {
    await sendAlert('行情采集测试', '收到这条消息，说明告警可以送达。');
    logger.info('Test alert delivered');
    return;
  }
  // Used by start-all.ps1, because no monitor is running while the start fails
  if (process.argv.includes('--start-failed')) {
    await sendAlert('行情采集没有启动', `程序会一直重试，启动成功后再通知。原因：${process.env.START_FAILURE}`);
    return;
  }
  if (process.argv.includes('--started')) {
    await sendAlert('行情采集恢复', '采集程序已经启动。');
    return;
  }

  const watchPairs = (process.env.watchPairs || '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map(parseWatchPair);
  const configured = alertWebhookUrl().length > 0;
  if (!configured) logger.warn('ALERT_WEBHOOK_URL is not set, so problems are only logged');

  const monitor = new RecordingMonitor(
    watchPairs,
    createMarketStreamRedis('Redis monitor'),
    configured ? sendAlert : async () => undefined,
  );
  logger.info(`Recording monitor started for ${watchPairs.length} watch pair(s)`);
  for (;;) {
    await sleep(checkInterval);
    await monitor.check();
  }
};

main().catch((error) => {
  logger.error('Recording monitor failed', error);
  process.exit(1);
});
