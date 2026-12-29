import * as ccxt from 'ccxt';
import { pick } from 'lodash';
import { EMITTER_EVENTS } from '../../constants';
import { Emitter } from '../../emitter/emitter';
import { logger } from '../../logger';
import { sleep } from '../../utils/sleep';
import { connectionRoutes, createCcxtClient, ProExchange } from '../ccxt_client';
import { OrderbookCoverage } from '../orderbook_coverage';
import { calculateIndexedOrderbookDelta, IndexedOrderbookState, OrderbookState } from '../orderbook_delta';
import { downloadOf } from '../orderbook_download';
import { TradeBackfill } from '../trade_backfill';
import { TradeCheckpoint } from '../trade_recovery';
import { logRecoverableError, MarketStream, retryDelayMs } from './market_stream';

type CloseSocket = () => boolean;

type RecordedBook = {
  latest: OrderbookState;
  // Exchange time of the last update merged into `latest`
  eventTime: number;
  sequence?: number;
  updateCount: number;
  persisted?: IndexedOrderbookState;
  persistedTime: number;
  lastSnapshotAt: number;
};

// Binance futures streams publish non-market fills ("X": "NA") without price or quantity
const isPlaceholderTrade = (trade: ccxt.Trade): boolean => !(Number(trade.price) > 0 && Number(trade.amount) > 0);

const tradesIdleTimeout = Number(process.env.CCXT_WEBSOCKET_IDLE_TIMEOUT_MS || 2 * 60 * 1000);
const orderbookIdleTimeout = Number(process.env.CCXT_ORDERBOOK_IDLE_TIMEOUT_MS || 30 * 1000);
const eventLoopCheckInterval = Number(process.env.EVENT_LOOP_CHECK_INTERVAL_MS || 10 * 1000);
const eventLoopDelayWarning = Number(process.env.EVENT_LOOP_DELAY_WARNING_MS || 1000);
const orderbookDepth = Number(process.env.CCXT_ORDERBOOK_DEPTH || 50);
const orderbookPersistInterval = Number(process.env.ORDERBOOK_PERSIST_INTERVAL_MS || 1000);
const orderbookSnapshotInterval = Number(process.env.ORDERBOOK_FULL_SNAPSHOT_INTERVAL_MS || 60000);
// Deepest book Binance lets a client download. Its streams carry changes only, so whatever lies beyond the
// downloaded levels is missing once the price moves there.
const binanceDepth = { spot: 5000, contract: 1000 };
// Shared by the sockets of one exchange, because they write the same file
const tradeBackfills = new Map<string, TradeBackfill>();
let marketInitializationQueue = Promise.resolve();
let rejectionHandlerInstalled = false;
let eventLoopMonitorInstalled = false;

const isRecoverableWebsocketError = (reason: unknown): boolean => {
  const error = reason as { name?: string; message?: string } | null;
  const name = error && typeof error.name === 'string' ? error.name : '';
  const message = error && typeof error.message === 'string' ? error.message : String(reason);

  return (
    ['NetworkError', 'RequestTimeout', 'ExchangeNotAvailable', 'ExchangeClosedByUser'].includes(name) ||
    /websocket|wss:\/\/|ping-pong|connection closed|socket disconnected|connect timeout/i.test(message)
  );
};

const installRejectionHandler = (): void => {
  if (rejectionHandlerInstalled) return;

  process.on('unhandledRejection', (reason: unknown) => {
    if (isRecoverableWebsocketError(reason)) {
      const error = reason as { message?: string } | null;
      const message = error && typeof error.message === 'string' ? error.message : String(reason);
      const key = message.replace(/\d+/g, '#');
      logRecoverableError(`unhandled:${key}`, 'Recovered unhandled CCXT websocket rejection', reason);
      return;
    }

    setImmediate(() => {
      throw reason instanceof Error ? reason : new Error(String(reason));
    });
  });
  rejectionHandlerInstalled = true;
};

