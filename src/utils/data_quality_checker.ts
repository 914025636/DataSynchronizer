import { logger } from '../logger';

/**
 * 数据质量检查框架
 * 提供全面的数据验证、完整性检查和异常检测
 */

export type QualityCheckResult = {
  passed: boolean;
  checkName: string;
  message: string;
  severity: 'info' | 'warning' | 'error';
  details?: Record<string, unknown>;
  timestamp: number;
};

export type DataQualityReport = {
  timestamp: number;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  warnings: number;
  results: QualityCheckResult[];
  summary: string;
};

/**
 * 交易数据验证
 */
export class TradeDataValidator {
  static validateTrade(trade: {
    exchange?: string;
    symbol?: string;
    side?: string;
    price?: unknown;
    quantity?: unknown;
    tradeId?: string;
    eventTime?: unknown;
  }): QualityCheckResult[] {
    const results: QualityCheckResult[] = [];

    // 必需字段检查
    if (!trade.exchange || typeof trade.exchange !== 'string') {
      results.push({
        passed: false,
        checkName: 'trade-exchange-required',
        message: 'Trade must have a valid exchange string',
        severity: 'error',
        details: { received: trade.exchange },
        timestamp: Date.now(),
      });
    }

    if (!trade.symbol || typeof trade.symbol !== 'string') {
      results.push({
        passed: false,
        checkName: 'trade-symbol-required',
        message: 'Trade must have a valid symbol string',
        severity: 'error',
        details: { received: trade.symbol },
        timestamp: Date.now(),
      });
    }

    if (!trade.side || !['buy', 'sell', 'bid', 'ask'].includes(String(trade.side).toLowerCase())) {
      results.push({
        passed: false,
        checkName: 'trade-side-invalid',
        message: 'Trade side must be buy/sell/bid/ask',
        severity: 'error',
        details: { received: trade.side },
        timestamp: Date.now(),
      });
    }

    if (!trade.tradeId || typeof trade.tradeId !== 'string') {
      results.push({
        passed: false,
        checkName: 'trade-id-required',
        message: 'Trade must have a unique trade ID string',
        severity: 'error',
        details: { received: trade.tradeId },
        timestamp: Date.now(),
      });
    }

    // 数值范围检查
    const price = Number(trade.price);
    if (!Number.isFinite(price) || price <= 0) {
      results.push({
        passed: false,
        checkName: 'trade-price-invalid',
        message: 'Trade price must be a positive finite number',
        severity: 'error',
        details: { received: trade.price, parsed: price },
        timestamp: Date.now(),
      });
    }

    const quantity = Number(trade.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      results.push({
        passed: false,
        checkName: 'trade-quantity-invalid',
        message: 'Trade quantity must be a positive finite number',
        severity: 'error',
        details: { received: trade.quantity, parsed: quantity },
        timestamp: Date.now(),
      });
    }

    // 时间戳检查
    const eventTime = Number(trade.eventTime);
    if (!Number.isFinite(eventTime) || eventTime <= 0) {
      results.push({
        passed: false,
        checkName: 'trade-timestamp-invalid',
        message: 'Trade eventTime must be a valid positive timestamp',
        severity: 'error',
        details: { received: trade.eventTime, parsed: eventTime },
        timestamp: Date.now(),
      });
    } else if (eventTime > Date.now() + 60000) {
      // 时间戳不能超过当前时间1分钟
      results.push({
        passed: false,
        checkName: 'trade-timestamp-future',
        message: 'Trade eventTime cannot be in the future (>1min)',
        severity: 'warning',
        details: { received: eventTime, now: Date.now() },
        timestamp: Date.now(),
      });
    }

    if (results.length === 0) {
      results.push({
        passed: true,
        checkName: 'trade-valid',
        message: 'Trade data is valid',
        severity: 'info',
        timestamp: Date.now(),
      });
    }

    return results;
  }
}

/**
 * 订单簿数据验证
 */
