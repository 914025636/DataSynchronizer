jest.mock('../logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
import { createCcxtClient } from '../exchange/ccxt_client';
import { downloadOf } from '../exchange/orderbook_download';

type Ids = { U: number; u: number; pu?: number };
type Change = Ids & { a: string[][]; b: string[][] };

const levels = (count: number, best: number, step: number) =>
  Array.from({ length: count }, (_, index) => [best + index * step, 1]);
const downloaded = (nonce: number) => ({ asks: levels(10, 101, 1), bids: levels(10, 100, -1), nonce });
const bestBid = (size: number) => ({ a: [], b: [['100', String(size)]] });

// The real CCXT client on a socket that delivers only what the test sends
const openMarket = async (symbol: string) => {
  const contract = symbol.includes(':');
  const client: any = createCcxtClient('binance', contract, { name: 'test', publicHosts: false, proxied: false }, {
    [symbol]: {
      id: 'BTCUSDT', lowercaseId: 'btcusdt', symbol, base: 'BTC', quote: 'USDT', type: contract ? 'swap' : 'spot',
      spot: !contract, swap: contract, contract, ...(contract ? { settle: 'USDT', linear: true, inverse: false } : {}),
    },
  });
  const download = jest.fn();
  client.fetchOrderBook = download;
  let socket: any;
  const connect = client.client.bind(client);
  client.client = (url: string) => {
    socket = connect(url);
    socket.connect = () => Promise.resolve();
    socket.send = async ({ id }: { id: number }) => client.handleMessage(socket, { id, result: null });
    return socket;
  };
  return {
    download,
    next: async () => client.watchOrderBook(symbol, 10),
    send: (...changes: Change[]) =>
      changes.forEach((change) => client.handleMessage(socket, { e: 'depthUpdate', E: 1, s: 'BTCUSDT', ...change })),
  };
};

const streams: [string, Ids[]][] = [
  ['BTC/USDT', [{ U: 1101, u: 1110 }, { U: 1111, u: 1120 }, { U: 1121, u: 1130 }]],
  // The IDs of contracts skip numbers
  ['BTC/USDT:USDT', [{ U: 1103, u: 1110, pu: 1100 }, { U: 1114, u: 1120, pu: 1110 }, { U: 1125, u: 1130, pu: 1120 }]],
];

describe.each(streams)('download of the %s order book', (symbol, ids) => {
  const [first, second, third] = ids.map((change, index): Change => ({ ...change, ...bestBid(index + 2) }));

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is repeated until the changes of the stream connect to the book', async () => {
    const { download, next, send } = await openMarket(symbol);
    download
      .mockResolvedValueOnce(downloaded(1000))
      .mockResolvedValueOnce(downloaded(1099))
      .mockResolvedValueOnce(downloaded(1105));
    const update = next();
    await jest.advanceTimersByTimeAsync(0);
    send(first, second);
    await jest.advanceTimersByTimeAsync(200);
    await expect(update).resolves.toMatchObject({ nonce: 1120 });
    expect(download).toHaveBeenCalledTimes(3);

    const following = next();
    send(third);
    const book = await following;
    expect(book.nonce).toBe(1130);
    expect(book.bids[0]).toEqual([100, 4]);
  });

  it('needs no change that the book already contains', async () => {
    const { download, next, send } = await openMarket(symbol);
    download.mockResolvedValue(downloaded(1120));
    const update = next();
    await jest.advanceTimersByTimeAsync(0);
    send(first, second);
    await jest.advanceTimersByTimeAsync(50);
    await expect(update).resolves.toMatchObject({ nonce: 1120 });

    const following = next();
    send(third);
    await expect(following).resolves.toMatchObject({ nonce: 1130 });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('may end right before the first change', async () => {
    const { download, next, send } = await openMarket(symbol);
    download.mockResolvedValue(downloaded(1100));
    const update = next();
    await jest.advanceTimersByTimeAsync(0);
    send(first);
    await jest.advanceTimersByTimeAsync(50);
    await expect(update).resolves.toMatchObject({ nonce: 1110 });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('starts once the stream delivers, or after a second without changes', async () => {
    const busy = await openMarket(symbol);
    const quiet = await openMarket(symbol);
    busy.download.mockResolvedValue(downloaded(1105));
    quiet.download.mockResolvedValue(downloaded(1100));
    const updates = [busy.next(), quiet.next()];
    await jest.advanceTimersByTimeAsync(500);
    expect(busy.download).not.toHaveBeenCalled();
    busy.send(first);
    await jest.advanceTimersByTimeAsync(50);
    expect(busy.download).toHaveBeenCalledTimes(1);
    expect(quiet.download).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(500);
    expect(quiet.download).toHaveBeenCalledTimes(1);
    await expect(Promise.all(updates)).resolves.toMatchObject([{ nonce: 1110 }, { nonce: 1100 }]);
  });

  it('fails when the book stays older than the stream', async () => {
    const { download, next, send } = await openMarket(symbol);
    download.mockResolvedValue(downloaded(1000));
    const failure = expect(next()).rejects.toThrow(`${symbol} orderbook is still older than its stream`);
    await jest.advanceTimersByTimeAsync(0);
    send(first);
    await jest.advanceTimersByTimeAsync(14000);
    const count = download.mock.calls.length;
    await jest.advanceTimersByTimeAsync(2000);
    await failure;
    expect(download.mock.calls.length).toBeGreaterThan(count);
    download.mockClear();
    await jest.advanceTimersByTimeAsync(5000);
    expect(download).not.toHaveBeenCalled();
  });

  it('keeps the downloaded levels apart from the changes merged into the book', async () => {
    const { download, next, send } = await openMarket(symbol);
    download.mockResolvedValue(downloaded(1105));
    const update = next();
    await jest.advanceTimersByTimeAsync(0);
    // The price rises, and a single change arrives far beyond the downloaded levels
    send({ ...first, a: [['101', '0'], ['102', '0'], ['500', '1']], b: [] });
    await jest.advanceTimersByTimeAsync(50);
    const book = await update;
    const prices = (asks: number[][]) => Array.from(asks, ([price]) => price);
    expect(prices(book.asks)).toEqual([103, 104, 105, 106, 107, 108, 109, 110, 500]);
    expect(prices(downloadOf(book).asks as number[][])).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
  });
});
