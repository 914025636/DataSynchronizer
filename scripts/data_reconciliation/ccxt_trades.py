from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple
from urllib.parse import urlencode

from .models import FetchEvidence, FetchResult, Trade


SUPPORTED_EXCHANGES = {"binance", "okx", "bybit", "gate", "coinbase"}


@dataclass(frozen=True)
class PaginationPolicy:
    default_limit: int
    historical_since_supported: bool


POLICIES = {
    "okx": PaginationPolicy(100, True),
    "bybit": PaginationPolicy(1000, False),
    "gate": PaginationPolicy(1000, True),
    "coinbase": PaginationPolicy(100, True),
}

# Leaves most of the request limit to the recorder, which shares it
BINANCE_PAGE_DELAY_SECONDS = 1.5
BINANCE_PAGE_LIMITS = {"spot": 1000, "linear": 500}
# Raw trades can carry slightly later times than the aggregate they belong to
BINANCE_BOUNDARY_PAD_MS = 5_000
# Contracts reject a longer range of aggregate trades
BINANCE_AGGREGATE_RANGE_MS = 3_599_000


class TradeFetchError(RuntimeError):
    pass


def create_exchange(exchange_id: str, symbol: str, proxy: Optional[str] = None, binance_api_key: Optional[str] = None) -> Any:
    try:
        import ccxt  # type: ignore
    except ImportError as exc:
        raise TradeFetchError("Install ccxt from scripts/requirements-data-quality.txt") from exc

    if exchange_id not in SUPPORTED_EXCHANGES or not hasattr(ccxt, exchange_id):
        raise TradeFetchError(f"Unsupported exchange: {exchange_id}")
    options: Dict[str, Any] = {"enableRateLimit": True}
    if proxy:
        options["httpsProxy"] = proxy
    if exchange_id == "binance":
        # Spot and contracts use different hosts, and only one of them is needed
        options["options"] = {"fetchMarkets": {"types": ["linear" if ":" in symbol else "spot"]}}
        if binance_api_key:
            options["apiKey"] = binance_api_key
    return getattr(ccxt, exchange_id)(options)


def fetch_trade_window(
    exchange: Any,
    exchange_id: str,
    symbol: str,
    start_ms: int,
    end_ms: int,
    limit: Optional[int] = None,
    max_pages: int = 100,
    params: Optional[Mapping[str, Any]] = None,
    retries: int = 3,
) -> FetchResult:
    _with_retry("loadMarkets", exchange.load_markets, retries)
    if symbol not in exchange.markets:
        raise TradeFetchError(f"Unknown symbol for {exchange_id}: {symbol}")
    if not exchange.has.get("fetchTrades"):
        raise TradeFetchError(f"{exchange_id} does not support fetchTrades")

    market = exchange.markets[symbol]
    market_type = "linear" if market.get("swap") and market.get("linear") else "spot" if market.get("spot") else "unsupported"
    if market_type == "unsupported":
        raise TradeFetchError(f"Only spot and linear markets are supported: {symbol}")
    if exchange_id == "binance":
        return _fetch_binance_window(exchange, symbol, market["id"], market_type, start_ms, end_ms, limit, max_pages, retries)

    policy = POLICIES[exchange_id]
    page_limit = limit or policy.default_limit
    request_params = dict(params or {})
    cursor = start_ms
    pages = 0
    raw_count = 0
    seen: Dict[Tuple[str, str, str], Trade] = {}
    source_complete = False
    reason = "max_pages_reached"

    while pages < max_pages and cursor < end_ms:
        page = _with_retry("fetchTrades", lambda: exchange.fetch_trades(symbol, cursor, page_limit, dict(request_params)), retries)
        pages += 1
        raw_count += len(page)
        normalized = sorted(
            (_normalize_trade(item, exchange_id, symbol) for item in page),
            key=lambda trade: (trade.timestamp, trade.trade_id),
        )

        for trade in normalized:
            if start_ms <= trade.timestamp < end_ms:
                existing = seen.get(trade.business_key)
                if existing is not None and existing.payload != trade.payload:
                    raise TradeFetchError(f"Conflicting source payload for trade id {trade.trade_id}")
                seen[trade.business_key] = trade

        end_boundary_observed = any(trade.timestamp >= end_ms for trade in normalized)
        start_boundary_observed = bool(normalized) and normalized[0].timestamp <= start_ms
        if end_boundary_observed:
            source_complete = policy.historical_since_supported or start_boundary_observed
            reason = "window_boundaries_observed" if source_complete else "exchange_only_exposes_recent_trades"
            break
        if not normalized:
            if pages > 1 and policy.historical_since_supported:
                source_complete = True
                reason = "empty_page_after_advancing_cursor"
            else:
                reason = "empty_first_page_does_not_prove_history_complete"
            break

        last_timestamp = normalized[-1].timestamp
        if last_timestamp < cursor:
            reason = "exchange_ignored_since_cursor"
            break
        if len(normalized) >= page_limit:
            reason = "native_cursor_required_at_full_page_boundary"
            break
        next_cursor = last_timestamp + 1
        if next_cursor <= cursor:
            reason = "cursor_did_not_advance"
            break
        cursor = next_cursor

    trades = tuple(sorted(seen.values(), key=lambda trade: (trade.timestamp, trade.trade_id)))
    evidence = FetchEvidence(
        exchange=exchange_id,
        symbol=symbol,
        market_type=market_type,
        pages=pages,
        raw_trades=raw_count,
        unique_trades=len(trades),
        source_complete=source_complete,
        reason=reason,
        first_timestamp=trades[0].timestamp if trades else None,
        last_timestamp=trades[-1].timestamp if trades else None,
    )
    return FetchResult(trades, evidence)