export class OrderbookDataValidator {
  static validatePriceLevel(level: unknown): boolean {
    return (
      Array.isArray(level) &&
      level.length === 2 &&
      typeof level[0] === 'number' &&
      typeof level[1] === 'number' &&
      Number.isFinite(level[0]) &&
      Number.isFinite(level[1]) &&
      level[0] > 0 &&
      level[1] > 0
    );
  }

  static validateDeltaPriceLevel(level: unknown): boolean {
    return (
      Array.isArray(level) &&
      level.length === 2 &&
      typeof level[0] === 'number' &&
      typeof level[1] === 'number' &&
      Number.isFinite(level[0]) &&
      Number.isFinite(level[1]) &&
      level[0] > 0 &&
      level[1] >= 0
    );
  }

  static validateOrderbook(orderbook: {
    exchange?: string;
    symbol?: string;
    asks?: unknown;
    bids?: unknown;
    eventTime?: unknown;
    updateType?: string;
  }): QualityCheckResult[] {
    const results: QualityCheckResult[] = [];

    // 必需字段检查
    if (!orderbook.exchange || typeof orderbook.exchange !== 'string') {
      results.push({
        passed: false,
        checkName: 'orderbook-exchange-required',
        message: 'Orderbook must have a valid exchange string',
        severity: 'error',
        details: { received: orderbook.exchange },
        timestamp: Date.now(),
      });
    }

    if (!orderbook.symbol || typeof orderbook.symbol !== 'string') {
      results.push({
        passed: false,
        checkName: 'orderbook-symbol-required',
        message: 'Orderbook must have a valid symbol string',
        severity: 'error',
        details: { received: orderbook.symbol },
        timestamp: Date.now(),
      });
    }

    if (orderbook.updateType && !['snapshot', 'delta'].includes(orderbook.updateType)) {
      results.push({
        passed: false,
        checkName: 'orderbook-updatetype-invalid',
        message: 'Orderbook updateType must be snapshot or delta',
        severity: 'error',
        details: { received: orderbook.updateType },
        timestamp: Date.now(),
      });
    }

    // 价格档位检查
    if (!Array.isArray(orderbook.asks)) {
      results.push({
        passed: false,
        checkName: 'orderbook-asks-invalid',
        message: 'Orderbook asks must be an array',
        severity: 'error',
        details: { received: typeof orderbook.asks },
        timestamp: Date.now(),
      });
    } else if (orderbook.asks.length === 0 && orderbook.updateType !== 'delta') {
      results.push({
        passed: false,
        checkName: 'orderbook-asks-empty',
        message: 'Orderbook asks array cannot be empty',
        severity: 'error',
        details: { received: orderbook.asks.length },
        timestamp: Date.now(),
      });
    } else {
      const validateLevel = orderbook.updateType === 'delta' ? this.validateDeltaPriceLevel : this.validatePriceLevel;
      const invalidAsks = orderbook.asks.filter((level) => !validateLevel(level));
      if (invalidAsks.length > 0) {
        results.push({
          passed: false,
          checkName: 'orderbook-asks-format',
          message: `${invalidAsks.length} invalid ask price levels found`,
          severity: 'error',
          details: { totalAsks: orderbook.asks.length, invalidCount: invalidAsks.length },
          timestamp: Date.now(),
        });
      }
    }

    if (!Array.isArray(orderbook.bids)) {
      results.push({
        passed: false,
        checkName: 'orderbook-bids-invalid',
        message: 'Orderbook bids must be an array',
        severity: 'error',
        details: { received: typeof orderbook.bids },
        timestamp: Date.now(),
      });
    } else if (orderbook.bids.length === 0 && orderbook.updateType !== 'delta') {
      results.push({
        passed: false,
        checkName: 'orderbook-bids-empty',
        message: 'Orderbook bids array cannot be empty',
        severity: 'error',
        details: { received: orderbook.bids.length },
        timestamp: Date.now(),
      });
    } else {
      const validateLevel = orderbook.updateType === 'delta' ? this.validateDeltaPriceLevel : this.validatePriceLevel;
      const invalidBids = orderbook.bids.filter((level) => !validateLevel(level));
      if (invalidBids.length > 0) {
        results.push({
          passed: false,
          checkName: 'orderbook-bids-format',
          message: `${invalidBids.length} invalid bid price levels found`,
          severity: 'error',
          details: { totalBids: orderbook.bids.length, invalidCount: invalidBids.length },
          timestamp: Date.now(),
        });
      }
    }

    // 检查价差（确保最低卖价 > 最高买价）
    if (
      orderbook.updateType !== 'delta' &&
      Array.isArray(orderbook.asks) &&
      orderbook.asks.length > 0 &&
      Array.isArray(orderbook.bids) &&
      orderbook.bids.length > 0
    ) {
      const minAsk = Math.min(...orderbook.asks.map((level: any) => level[0]));
      const maxBid = Math.max(...orderbook.bids.map((level: any) => level[0]));
      if (maxBid >= minAsk) {
        results.push({
          passed: false,
          checkName: 'orderbook-inverted-spread',
          message: `Inverted spread detected: max bid (${maxBid}) >= min ask (${minAsk})`,
          severity: 'error',
          details: { maxBid, minAsk },
          timestamp: Date.now(),
        });
      }
    }

    // 时间戳检查
    const eventTime = Number(orderbook.eventTime);
    if (!Number.isFinite(eventTime) || eventTime <= 0) {
      results.push({
        passed: false,
        checkName: 'orderbook-timestamp-invalid',
        message: 'Orderbook eventTime must be a valid positive timestamp',
        severity: 'error',
        details: { received: orderbook.eventTime, parsed: eventTime },
        timestamp: Date.now(),
      });
    }

    if (results.length === 0) {
      results.push({
        passed: true,
        checkName: 'orderbook-valid',
        message: 'Orderbook data is valid',
        severity: 'info',
        timestamp: Date.now(),
      });
    }

    return results;
  }
}

