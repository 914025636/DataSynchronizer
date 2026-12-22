import fetch from 'node-fetch';

const DEFAULT_PORT_BY_PROTOCOL: Record<string, number> = {
  http: 9000,
  https: 9000,
  tcp: 9009,
  tcps: 9009,
};

export const QUESTDB_PROTOCOL = (process.env.QUESTDB_PROTOCOL || 'http').toLowerCase();
export const QUESTDB_HOST = process.env.QUESTDB_HOST || 'localhost';
export const QUESTDB_PORT =
  process.env.QUESTDB_PORT === undefined
    ? DEFAULT_PORT_BY_PROTOCOL[QUESTDB_PROTOCOL] || DEFAULT_PORT_BY_PROTOCOL.tcp
    : parseInt(process.env.QUESTDB_PORT, 10);

export async function queryQuestDB(query: string): Promise<unknown[][]> {
  if (!['http', 'https'].includes(QUESTDB_PROTOCOL)) {
    throw new Error('Reliable QuestDB ingestion requires QUESTDB_PROTOCOL=http and QUESTDB_PORT=9000');
  }
  const response = await fetch(
    `${QUESTDB_PROTOCOL}://${QUESTDB_HOST}:${QUESTDB_PORT}/exec?query=${encodeURIComponent(query)}`,
    {
      timeout: 10000,
    },
  );
  const result = await response.json();
  if (!response.ok || result.error) throw new Error(result.error || `QuestDB HTTP ${response.status}`);
  return result.dataset || [];
}