const installEventLoopMonitor = (): void => {
  if (eventLoopMonitorInstalled) return;

  let expected = Date.now() + eventLoopCheckInterval;
  const monitor = setInterval(() => {
    const now = Date.now();
    const delay = Math.max(0, now - expected);
    expected = now + eventLoopCheckInterval;

    if (delay >= eventLoopDelayWarning) {
      logger.warn(`Node event loop delayed by ${delay}ms; websocket heartbeats may be affected`);
    }
  }, eventLoopCheckInterval);
  monitor.unref();
  eventLoopMonitorInstalled = true;
};

const runBackgroundTask = (label: string, operation: () => Promise<void>): void => {
  operation().catch((err: unknown) => logger.error(`${label} background task stopped unexpectedly`, err));
};

const enqueueMarketInitialization = async (operation: () => Promise<unknown>): Promise<void> => {
  const queuedOperation = marketInitializationQueue.then(operation, operation);
  marketInitializationQueue = queuedOperation.then(
    () => undefined,
    () => undefined,
  );
  await queuedOperation;
};

const openMarkets = (exchangeName: string, symbols: string[], contract: boolean): (() => void) => {
  const configuredDepth = Number(process.env[`CCXT_ORDERBOOK_DEPTH_${exchangeName.toUpperCase()}`]);
  const storedDepth = Number.isFinite(configuredDepth) ? configuredDepth : orderbookDepth;
  const streamsChangesOnly = exchangeName === 'binance';
  const subscribedDepth = streamsChangesOnly ? binanceDepth[contract ? 'contract' : 'spot'] : storedDepth;
  // Downloads the book again before the stored levels reach the unknown range
  const requiredRank = Math.min(Math.ceil(storedDepth * 1.5), Math.ceil((storedDepth + subscribedDepth) / 2));
  const routes = connectionRoutes(exchangeName, contract);
  const streams: MarketStream[] = [];
  const books = new Map<string, RecordedBook>();
  let route = 0;
  let closed = false;
  // Created here so that a configuration error reaches the caller
  let loader = createCcxtClient(exchangeName, contract, routes[route]);
  let markets: Record<string, unknown> = {};
  let backfill: TradeBackfill | undefined;
  if (exchangeName === 'binance') {
    backfill = tradeBackfills.get(exchangeName) || new TradeBackfill(exchangeName);
    tradeBackfills.set(exchangeName, backfill);
  }

  const persistOrderbook = async (symbol: string, book: RecordedBook, now: number): Promise<void> => {
    const { updateCount } = book;
    // Without updates the feed may be down, and the last book must not be recorded as a current one
    if (updateCount === 0) return;
    const snapshotDue = !book.persisted || now - book.lastSnapshotAt >= orderbookSnapshotInterval;
    const { delta, indexed } = calculateIndexedOrderbookDelta(snapshotDue ? undefined : book.persisted, book.latest);

    if (snapshotDue || delta.asks.length > 0 || delta.bids.length > 0) {
      // Rows are keyed by time, so two frames must never share one
      const timestamp = Math.max(book.eventTime, book.persistedTime + 1);
      await new Promise<void>((resolve, reject) => Emitter.emit(EMITTER_EVENTS.OrderBookPersist, exchangeName, {
        symbol,
        asks: delta.asks,
        bids: delta.bids,
        timestamp,
        sequence: book.sequence,
        updateType: snapshotDue ? 'snapshot' : 'delta',
        sourceUpdateCount: updateCount,
      }, (error?: unknown) => error ? reject(error) : resolve()));
      book.persistedTime = timestamp;
    }

    book.persisted = indexed;
    book.updateCount -= updateCount;
    if (snapshotDue) book.lastSnapshotAt = now;
  };

  let persisting = false;
  const persistOrderbooks = async (): Promise<void> => {
    if (persisting) return;
    persisting = true;
    try {
      const now = Math.floor(Date.now() / orderbookPersistInterval) * orderbookPersistInterval;
      const failures = await Promise.all(
        Array.from(books, ([symbol, book]) =>
          persistOrderbook(symbol, book, now).then(() => undefined, (error: unknown) => error || new Error(String(error)))),
      );
      const failure = failures.find((error) => error !== undefined);
      if (failure) throw failure;
    } finally {
      persisting = false;
    }
  };

  const persistenceTimer = setInterval(() => {
    persistOrderbooks().catch((error) => logger.error('Orderbook persistence failed; baseline retained', error));
  }, orderbookPersistInterval);
  persistenceTimer.unref();

  const openStream = (kind: string, symbol: string, idleTimeout: number): MarketStream => {
    const stream = new MarketStream(
      `${exchangeName} ${kind} ${symbol}`,
      (target) => createCcxtClient(exchangeName, contract, target, markets),
      routes,
      route,
      idleTimeout,
    );
    streams.push(stream);
    return stream;
  };

  const emitTrade = (trade: ccxt.Trade): Promise<void> => {
    const accepted = new Promise<void>((resolve, reject) => Emitter.emit('Trades', exchangeName, {
      time: trade.timestamp || Date.now(),
      symbol: trade.symbol,
      side: trade.side,
      quantity: trade.amount,
      price: trade.price,
      tradeId: trade.id,
    }, (error?: unknown) => error ? reject(error) : resolve()));
    // Prevents an unhandled rejection when an earlier error abandons this batch.
    accepted.catch(() => undefined);
    return accepted;
  };

  const watchTrades = async (symbol: string): Promise<void> => {
    const label = `${exchangeName} trades ${symbol}`;
    const stream = openStream('trades', symbol, tradesIdleTimeout);
    const checkpoint = backfill && new TradeCheckpoint(exchangeName, symbol);
    let lastTrade: ccxt.Trade | undefined;
    let resumed = false;
    let pendingTrades: ccxt.Trade[] = [];
    let storeFailures = 0;

    // Missing IDs are queued before the checkpoint moves past them, so live trades never wait for a backfill
    const storeTrades = async (): Promise<void> => {
      if (!resumed) {
        lastTrade = checkpoint?.load();
        resumed = true;
      }
      const accepted: Promise<void>[] = [];
      let last = lastTrade;
      for (const trade of pendingTrades) {
        if (backfill && last) {
          const missingFrom = Number(last.id) + 1;
          if (Number(trade.id) < missingFrom) continue;
          if (Number(trade.id) > missingFrom) {
            await backfill.add(symbol, {
              fromId: missingFrom,
              toId: Number(trade.id) - 1,
              fromTimestamp: last.timestamp,
              toTimestamp: trade.timestamp,
            });
          }
        }
        // Placeholder fills only advance the ID sequence
        if (!isPlaceholderTrade(trade)) accepted.push(emitTrade(trade));
        last = trade;
      }
      await Promise.all(accepted);
      if (checkpoint && last && last !== lastTrade) await checkpoint.save(last);
      lastTrade = last;
      pendingTrades = [];
    };

    while (!closed) {
      if (!pendingTrades.length) {
        try {
          pendingTrades = await stream.next((source) => source.watchTrades(symbol));
        } catch (err) {
          if (!closed) await stream.failed(err);
          continue;
        }
      }
      try {
        await storeTrades();
        storeFailures = 0;
      } catch (err) {
        logRecoverableError(`${label}:store`, `${label} could not be stored; retrying`, err);
        await sleep(retryDelayMs(storeFailures));
        storeFailures += 1;
      }
    }
  };

  const watchOrderBook = async (symbol: string): Promise<void> => {
    const stream = openStream('orderbook', symbol, orderbookIdleTimeout);
    const subscribe = (source: ProExchange): Promise<ccxt.OrderBook> => source.watchOrderBook(symbol, subscribedDepth);
    let downloadedBook: ccxt.OrderBook | undefined;
    let coverage: OrderbookCoverage | undefined;

    while (!closed) {
      try {
        const orderbook = await stream.next(subscribe);
        const latest = {
          asks: orderbook.asks
            .slice(0, storedDepth)
            .map((order) => [Number(order[0]), Number(order[1])]),
          bids: orderbook.bids
            .slice(0, storedDepth)
            .map((order) => [Number(order[0]), Number(order[1])]),
        } as OrderbookState;
        const eventTime = orderbook.timestamp || Date.now();

        const book = books.get(symbol) || { updateCount: 0, persistedTime: 0, lastSnapshotAt: 0 };
        books.set(symbol, Object.assign(book, {
          latest,
          eventTime,
          sequence: orderbook.nonce,
          updateCount: book.updateCount + 1,
        }));

        // Diffing is deferred to the persistence timer; listeners receive the full book.
        Emitter.emit(EMITTER_EVENTS.OrderBookUpdate, exchangeName, {
          symbol,
          asks: latest.asks,
          bids: latest.bids,
          timestamp: eventTime,
          sequence: orderbook.nonce,
          updateType: 'snapshot',
        });

        if (streamsChangesOnly) {
          // CCXT keeps updating one object until it downloads the book again
          if (!coverage || orderbook !== downloadedBook) {
            downloadedBook = orderbook;
            coverage = new OrderbookCoverage(subscribedDepth, downloadOf(orderbook));
          }
          if (!coverage.covers(orderbook, requiredRank)) stream.refresh(subscribe);
        }
      } catch (err) {
        if (!closed) await stream.failed(err);
      }
    }
  };

  const backfillTrades = async (queue: TradeBackfill): Promise<void> => {
    const clients = new Map<number, ProExchange>();
    const connect = (index: number) => (): ProExchange => {
      const rest = clients.get(index) || createCcxtClient(exchangeName, contract, routes[index], markets);
      clients.set(index, rest);
      return rest;
    };
    // Starts with the route that already loaded the markets
    const order = routes.map((_, index) => (route + index) % routes.length);
    await queue.run(symbols, order.map(connect), emitTrade, () => closed);
  };

  const initialize = async (): Promise<void> => {
    let failures = 0;

    while (!closed) {
      try {
        await enqueueMarketInitialization(() => loader.loadMarkets());
        if (closed) return;
        markets = pick(loader.markets, symbols);
        symbols.forEach((symbol) => {
          runBackgroundTask(`${exchangeName} ${symbol} trades`, () => watchTrades(symbol));
          runBackgroundTask(`${exchangeName} ${symbol} orderbook`, () => watchOrderBook(symbol));
        });
        if (backfill) {
          const queue = backfill;
          runBackgroundTask(`${exchangeName} trade backfill`, () => backfillTrades(queue));
        }
        return;
      } catch (err) {
        if (!closed) {
          const delay = retryDelayMs(failures, err, loader.last_response_headers);
          failures += 1;
          // Nothing is recorded yet, so every failure moves on to the next route
          route = (route + 1) % routes.length;
          logger.error(`${exchangeName} websocket initialization error; retrying in ${delay}ms through ${routes[route].name}`, err);
          loader = createCcxtClient(exchangeName, contract, routes[route]);
          await sleep(delay);
        }
      }
    }
  };

  runBackgroundTask(`${exchangeName} initialization`, initialize);

  return (): void => {
    closed = true;
    clearInterval(persistenceTimer);
    streams.forEach((stream) => stream.close());
  };
};

export const openSocket = (exchange: string, symbols: string[]): CloseSocket => {
  installRejectionHandler();
  installEventLoopMonitor();
  const exchangeName = exchange.toLowerCase();
  // Spot and contracts use different hosts, so one being unreachable must not hold back the other
  const closeMarkets = [false, true]
    .map((contract) => ({ contract, group: symbols.filter((symbol) => symbol.includes(':') === contract) }))
    .filter(({ group }) => group.length > 0)
    .map(({ contract, group }) => openMarkets(exchangeName, group, contract));

  return (): boolean => {
    closeMarkets.forEach((close) => close());
    return true;
  };
};
