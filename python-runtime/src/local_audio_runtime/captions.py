"""Japanese-first bilingual captions. One session owns its VAD and audio state."""
from collections import deque
import copy
import logging
import os
import threading

import numpy as np

from .config import RuntimeConfig

logger = logging.getLogger(__name__)

RATE = 16000
FRAME = 512  # 32 ms at 16 kHz
END_FRAMES = 65  # 2080 ms
MAX_FRAMES = 875  # 28 seconds
PAUSE_FRAMES = 17  # 544 ms, interview mode only
# Auto mode only: re-check the language across pauses of 448 ms or more. Longer
# values merge a Japanese and an English utterance into one single-language decode.
SWITCH_PAUSE = 14
# Haas-ja-v1.0-dialogue: lowest Japanese CER in evaluation/live_asr (FLEURS 2.79%).
JA_MODEL = os.getenv("LOCAL_AUDIO_CAPTION_JA_MODEL", "dena-ai/Haas-ja-v1.0-dialogue")


def choose_language(probabilities):
    scores = dict(probabilities)
    english = scores.get("en", 0)
    japanese = scores.get("ja", 0)
    # Short fillers and loan words often have weak language evidence.
    return "en" if english >= 0.35 and english > 1.3 * japanese else "ja"


def detect_language(model, audio):
    clip = audio * min(64.0, 0.85 / max(0.001, float(np.max(np.abs(audio)))))
    return choose_language(model.detect_language(audio=clip)[2])


class StreamingVad:
    """Run faster-whisper 1.2.1's bundled Silero v6 ONNX graph one frame at a time."""

    def __init__(self):
        from faster_whisper.vad import get_vad_model

        self.session = get_vad_model().session
        self.h = np.zeros((1, 1, 128), dtype=np.float32)
        self.c = np.zeros_like(self.h)
        self.context = np.zeros(64, dtype=np.float32)
        self.peak = 0.0

    def __call__(self, frame):
        # Slowly release gain after a loud passage, limit gain on background noise.
        self.peak = max(self.peak * 0.94, float(np.max(np.abs(frame))))
        scaled = frame * min(24.0, 0.5 / max(self.peak, 0.001))
        data = np.concatenate([self.context, scaled])[None, :]
        self.context = scaled[-64:]
        output, self.h, self.c = self.session.run(None, {"input": data, "h": self.h, "c": self.c})
        return float(output.item())


class TurboDecoder:
    def __init__(self, config: RuntimeConfig, language="auto"):
        self.language = language
        from faster_whisper import WhisperModel

        self.model = WhisperModel(
            "large-v3-turbo", device=config.device, compute_type=config.compute_type,
            download_root=config.download_root,
        )

    def detect(self, audio):
        return detect_language(self.model, audio)

    def __call__(self, audio, final):
        audio = audio * min(64.0, 0.85 / max(0.001, float(np.max(np.abs(audio)))))
        lang = self.language
        if lang == "auto":
            lang = self.detect(audio)
        segments, _ = self.model.transcribe(
            audio, language=lang, task="transcribe", temperature=0.0,
            beam_size=5 if final else 1, condition_on_previous_text=False,
            without_timestamps=True, max_new_tokens=300,
        )
        return lang, "".join(s.text for s in segments).strip()


_haas = None
_haas_lock = threading.Lock()


def haas_model(model=JA_MODEL):
    """Restore once (about 15 s) and keep the weights in host memory between sessions."""
    global _haas
    with _haas_lock:
        if _haas is None:
            import torch
            import haas_asr
            from omegaconf import open_dict

            loaded = haas_asr.load_model(model, device="cpu", dtype=torch.bfloat16)
            decoding = copy.deepcopy(loaded.cfg.decoding)
            # CUDA graphs capture device addresses; they crash after the model moves.
            with open_dict(decoding):
                decoding.greedy.use_cuda_graph_decoder = False
            loaded.change_decoding_strategy(decoding, verbose=False)
            _haas = loaded
        return _haas


def preload_haas():
    try:
        haas_model()
        logger.info("Japanese caption model ready in host memory")
    except ImportError:
        logger.info("haas-asr not installed; Japanese captions use Whisper turbo")
    except Exception:
        logger.exception("Could not preload the Japanese caption model")


class HaasDecoder:
    """Japanese only. An offline model, so previews re-read the growing utterance."""

    language = "ja"

    def __init__(self, config: RuntimeConfig):
        device = "cuda" if config.device == "auto" else config.device
        # Moving the cached model takes about 0.25 s instead of a full restore.
        self.model = haas_model().to(device)
        # The first call in a process compiles the Triton kernels.
        self(np.zeros(RATE, dtype=np.float32), True)

    def close(self):
        self.model.to("cpu")

    def __call__(self, audio, final):
        audio = audio * min(64.0, 0.85 / max(0.001, float(np.max(np.abs(audio)))))
        result = self.model.transcribe([audio.astype(np.float32)], batch_size=1, verbose=False)
        return "ja", result[0].text.strip()


def open_decoder(config: RuntimeConfig, language="auto"):
    if language == "ja":
        try:
            return HaasDecoder(config)
        except Exception:
            if _haas is not None:
                _haas.to("cpu")
            # Older images do not include haas-asr. Keep captions available.
            logger.exception("Japanese caption model unavailable, using Whisper turbo")
    return TurboDecoder(config, language)