def _fetch_binance_window(
    exchange: Any,
    symbol: str,
    market_id: str,
    market_type: str,
    start_ms: int,
    end_ms: int,
    limit: Optional[int],
    max_pages: int,
    retries: int,
) -> FetchResult:
    """Pages raw trades by ID, as the recorder stores them. CCXT's fetch_trades returns aggregate
    trades, whose IDs and quantities differ, so storing those would count the volume twice."""
    if market_type == "linear" and not exchange.apiKey:
        raise TradeFetchError("Binance serves the raw trades of contracts only with BINANCE_API_KEY")
    page_limit = min(limit or BINANCE_PAGE_LIMITS[market_type], BINANCE_PAGE_LIMITS[market_type])
    window: Dict[int, Trade] = {}
    pages = 0
    raw_count = 0
    source_complete = False
    reason = "max_pages_reached"

    next_id = _first_binance_trade_id(exchange, market_id, market_type, start_ms, end_ms, retries)
    if next_id is None:
        reason = "no_trades_in_window"
    while next_id is not None and pages < max_pages:
        if pages > 0:
            time.sleep(BINANCE_PAGE_DELAY_SECONDS)
        page = _fetch_binance_page(exchange, symbol, market_id, market_type, next_id, page_limit, retries)
        pages += 1
        raw_count += len(page)
        window.update((trade_id, trade) for trade_id, trade in page if start_ms <= trade.timestamp < end_ms)
        if not page or page[-1][1].timestamp >= end_ms + BINANCE_BOUNDARY_PAD_MS:
            source_complete = True
            reason = "window_boundaries_observed" if page else "newest_trade_reached"
            break
        next_id = page[-1][0] + 1

    trades = tuple(window[trade_id] for trade_id in sorted(window))
    evidence = FetchEvidence(
        exchange="binance",
        symbol=symbol,
        market_type=market_type,
        pages=pages,
        raw_trades=raw_count,
        unique_trades=len(trades),
        source_complete=source_complete,
        reason=reason,
        first_timestamp=trades[0].timestamp if trades else None,
        last_timestamp=trades[-1].timestamp if trades else None,
    )
    return FetchResult(trades, evidence)


