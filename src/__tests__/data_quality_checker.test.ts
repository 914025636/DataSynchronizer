import {
  TradeDataValidator,
  OrderbookDataValidator,
  TimeSeriesConsistencyChecker,
  DataCompletenessChecker,
  DataAnomalyDetector,
} from '../utils/data_quality_checker';

describe('TradeDataValidator', () => {
  describe('validateTrade', () => {
    it('should pass valid trade data', () => {
      const results = TradeDataValidator.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      expect(results.length).toBeGreaterThan(0);
      expect(results[results.length - 1].passed).toBe(true);
    });

    it('should fail with missing required fields', () => {
      const results = TradeDataValidator.validateTrade({
        exchange: '',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with invalid side', () => {
      const results = TradeDataValidator.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'invalid',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with negative price', () => {
      const results = TradeDataValidator.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: -50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with zero or negative quantity', () => {
      const results = TradeDataValidator.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 0,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with future event time', () => {
      const futureTime = Date.now() + 86400000; // 1 day in future
      const results = TradeDataValidator.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: futureTime,
      });

      const hasError = results.some((r) => !r.passed);
      expect(hasError).toBe(true);
    });

    it('should pass with valid timestamp within acceptable range', () => {
      const recentTime = Date.now() - 10000; // 10 seconds ago
      const results = TradeDataValidator.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: recentTime,
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(false);
    });
  });
});

describe('OrderbookDataValidator', () => {
  describe('validateOrderbook', () => {
    it('should pass valid orderbook data', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [
          [50100, 1],
          [50200, 2],
        ],
        bids: [
          [50000, 1.5],
          [49900, 2],
        ],
        eventTime: Date.now(),
        updateType: 'snapshot',
      });

      expect(results.length).toBeGreaterThan(0);
      expect(results[results.length - 1].passed).toBe(true);
    });

    it('should fail with missing exchange', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: '',
        symbol: 'BTC/USDT',
        asks: [[50100, 1]],
        bids: [[50000, 1.5]],
        eventTime: Date.now(),
        updateType: 'snapshot',
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with empty orderbook', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [],
        bids: [],
        eventTime: Date.now(),
        updateType: 'snapshot',
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with invalid updateType', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[50100, 1]],
        bids: [[50000, 1.5]],
        eventTime: Date.now(),
        updateType: 'invalid',
      });

      const hasError = results.some((r) => !r.passed && r.severity === 'error');
      expect(hasError).toBe(true);
    });

    it('should fail with negative price in asks', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[-50100, 1]],
        bids: [[50000, 1.5]],
        eventTime: Date.now(),
        updateType: 'snapshot',
      });

      const hasError = results.some((r) => !r.passed);
      expect(hasError).toBe(true);
    });

    it('should fail with zero or negative quantity in snapshots', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[50100, 0]],
        bids: [[50000, 1.5]],
        eventTime: Date.now(),
        updateType: 'snapshot',
      });

      expect(results.some((result) => !result.passed)).toBe(true);
    });

    it('should accept zero quantities and empty sides in deltas', () => {
      const results = OrderbookDataValidator.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[50100, 0]],
        bids: [],
        eventTime: Date.now(),
        updateType: 'delta',
      });

      expect(results.some((result) => !result.passed)).toBe(false);
    });
  });
});

