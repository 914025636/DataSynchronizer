import { logger } from '../logger';
import {
  DataAnomalyDetector,
  DataCompletenessChecker,
  OrderbookDataValidator,
  QualityCheckResult,
  TimeSeriesConsistencyChecker,
  TradeDataValidator,
} from './data_quality_checker';

/**
 * 数据质量监控配置
 */
export type DataQualityConfig = {
  enableValidation?: boolean;
  enableConsistencyChecks?: boolean;
  enableCompletenessChecks?: boolean;
  enableAnomalyDetection?: boolean;
  logInterval?: number; // 多久生成一次报告（毫秒）
  failureThreshold?: number; // 失败率阈值，超过该值触发警告
};

/**
 * 数据质量监控统计
 */
type QualityStats = {
  totalEvents: number;
  validEvents: number;
  invalidEvents: number;
  eventsWithWarnings: number;
  errorsByType: Map<string, number>;
  warningsByType: Map<string, number>;
};

const describeCounts = (counts: Map<string, number>): string =>
  Array.from(counts, ([type, count]) => `${type}: ${count}`).join(', ');

/**
 * 数据质量监控器 - 集成所有检查逻辑
 */
export class DataQualityMonitor {
  private config: Required<DataQualityConfig>;

  private stats: QualityStats;

  private checkCounts = { totalChecks: 0, passedChecks: 0, failedChecks: 0, warnings: 0 };

  // Trades and books of one symbol arrive interleaved, each with its own timeline.
  private tradeConsistencyChecker = new TimeSeriesConsistencyChecker();

  private orderbookConsistencyChecker = new TimeSeriesConsistencyChecker();

  private completenessChecker: DataCompletenessChecker;

  private anomalyDetector: DataAnomalyDetector;

  private reportTimer: NodeJS.Timeout | null = null;

  private reportedErrors = '';

  private reportedWarnings = '';

  constructor(config: DataQualityConfig = {}) {
    this.config = {
      enableValidation: config.enableValidation ?? true,
      enableConsistencyChecks: config.enableConsistencyChecks ?? true,
      enableCompletenessChecks: config.enableCompletenessChecks ?? true,
      enableAnomalyDetection: config.enableAnomalyDetection ?? true,
      logInterval: config.logInterval ?? 60000, // 每分钟生成一次报告
      failureThreshold: config.failureThreshold ?? 0.01, // 1%
    };

    this.stats = {
      totalEvents: 0,
      validEvents: 0,
      invalidEvents: 0,
      eventsWithWarnings: 0,
      errorsByType: new Map(),
      warningsByType: new Map(),
    };

    this.completenessChecker = new DataCompletenessChecker();
    this.anomalyDetector = new DataAnomalyDetector();
  }

  /**
   * 启动定期报告生成
   */
  start(): void {
    if (this.reportTimer) return;

    this.reportTimer = setInterval(() => {
      this.generateReport();
    }, this.config.logInterval);

    logger.info('Data quality monitor started', {
      config: this.config,
    });
  }

  /**
   * 停止定期报告
   */
  stop(): void {
    if (this.reportTimer) {
      clearInterval(this.reportTimer);
      this.reportTimer = null;
    }
    logger.info('Data quality monitor stopped');
  }

  /**
   * 验证交易数据并返回检查结果
   */
  validateTrade(trade: {
    exchange?: string;
    symbol?: string;
    side?: string;
    price?: unknown;
    quantity?: unknown;
    tradeId?: string;
    eventTime?: unknown;
  }): {
    isValid: boolean;
    hasWarnings: boolean;
    results: QualityCheckResult[];
  } {
    this.stats.totalEvents++;
    const results: QualityCheckResult[] = [];

    // 1. 格式和范围检查
    if (this.config.enableValidation) {
      results.push(...TradeDataValidator.validateTrade(trade));
    }

    // 2. 一致性检查
    if (this.config.enableConsistencyChecks && trade.exchange && trade.symbol && trade.eventTime) {
      results.push(
        this.tradeConsistencyChecker.checkMonotonicity(trade.exchange, trade.symbol, Number(trade.eventTime)),
      );
      results.push(
        this.tradeConsistencyChecker.checkEventInterval(trade.exchange, trade.symbol, Number(trade.eventTime), 60000),
      );
    }

    // 3. 完整性检查
    if (this.config.enableCompletenessChecks && trade.exchange && trade.symbol && trade.tradeId) {
      results.push(this.completenessChecker.checkTradeIdDuplicate(trade.exchange, trade.symbol, trade.tradeId));
    }

    // 4. 异常检测
    if (
      this.config.enableAnomalyDetection &&
      trade.exchange &&
      trade.symbol &&
      trade.price &&
      trade.quantity
    ) {
      results.push(this.anomalyDetector.detectPriceAnomaly(trade.exchange, trade.symbol, Number(trade.price)));
      results.push(this.anomalyDetector.detectVolumeAnomaly(trade.exchange, trade.symbol, Number(trade.quantity)));
    }

    this.recordResults(results);
    const isValid = results.every((r) => r.passed);
    const hasWarnings = results.some((r) => !r.passed && r.severity === 'warning');

    if (isValid) {
      this.stats.validEvents++;
    } else {
      this.stats.invalidEvents++;
    }

    if (hasWarnings) {
      this.stats.eventsWithWarnings++;
    }

    return { isValid, hasWarnings, results };
  }

