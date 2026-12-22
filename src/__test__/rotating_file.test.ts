import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRotatingFile } from '../logger/rotating_file';

// Newer than the installed type definitions
const { rmSync } = jest.requireActual('fs');

describe('createRotatingFile', () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'rotating-file-')); });
  afterEach(() => rmSync(directory, { recursive: true }));

  it('limits size and number of the files and keeps the latest lines in order, also across restarts', () => {
    const filename = join(directory, 'logs', 'producer.log');
    const lines = Array.from({ length: 1000 }, (_, index) => `line ${String(index).padStart(4, '0')}\n`);
    // Every file holds 100 lines of 10 bytes
    lines.slice(0, 550).reduce((file, line) => { file.write(line); return file; }, createRotatingFile(filename, 1000, 3));
    lines.slice(550).reduce((file, line) => { file.write(line); return file; }, createRotatingFile(filename, 1000, 3));

    const files = ['producer.2.log', 'producer.1.log', 'producer.log'];
    expect(readdirSync(join(directory, 'logs')).sort()).toEqual([...files].sort());
    files.forEach((name) => expect(statSync(join(directory, 'logs', name)).size).toBeLessThanOrEqual(1000));
    expect(files.map((name) => readFileSync(join(directory, 'logs', name), 'utf8')).join('')).toBe(lines.slice(700).join(''));
  });

  it('continues in the current file when a rotation or a write fails', () => {
    const filename = join(directory, 'producer.log');
    const file = createRotatingFile(filename, 20, 2);
    file.on('error', () => { throw new Error('must not be emitted'); });
    file.write('first line of the log\n');
    mkdirSync(join(directory, 'producer.1.log', 'blocked'), { recursive: true });
    file.write('second\n');
    expect(readFileSync(filename, 'utf8')).toBe('first line of the log\nsecond\n');

    rmSync(filename);
    mkdirSync(filename);
    file.write('lost\n');
    rmSync(filename, { recursive: true });
    file.write('third\n');
    expect(readFileSync(filename, 'utf8')).toBe('third\n');
  });
});
