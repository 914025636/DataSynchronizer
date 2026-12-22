import { pick } from 'lodash';
import { basename } from 'path';
import { inspect } from 'util';
import winston from 'winston';
import { createRotatingFile } from './rotating_file';

const logsDir = './logs/';
const maxFileBytes = 10 * 1024 * 1024;
const maxFiles = 5;

const loggerLevel = process.env.logLevel || 'info';
const splat = Symbol.for('splat');

// winston 3.2 appends the message of an error without anything in between
const separateErrorMessage = (message: unknown, error?: { message?: string }): unknown =>
  error?.message && typeof message === 'string' && message.endsWith(error.message)
    ? `${message.slice(0, -error.message.length).trim()}: ${error.message}`
    : message;

const format = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ level, message, timestamp, stack, ...details }) => {
    const upper = level.toUpperCase();
    const importantTag = level === 'error' || level === 'warn' ? '[IMPORTANT]' : '';
    const text = separateErrorMessage(message, details[splat as never]?.[0]);
    const base = `[${timestamp}] [${upper}] ${importantTag} ${text}`.trim();

    if (stack) return `${base}\n${stack}`;
    // Leaves out the symbols that winston adds for itself
    const keys = Object.keys(details);
    return keys.length > 0 ? `${base} ${inspect(pick(details, keys), { breakLength: Infinity })}` : base;
  }),
);

// Every process writes its own file
const processName = (): string => {
  const script = basename(process.argv[1] || 'node', '.js');
  if (script === 'index') return 'producer';
  if (script === 'stream_worker') return `worker-${process.env.MARKET_STREAM_WORKER_MODE || 'all'}`;
  return script;
};

export const logger = winston.createLogger({
  level: loggerLevel,
  format,
  transports: [
    new winston.transports.Console({
      level: loggerLevel,
      stderrLevels: ['warn', 'error'],
    }),
    ...(process.env.NODE_ENV === 'test'
      ? []
      : [
          new winston.transports.Stream({
            stream: createRotatingFile(`${logsDir}${processName()}.log`, maxFileBytes, maxFiles),
          }),
        ]),
  ],
});

// Without this, the reason of a crash is only printed to a console window that nobody may see
export const exitOnUnexpectedError = (): void => {
  process.on('uncaughtException', (error) => {
    logger.error('Process stopped by an unexpected error', error);
    process.exit(1);
  });
};
