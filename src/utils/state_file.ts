import { existsSync, promises as fsp, readFileSync, renameSync } from 'fs';
import { logger } from '../logger';
import { renameWithRetry } from './fs_retry';

// After a crash at any point the file holds either its previous or its new content
export async function writeStateFile(filename: string, state: unknown): Promise<void> {
  const temporary = `${filename}.tmp`;
  const handle = await fsp.open(temporary, 'w');
  try {
    await handle.writeFile(JSON.stringify(state));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameWithRetry(temporary, filename);
}

// An unreadable file is set aside instead of failing every start; the caller continues without its state
export function readStateFile<T>(filename: string, isValid: (state: T) => boolean): T | undefined {
  if (!existsSync(filename)) return undefined;
  const content = readFileSync(filename, 'utf8');
  try {
    const state: T = JSON.parse(content);
    if (isValid(state)) return state;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  renameSync(filename, `${filename}.corrupt`);
  logger.error(`Unreadable state file was set aside as ${filename}.corrupt`);
  return undefined;
}
