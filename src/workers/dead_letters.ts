import { createMarketStreamRedis } from '../redis/market_stream_client';
import { parseMarketEvent, RedisStreamEntry } from '../redis/market_streams';
import { OrderbookDataValidator, TradeDataValidator } from '../utils/data_quality_checker';

const pageSize = 200;

type StreamRedis = Pick<ReturnType<typeof createMarketStreamRedis>, 'multi' | 'xrange' | 'xrevrange'>;

export type DeadLetterReview = {
  // Events the writer accepts by now
  valid: number;
  // Number of events by the reason why they still cannot be written
  invalid: Map<string, number>;
};

const rejectionReason = (fields: string[]): string | undefined => {
  const event = parseMarketEvent(fields);
  const results =
    event.eventType === 'trade'
      ? TradeDataValidator.validateTrade(event)
      : OrderbookDataValidator.validateOrderbook(event);
  return results.find(({ passed, severity }) => !passed && severity === 'error')?.checkName;
};

/**
 * Checks the events a writer has rejected again. With `replay`, those that are valid move back into the stream;
 * with `discard`, the others are deleted.
 */
export async function reviewDeadLetters(
  redis: StreamRedis,
  stream: string,
  { replay = false, discard = false }: { replay?: boolean; discard?: boolean } = {},
): Promise<DeadLetterReview> {
  const deadLetters = `${stream}:dead-letter`;
  const review: DeadLetterReview = { valid: 0, invalid: new Map() };
  // A writer may reject replayed events again, so only the entries present now are processed
  const [newest] = (await redis.xrevrange(deadLetters, '+', '-', 'COUNT', 1)) as RedisStreamEntry[];
  let start = '-';

  while (newest) {
    const entries = (await redis.xrange(deadLetters, start, newest[0], 'COUNT', pageSize)) as RedisStreamEntry[];
    if (entries.length === 0) break;
    const transaction = redis.multi();
    const finished: string[] = [];

    entries.forEach(([id, values]) => {
      let fields: string[] = [];
      let reason: string | undefined;
      try {
        fields = JSON.parse(values[values.indexOf('fields') + 1]);
        reason = rejectionReason(fields);
      } catch (error) {
        reason = error.message as string;
      }
      if (reason) {
        review.invalid.set(reason, (review.invalid.get(reason) || 0) + 1);
        if (discard) finished.push(id);
      } else {
        review.valid += 1;
        if (replay) {
          transaction.xadd(stream, '*', ...fields);
          finished.push(id);
        }
      }
    });

    if (finished.length > 0) {
      transaction.xdel(deadLetters, ...finished);
      const failure = (await transaction.exec()).find(([error]) => error);
      if (failure) throw failure[0];
    }
    const [time, sequence] = entries[entries.length - 1][0].split('-');
    start = `${time}-${Number(sequence) + 1}`;
  }
  return review;
}
