import * as ccxt from 'ccxt';
import { configureCcxtTransport, getCcxtProxy } from './ccxt_proxy';
import { connectDownloads } from './orderbook_download';

export type ProExchange = ccxt.Exchange & {
  watchTrades: (symbol: string) => Promise<ccxt.Trade[]>;
  watchOrderBook: (symbol: string, limit?: number) => Promise<ccxt.OrderBook>;
  close: () => Promise<void>;
};

type ProExchangeConstructor = new (config?: Record<string, unknown>) => ProExchange;

export const isRateLimitError = (error: unknown): boolean =>
  ['DDoSProtection', 'RateLimitExceeded'].includes((error as { name?: string } | null)?.name || '');

type ResponseHeaders = Record<string, string | undefined>;

const minute = 60 * 1000;
// A ban can last for days, but it counts for one address, and a VPN may change that at any time
const longestWait = 10 * minute;
// Headers carry whole seconds and clocks differ a little; a request just before the end would be refused again
const limitEndMargin = 1000;
// Request weight that Binance accepts from one address per minute
const binanceRequestLimit = { spot: 6000, contract: 2400 };

// The clock of the exchange decides when a limit ends
const exchangeTime = (headers: ResponseHeaders): number => Date.parse(headers.Date || '') || Date.now();

// Binance starts counting anew with every full minute
export const untilNextMinuteMs = (headers: ResponseHeaders = {}): number =>
  minute - (exchangeTime(headers) % minute) + limitEndMargin;

// Share of the limit that this address has used in the current minute, including the requests of other programs
export const usedRequestLimit = (contract: boolean, headers: ResponseHeaders = {}): number =>
  Number(headers['X-Mbx-Used-Weight-1m'] || 0) / binanceRequestLimit[contract ? 'contract' : 'spot'];

// Time until requests are accepted again after a rate limit error, which came with these headers
export const rateLimitDelayMs = (error: unknown, headers: ResponseHeaders = {}): number => {
  const message = String((error as { message?: string } | null)?.message);
  const [, banEnd] = /banned until (\d+)/.exec(message) || [];
  const stated = banEnd ? Number(banEnd) - exchangeTime(headers) : Number(headers['Retry-After']) * 1000;
  if (stated > 0) return Math.min(stated, longestWait) + limitEndMargin;
  // The error code of Binance for too many requests
  if (message.includes('"code":-1003')) return untilNextMinuteMs(headers);
  // Others do not tell when their limit ends; the random part keeps their streams from asking again all at once
  return Math.round(minute * (1 + Math.random() / 4));
};

// A way to reach the exchange; streams move to the next one when they keep failing
export type ConnectionRoute = { name: string; publicHosts: boolean; proxied: boolean };

// Binance serves the same spot market data from these hosts, which stay reachable on networks that block the main ones
const BINANCE_PUBLIC_HOSTS = [
  ['https://api.binance.com', 'https://data-api.binance.vision'],
  ['wss://stream.binance.com:9443', 'wss://data-stream.binance.vision'],
];

const proxyConfig = (exchange: string): Record<string, string> => {
  const httpsProxy = getCcxtProxy('CCXT_HTTPS_PROXY', exchange);
  const wssProxy = getCcxtProxy('CCXT_WSS_PROXY', exchange);
  const socksProxy = getCcxtProxy('CCXT_SOCKS_PROXY', exchange);
  const wsSocksProxy = getCcxtProxy('CCXT_WS_SOCKS_PROXY', exchange);
  if (httpsProxy && socksProxy) {
    throw new Error('Configure only one of CCXT_HTTPS_PROXY or CCXT_SOCKS_PROXY');
  }
  if (wssProxy && wsSocksProxy) {
    throw new Error('Configure only one of CCXT_WSS_PROXY or CCXT_WS_SOCKS_PROXY');
  }
  return {
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(wssProxy ? { wssProxy } : {}),
    ...(socksProxy ? { socksProxy } : {}),
    ...(wsSocksProxy ? { wsSocksProxy } : {}),
  };
};

export const connectionRoutes = (exchange: string, contract: boolean): ConnectionRoute[] => {
  const primary = { name: 'main hosts', publicHosts: false, proxied: true };
  if (exchange !== 'binance' || contract) return [primary];
  // A broken proxy is as likely as a blocked host, so the public hosts are tried without it first
  return [
    primary,
    { name: 'public market data hosts', publicHosts: true, proxied: false },
    ...(Object.keys(proxyConfig(exchange)).length > 0
      ? [{ name: 'public market data hosts through the proxy', publicHosts: true, proxied: true }]
      : []),
  ];
};

export const createCcxtClient = (
  exchange: string,
  contract: boolean,
  route: ConnectionRoute,
  markets?: Record<string, unknown>,
): ProExchange => {
  const ExchangeClass = ccxt.pro[exchange as keyof typeof ccxt.pro] as ProExchangeConstructor | undefined;
  if (typeof ExchangeClass !== 'function') {
    throw new Error(`${exchange} does not support CCXT Pro websocket`);
  }

  const client = new ExchangeClass({
    ...(exchange === 'binance' && process.env.BINANCE_API_KEY ? { apiKey: process.env.BINANCE_API_KEY } : {}),
    enableRateLimit: true,
    newUpdates: true,
    ...(route.proxied ? proxyConfig(exchange) : {}),
    ...(exchange === 'bybit' || exchange === 'binance'
      ? { options: { fetchMarkets: { types: [contract ? 'linear' : 'spot'] } } }
      : {}),
    ...(markets ? { markets } : {}),
  });
  configureCcxtTransport(client);
  if (route.publicHosts) {
    client.urls.api = JSON.parse(
      BINANCE_PUBLIC_HOSTS.reduce((urls, [from, to]) => urls.split(from).join(to), JSON.stringify(client.urls.api)),
    );
  }

  if (!client.has.watchTrades || !client.has.watchOrderBook) {
    throw new Error(`${exchange} must support CCXT Pro watchTrades and watchOrderBook`);
  }
  if (exchange === 'binance') connectDownloads(client);
  return client;
};
