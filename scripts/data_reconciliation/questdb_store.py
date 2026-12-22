from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Any, Iterable, List, Sequence, Tuple

from .models import OrderbookFrame, OrderbookLevel, QualityInterval, Trade
from .questdb_table_names import questdb_market_tables, quote_identifier


def fetch_trades(client: Any, exchange: str, symbol: str, start_ms: int, end_ms: int) -> Tuple[Trade, ...]:
    table = questdb_market_tables(exchange, symbol).trades_table
    time_column = _time_column(client, table)
    rows = client.query(
        f"SELECT {time_column}, exchange, symbol, trade_id, side, price, quantity FROM {quote_identifier(table)} "
        f"WHERE exchange = %s AND symbol = %s AND {time_column} >= %s AND {time_column} < %s ORDER BY {time_column}",
        (exchange, symbol, _utc_datetime(start_ms), _utc_datetime(end_ms)),
    )
    return tuple(
        Trade(_timestamp_ms(row[0]), str(row[1]), str(row[2]), str(row[3]), str(row[4]), float(row[5]), float(row[6]))
        for row in rows
    )


def fetch_orderbook_frames(client: Any, exchange: str, symbol: str, start_ms: int, end_ms: int) -> Tuple[OrderbookFrame, ...]:
    table_name = questdb_market_tables(exchange, symbol).orderbook_delta_table
    table = quote_identifier(table_name)
    time_column = _time_column(client, table_name)
    anchor_rows = client.query(
        f"SELECT max({time_column}) FROM {table} WHERE exchange = %s AND symbol = %s "
        f"AND update_type = 'snapshot' AND {time_column} < %s",
        (exchange, symbol, _utc_datetime(start_ms)),
    )
    anchor = anchor_rows[0][0] if anchor_rows and anchor_rows[0][0] is not None else _utc_datetime(start_ms)
    rows = client.query(
        f"SELECT {time_column}, update_type, sequence, side, price, qty FROM {table} "
        f"WHERE exchange = %s AND symbol = %s AND {time_column} >= %s AND {time_column} < %s "
        f"ORDER BY {time_column}, sequence",
        (exchange, symbol, anchor, _utc_datetime(end_ms)),
    )
    frames: List[OrderbookFrame] = []
    current_key: Any = None
    current_levels: List[OrderbookLevel] = []
    current_timestamp = 0
    current_type = ""
    current_sequence = None
    for row in rows:
        timestamp = _timestamp_ms(row[0])
        sequence = int(row[2]) if row[2] not in (None, 0) else 0
        key = (timestamp, str(row[1]), sequence)
        if current_key is not None and key != current_key:
            frames.append(OrderbookFrame(current_timestamp, current_type, current_sequence, tuple(current_levels)))
            current_levels = []
        current_key = key
        current_timestamp = timestamp
        current_type = str(row[1])
        current_sequence = sequence
        current_levels.append(OrderbookLevel(str(row[3]), float(row[4]), float(row[5])))
    if current_key is not None:
        frames.append(OrderbookFrame(current_timestamp, current_type, current_sequence, tuple(current_levels)))
    return tuple(frames)


def insert_missing_trades(client: Any, trades: Sequence[Trade]) -> int:
    if not trades:
        return 0
    exchange = trades[0].exchange
    symbol = trades[0].symbol
    if any(trade.exchange != exchange or trade.symbol != symbol for trade in trades):
        raise ValueError("All repair trades must belong to the same exchange and symbol")

    start_ms = min(trade.timestamp for trade in trades)
    end_ms = max(trade.timestamp for trade in trades) + 1
    existing = {trade.business_key: trade for trade in fetch_trades(client, exchange, symbol, start_ms, end_ms)}
    pending: List[Trade] = []
    for trade in trades:
        stored = existing.get(trade.business_key)
        if stored is None:
            pending.append(trade)
        elif stored.payload != trade.payload:
            raise RuntimeError(f"QuestDB contains conflicting payload for trade id {trade.trade_id}")

    table = questdb_market_tables(exchange, symbol).trades_table
    time_column = _time_column(client, table)
    for trade in pending:
        _execute(
            client,
            f"INSERT INTO {quote_identifier(table)} ({time_column}, exchange, symbol, trade_id, side, price, quantity) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s)",
            (_utc_datetime(trade.timestamp), trade.exchange, trade.symbol, trade.trade_id, trade.side, trade.price, trade.quantity),
        )
    _commit(client)
    return len(pending)


