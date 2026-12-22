import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'fs';
import { dirname } from 'path';
import { Writable } from 'stream';

/**
 * Keeps up to `maxFiles` log files of at most `maxBytes`: name.log is current, name.1.log the most recent old one.
 * The rotation of the installed winston version duplicates lines. Writing synchronously also keeps the reason of a
 * process exit, which an asynchronous transport loses.
 */
export const createRotatingFile = (filename: string, maxBytes: number, maxFiles: number): Writable => {
  const numbered = (index: number): string => (index === 0 ? filename : filename.replace(/\.log$/, `.${index}.log`));
  mkdirSync(dirname(filename), { recursive: true });

  const rotate = (): void => {
    for (let index = maxFiles - 1; index > 0; index -= 1) {
      if (existsSync(numbered(index - 1))) renameSync(numbered(index - 1), numbered(index));
    }
  };

  return new Writable({
    write(chunk: Buffer, _encoding, callback): void {
      try {
        if (existsSync(filename) && statSync(filename).size + chunk.length > maxBytes) rotate();
      } catch (error) {
        // Another program holds a file open; the next line tries again
      }
      try {
        appendFileSync(filename, chunk);
      } catch (error) {
        // A full disk must not stop the collector
      }
      callback();
    },
  });
};
