#!/usr/bin/env python3
"""Check recent QuestDB trades against CCXT and backfill missing rows."""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any, Dict, Optional, Sequence, Tuple

from audit_market_data import connect_questdb
from check_mysql_table_latest_update import load_env_file
from data_reconciliation.ccxt_trades import SUPPORTED_EXCHANGES, TradeFetchError, create_exchange, fetch_trade_window
from data_reconciliation.questdb_store import fetch_trades, insert_missing_trades
from data_reconciliation.trade_reconcile import reconcile_trades


EXIT_OK = 0
EXIT_FINDINGS = 1
EXIT_UNRECOVERABLE = 3
EXIT_RUNTIME = 4


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Check and backfill recent QuestDB trades from CCXT")
    parser.add_argument("--minutes", required=True, type=int, help="Number of completed recent minutes to check")
    parser.add_argument("--exchange", required=True, choices=sorted(SUPPORTED_EXCHANGES))
    parser.add_argument("--symbol", required=True, help="CCXT unified symbol, for example BTC/USDT")
    parser.add_argument("--delay-seconds", type=int, default=60, help="Exclude the newest seconds from the window")
    parser.add_argument("--dry-run", action="store_true", help="Report missing trades without writing them")
    parser.add_argument(
        "--allow-incomplete-source",
        action="store_true",
        help="Allow writes when CCXT cannot prove that the fetched window is complete",
    )
    parser.add_argument("--page-limit", type=int)
    parser.add_argument("--max-pages", type=int, default=100)
    parser.add_argument("--ccxt-params-json", default="{}")
    parser.add_argument("--env-file", default=".env")
    return parser


def calculate_window(now_ms: int, minutes: int, delay_seconds: int) -> Tuple[int, int]:
    if minutes <= 0:
        raise ValueError("--minutes must be positive")
    if delay_seconds < 0:
        raise ValueError("--delay-seconds cannot be negative")
    end_ms = now_ms - delay_seconds * 1000
    return end_ms - minutes * 60_000, end_ms


def main(argv: Optional[Sequence[str]] = None, now_ms: Optional[int] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.max_pages <= 0 or (args.page_limit is not None and args.page_limit <= 0):
        parser.error("page limits must be positive")
    try:
        start_ms, end_ms = calculate_window(
            now_ms if now_ms is not None else int(datetime.now(timezone.utc).timestamp() * 1000),
            args.minutes,
            args.delay_seconds,
        )
        ccxt_params = json.loads(args.ccxt_params_json)
        if not isinstance(ccxt_params, dict):
            raise ValueError("--ccxt-params-json must be an object")
    except (json.JSONDecodeError, ValueError) as exc:
        parser.error(str(exc))

    environment = load_env_file(args.env_file)
    environment.update(os.environ)
    client = None
    exchange_api = None
    try:
        exchange_api = create_exchange(
            args.exchange, args.symbol, environment.get("CCXT_HTTPS_PROXY"), environment.get("BINANCE_API_KEY")
        )
        fetched = fetch_trade_window(
            exchange_api,
            args.exchange,
            args.symbol,
            start_ms,
            end_ms,
            args.page_limit,
            args.max_pages,
            ccxt_params,
        )
        client = connect_questdb(
            environment.get("QUESTDB_SQL_HOST", environment.get("QUESTDB_HOST", "127.0.0.1")),
            int(environment.get("QUESTDB_SQL_PORT", "18812")),
            environment.get("QUESTDB_SQL_USER", "admin"),
            environment.get("QUESTDB_SQL_PASSWORD", "quest"),
            environment.get("QUESTDB_SQL_DATABASE", "qdb"),
        )
        stored = fetch_trades(client, args.exchange, args.symbol, start_ms, end_ms)
        reconciliation = reconcile_trades(fetched.trades, stored)
        if reconciliation.conflicts:
            raise TradeFetchError("QuestDB and CCXT contain conflicting payloads for the same trade id")
        if not fetched.evidence.source_complete and not args.allow_incomplete_source:
            raise TradeFetchError(
                f"CCXT source completeness could not be proven ({fetched.evidence.reason}); "
                "use --allow-incomplete-source only after reviewing the exchange behavior"
            )

        inserted = 0
        if not args.dry_run:
            inserted = insert_missing_trades(client, reconciliation.missing)
        summary: Dict[str, Any] = {
            "mode": "dry-run" if args.dry_run else "apply",
            "exchange": args.exchange,
            "symbol": args.symbol,
            "window": {
                "start": datetime.fromtimestamp(start_ms / 1000, timezone.utc).isoformat(),
                "end": datetime.fromtimestamp(end_ms / 1000, timezone.utc).isoformat(),
                "minutes": args.minutes,
                "delay_seconds": args.delay_seconds,
            },
            "fetch": asdict(fetched.evidence),
            "questdb": {
                "stored": len(stored),
                "existing": len(reconciliation.existing),
                "missing": len(reconciliation.missing),
                "inserted": inserted,
            },
        }
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return EXIT_FINDINGS if args.dry_run and reconciliation.missing else EXIT_OK
    except TradeFetchError as exc:
        print(f"UNRECOVERABLE: {exc}", file=sys.stderr)
        return EXIT_UNRECOVERABLE
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return EXIT_RUNTIME
    finally:
        if client is not None:
            client.close()
        close = getattr(exchange_api, "close", None)
        if close:
            close()


if __name__ == "__main__":
    raise SystemExit(main())