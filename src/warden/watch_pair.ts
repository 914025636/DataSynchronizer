export interface WatchPair {
  exchange: string;
  symbol: string;
}

export const parseWatchPair = (value: string): WatchPair => {
  const separatorIndex = value.indexOf('-');

  if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
    throw new Error(`Invalid watch pair "${value}", expected exchange-symbol`);
  }

  return {
    exchange: value.slice(0, separatorIndex).trim().toLowerCase(),
    symbol: value.slice(separatorIndex + 1).trim(),
  };
};
