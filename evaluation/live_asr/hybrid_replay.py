"""Serial ASR + HY-MT replay. Use separate Python environments per ASR as needed."""
import argparse
import json
from pathlib import Path
import time

import numpy as np
import soundfile as sf
import torch

from bench import distance, units, load, Replay, RATE
from meeting import decoder
from local_audio_runtime.caption_translation import CaptionTranslator


def samples(mode, root, wav):
    if mode == "haas":
        audio, sr = sf.read(wav, dtype="float32")
        assert sr == RATE and audio.ndim == 1
        for start in [9, 144, 150, 156, 168, 1090, 1096, 1416, 1422, 1560, 1566, 1608]:
            yield start, audio[start*sr:(start+6)*sr], None
        return
    lang = "en" if mode == "english" else "ja-en"
    manifest = root / ("manifest.jsonl" if lang == "en" else "jecs-phrases/manifest.jsonl")
    for line in manifest.read_text().splitlines():
        row = json.loads(line)
        if row["language"] != lang:
            continue
        audio, sr = sf.read(manifest.parent / row["audio"], dtype="float32")
        assert sr == RATE and audio.ndim == 1
        yield row["id"], audio, row["reference"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["haas", "english", "mixed", "qwen"])
    parser.add_argument("root", type=Path)
    parser.add_argument("--wav", default="m.wav")
    parser.add_argument("--model")
    parser.add_argument("--paced", action="store_true")
    args = parser.parse_args()
    if args.mode == "qwen":
        infer = load("qwen", 60*RATE)

        def decode(audio):
            replay = Replay(audio)
            replay.start = 0  # already supplied the whole audio prefix
            return infer(replay, None)
    else:
        decode = decoder("haas" if args.mode == "haas" else "sense", args.model,
                         "en" if args.mode == "english" else "auto")
    mt = CaptionTranslator("cuda")
    clips = list(samples(args.mode, args.root, args.wav))
    decode(clips[0][1][:RATE].copy())
    mt("Hello")
    torch.cuda.synchronize()
    torch.cuda.reset_peak_memory_stats()
    rows = []
    lang = "en" if args.mode == "english" else "ja-en"
    for key, audio, ref in clips:
        start = time.perf_counter()
        elapsed = 0
        first = None
        for end in range(RATE, len(audio)+RATE, RATE):
            n = min(end, len(audio))
            if args.paced:
                time.sleep(max(0, start+n/RATE-time.perf_counter()))
            tick = time.perf_counter()
            text = decode(audio[:n].copy())
            torch.cuda.synchronize()
            elapsed = time.perf_counter()-tick
            if text and first is None:
                first = time.perf_counter()-start if args.paced else n/RATE+elapsed
        at = time.perf_counter()
        zh = mt(text) if text else ""
        torch.cuda.synchronize()
        now = time.perf_counter()
        tail = now-start-len(audio)/RATE if args.paced else elapsed+now-at
        gold = units(ref, lang) if ref else []
        rows.append(dict(key=key, first=first, asr=elapsed, tail=tail, text=text, zh=zh,
                         errors=distance(gold, units(text, lang)) if ref else 0, total=len(gold)))
    result = dict(n=len(rows), translated=sum(bool(r["zh"]) for r in rows),
                  errors=sum(r["errors"] for r in rows), total=sum(r["total"] for r in rows),
                  peak_mib=torch.cuda.max_memory_allocated()/2**20)
    for field in ("first", "asr", "tail"):
        values = [r[field]*1000 for r in rows if r[field] is not None]
        result[field] = np.percentile(values, [50, 95]).tolist() if values else []
    Path(args.mode+"-replay.json").write_text(json.dumps(dict(stats=result, rows=rows), ensure_ascii=False))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
