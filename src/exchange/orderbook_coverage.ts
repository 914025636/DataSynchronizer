type Levels = ArrayLike<ArrayLike<unknown>>;
type Book = { asks: Levels; bids: Levels };

const priceAt = (levels: Levels, rank: number): number => Number(levels[rank - 1][0]);

/**
 * Binance streams changes only, so a level outside the downloaded snapshot stays unknown until it changes.
 * This tracks up to which price every level is known, to tell when the book must be downloaded again.
 */
export class OrderbookCoverage {
  private ask = Infinity;

  private bid = -Infinity;

  constructor(private readonly depth: number, book: Book) {
    // Changes merged right after the snapshot already add single levels beyond it, so its far end is not trusted
    const rank = Math.floor(depth * 0.9);
    if (book.asks.length >= rank) this.ask = priceAt(book.asks, rank);
    if (book.bids.length >= rank) this.bid = priceAt(book.bids, rank);
  }

  // True while the best `rank` levels of both sides are complete
  covers(book: Book, rank: number): boolean {
    const { asks, bids } = book;
    // A full side has dropped the levels beyond its last one
    if (asks.length >= this.depth) this.ask = Math.min(this.ask, priceAt(asks, this.depth));
    if (bids.length >= this.depth) this.bid = Math.max(this.bid, priceAt(bids, this.depth));
    return (
      (this.ask === Infinity || (asks.length >= rank && priceAt(asks, rank) <= this.ask)) &&
      (this.bid === -Infinity || (bids.length >= rank && priceAt(bids, rank) >= this.bid))
    );
  }
}