  /**
   * 验证订单簿数据
   */
  validateOrderbook(orderbook: {
    exchange?: string;
    symbol?: string;
    asks?: unknown;
    bids?: unknown;
    eventTime?: unknown;
    updateType?: string;
    sequence?: number;
  }): {
    isValid: boolean;
    hasWarnings: boolean;
    results: QualityCheckResult[];
  } {
    this.stats.totalEvents++;
    const results: QualityCheckResult[] = [];

    // 1. 格式和范围检查
    if (this.config.enableValidation) {
      results.push(...OrderbookDataValidator.validateOrderbook(orderbook));
    }

    // 2. 一致性检查
    if (this.config.enableConsistencyChecks && orderbook.exchange && orderbook.symbol && orderbook.eventTime) {
      results.push(
        this.orderbookConsistencyChecker.checkMonotonicity(
          orderbook.exchange,
          orderbook.symbol,
          Number(orderbook.eventTime),
        ),
      );
    }

    // 3. 完整性检查
    if (this.config.enableCompletenessChecks && orderbook.exchange && orderbook.symbol) {
      results.push(
        this.completenessChecker.checkOrderbookSequence(orderbook.exchange, orderbook.symbol, orderbook.sequence),
      );
    }

    this.recordResults(results);
    const isValid = results.every((r) => r.passed);
    const hasWarnings = results.some((r) => !r.passed && r.severity === 'warning');

    if (isValid) {
      this.stats.validEvents++;
    } else {
      this.stats.invalidEvents++;
    }

    if (hasWarnings) {
      this.stats.eventsWithWarnings++;
    }

    return { isValid, hasWarnings, results };
  }

  /**
   * 记录检查结果统计
   */
  private recordResults(results: QualityCheckResult[]): void {
    this.checkCounts.totalChecks += results.length;
    for (const result of results) {
      if (result.passed) {
        this.checkCounts.passedChecks++;
      } else if (result.severity === 'error') {
        this.checkCounts.failedChecks++;
        const counts = this.stats.errorsByType;
        counts.set(result.checkName, (counts.get(result.checkName) || 0) + 1);
      } else if (result.severity === 'warning') {
        this.checkCounts.warnings++;
        const counts = this.stats.warningsByType;
        counts.set(result.checkName, (counts.get(result.checkName) || 0) + 1);
      }
    }
  }

  /**
   * 生成和输出报告
   */
  private generateReport(): void {
    const report = this.checkCounts;

    if (report.totalChecks === 0) return;

    const failureRate = report.failedChecks / report.totalChecks;
    const warningRate = report.warnings / report.totalChecks;

    logger.info('数据质量检查报告', {
      总检查数: report.totalChecks,
      通过数: report.passedChecks,
      失败数: report.failedChecks,
      警告数: report.warnings,
      失败率: `${(failureRate * 100).toFixed(2)}%`,
      警告率: `${(warningRate * 100).toFixed(2)}%`,
    });

    // 如果失败率超过阈值，发出警告
    if (failureRate > this.config.failureThreshold) {
      logger.warn('数据质量下降: 失败率超过阈值', {
        失败率: failureRate,
        阈值: this.config.failureThreshold,
        总事件数: this.stats.totalEvents,
        有效事件数: this.stats.validEvents,
        无效事件数: this.stats.invalidEvents,
        有警告事件数: this.stats.eventsWithWarnings,
      });
    }

    // 累计数没有变化时不重复输出
    const errors = describeCounts(this.stats.errorsByType);
    if (errors !== this.reportedErrors) logger.error(`错误统计（累计）: ${errors}`);
    this.reportedErrors = errors;

    const warnings = describeCounts(this.stats.warningsByType);
    if (warnings !== this.reportedWarnings) logger.warn(`警告统计（累计）: ${warnings}`);
    this.reportedWarnings = warnings;
  }

  /**
   * 获取当前统计信息
   */
  getStats(): QualityStats & { failureRate: number; warningRate: number } {
    const failureRate =
      this.stats.totalEvents > 0 ? this.stats.invalidEvents / this.stats.totalEvents : 0;
    const warningRate =
      this.stats.totalEvents > 0 ? this.stats.eventsWithWarnings / this.stats.totalEvents : 0;

    return {
      ...this.stats,
      failureRate,
      warningRate,
    };
  }

  /**
   * 重置统计信息
   */
  resetStats(): void {
    this.stats = {
      totalEvents: 0,
      validEvents: 0,
      invalidEvents: 0,
      eventsWithWarnings: 0,
      errorsByType: new Map(),
      warningsByType: new Map(),
    };
    this.checkCounts = { totalChecks: 0, passedChecks: 0, failedChecks: 0, warnings: 0 };
    this.tradeConsistencyChecker.reset();
    this.orderbookConsistencyChecker.reset();
    this.completenessChecker.reset();
    this.anomalyDetector.reset();
  }
}