def ensure_reconciliation_tables(client: Any) -> None:
    statements = [
        "CREATE TABLE IF NOT EXISTS trades_repair_staging ("
        "timestamp TIMESTAMP, exchange SYMBOL, symbol SYMBOL, trade_id STRING, side SYMBOL, "
        "price DOUBLE, quantity DOUBLE, run_id STRING, fetched_at TIMESTAMP"
        ") TIMESTAMP(timestamp) PARTITION BY DAY WAL",
        "CREATE TABLE IF NOT EXISTS trades_repair ("
        "timestamp TIMESTAMP, exchange SYMBOL, symbol SYMBOL, trade_id STRING, side SYMBOL, "
        "price DOUBLE, quantity DOUBLE, run_id STRING, fetched_at TIMESTAMP"
        ") TIMESTAMP(timestamp) PARTITION BY DAY WAL DEDUP UPSERT KEYS(timestamp, exchange, symbol, trade_id)",
        "CREATE TABLE IF NOT EXISTS orderbook_quality_intervals ("
        "timestamp TIMESTAMP, end_timestamp TIMESTAMP, exchange SYMBOL, symbol SYMBOL, status SYMBOL, "
        "reason SYMBOL, start_sequence LONG, end_sequence LONG, run_id STRING"
        ") TIMESTAMP(timestamp) PARTITION BY DAY WAL",
    ]
    for statement in statements:
        _execute(client, statement)


def insert_repairs(client: Any, trades: Sequence[Trade], run_id: str) -> int:
    if not trades:
        return 0
    existing = {
        str(row[0]): Trade(_timestamp_ms(row[1]), trades[0].exchange, trades[0].symbol, str(row[0]), str(row[2]), float(row[3]), float(row[4]))
        for row in client.query(
            "SELECT trade_id, timestamp, side, price, quantity FROM trades_repair "
            "WHERE exchange = %s AND symbol = %s",
            (trades[0].exchange, trades[0].symbol),
        )
    }
    pending = []
    for trade in trades:
        repaired = existing.get(trade.trade_id)
        if repaired is None:
            pending.append(trade)
        elif repaired.payload != trade.payload:
            raise RuntimeError(f"Repair table contains conflicting payload for trade id {trade.trade_id}")
    fetched_at = datetime.now(timezone.utc)
    for trade in pending:
        _execute(
            client,
            "INSERT INTO trades_repair_staging VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (_utc_datetime(trade.timestamp), trade.exchange, trade.symbol, trade.trade_id, trade.side, trade.price, trade.quantity, run_id, fetched_at),
        )
    _commit(client)
    staged = _wait_for_staged_rows(client, run_id, len(pending))
    if staged != len(pending):
        raise RuntimeError(f"Staging validation failed: expected {len(pending)}, found {staged}")
    for trade in pending:
        _execute(
            client,
            "INSERT INTO trades_repair VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (_utc_datetime(trade.timestamp), trade.exchange, trade.symbol, trade.trade_id, trade.side, trade.price, trade.quantity, run_id, fetched_at),
        )
    _commit(client)
    return len(pending)


def _wait_for_staged_rows(client: Any, run_id: str, expected: int, timeout_seconds: float = 30) -> int:
    # QuestDB makes committed rows visible in the background
    deadline = time.monotonic() + timeout_seconds
    while True:
        staged = int(client.query("SELECT count() FROM trades_repair_staging WHERE run_id = %s", (run_id,))[0][0])
        if staged >= expected or time.monotonic() >= deadline:
            return staged
        time.sleep(0.2)


def insert_quality_intervals(
    client: Any,
    exchange: str,
    symbol: str,
    intervals: Iterable[QualityInterval],
    run_id: str,
) -> int:
    count = 0
    for interval in intervals:
        _execute(
            client,
            "INSERT INTO orderbook_quality_intervals VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (
                _utc_datetime(interval.start_timestamp),
                _utc_datetime(interval.end_timestamp),
                exchange,
                symbol,
                interval.status.value,
                interval.reason,
                interval.start_sequence,
                interval.end_sequence,
                run_id,
            ),
        )
        count += 1
    _commit(client)
    return count


def _time_column(client: Any, table: str) -> str:
    # "ts" in tables the recorder creates, "timestamp" in older ones that QuestDB created by itself
    rows = client.query("SELECT designatedTimestamp FROM tables() WHERE table_name = %s", (table,))
    if not rows:
        raise RuntimeError(f"QuestDB has no table {table}")
    return quote_identifier(str(rows[0][0]))


def _execute(client: Any, sql: str, params: Sequence[Any] = ()) -> None:
    cursor = client.connection.cursor()
    try:
        cursor.execute(sql, params)
    finally:
        cursor.close()


def _commit(client: Any) -> None:
    commit = getattr(client.connection, "commit", None)
    if commit:
        commit()


def _utc_datetime(timestamp_ms: int) -> datetime:
    return datetime.fromtimestamp(timestamp_ms / 1000, timezone.utc)


def _timestamp_ms(value: Any) -> int:
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return int(value.timestamp() * 1000)
    return int(value)