/**
 * 时间序列数据一致性检查
 */
export class TimeSeriesConsistencyChecker {
  private lastEventTime = new Map<string, number>();

  /**
   * 检查事件时间是否单调递增
   * 只告警：写入失败后的重试和补缺口都会晚到，拦截会丢掉真实数据
   */
  checkMonotonicity(exchange: string, symbol: string, eventTime: number): QualityCheckResult {
    const key = `${exchange}:${symbol}`;
    const lastTime = this.lastEventTime.get(key) || 0;

    if (eventTime < lastTime) {
      return {
        passed: false,
        checkName: 'timestamp-monotonicity',
        message: `Event timestamp went backwards: ${lastTime} -> ${eventTime}`,
        severity: 'warning',
        details: { exchange, symbol, lastTime, eventTime },
        timestamp: Date.now(),
      };
    }

    if (eventTime === lastTime) {
      return {
        passed: true,
        checkName: 'timestamp-duplicate',
        message: 'Timestamp matches the previous event; multiple market events may share a millisecond',
        severity: 'info',
        details: { exchange, symbol, eventTime },
        timestamp: Date.now(),
      };
    }

    this.lastEventTime.set(key, eventTime);
    return {
      passed: true,
      checkName: 'timestamp-monotonicity',
      message: 'Timestamp is monotonically increasing',
      severity: 'info',
      timestamp: Date.now(),
    };
  }

  /**
   * 检查事件时间间隔是否异常
   */
  checkEventInterval(exchange: string, symbol: string, eventTime: number, maxIntervalMs = 60000): QualityCheckResult {
    const key = `${exchange}:${symbol}`;
    const lastTime = this.lastEventTime.get(key) || eventTime;
    const interval = eventTime - lastTime;

    this.lastEventTime.set(key, eventTime);

    if (interval > maxIntervalMs) {
      return {
        passed: false,
        checkName: 'event-interval-gap',
        message: `Gap in events detected: ${interval}ms (threshold: ${maxIntervalMs}ms)`,
        severity: 'warning',
        details: { exchange, symbol, interval, threshold: maxIntervalMs },
        timestamp: Date.now(),
      };
    }

    return {
      passed: true,
      checkName: 'event-interval',
      message: 'Event interval is within acceptable range',
      severity: 'info',
      timestamp: Date.now(),
    };
  }

