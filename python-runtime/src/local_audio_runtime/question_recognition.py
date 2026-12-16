"""Re-reads the last seconds of an interview when the user asks for an answer."""
import numpy as np

from .config import RuntimeConfig

RATE = 16000
MAX_SECONDS = 30


class QuestionRecognizer:
    """More accurate than the live captions on quiet, mixed speech, and still under a second."""

    def __init__(self, config: RuntimeConfig):
        from faster_whisper import WhisperModel

        self.model = WhisperModel(
            "large-v3", device=config.device, compute_type=config.compute_type,
            download_root=config.download_root,
        )

    def __call__(self, pcm: bytes) -> str:
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        if not len(audio):
            return ""
        audio = audio * min(64.0, 0.85 / max(0.001, float(np.max(np.abs(audio)))))
        # Without the VAD filter the decoder often stops before the question that follows a pause.
        segments, _ = self.model.transcribe(
            audio, language="ja", beam_size=1, temperature=0.0, vad_filter=True,
            condition_on_previous_text=False, max_new_tokens=300,
        )
        return "".join(segment.text for segment in segments).strip()
