import { OrderbookCoverage } from '../exchange/orderbook_coverage';

const levels = (count: number, best: number, step: number): number[][] =>
  Array.from({ length: count }, (_, index) => [best + index * step, 1]);

describe('OrderbookCoverage', () => {
  it('covers the stored levels until the price has moved towards the unknown range', () => {
    const bids = levels(100, 1000, -1);
    const coverage = new OrderbookCoverage(100, { asks: levels(100, 1001, 1), bids });

    expect(coverage.covers({ asks: levels(100, 1001, 1), bids }, 75)).toBe(true);
    expect(coverage.covers({ asks: levels(100, 1016, 1), bids }, 75)).toBe(true);
    expect(coverage.covers({ asks: levels(100, 1017, 1), bids }, 75)).toBe(false);
  });

  it('does not trust single levels that were added beyond the downloaded ones', () => {
    const asks = [...levels(95, 1001, 1), [5000, 1], [6000, 1], [7000, 1], [8000, 1], [9000, 1]];
    const bids = levels(100, 1000, -1);
    const coverage = new OrderbookCoverage(100, { asks, bids });

    expect(coverage.covers({ asks: [...levels(70, 1026, 1), ...levels(30, 5000, 100)], bids }, 75)).toBe(false);
  });

  it('forgets levels that a full side has dropped', () => {
    const asks = levels(100, 1001, 1);
    const coverage = new OrderbookCoverage(100, { asks, bids: levels(100, 1000, -1) });

    // Fifty better bids push the fifty worst ones out, then disappear again
    expect(coverage.covers({ asks, bids: levels(100, 1000.5, -0.5) }, 75)).toBe(true);
    expect(coverage.covers({ asks, bids: levels(80, 1000, -1) }, 75)).toBe(false);
  });

  it('trusts a book with fewer levels than requested', () => {
    const coverage = new OrderbookCoverage(100, { asks: levels(20, 1001, 1), bids: levels(20, 1000, -1) });
    expect(coverage.covers({ asks: levels(5, 3000, 1), bids: levels(5, 2999, -1) }, 75)).toBe(true);
  });
});