  reset(): void {
    this.lastEventTime.clear();
  }
}

// Keep a fixed FIFO window during replay; QuestDB enforces durable deduplication.
const recentIdLimit = 100000;

class RecentIds {
  private readonly ids = new Set<string>();
  private readonly slots: string[] = [];
  private next = 0;

  remember(key: string): boolean {
    if (this.ids.has(key)) return false;
    if (this.slots.length === recentIdLimit) this.ids.delete(this.slots[this.next]);
    this.slots[this.next] = key;
    this.next = (this.next + 1) % recentIdLimit;
    this.ids.add(key);
    return true;
  }

  clear(): void {
    this.ids.clear();
    this.slots.length = 0;
    this.next = 0;
  }
}

/**
 * 数据完整性检查
 */
export class DataCompletenessChecker {
  private readonly seenTradeIds = new RecentIds();

  private readonly seenOrderbookSequences = new RecentIds();

  /**
   * 检查trade ID是否重复
   * 只告警：见过的 ID 不代表已写入，去重由 QuestDB 的 UPSERT KEYS 负责
   */
  checkTradeIdDuplicate(exchange: string, symbol: string, tradeId: string): QualityCheckResult {
    const key = `${exchange}:${symbol}:${tradeId}`;

    if (!this.seenTradeIds.remember(key)) {
      return {
        passed: false,
        checkName: 'trade-id-duplicate',
        message: 'Duplicate trade ID detected',
        severity: 'warning',
        details: { exchange, symbol, tradeId },
        timestamp: Date.now(),
      };
    }

    return {
      passed: true,
      checkName: 'trade-id-unique',
      message: 'Trade ID is unique',
      severity: 'info',
      timestamp: Date.now(),
    };
  }

  /**
   * 检查orderbook序列号是否连续
   */
  checkOrderbookSequence(exchange: string, symbol: string, sequence?: number): QualityCheckResult {
    if (sequence === undefined) {
      return {
        passed: true,
        checkName: 'orderbook-sequence-optional',
        message: 'Orderbook sequence is optional',
        severity: 'info',
        timestamp: Date.now(),
      };
    }

    if (!this.seenOrderbookSequences.remember(`${exchange}:${symbol}:${sequence}`)) {
      return {
        passed: false,
        checkName: 'orderbook-sequence-duplicate',
        message: 'Duplicate orderbook sequence detected',
        severity: 'warning',
        details: { exchange, symbol, sequence },
        timestamp: Date.now(),
      };
    }

    return {
      passed: true,
      checkName: 'orderbook-sequence-valid',
      message: 'Orderbook sequence is valid',
      severity: 'info',
      timestamp: Date.now(),
    };
  }

  reset(): void {
    this.seenTradeIds.clear();
    this.seenOrderbookSequences.clear();
  }
}

/**
 * 数据质量报告生成器
 */
export class DataQualityReportGenerator {
  private results: QualityCheckResult[] = [];

  addResult(result: QualityCheckResult): void {
    this.results.push(result);
  }

  addResults(results: QualityCheckResult[]): void {
    this.results.push(...results);
  }

  generate(): DataQualityReport {
    const passedChecks = this.results.filter((r) => r.passed).length;
    const failedChecks = this.results.filter((r) => !r.passed && r.severity === 'error').length;
    const warnings = this.results.filter((r) => !r.passed && r.severity === 'warning').length;

    const summary = `检查结果: ${passedChecks}/${this.results.length}通过, ${failedChecks}错误, ${warnings}警告`;

    return {
      timestamp: Date.now(),
      totalChecks: this.results.length,
      passedChecks,
      failedChecks,
      warnings,
      results: this.results,
      summary,
    };
  }