describe('TimeSeriesConsistencyChecker', () => {
  let checker: TimeSeriesConsistencyChecker;

  beforeEach(() => {
    checker = new TimeSeriesConsistencyChecker();
  });

  describe('checkMonotonicity', () => {
    it('should pass with consistent timestamps', () => {
      const now = Date.now();
      const result1 = checker.checkMonotonicity('binance', 'BTC/USDT', now);
      const result2 = checker.checkMonotonicity('binance', 'BTC/USDT', now + 1000);

      expect(result2.passed).toBe(true);
    });

    it('should allow multiple market events with the same timestamp', () => {
      const now = Date.now();
      checker.checkMonotonicity('binance', 'BTC/USDT', now);
      const result = checker.checkMonotonicity('binance', 'BTC/USDT', now);

      expect(result.passed).toBe(true);
      expect(result.checkName).toBe('timestamp-duplicate');
    });

    it('should fail with out-of-order timestamps', () => {
      const now = Date.now();
      checker.checkMonotonicity('binance', 'BTC/USDT', now);
      const result = checker.checkMonotonicity('binance', 'BTC/USDT', now - 1000);

      expect(result.passed).toBe(false);
      expect(result.message).toContain('backwards');
    });

    it('should track different symbols independently', () => {
      const now = Date.now();
      checker.checkMonotonicity('binance', 'BTC/USDT', now);
      const result = checker.checkMonotonicity('binance', 'ETH/USDT', now);

      expect(result.passed).toBe(true);
    });

    it('should track different exchanges independently', () => {
      const now = Date.now();
      checker.checkMonotonicity('binance', 'BTC/USDT', now);
      const result = checker.checkMonotonicity('kraken', 'BTC/USDT', now);

      expect(result.passed).toBe(true);
    });
  });

  describe('checkEventInterval', () => {
    it('should pass with normal intervals', () => {
      const now = Date.now();
      checker.checkEventInterval('binance', 'BTC/USDT', now);
      const result = checker.checkEventInterval('binance', 'BTC/USDT', now + 10000);

      expect(result.passed).toBe(true);
    });

    it('should warn with large gaps', () => {
      const now = Date.now();
      checker.checkEventInterval('binance', 'BTC/USDT', now);
      const result = checker.checkEventInterval('binance', 'BTC/USDT', now + 120000); // 2 minutes

      expect(result.passed).toBe(false);
    });
  });

  describe('reset', () => {
    it('should clear all state', () => {
      const now = Date.now();
      checker.checkMonotonicity('binance', 'BTC/USDT', now);
      checker.reset();
      const result = checker.checkMonotonicity('binance', 'BTC/USDT', now);

      expect(result.passed).toBe(true);
    });
  });
});

describe('DataCompletenessChecker', () => {
  let checker: DataCompletenessChecker;

  beforeEach(() => {
    checker = new DataCompletenessChecker();
  });

  it('evicts old IDs but still detects recent duplicates during a long replay', () => {
    for (let i = 0; i <= 100000; i++) {
      checker.checkTradeIdDuplicate('binance', 'BTC/USDT', String(i));
      checker.checkOrderbookSequence('binance', 'BTC/USDT', i);
    }
    expect(checker.checkTradeIdDuplicate('binance', 'BTC/USDT', '100000').passed).toBe(false);
    expect(checker.checkOrderbookSequence('binance', 'BTC/USDT', 100000).passed).toBe(false);
    expect(checker.checkTradeIdDuplicate('binance', 'BTC/USDT', '0').passed).toBe(true);
    expect(checker.checkOrderbookSequence('binance', 'BTC/USDT', 0).passed).toBe(true);
    expect(checker.checkTradeIdDuplicate('binance', 'BTC/USDC', '100000').passed).toBe(true);
    expect(checker.checkOrderbookSequence('binance', 'BTC/USDC', 100000).passed).toBe(true);
  });

  describe('checkTradeIdDuplicate', () => {
    it('should pass with unique trade IDs', () => {
      const result = checker.checkTradeIdDuplicate('binance', 'BTC/USDT', 'trade123');

      expect(result.passed).toBe(true);
    });

    it('should fail with duplicate trade IDs', () => {
      checker.checkTradeIdDuplicate('binance', 'BTC/USDT', 'trade123');
      const result = checker.checkTradeIdDuplicate('binance', 'BTC/USDT', 'trade123');

      expect(result.passed).toBe(false);
      expect(result.message).toContain('Duplicate');
    });
  });

  describe('checkOrderbookSequence', () => {
    it('should pass with valid sequences', () => {
      const result = checker.checkOrderbookSequence('binance', 'BTC/USDT', 1);

      expect(result.passed).toBe(true);
    });

    it('should fail with duplicate sequences', () => {
      checker.checkOrderbookSequence('binance', 'BTC/USDT', 1);
      const result = checker.checkOrderbookSequence('binance', 'BTC/USDT', 1);

      expect(result.passed).toBe(false);
      expect(result.message).toContain('Duplicate');
    });

    it('should pass when sequence is undefined', () => {
      const result = checker.checkOrderbookSequence('binance', 'BTC/USDT', undefined);

      expect(result.passed).toBe(true);
    });
  });

  describe('reset', () => {
    it('should clear all state', () => {
      checker.checkTradeIdDuplicate('binance', 'BTC/USDT', 'trade123');
      checker.reset();
      const result = checker.checkTradeIdDuplicate('binance', 'BTC/USDT', 'trade123');

      expect(result.passed).toBe(true);
    });
  });
});

