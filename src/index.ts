/* eslint-disable import/first */
require('dotenv').config();
require('./emitter'); // Eventemitter class
require('./redis');

import { exitOnUnexpectedError, logger } from './logger';

import LivefeedAPI from './livefeed/livefeed';
import { MarketDataAPI } from './marketdata';
import PriceTickersAPI from './pricetickers';
import WardenClass, { parseWatchPair } from './warden';
import { CCXT_API } from './exchange/ccxt_controller';
import { QuestDBWriter } from './questdb';
import { closeMarketStreamProducers } from './redis/market_stream_client';

// Load Dotenv variables
const {
  MarketData,
  Sentiment,
  Livefeed,
  PriceTicker,
  Warden,
  exchangeList,
  watchPairs,
} = process.env;

const wardenWatchPairs = (watchPairs || '')
  .split(',')
  .map((elem) => elem.trim())
  .filter((elem) => elem.length > 0);
const configuredExchanges = exchangeList !== undefined ? exchangeList.split(',').map((elem) => elem.trim()) : [];
const parsedWatchPairs = wardenWatchPairs.map((value) => parseWatchPair(value));
const watchPairExchanges = parsedWatchPairs.map((value) => value.exchange);
const livefeedTradepairs = parsedWatchPairs.map((value) => `${value.exchange}:${value.symbol}`);
const exchanges = Array.from(new Set(configuredExchanges.concat(watchPairExchanges).filter((elem) => elem.length > 0)));
// Load Dotenv variables

exitOnUnexpectedError();

let shuttingDown = false;

const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  logger.info(`Received ${signal}, flushing QuestDB data`);
  await closeMarketStreamProducers();
  await QuestDBWriter.close();
  process.exit(0);
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

async function main(): Promise<void> {
  logger.info('StockML Synchronizer started');

  // Goes first, because the modules below wait for slow or unreachable websites and recording needs none of them
  // Websocket support check exchanges/ws_exchanges for support!
  if (Livefeed && parseInt(Livefeed) === 1) {
    await LivefeedAPI.start(exchanges, livefeedTradepairs);
  }
  // Available Symbols and Precision informations from exchanges
  if (MarketData && parseInt(MarketData) === 1) {
    await MarketDataAPI.start(exchanges);
  }
  // Current prices and other Symbol datas like daily change, daily volume
  if (PriceTicker && parseInt(PriceTicker) === 1) {
    await PriceTickersAPI.start(exchanges);
  }
  // Twitter/Reddit API
  if (Sentiment && parseInt(Sentiment) === 1) {
    try {
      const { default: SentimentAPI } = await import('./sentiment/sentiment');
      await SentimentAPI.start();
    } catch (error) {
      // Missing credentials are no reason to stop recording
      logger.error('Sentiment API could not be started', error);
    }
  }
  // Warden stores the configured exact tradepairs
  if (Warden && parseInt(Warden) === 1) {
    await WardenClass.start(wardenWatchPairs);
  }

  logger.info('Startup finished');
}

main().catch((err) => {
  logger.error('Startup error', err);
  process.exit(1);
});
