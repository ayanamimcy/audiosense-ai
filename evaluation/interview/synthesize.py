"""Turn a replay script into a 16 kHz WAV with exact speech boundaries.

The voice is Open JTalk, so no recording of a person is involved. Numbers in `parts` are
pauses in milliseconds. Writes <name>.wav and <name>.labels.json.
"""
import argparse
import json
from pathlib import Path

import numpy as np
import pyopenjtalk
from scipy.signal import resample_poly
import soundfile as sf

RATE = 16000


def speak(text, speed):
    wave, rate = pyopenjtalk.tts(text, speed=speed)
    assert rate == 48000
    wave = resample_poly(wave, 1, 3) / 32768
    loud = np.flatnonzero(np.abs(wave) > 0.01)
    return wave[loud[0]:loud[-1] + 1] * 0.8


parser = argparse.ArgumentParser()
parser.add_argument("script", type=Path, nargs="+")
parser.add_argument("--output", type=Path, required=True)
parser.add_argument("--gap", type=int, default=6000, help="silence between turns, ms")
parser.add_argument("--speed", type=float, default=1.1)
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)
for path in args.script:
    script = json.loads(path.read_text())
    silence = lambda ms: np.zeros(RATE * ms // 1000)
    audio, turns = [silence(1000)], []
    position = lambda: round(sum(map(len, audio)) * 1000 / RATE)
    for turn in script["turns"]:
        start = position()
        for part in turn["parts"]:
            audio.append(silence(part) if isinstance(part, int) else speak(part, args.speed))
        turns.append({**{k: v for k, v in turn.items() if k != "parts"}, "startMs": start, "endMs": position(),
                      "question": "".join(p for p in turn["parts"] if isinstance(p, str))})
        audio.append(silence(args.gap))
    wave = np.concatenate(audio)
    # A faint noise floor: digital silence would flatter the voice detector.
    wave += np.random.default_rng(0).normal(0, 0.0008, len(wave))
    sf.write(args.output / f"{path.stem}.wav", wave, RATE, subtype="PCM_16")
    labels = {"application": script["application"], "turns": turns}
    (args.output / f"{path.stem}.labels.json").write_text(json.dumps(labels, ensure_ascii=False, indent=2) + "\n")
    print(path.stem, len(turns), "turns", round(len(wave) / RATE), "s")