describe('DataAnomalyDetector', () => {
  let detector: DataAnomalyDetector;

  beforeEach(() => {
    detector = new DataAnomalyDetector();
  });

  describe('detectPriceAnomaly', () => {
    it('should not detect anomaly with insufficient data', () => {
      const result = detector.detectPriceAnomaly('binance', 'BTC/USDT', 50000);

      expect(result.passed).toBe(true); // Insufficient data is not an anomaly
    });

    it('should not detect anomaly in normal prices after baseline', () => {
      const prices = Array.from({ length: 150 }, (_, i) => 50000 + i * 10);
      prices.forEach((p) => detector.detectPriceAnomaly('binance', 'BTC/USDT', p));
      const result = detector.detectPriceAnomaly('binance', 'BTC/USDT', 50000 + 155 * 10);

      expect(result.passed).toBe(true);
    });

    it('should detect extreme price spike', () => {
      // Establish baseline with consistent prices
      Array.from({ length: 150 }, () => 50000).forEach((p) =>
        detector.detectPriceAnomaly('binance', 'BTC/USDT', p),
      );

      // Huge spike (way more than 3 standard deviations)
      const result = detector.detectPriceAnomaly('binance', 'BTC/USDT', 200000);

      expect(result.passed).toBe(false);
      expect(result.message).toContain('anomaly');
    });

    it('should track different symbols independently', () => {
      // Setup BTC baseline
      Array.from({ length: 150 }, (_, i) => 50000 + i).forEach((p) =>
        detector.detectPriceAnomaly('binance', 'BTC/USDT', p),
      );

      // Setup ETH baseline
      Array.from({ length: 150 }, (_, i) => 2000 + i * 0.1).forEach((p) =>
        detector.detectPriceAnomaly('binance', 'ETH/USDT', p),
      );

      // Test normal prices for both
      const result1 = detector.detectPriceAnomaly('binance', 'BTC/USDT', 50100);
      const result2 = detector.detectPriceAnomaly('binance', 'ETH/USDT', 2010);

      expect(result1.passed).toBe(true);
      expect(result2.passed).toBe(true);
    });
  });

  describe('detectVolumeAnomaly', () => {
    it('should not detect anomaly with insufficient data', () => {
      const result = detector.detectVolumeAnomaly('binance', 'BTC/USDT', 100);

      expect(result.passed).toBe(true);
    });

    it('should not detect anomaly in normal volumes', () => {
      const volumes = Array.from({ length: 150 }, () => 100);
      volumes.forEach((v) => detector.detectVolumeAnomaly('binance', 'BTC/USDT', v));
      const result = detector.detectVolumeAnomaly('binance', 'BTC/USDT', 105);

      expect(result.passed).toBe(true);
    });

    it('should detect extreme volume spike (>10x)', () => {
      Array.from({ length: 150 }, () => 100).forEach((v) =>
        detector.detectVolumeAnomaly('binance', 'BTC/USDT', v),
      );

      // Spike more than 10x the max
      const result = detector.detectVolumeAnomaly('binance', 'BTC/USDT', 1500);

      expect(result.passed).toBe(false);
      expect(result.message).toContain('anomaly');
    });
  });

  describe('reset', () => {
    it('should clear all anomaly data', () => {
      detector.detectPriceAnomaly('binance', 'BTC/USDT', 50000);
      detector.reset();

      // After reset, insufficient data check applies again
      const result = detector.detectPriceAnomaly('binance', 'BTC/USDT', 50000);
      expect(result.passed).toBe(true);
    });
  });
});
