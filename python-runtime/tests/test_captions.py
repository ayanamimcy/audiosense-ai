import unittest

import numpy as np

from unittest import mock

from local_audio_runtime import captions
from local_audio_runtime.captions import (
    Captions, END_FRAMES, FRAME, MAX_FRAMES, SWITCH_PAUSE, choose_language, open_decoder,
)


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
        self.assertEqual(events[-1]["text"], "finalfinal")
        events = self.stream.feed(pcm([6000]*36 + [0]*SWITCH_PAUSE + [-6000]*32), True)
        self.assertEqual([(e["id"], e["language"]) for e in events], [(1, "ja"), (2, "en")])
        self.assertEqual(events[1]["endMs"] - events[0]["endMs"], 32*32)

    def test_new_thresholds_and_incremental_updates(self):
        self.assertEqual((END_FRAMES * 32, MAX_FRAMES * 32), (2080, 28000))
        events = self.stream.feed(pcm([6000]*75 + [0]*(END_FRAMES-1)))
        self.assertEqual([e["endMs"] for e in events], [800, 1600, 2400])
        self.assertEqual(self.stream.feed(pcm([0]))[0]["type"], "final")

    def test_fixed_language_keeps_one_caption_across_pauses(self):
        decode = lambda audio, final: ("ja", "final" if final else "draft")
        decode = mock.Mock(side_effect=decode, language="ja")
        stream = Captions(lambda frame: float(abs(frame[0]) > 0.1), decode)
        events = stream.feed(pcm([6000]*36 + [0]*SWITCH_PAUSE + [6000]*32 + [0]*END_FRAMES))
        self.assertEqual([(e["id"], e["text"]) for e in events if e["type"] == "final"], [(0, "final")])


class DecoderChoiceTests(unittest.TestCase):
    config = mock.Mock(device="cuda")

    def test_japanese_uses_haas_and_other_languages_use_turbo(self):
        with mock.patch.object(captions, "HaasDecoder") as haas, \
                mock.patch.object(captions, "TurboDecoder") as turbo:
            self.assertIs(open_decoder(self.config, "ja"), haas.return_value)
            for language in ("auto", "en"):
                self.assertIs(open_decoder(self.config, language), turbo.return_value)
                turbo.assert_called_with(self.config, language)

    def test_japanese_falls_back_to_turbo_without_haas(self):
        with mock.patch.object(captions, "HaasDecoder", side_effect=ImportError("haas_asr")), \
                mock.patch.object(captions, "TurboDecoder") as turbo, self.assertLogs(captions.logger):
            self.assertIs(open_decoder(self.config, "ja"), turbo.return_value)
            turbo.assert_called_with(self.config, "ja")

    def test_haas_restored_once_without_cuda_graphs(self):
        from omegaconf import OmegaConf

        fake = mock.Mock()
        loaded = fake.load_model.return_value
        loaded.cfg.decoding = OmegaConf.create({"strategy": "greedy_batch", "greedy": {"max_symbols": 10}})
        with mock.patch.dict("sys.modules", {"haas_asr": fake}), mock.patch.object(captions, "_haas", None):
            self.assertIs(captions.haas_model(), loaded)
            self.assertIs(captions.haas_model(), loaded)
        fake.load_model.assert_called_once()
        self.assertEqual(fake.load_model.call_args.kwargs["device"], "cpu")
        decoding = loaded.change_decoding_strategy.call_args.args[0]
        self.assertFalse(decoding.greedy.use_cuda_graph_decoder)