class Captions:
    def __init__(self, vad, decode, *, previews=True, pauses=False, first_id=0, id_step=1):
        # Regular previews stop with the voice, so the last words may be missing until the
        # final. With `pauses`, every short pause also reports the text up to that point.
        self.pauses = pauses
        self.preview_text = None
        self.prefix = None
        self.prefix_frames = 0
        self.previews = previews
        self.vad = vad
        self.decode = decode
        self.pending = b""
        self.preroll = deque(maxlen=6)
        self.frames = []
        self.voiced = self.quiet = self.elapsed = self.last_preview = 0
        self.index = first_id
        self.id_step = id_step

    def _caption(self, events, final):
        lang, text = self.decode(np.concatenate(self.frames), final)
        if self.prefix:
            previous = self.prefix
            if previous["language"] != lang and text:
                events.append(previous)
                self.index += self.id_step
                self.prefix = None
                self.prefix_frames = 0
            else:
                separator = "" if lang in ("ja", "zh") else " "
                text = (previous["text"] + separator + text).strip()
                lang = previous["language"]
        return {"type": "final" if final else "partial", "id": self.index,
                "language": lang, "text": text, "endMs": self.elapsed * 32}

    def _cache_prefix(self, events):
        # Whisper may suppress repeated speech across a pause. Decode the audio
        # separately, but retain the same subtitle ID until a real boundary.
        self.prefix = self._caption(events, True)
        # Reuse a little silence as pre-roll so the next onset is not clipped.
        self.preroll.extend(self.frames[-6:])
        self.prefix_frames += len(self.frames) - len(self.preroll)
        self.frames.clear()
        self.voiced = self.quiet = self.last_preview = 0
        self.preview_text = None

    def _finish(self, events):
        if self.voiced >= 5:
            events.append(self._caption(events, True))
            self.index += self.id_step
        elif self.prefix:
            events.append(self.prefix)
            self.index += self.id_step
        self.prefix = None
        self.prefix_frames = 0
        self.frames.clear()
        self.voiced = self.quiet = self.last_preview = 0
        self.preview_text = None

    def _pause(self, events):
        # A preview taken on the last voiced frame already has the whole text.
        if self.preview_text is None or self.last_preview < len(self.frames) - self.quiet:
            self.preview_text = self._caption(events, False)
            self.last_preview = len(self.frames)
        events.append({**self.preview_text, "endMs": self.elapsed * 32, "pause": True})

    def feed(self, pcm: bytes, stop=False, catch_up=False):
        # With catch_up, the audio arrived late: only the newest preview is still worth showing,
        # so decode one at the end instead of one for every 800 ms on the way.
        events = []
        due = False
        data = self.pending + pcm
        if stop and len(data) % (FRAME * 2):
            data += bytes(-len(data) % (FRAME * 2))
        end = len(data) // (FRAME * 2) * FRAME * 2
        self.pending = data[end:]
        samples = np.frombuffer(data[:end], dtype="<i2").astype(np.float32) / 32768.0
        for frame in samples.reshape(-1, FRAME):
            prob = self.vad(frame)
            if (getattr(self.decode, "language", "auto") == "auto" and prob >= 0.5 and self.quiet >= SWITCH_PAUSE and self.voiced >= 10
                    and self.prefix_frames + len(self.frames) <= MAX_FRAMES - 5):
                self._cache_prefix(events)
                due = False
            self.elapsed += 1
            if not self.frames:
                if prob < 0.5:
                    self.preroll.append(frame)
                    continue
                self.frames.extend(self.preroll)
                self.preroll.clear()
            self.frames.append(frame)
            if prob >= 0.35:
                self.voiced += 1
                self.quiet = 0
            else:
                self.quiet += 1
            if self.quiet >= END_FRAMES or self.prefix_frames + len(self.frames) >= MAX_FRAMES:
                self._finish(events)
                due = False
            elif (self.previews and not stop and not self.quiet and self.voiced >= 5
                  and len(self.frames) - self.last_preview >= 25):
                if catch_up:
                    due = True
                else:
                    self._preview(events)
            elif self.pauses and not stop and self.quiet == PAUSE_FRAMES and self.voiced >= 5:
                self._pause(events)
                due = False
        if stop and self.frames:
            self._finish(events)
        elif due and self.frames:
            self._preview(events)
        return events

    def _preview(self, events):
        self.preview_text = self._caption(events, False)
        events.append(self.preview_text)
        self.last_preview = len(self.frames)


class DualCaptions:
    """Stereo PCM: the interviewer on the left, the user on the right, on one shared decoder.

    The user only gets final captions. They are context for follow-up questions, so they must
    not delay the interviewer more than needed. Caption ids are unique across both tracks.
    """

    def __init__(self, make_vad, decode):
        self.tracks = {
            "remote": Captions(make_vad(), decode, id_step=2),
            "self": Captions(make_vad(), decode, previews=False, first_id=1, id_step=2),
        }

    def feed(self, pcm: bytes, stop=False, catch_up=False):
        samples = np.frombuffer(pcm, dtype="<i2").reshape(-1, 2)
        return [
            {**event, "track": track}
            for channel, (track, stream) in enumerate(self.tracks.items())
            for event in stream.feed(samples[:, channel].tobytes(), stop, catch_up)
        ]
