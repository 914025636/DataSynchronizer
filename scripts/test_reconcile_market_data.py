import os
import sys
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, os.path.dirname(__file__))

from data_reconciliation.models import Trade
from data_reconciliation import ccxt_trades, questdb_store
from data_reconciliation.ccxt_trades import TradeFetchError, fetch_trade_window
from data_reconciliation.mysql_audit import legacy_table_name
from data_reconciliation.questdb_store import fetch_orderbook_frames, fetch_trades, insert_missing_trades, insert_repairs
from data_reconciliation.questdb_table_names import (
    questdb_market_tables,
    questdb_orderbook_delta_table_name,
    questdb_trades_table_name,
)
from data_reconciliation.trade_reconcile import reconcile_trades
from check_and_backfill_questdb_trades import build_parser as build_backfill_parser, calculate_window
from reconcile_market_data import parse_utc_milliseconds


def trade(trade_id, timestamp=1, price=100.0):
    return Trade(timestamp, "binance", "BTC/USDT", trade_id, "buy", price, 1.0)


class FakeQuestDB:
    """Answers the lookup of the time column, and every other query with the given rows."""

    def __init__(self, time_column="ts", rows=()):
        self.time_column = time_column
        self.rows = list(rows)
        self.queries = []
        self.inserts = []
        self.commits = 0
        self.connection = self

    def query(self, sql, params=()):
        if "FROM tables()" in sql:
            return [(self.time_column,)]
        self.queries.append(sql)
        return self.rows

    def cursor(self):
        return self

    def execute(self, sql, params=()):
        self.inserts.append((sql, params))

    def close(self):
        pass

    def commit(self):
        self.commits += 1


class FakeBinance:
    """Serves raw trades by ID, and by time only aggregates of two raw trades each."""

    has = {"fetchTrades": True}
    urls = {"api": {"public": "https://api.binance.com/api/v3"}}

    def __init__(self, times, api_key=None):
        self.times = times
        self.apiKey = api_key
        self.markets = {
            "BTC/USDT": {"spot": True, "id": "BTCUSDT"},
            "BTC/USDT:USDT": {"swap": True, "linear": True, "id": "BTCUSDT"},
        }
        self.requested_ids = []

    def load_markets(self):
        return self.markets

    def publicGetAggTrades(self, query):
        ids = sorted(self.times)
        aggregates = [{"a": index, "f": first, "T": self.times[first]} for index, first in enumerate(ids[::2])]
        return [item for item in aggregates if query["startTime"] <= item["T"] <= query["endTime"]][: query["limit"]]

    fapiPublicGetAggTrades = publicGetAggTrades

    def fapiPublicGetHistoricalTrades(self, query):
        self.requested_ids.append(query["fromId"])
        return [
            {"id": trade_id, "time": self.times[trade_id], "price": "10.5", "qty": "2", "isBuyerMaker": trade_id % 2 == 0}
            for trade_id in sorted(self.times)
            if trade_id >= query["fromId"]
        ][: query["limit"]]

    def fetch(self, url):
        query = {key: values[0] for key, values in parse_qs(urlsplit(url).query).items()}
        assert urlsplit(url).path == "/api/v3/historicalTrades" and query["symbol"] == "BTCUSDT"
        return self.fapiPublicGetHistoricalTrades({"fromId": int(query["fromId"]), "limit": int(query["limit"])})


class BinanceRawTradeTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(ccxt_trades, "BINANCE_PAGE_DELAY_SECONDS", 0)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_pages_raw_trades_by_id_until_after_the_window(self):
        # One trade per second, IDs 100-139
        exchange = FakeBinance({trade_id: trade_id * 1000 for trade_id in range(100, 140)})

        result = fetch_trade_window(exchange, "binance", "BTC/USDT", 110_500, 118_500, limit=7)

        self.assertEqual([item.trade_id for item in result.trades], [str(trade_id) for trade_id in range(111, 119)])
        self.assertEqual(result.trades[0], Trade(111_000, "binance", "BTC/USDT", "111", "buy", 10.5, 2.0))
        self.assertEqual(result.trades[1].side, "sell")
        self.assertTrue(result.evidence.source_complete)
        self.assertEqual(exchange.requested_ids, [106, 113, 120])

    def test_is_complete_at_the_newest_trade(self):
        exchange = FakeBinance({trade_id: trade_id * 1000 for trade_id in range(100, 110)})

        result = fetch_trade_window(exchange, "binance", "BTC/USDT", 105_000, 200_000)

        self.assertEqual([item.trade_id for item in result.trades], ["105", "106", "107", "108", "109"])
        self.assertTrue(result.evidence.source_complete)

    def test_does_not_claim_completeness_without_evidence(self):
        exchange = FakeBinance({trade_id: trade_id * 1000 for trade_id in range(100, 140)})

        unfinished = fetch_trade_window(exchange, "binance", "BTC/USDT", 110_000, 130_000, limit=5, max_pages=2)
        empty = fetch_trade_window(exchange, "binance", "BTC/USDT", 300_000, 400_000)

        self.assertFalse(unfinished.evidence.source_complete)
        self.assertEqual(unfinished.evidence.reason, "max_pages_reached")
        self.assertFalse(empty.evidence.source_complete)
        self.assertEqual(empty.evidence.reason, "no_trades_in_window")

    def test_spot_pages_must_not_skip_ids_but_contract_pages_may(self):
        times = {trade_id: trade_id * 1000 for trade_id in range(100, 140) if trade_id != 112}

        with self.assertRaisesRegex(TradeFetchError, "in order"):
            fetch_trade_window(FakeBinance(times), "binance", "BTC/USDT", 110_000, 115_000)

        result = fetch_trade_window(FakeBinance(times, "key"), "binance", "BTC/USDT:USDT", 110_000, 115_000)
        self.assertEqual([item.trade_id for item in result.trades], ["110", "111", "113", "114"])
        self.assertTrue(result.evidence.source_complete)

    def test_contracts_need_an_api_key(self):
        with self.assertRaisesRegex(TradeFetchError, "BINANCE_API_KEY"):
            fetch_trade_window(FakeBinance({100: 100_000}), "binance", "BTC/USDT:USDT", 100_000, 110_000)

    def test_stops_at_a_rate_limit_and_retries_other_errors(self):
        class RateLimitExceeded(Exception):
            pass

        for error, attempts in ((RateLimitExceeded("429"), 1), (ConnectionError("reset"), 3)):
            exchange = FakeBinance({trade_id: trade_id * 1000 for trade_id in range(100, 140)})
            exchange.fetch = mock.Mock(side_effect=error)
            with mock.patch.object(ccxt_trades.time, "sleep"), self.assertRaises(TradeFetchError):
                fetch_trade_window(exchange, "binance", "BTC/USDT", 110_000, 115_000)
            self.assertEqual(exchange.fetch.call_count, attempts)


