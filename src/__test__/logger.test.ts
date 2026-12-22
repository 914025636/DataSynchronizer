import { Writable } from 'stream';
import winston from 'winston';
import { logger } from '../logger';

describe('log format', () => {
  it('separates the description of a failure from its reason and adds the stack', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write: (chunk, _encoding, done) => {
        lines.push(...String(chunk).split(/\r?\n/));
        done();
      },
    });
    const transport = new winston.transports.Stream({ stream });
    logger.add(transport);
    try {
      logger.error('Market data ', new Error('request timed out'));
      logger.warn('Queue is long', { length: 5 });
    } finally {
      logger.remove(transport);
    }
    expect(lines[0]).toMatch(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] \[ERROR\] \[IMPORTANT\] Market data: request timed out$/);
    expect(lines[1]).toBe('Error: request timed out');
    expect(lines).toContainEqual(expect.stringMatching(/\[WARN\] \[IMPORTANT\] Queue is long { length: 5 }$/));
  });
});
