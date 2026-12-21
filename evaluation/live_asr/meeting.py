"""Offline Japanese meeting replay. Run once per model in a fresh GPU process.

Usage: python meeting.py {sense,haas,dialogue} audio.wav local_model_path
Outputs contain private transcripts. Run in a private directory outside Git.
"""
import argparse
import json
from pathlib import Path
import re
import time

import numpy as np
import soundfile as sf
import torch


def decoder(name, path, language="ja"):
    if name == "sense":
        from funasr import AutoModel
        model = AutoModel(model=path, device="cuda:0", disable_update=True,
                          disable_pbar=True, trust_remote_code=False)

        def decode(audio):
            result = model.generate(input=audio, language=language, use_itn=True, cache={})
            return re.sub(r"<\|.*?\|>", "", result[0]["text"]).strip()
    else:
        import haas_asr
        model = haas_asr.load_model(path)

        def decode(audio):
            hyp = model.transcribe([audio], batch_size=1, verbose=False)[0]
            return getattr(hyp, "text", hyp).strip()
    return decode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", choices=["sense", "haas", "dialogue"])
    parser.add_argument("audio")
    parser.add_argument("model")
    parser.add_argument("--manifest", type=Path, help="FLEURS manifest from fleurs.py")
    args = parser.parse_args()
    audio, rate = sf.read(args.audio, dtype="float32")
    if rate != 16000 or audio.ndim != 1 or len(audio) < rate * 60:
        parser.error("Use at least one minute of 16 kHz mono audio")
    decode = decoder(args.name, args.model)
    torch.cuda.reset_peak_memory_stats()

    def timed(clip):
        torch.cuda.synchronize()
        start = time.perf_counter()
        text = decode(clip.copy())
        torch.cuda.synchronize()
        return text, time.perf_counter() - start

    width = 3 * rate
    timed(audio[:width])
    latency = [timed(audio[i:i+width])[1] * 1000
               for i in np.linspace(0, len(audio)-width, 30, dtype=int)]
    rows = []
    elapsed = 0
    for i in range(0, len(audio), 24 * rate):
        clip = audio[i:i+24*rate]
        text, seconds = timed(clip)
        elapsed += seconds
        rows.append(dict(start=i/rate, end=(i+len(clip))/rate, text=text))
    stats = dict(model=args.name, seconds=elapsed, p50_ms=np.median(latency),
                 p95_ms=np.percentile(latency, 95), peak_allocated_mib=torch.cuda.max_memory_allocated()/2**20,
                 chars=sum(len(r["text"]) for r in rows), empty=sum(not r["text"] for r in rows))
    if args.manifest:
        from bench import distance, units
        errors = total = 0
        for line in args.manifest.read_text(encoding="utf8").splitlines():
            sample = json.loads(line)
            if sample["language"] != "ja":
                continue
            clip, sr = sf.read(args.manifest.parent / sample["audio"], dtype="float32")
            if sr != rate:
                raise ValueError("Expected 16 kHz FLEURS audio")
            reference = units(sample["reference"], "ja")
            errors += distance(reference, units(decode(clip), "ja"))
            total += len(reference)
        stats.update(ja_edits=errors, ja_chars=total, ja_cer=errors / total)
    Path(args.name+".json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf8")
    Path(args.name+".stats.json").write_text(json.dumps(stats))
    print(json.dumps(stats))


if __name__ == "__main__":
    main()