class TradeReconciliationTests(unittest.TestCase):
    def test_calculates_recent_backfill_window_with_delay(self):
        self.assertEqual(calculate_window(1_000_000, 5, 60), (640_000, 940_000))

    def test_parses_backfill_cli_arguments(self):
        args = build_backfill_parser().parse_args(
            ["--minutes", "10", "--exchange", "binance", "--symbol", "BTC/USDT", "--dry-run"]
        )

        self.assertEqual(args.minutes, 10)
        self.assertEqual(args.delay_seconds, 60)
        self.assertTrue(args.dry_run)

    def test_classifies_existing_missing_and_source_duplicates(self):
        existing = trade("1")
        missing = trade("2", timestamp=2)

        result = reconcile_trades([existing, missing, missing], [existing])

        self.assertEqual(result.existing, (existing,))
        self.assertEqual(result.missing, (missing,))
        self.assertEqual(result.source_duplicates, (missing,))
        self.assertEqual(result.conflicts, ())

    def test_reports_payload_conflict_for_same_business_key(self):
        stored = trade("1", price=100.0)
        source = trade("1", price=101.0)

        result = reconcile_trades([source], [stored])

        self.assertEqual(result.missing, ())
        self.assertEqual(result.conflicts, ((stored, source),))

    def test_requires_timezone_in_cli_window(self):
        self.assertEqual(parse_utc_milliseconds("2026-07-20T00:00:00Z"), 1_784_505_600_000)
        with self.assertRaises(Exception):
            parse_utc_milliseconds("2026-07-20T00:00:00")

    def test_fetches_pages_until_end_boundary(self):
        class FakeExchange:
            has = {"fetchTrades": True}
            markets = {"BTC/USDT": {"spot": True}}

            def load_markets(self):
                return self.markets

            def fetch_trades(self, symbol, since, limit, params):
                if since == 100:
                    return [
                        {"timestamp": 100, "id": "1", "side": "buy", "price": 10, "amount": 1},
                        {"timestamp": 110, "id": "2", "side": "sell", "price": 11, "amount": 2},
                    ]
                return [{"timestamp": 200, "id": "3", "side": "buy", "price": 12, "amount": 1}]

        result = fetch_trade_window(FakeExchange(), "gate", "BTC/USDT", 100, 200, limit=3)

        self.assertTrue(result.evidence.source_complete)
        self.assertEqual([item.trade_id for item in result.trades], ["1", "2"])

    def test_recent_only_exchange_is_complete_when_page_covers_both_boundaries(self):
        class RecentExchange:
            has = {"fetchTrades": True}
            markets = {"BTC/USDT:USDT": {"swap": True, "linear": True}}

            def load_markets(self):
                return self.markets

            def fetch_trades(self, symbol, since, limit, params):
                return [
                    {"timestamp": 90, "id": "0", "side": "buy", "price": 9, "amount": 1},
                    {"timestamp": 110, "id": "1", "side": "buy", "price": 10, "amount": 1},
                    {"timestamp": 200, "id": "2", "side": "sell", "price": 11, "amount": 1},
                ]

        result = fetch_trade_window(RecentExchange(), "bybit", "BTC/USDT:USDT", 100, 200)

        self.assertTrue(result.evidence.source_complete)
        self.assertEqual(result.evidence.reason, "window_boundaries_observed")
        self.assertEqual([item.trade_id for item in result.trades], ["1"])

    def test_recent_only_exchange_is_incomplete_when_page_misses_start_boundary(self):
        class TruncatedRecentExchange:
            has = {"fetchTrades": True}
            markets = {"BTC/USDT:USDT": {"swap": True, "linear": True}}

            def load_markets(self):
                return self.markets

            def fetch_trades(self, symbol, since, limit, params):
                return [
                    {"timestamp": 110, "id": "1", "side": "buy", "price": 10, "amount": 1},
                    {"timestamp": 200, "id": "2", "side": "sell", "price": 11, "amount": 1},
                ]

        result = fetch_trade_window(TruncatedRecentExchange(), "bybit", "BTC/USDT:USDT", 100, 200)

        self.assertFalse(result.evidence.source_complete)
        self.assertEqual(result.evidence.reason, "exchange_only_exposes_recent_trades")

    def test_empty_first_page_is_not_completeness_evidence(self):
        class EmptyExchange:
            has = {"fetchTrades": True}
            markets = {"BTC/USDT": {"spot": True}}

            def load_markets(self):
                return self.markets

            def fetch_trades(self, symbol, since, limit, params):
                return []

        result = fetch_trade_window(EmptyExchange(), "gate", "BTC/USDT", 100, 200)

        self.assertFalse(result.evidence.source_complete)
        self.assertEqual(result.evidence.reason, "empty_first_page_does_not_prove_history_complete")

    def test_matches_legacy_mysql_table_naming(self):
        self.assertEqual(legacy_table_name("binance", "BTC/USDT", "trades"), "binance_btcusdt_trades")
        self.assertEqual(legacy_table_name("okx", "BTC/USDT:USDT", "orderbook"), "okx_btcusdt:usdt_orderbook")

    def test_builds_questdb_market_table_names(self):
        tables = questdb_market_tables("binance", "BTC/USDT")
        self.assertEqual(tables.trades_table, "binance_btc_usdt_spot_trades")
        self.assertEqual(tables.orderbook_delta_table, "binance_btc_usdt_spot_orderbook_delta")
        self.assertEqual(
            questdb_trades_table_name("okx", "BTC/USDT:USDT"),
            "okx_btc_usdt_swap_trades",
        )
        self.assertEqual(
            questdb_orderbook_delta_table_name("gate", "BTC/USDT:USDT"),
            "gate_btc_usdt_swap_orderbook_delta",
        )
        self.assertLessEqual(len(questdb_orderbook_delta_table_name("exchange.with.dot", "LONG/" * 80)), 127)

    def test_reads_market_tables_by_their_own_time_column(self):
        for time_column in ("ts", "timestamp"):
            client = FakeQuestDB(time_column)
            self.assertEqual(fetch_trades(client, "binance", "BTC/USDT", 100, 200), ())
            self.assertEqual(fetch_orderbook_frames(client, "binance", "BTC/USDT", 100, 200), ())
            trades_sql, anchor_sql, frames_sql = client.queries
            self.assertIn(f'SELECT "{time_column}", exchange', trades_sql)
            self.assertIn('FROM "binance_btc_usdt_spot_trades"', trades_sql)
            self.assertTrue(trades_sql.endswith(f'ORDER BY "{time_column}"'))
            self.assertIn(f'SELECT max("{time_column}") FROM "binance_btc_usdt_spot_orderbook_delta"', anchor_sql)
            self.assertIn(f'SELECT "{time_column}", update_type', frames_sql)

    def test_inserts_only_trades_still_missing_from_questdb(self):
        client = FakeQuestDB(rows=[(1, "binance", "BTC/USDT", "1", "buy", 100.0, 1.0)])
        inserted = insert_missing_trades(client, (trade("1"), trade("2", timestamp=2)))

        self.assertEqual(inserted, 1)
        self.assertEqual(len(client.inserts), 1)
        sql, values = client.inserts[0]
        self.assertIn('INSERT INTO "binance_btc_usdt_spot_trades" ("ts", exchange', sql)
        self.assertEqual(values[3], "2")
        self.assertEqual(client.commits, 1)

    def test_waits_until_staged_repairs_are_visible(self):
        client = FakeQuestDB()
        staged_counts = iter([0, 0, 2])

        def query(sql, params=()):
            return [(next(staged_counts),)] if "count()" in sql else []

        client.query = query
        with mock.patch.object(questdb_store.time, "sleep"):
            inserted = insert_repairs(client, (trade("1"), trade("2", timestamp=2)), "run")

        self.assertEqual(inserted, 2)
        self.assertEqual([sql.split()[2] for sql, _ in client.inserts], ["trades_repair_staging"] * 2 + ["trades_repair"] * 2)

    def test_refuses_conflicting_trade_when_backfilling(self):
        client = FakeQuestDB(rows=[(1, "binance", "BTC/USDT", "1", "buy", 101.0, 1.0)])
        with self.assertRaisesRegex(RuntimeError, "conflicting payload"):
            insert_missing_trades(client, (trade("1"),))
        self.assertEqual(client.inserts, [])


if __name__ == "__main__":
    unittest.main()
