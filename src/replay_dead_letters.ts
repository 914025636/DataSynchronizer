import 'dotenv/config';
import { exitOnUnexpectedError, logger } from './logger';
import { createMarketStreamRedis } from './redis/market_stream_client';
import { MARKET_STREAMS } from './redis/market_streams';
import { reviewDeadLetters } from './workers/dead_letters';

exitOnUnexpectedError();

const main = async (): Promise<void> => {
  const replay = process.argv.includes('--apply');
  const discard = process.argv.includes('--discard-invalid');
  const redis = createMarketStreamRedis('Redis dead letters');

  for (const stream of Object.values(MARKET_STREAMS)) {
    const { valid, invalid } = await reviewDeadLetters(redis, stream, { replay, discard });
    logger.info(`${stream}: ${valid} rejected event(s) are valid${replay ? ' and were sent to the writer again' : ''}`);
    invalid.forEach((count, reason) =>
      logger.info(`${stream}: ${count} event(s) stay invalid${discard ? ' and were deleted' : ''}: ${reason}`),
    );
  }
  if (!replay) logger.info('Run again with --apply to write the valid events');
  await redis.quit();
};

main().catch((error) => {
  logger.error('Dead letters could not be processed', error);
  process.exit(1);
});
