import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from data_reconciliation.models import OrderbookFrame, OrderbookLevel, QualityStatus
from data_reconciliation.orderbook_quality import classify_orderbook_intervals, clip_quality_intervals


def frame(timestamp, update_type, sequence, *levels, ambiguous=False):
    return OrderbookFrame(timestamp, update_type, sequence, tuple(levels), ambiguous)


class OrderbookQualityTests(unittest.TestCase):
    def test_isolates_an_interruption_until_the_next_snapshot(self):
        intervals = classify_orderbook_intervals([
            frame(1000, "snapshot", 10, OrderbookLevel("ask", 101, 1), OrderbookLevel("bid", 100, 1)),
            # One frame merges many exchange updates
            frame(2000, "delta", 25, OrderbookLevel("bid", 100, 2)),
            frame(9000, "delta", 90, OrderbookLevel("ask", 102, 1)),
            frame(10000, "delta", 95, OrderbookLevel("bid", 99, 1)),
            frame(11000, "snapshot", 99, OrderbookLevel("ask", 103, 1), OrderbookLevel("bid", 102, 1)),
        ])

        self.assertEqual([(item.start_timestamp, item.end_timestamp, item.status, item.reason) for item in intervals], [
            (1000, 2001, QualityStatus.TRUSTED, "valid_snapshot"),
            (2001, 11000, QualityStatus.UNRECOVERABLE, "recording_gap"),
            (11000, 11001, QualityStatus.TRUSTED, "valid_snapshot"),
        ])

    def test_removing_an_unknown_level_reveals_a_lost_frame(self):
        frames = [
            frame(1000, "snapshot", 10, OrderbookLevel("ask", 101, 1), OrderbookLevel("bid", 100, 1)),
            frame(2000, "delta", 20, OrderbookLevel("ask", 102, 1), OrderbookLevel("bid", 99, 1)),
            frame(3000, "delta", 30, OrderbookLevel("ask", 102, 0)),
        ]

        self.assertEqual([item.status for item in classify_orderbook_intervals(frames)], [QualityStatus.TRUSTED])

        del frames[1]
        intervals = classify_orderbook_intervals(frames)
        self.assertEqual([(item.start_timestamp, item.reason) for item in intervals], [
            (1000, "valid_snapshot"),
            (3000, "missing_frame"),
        ])

    def test_unknown_sequence_is_suspect_not_trusted(self):
        intervals = classify_orderbook_intervals([
            frame(100, "snapshot", 0, OrderbookLevel("ask", 101, 1), OrderbookLevel("bid", 100, 1)),
            frame(110, "delta", 0, OrderbookLevel("bid", 100, 2)),
        ])

        self.assertEqual([item.status for item in intervals], [QualityStatus.SUSPECT])

    def test_rejects_crossed_snapshot(self):
        intervals = classify_orderbook_intervals([
            frame(100, "snapshot", 10, OrderbookLevel("ask", 100, 1), OrderbookLevel("bid", 101, 1)),
        ])

        self.assertEqual(intervals[0].status, QualityStatus.UNRECOVERABLE)
        self.assertEqual(intervals[0].reason, "crossed_orderbook")

    def test_clips_anchor_interval_to_requested_window(self):
        intervals = classify_orderbook_intervals([
            frame(90, "snapshot", 10, OrderbookLevel("ask", 101, 1), OrderbookLevel("bid", 100, 1)),
            frame(110, "delta", 11, OrderbookLevel("bid", 100, 2)),
        ])

        clipped = clip_quality_intervals(intervals, 100, 120)

        self.assertEqual([(item.start_timestamp, item.end_timestamp) for item in clipped], [(100, 120)])
        self.assertEqual(clipped[0].status, QualityStatus.TRUSTED)

    def test_time_without_frames_at_the_window_edges_is_not_trusted(self):
        intervals = classify_orderbook_intervals([
            frame(20000, "snapshot", 10, OrderbookLevel("ask", 101, 1), OrderbookLevel("bid", 100, 1)),
            frame(21000, "delta", 20, OrderbookLevel("bid", 100, 2)),
        ])

        clipped = clip_quality_intervals(intervals, 10000, 60000)

        self.assertEqual([(item.start_timestamp, item.end_timestamp, item.status) for item in clipped], [
            (10000, 20000, QualityStatus.UNRECOVERABLE),
            (20000, 21001, QualityStatus.TRUSTED),
            (21001, 60000, QualityStatus.UNRECOVERABLE),
        ])
        self.assertEqual(
            [(item.start_timestamp, item.end_timestamp, item.status) for item in clip_quality_intervals(intervals, 30000, 60000)],
            [(30000, 60000, QualityStatus.UNRECOVERABLE)],
        )


if __name__ == "__main__":
    unittest.main()