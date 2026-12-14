import unittest

import numpy as np

from local_audio_runtime.captions import Captions, END_FRAMES, FRAME, MAX_FRAMES, choose_language


def pcm(values):
    return np.repeat(np.asarray(values, dtype="<i2"), FRAME).tobytes()


class CaptionTests(unittest.TestCase):
    def setUp(self):
        self.stream = Captions(
            lambda frame: float(abs(frame[0]) > 0.1),
            lambda audio, final: ("ja" if audio.sum() > 0 else "en", "final" if final else "draft"),
        )

    def test_quiet_and_click_do_not_trigger_decoder(self):
        self.assertEqual(self.stream.feed(pcm([0]*100 + [7000]*2 + [0]*30), True), [])

    def test_chunk_boundaries_language_reset_and_flush(self):
        audio = pcm([6000]*40 + [0]*END_FRAMES + [-6000]*31)
        events = []
        for offset in range(0, len(audio), 930):
            events.extend(self.stream.feed(audio[offset:offset+930]))
        events.extend(self.stream.feed(b"", True))
        self.assertEqual([(e["type"], e["id"], e["language"]) for e in events], [
            ("partial", 0, "ja"), ("final", 0, "ja"),
            ("partial", 1, "en"), ("final", 1, "en"),
        ])
        self.assertEqual(self.stream.feed(b"", True), [])

    def test_short_pause_and_long_speech(self):
        events = self.stream.feed(pcm([6000]*15 + [0]*8 + [6000]*MAX_FRAMES), True)
        self.assertEqual([e["id"] for e in events], [0, 1])
        self.assertEqual(events[0]["endMs"], MAX_FRAMES*32)

    def test_japanese_preferred_when_uncertain(self):
        self.assertEqual(choose_language([("ja", 0.45), ("en", 0.5)]), "ja")
        self.assertEqual(choose_language([("ja", 0.02), ("en", 0.9)]), "en")
        self.assertEqual(choose_language([("zh", 0.9), ("en", 0.1)]), "ja")

    def test_pause_inside_sentence_does_not_commit_but_language_switch_does(self):
        events = self.stream.feed(pcm([6000]*36 + [0]*19 + [6000]*32 + [0]*END_FRAMES))
        self.assertEqual([e["language"] for e in events if e["type"] == "final"], ["ja"])
        self.assertGreaterEqual(sum(e["type"] == "partial" for e in events), 2)
        self.assertEqual(events[-1]["text"], "final")
        events = self.stream.feed(pcm([6000]*36 + [0]*40 + [-6000]*32), True)
        self.assertEqual([(e["id"], e["language"]) for e in events], [(1, "ja"), (2, "en")])
        self.assertEqual(events[1]["endMs"] - events[0]["endMs"], 32*32)

    def test_new_thresholds_and_incremental_updates(self):
        self.assertEqual((END_FRAMES * 32, MAX_FRAMES * 32), (2080, 28000))
        events = self.stream.feed(pcm([6000]*75 + [0]*(END_FRAMES-1)))
        self.assertEqual([e["endMs"] for e in events], [800, 1600, 2400])
        self.assertEqual(self.stream.feed(pcm([0]))[0]["type"], "final")
