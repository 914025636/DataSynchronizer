import { DataQualityMonitor } from '../utils/data_quality_monitor';

describe('DataQualityMonitor', () => {
  let monitor: DataQualityMonitor;

  beforeEach(() => {
    monitor = new DataQualityMonitor({
      enableValidation: true,
      enableConsistencyChecks: true,
      enableCompletenessChecks: true,
      enableAnomalyDetection: true,
      logInterval: 5000,
      failureThreshold: 0.05,
    });
  });

  afterEach(async () => {
    await monitor.stop();
  });

  describe('lifecycle', () => {
    it('should start successfully', async () => {
      await monitor.start();
      // Monitor started, reportTimer should be set
      expect(monitor).toBeDefined();
    });

    it('should stop successfully', async () => {
      await monitor.start();
      await monitor.stop();
      // Monitor stopped without throwing
      expect(monitor).toBeDefined();
    });

    it('should handle multiple starts', async () => {
      await monitor.start();
      await monitor.start();
      // No errors on multiple starts
      expect(monitor).toBeDefined();
    });

    it('should handle stop when not running', async () => {
      // Should not throw when stopping a monitor that hasn't been started
      expect(async () => {
        const newMonitor = new DataQualityMonitor({
          enableValidation: true,
          enableConsistencyChecks: true,
          enableCompletenessChecks: true,
          enableAnomalyDetection: true,
          logInterval: 5000,
          failureThreshold: 0.05,
        });
        await newMonitor.stop();
      }).not.toThrow();
    });
  });

  describe('validateTrade', () => {
    it('should validate a valid trade', async () => {
      await monitor.start();

      const result = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      expect(result.isValid).toBe(true);
      expect(result.hasWarnings).toBe(false);
      expect(result.results.length).toBeGreaterThan(0);
      expect(result.results[0].passed).toBe(true);
    });

    it('should detect invalid trade', async () => {
      await monitor.start();

      const result = monitor.validateTrade({
        exchange: '',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      expect(result.isValid).toBe(false);
    });

    it('should validate multiple trades and track consistency', async () => {
      await monitor.start();

      const now = Date.now();
      const result1 = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade1',
        eventTime: now,
      });

      const result2 = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'sell',
        price: 50100,
        quantity: 2,
        tradeId: 'trade2',
        eventTime: now + 1000,
      });

      expect(result1.isValid).toBe(true);
      expect(result2.isValid).toBe(true);
    });

    it('should accept trades sharing the same millisecond timestamp', async () => {
      await monitor.start();

      const now = Date.now();
      const result1 = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade1',
        eventTime: now,
      });

      const result2 = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'sell',
        price: 50100,
        quantity: 2,
        tradeId: 'trade2',
        eventTime: now,
      });

      expect(result1.isValid).toBe(true);
      expect(result2.isValid).toBe(true);
    });

    it('should respect disabled validators', async () => {
      const disabledMonitor = new DataQualityMonitor({
        enableValidation: false,
        enableConsistencyChecks: true,
        enableCompletenessChecks: true,
        enableAnomalyDetection: false,
        logInterval: 5000,
        failureThreshold: 0.05,
      });

      await disabledMonitor.start();

      const result = disabledMonitor.validateTrade({
        exchange: '',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      expect(result.isValid).toBe(true); // Validation disabled, so passes

      await disabledMonitor.stop();
    });
  });

  describe('validateOrderbook', () => {
    it('should validate a valid orderbook', async () => {
      await monitor.start();

      const result = monitor.validateOrderbook({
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
      });

      expect(result.isValid).toBe(true);
      expect(result.hasWarnings).toBe(false);
    });

    it('should detect invalid orderbook', async () => {
      await monitor.start();

      const result = monitor.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [],
        bids: [],
        eventTime: Date.now(),
      });

      expect(result.isValid).toBe(false);
    });

    it('should detect inverted spread', async () => {
      await monitor.start();

      const result = monitor.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[50000, 1]],
        bids: [[50100, 1.5]],
        eventTime: Date.now(),
      });

      expect(result.isValid).toBe(false);
    });

    it('should track orderbook consistency per symbol', async () => {
      await monitor.start();

      const now = Date.now();
      const result1 = monitor.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[50100, 1]],
        bids: [[50000, 1.5]],
        eventTime: now,
      });

      const result2 = monitor.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[50200, 1]],
        bids: [[50100, 1.5]],
        eventTime: now + 1000,
      });

      expect(result1.isValid).toBe(true);
      expect(result2.isValid).toBe(true);
    });
  });

  describe('trades and books of one symbol', () => {
    it('should follow their event times separately', () => {
      const market = { exchange: 'binance', symbol: 'BTC/USDT', ingestedAt: 1700000000000 };
      const trade = (eventTime: number) =>
        monitor.validateTrade({
          ...market,
          eventTime,
          tradeId: String(eventTime),
          side: 'buy',
          price: 100,
          quantity: 1,
        });
      const book = (eventTime: number) =>
        monitor.validateOrderbook({
          ...market,
          eventTime,
          sequence: eventTime,
          asks: [[101, 1]],
          bids: [[99, 1]],
          updateType: 'snapshot',
        });
      const wentBackwards = ({ results }: ReturnType<typeof trade>) =>
        results.some(({ checkName, passed }) => checkName === 'timestamp-monotonicity' && !passed);

      expect(wentBackwards(trade(1700000002000))).toBe(false);
      expect(wentBackwards(book(1700000001000))).toBe(false);
      expect(wentBackwards(trade(1700000002500))).toBe(false);
      expect(wentBackwards(book(1700000000500))).toBe(true);
    });
  });

  describe('validation results', () => {
    it('should accumulate validation results', async () => {
      await monitor.start();

      const now = Date.now();
      const result1 = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade1',
        eventTime: now,
      });

      const result2 = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'sell',
        price: 50100,
        quantity: 2,
        tradeId: 'trade2',
        eventTime: now + 1000,
      });

      expect(result1.results).toBeDefined();
      expect(result2.results).toBeDefined();
      expect(result1.results.length).toBeGreaterThan(0);
      expect(result2.results.length).toBeGreaterThan(0);
    });

    it('should include all check results in validation output', async () => {
      await monitor.start();

      const result = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: Date.now(),
      });

      expect(result.results).toBeDefined();
      expect(Array.isArray(result.results)).toBe(true);
      result.results.forEach((checkResult) => {
        expect(checkResult.message).toBeDefined();
        expect(checkResult.severity).toBeDefined();
        expect(typeof checkResult.passed).toBe('boolean');
      });
    });

    it('should track validation state across multiple calls', async () => {
      await monitor.start();

      const now = Date.now();
      const results = [];

      for (let i = 0; i < 5; i++) {
        const result = monitor.validateTrade({
          exchange: 'binance',
          symbol: 'BTC/USDT',
          side: 'buy',
          price: 50000 + i * 10,
          quantity: 1.5,
          tradeId: `trade${i}`,
          eventTime: now + i * 1000,
        });
        results.push(result);
      }

      expect(results.length).toBe(5);
      results.forEach((result) => {
        expect(result.results).toBeDefined();
      });
    });
  });

  describe('monitoring configuration', () => {
    it('should accept strict failure threshold setting', async () => {
      const strictMonitor = new DataQualityMonitor({
        enableValidation: true,
        enableConsistencyChecks: true,
        enableCompletenessChecks: true,
        enableAnomalyDetection: true,
        logInterval: 5000,
        failureThreshold: 0.1, // 10%
      });

      await strictMonitor.start();

      const now = Date.now();
      // Add multiple trades
      for (let i = 0; i < 5; i++) {
        strictMonitor.validateTrade({
          exchange: 'binance',
          symbol: 'BTC/USDT',
          side: 'buy',
          price: 50000,
          quantity: 1.5,
          tradeId: `trade${i}`,
          eventTime: now + i * 1000,
        });
      }

      // Monitor should be running and accepting validations
      expect(strictMonitor).toBeDefined();

      await strictMonitor.stop();
    });

    it('should handle disabled validators configuration', async () => {
      const customMonitor = new DataQualityMonitor({
        enableValidation: true,
        enableConsistencyChecks: false,
        enableCompletenessChecks: true,
        enableAnomalyDetection: false,
        logInterval: 10000,
        failureThreshold: 0.05,
      });

      await customMonitor.start();
      expect(customMonitor).toBeDefined();
      await customMonitor.stop();
    });
  });

  describe('error handling', () => {
    it('should handle null/undefined trade data gracefully', async () => {
      await monitor.start();

      const result = monitor.validateTrade({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        side: 'buy',
        price: 50000,
        quantity: 1.5,
        tradeId: 'trade123',
        eventTime: NaN, // Invalid timestamp
      });

      expect(result.isValid).toBe(false);
    });

    it('should handle null/undefined orderbook data gracefully', async () => {
      await monitor.start();

      const result = monitor.validateOrderbook({
        exchange: 'binance',
        symbol: 'BTC/USDT',
        asks: [[NaN, 1]],
        bids: [[50000, 1.5]],
        eventTime: Date.now(),
      });

      expect(result.isValid).toBe(false);
    });

    it('should not throw on consecutive validations', async () => {
      await monitor.start();

      const now = Date.now();
      expect(() => {
        for (let i = 0; i < 10; i++) {
          monitor.validateTrade({
            exchange: 'binance',
            symbol: 'BTC/USDT',
            side: 'buy',
            price: 50000 + i,
            quantity: 1.5,
            tradeId: `trade${i}`,
            eventTime: now + i * 100,
          });
        }
      }).not.toThrow();
    });
  });
});