  logReport(): void {
    const report = this.generate();
    logger.info(`数据质量检查报告: ${report.summary}`);

    const errors = this.results.filter((r) => r.severity === 'error');
    if (errors.length > 0) {
      logger.error(`发现 ${errors.length} 个错误`, { errors: errors.map((e) => e.checkName) });
    }

    const warnings = this.results.filter((r) => r.severity === 'warning');
    if (warnings.length > 0) {
      logger.warn(`发现 ${warnings.length} 个警告`, { warnings: warnings.map((w) => w.checkName) });
    }
  }

  reset(): void {
    this.results = [];
  }
}

/**
 * 数据异常检测
 */
export class DataAnomalyDetector {
  private priceHistory = new Map<string, number[]>();

  private volumeHistory = new Map<string, number[]>();

  private windowSize = 100;

  /**
   * 检查价格是否异常（通过标准差）
   */
  detectPriceAnomaly(exchange: string, symbol: string, price: number): QualityCheckResult {
    const key = `${exchange}:${symbol}`;
    if (!this.priceHistory.has(key)) {
      this.priceHistory.set(key, []);
    }

    const history = this.priceHistory.get(key)!;
    history.push(price);
    if (history.length > this.windowSize) history.shift();

    if (history.length < 10) {
      return {
        passed: true,
        checkName: 'price-anomaly-insufficient-data',
        message: 'Insufficient historical data for anomaly detection',
        severity: 'info',
        timestamp: Date.now(),
      };
    }

    const mean = history.reduce((a, b) => a + b, 0) / history.length;
    const variance = history.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / history.length;
    const stdDev = Math.sqrt(variance);

    // 如果价格超过 ±3 标准差，标记为异常
    const zScore = Math.abs((price - mean) / stdDev);
    if (zScore > 3) {
      return {
        passed: false,
        checkName: 'price-anomaly-detected',
        message: `Price anomaly detected (z-score: ${zScore.toFixed(2)})`,
        severity: 'warning',
        details: {
          exchange,
          symbol,
          price,
          mean: mean.toFixed(8),
          stdDev: stdDev.toFixed(8),
          zScore: zScore.toFixed(2),
        },
        timestamp: Date.now(),
      };
    }

    return {
      passed: true,
      checkName: 'price-normal',
      message: 'Price is within normal range',
      severity: 'info',
      timestamp: Date.now(),
    };
  }

  /**
   * 检查成交量是否异常
   */
  detectVolumeAnomaly(exchange: string, symbol: string, quantity: number): QualityCheckResult {
    const key = `${exchange}:${symbol}`;
    if (!this.volumeHistory.has(key)) {
      this.volumeHistory.set(key, []);
    }

    const history = this.volumeHistory.get(key)!;

    if (history.length < 10) {
      history.push(quantity);
      if (history.length > this.windowSize) history.shift();
      return {
        passed: true,
        checkName: 'volume-anomaly-insufficient-data',
        message: 'Insufficient historical data for anomaly detection',
        severity: 'info',
        timestamp: Date.now(),
      };
    }

    // Calculate max BEFORE adding current value to detect anomalies correctly
    const maxQty = Math.max(...history);
    const ratio = quantity / maxQty;

    // If volume exceeds historical max by more than 10x, mark as anomaly
    if (ratio > 10) {
      history.push(quantity);
      if (history.length > this.windowSize) history.shift();
      return {
        passed: false,
        checkName: 'volume-anomaly-detected',
        message: `Volume anomaly detected (ratio to max: ${ratio.toFixed(2)})`,
        severity: 'warning',
        details: {
          exchange,
          symbol,
          quantity,
          historicalMax: maxQty,
          ratio: ratio.toFixed(2),
        },
        timestamp: Date.now(),
      };
    }

    history.push(quantity);
    if (history.length > this.windowSize) history.shift();

    return {
      passed: true,
      checkName: 'volume-normal',
      message: 'Volume is within normal range',
      severity: 'info',
      timestamp: Date.now(),
    };
  }

  reset(): void {
    this.priceHistory.clear();
    this.volumeHistory.clear();
  }
}