def _first_binance_trade_id(
    exchange: Any, market_id: str, market_type: str, start_ms: int, end_ms: int, retries: int
) -> Optional[int]:
    """Raw trades cannot be looked up by time, but every aggregate trade names its first raw ID."""
    request = exchange.fapiPublicGetAggTrades if market_type == "linear" else exchange.publicGetAggTrades
    cursor = start_ms - BINANCE_BOUNDARY_PAD_MS
    while cursor < end_ms:
        until = min(cursor + BINANCE_AGGREGATE_RANGE_MS, end_ms)
        query = {"symbol": market_id, "startTime": cursor, "endTime": until, "limit": 1}
        aggregates = _with_retry("aggTrades", lambda: request(query), retries)
        if aggregates:
            return int(aggregates[0]["f"])
        cursor = until
    return None


def _fetch_binance_page(
    exchange: Any, symbol: str, market_id: str, market_type: str, from_id: int, limit: int, retries: int
) -> List[Tuple[int, Trade]]:
    query = {"symbol": market_id, "fromId": from_id, "limit": limit}
    if market_type == "linear":
        rows = _with_retry("historicalTrades", lambda: exchange.fapiPublicGetHistoricalTrades(query), retries)
    elif exchange.apiKey:
        rows = _with_retry("historicalTrades", lambda: exchange.publicGetHistoricalTrades(query), retries)
    else:
        # Binance serves these to anyone, but CCXT refuses to ask without a key
        url = f"{exchange.urls['api']['public']}/historicalTrades?{urlencode(query)}"
        rows = _with_retry("historicalTrades", lambda: exchange.fetch(url), retries)

    page = [(int(row["id"]), _normalize_binance_trade(row, symbol)) for row in rows]
    ids = [trade_id for trade_id, _ in page]
    # Contracts leave out the IDs of fills that are not market trades, spot never skips one
    valid = ids == list(range(from_id, from_id + len(ids))) if market_type == "spot" else (
        ids == sorted(set(ids)) and (not ids or ids[0] >= from_id)
    )
    if not valid:
        raise TradeFetchError(f"Binance did not return the raw trades from ID {from_id} in order")
    return page


def _with_retry(label: str, request: Callable[[], Any], retries: int) -> List[Mapping[str, Any]]:
    last_error: Optional[Exception] = None
    for attempt in range(retries):
        try:
            return list(request())
        except Exception as exc:
            # Further requests prolong the limit, which also hits the recorder
            if type(exc).__name__ in {"DDoSProtection", "RateLimitExceeded"}:
                raise TradeFetchError(f"{label} is rate limited, try again in a few minutes: {exc}") from exc
            last_error = exc
            if attempt + 1 < retries:
                time.sleep(min(2**attempt, 8))
    raise TradeFetchError(f"{label} failed after {retries} attempts: {last_error}")


def _normalize_binance_trade(row: Mapping[str, Any], symbol: str) -> Trade:
    return _normalize_trade(
        {
            "timestamp": row["time"],
            "id": row["id"],
            "side": "sell" if row["isBuyerMaker"] else "buy",
            "price": row["price"],
            "amount": row["qty"],
        },
        "binance",
        symbol,
    )


def _normalize_trade(item: Mapping[str, Any], exchange: str, symbol: str) -> Trade:
    timestamp = item.get("timestamp")
    trade_id = item.get("id")
    side = item.get("side")
    price = item.get("price")
    quantity = item.get("amount")
    if timestamp is None or trade_id in (None, ""):
        raise TradeFetchError("Historical trade is missing timestamp or stable id")
    try:
        timestamp_value = int(timestamp)
        price_value = float(price)
        quantity_value = float(quantity)
    except (TypeError, ValueError) as exc:
        raise TradeFetchError("Historical trade contains invalid numeric fields") from exc
    if side not in {"buy", "sell"}:
        raise TradeFetchError(f"Historical trade has invalid side: {side}")
    if not math.isfinite(price_value) or not math.isfinite(quantity_value) or price_value <= 0 or quantity_value <= 0:
        raise TradeFetchError("Historical trade contains non-positive price or quantity")
    return Trade(timestamp_value, exchange, symbol, str(trade_id), side, price_value, quantity_value)