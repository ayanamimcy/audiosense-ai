import unittest
from unittest.mock import patch

from bench import Replay, distance, summarize, units
from compare import phrase_hits


class Metrics(unittest.TestCase):
    def test_phrase_hits(self):
        rows = [dict(id="x", hypothesis="次はＦｉｒｓｔ goalです。opened")]
        self.assertEqual(phrase_hits({"x": ["first goal", "open"]}, rows), (1, 2))

    def test_units(self):
        self.assertEqual(units("ＡＰＩ、更新！", "ja"), list("api更新"))
        self.assertEqual(units("Don't re-test.", "en"), ["dont", "re", "test"])
        self.assertEqual(
            units("次のAPI は V２です", "ja-en"), ["次", "の", "api", "は", "v2", "で", "す"]
        )

    def test_distance(self):
        self.assertEqual(distance("abc", "ac"), 1)
        self.assertEqual(distance([], ["word"]), 1)
        self.assertEqual(distance("こんにちは", ""), 5)
        self.assertEqual(distance(["red"], ["read"]), 1)

    def test_pooled_and_missing(self):
        rows = [
            dict(language="ja", errors=1, units=2, first_ms=None, tail_ms=100),
            dict(language="ja", errors=0, units=8, first_ms=300, tail_ms=200),
        ]
        stats = summarize(rows)["ja"]
        self.assertEqual(stats["error_pct"], 10)
        self.assertEqual(stats["first_ms"]["n"], 1)
        self.assertEqual(stats["tail_ms"], dict(n=2, median=150, p95=200))

    @patch("bench.time.sleep")
    @patch("bench.time.perf_counter", side_effect=[1, 1.25, 1.75, 2.25])
    def test_replay(self, clock, sleep):
        r = Replay(range(16000))
        r.wait(20000)
        sleep.assert_called_once_with(0.75)
        r.show("…")
        r.show("あ")
        r.show("後")
        self.assertEqual(r.first, 750)
        r.wait(16000)
        sleep.assert_called_once()


if __name__ == "__main__":
    unittest.main()
