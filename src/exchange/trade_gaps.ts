import { resolve } from 'path';
import { TradeGap } from './trade_recovery';

export type QueuedGap = TradeGap & {
  symbol: string;
  recordedAt: number;
  // The exchange no longer serves these trades, so they are not requested again
  expired?: boolean;
};

// Holds <exchange>_pending.json with the gaps that still have to be filled
export const tradeGapDirectory = (): string => resolve(process.env.MARKET_OUTBOX_DIRECTORY || '.market-outbox', 'gaps');
