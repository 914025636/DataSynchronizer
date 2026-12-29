import * as ccxt from 'ccxt';
import { logger } from '../logger';
import { sleep } from '../utils/sleep';

// First and last update ID of a change; for contracts also the last ID of the change before it
type BookChange = { U: number; u: number; pu?: number };

// Binance sends the changes of a book every 100 ms, but only if there are any
const firstChangeTimeout = 1000;
// A new connection would need an even newer book, so this one is given time, but less than its idle timeout
const downloadTimeout = 15 * 1000;
const checkInterval = 50;

const downloads = new WeakMap<object, ccxt.OrderBook>();

// The levels of a book as they were downloaded, without the changes that CCXT has merged into it since
export const downloadOf = (book: ccxt.OrderBook): ccxt.OrderBook => downloads.get(book) || book;

// Changes leave no gap between each other, so only the first one that reaches beyond the book has to connect to it
const connects = (updateId: number, changes: BookChange[]): boolean => {
  const next = changes.find(({ u }) => u >= updateId);
  if (!next) return true;
  return next.pu === undefined ? next.U <= updateId + 1 : next.U <= updateId || next.pu === updateId;
};

/**
 * Binance can return a book that is older than the first change of its stream, by seconds while the price moves fast.
 * CCXT delivers such a book anyway and then fails at the next change, so this downloads it again until both connect.
 */
export const connectDownloads = (client: ccxt.Exchange): void => {
  const download = client.fetchRestOrderBookSafe.bind(client);

  const downloadConnected = async (symbol: string, limit?: number, params?: object): Promise<ccxt.OrderBook> => {
    const book = client.orderbooks[symbol];
    // CCXT collects the changes here until it has the book
    const changes: BookChange[] = book.cache;
    const startedAt = Date.now();
    while (changes.length === 0 && Date.now() - startedAt < firstChangeTimeout) await sleep(checkInterval);

    for (let count = 1; ; count += 1) {
      const downloaded = await download(symbol, limit, params);
      if (connects(Number(downloaded.nonce), changes)) {
        if (count > 1) logger.info(`${symbol} orderbook connected to its stream after ${count} downloads`);
        downloads.set(book, downloaded);
        return downloaded;
      }
      if (Date.now() - startedAt >= downloadTimeout) {
        throw new Error(`${symbol} orderbook is still older than its stream after ${count} downloads`);
      }
      // CCXT itself delays the next request by the weight of the last one: 1 second for contracts, 2.5 for spot
      await sleep(checkInterval);
    }
  };

  Object.assign(client, { fetchRestOrderBookSafe: downloadConnected });
};
