"""Single-GPU, single-process, paced ASR replay. Run once per engine."""

import argparse
import json
import math
import os
import re
import statistics
import threading
import time
import unicodedata
from pathlib import Path

RATE = 16000
MODELS = {
    "whisper": ("Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120"),
    "turbo": (
        "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
        "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
    ),
    "nemotron": (
        "nvidia/nemotron-3.5-asr-streaming-0.6b",
        "ea30d66debe3740a08b573244286791d423d6b3e",
    ),
    "qwen": ("Qwen/Qwen3-ASR-1.7B-hf", "bcd2b5b7f32b480ab5790554cfa8347f246a14f3"),
}


def units(text, lang):
    text = unicodedata.normalize("NFKC", text).casefold().replace("’", "'").replace("'", "")
    text = "".join(c if c.isalnum() else " " for c in text)
    if lang == "en":
        return text.split()
    if lang == "ja":
        return list("".join(text.split()))
    if lang == "ja-en":
        return re.findall(r"[a-z0-9]+|[^\sa-z0-9]", text)
    raise ValueError(lang)


def distance(ref, hyp):
    prev = list(range(len(hyp) + 1))
    for i, a in enumerate(ref, 1):
        row = [i]
        for j, b in enumerate(hyp, 1):
            row.append(min(row[-1] + 1, prev[j] + 1, prev[j - 1] + (a != b)))
        prev = row
    return prev[-1]


def summarize(rows):
    result = {}
    for lang in ("ja", "en", "ja-en"):
        group = [r for r in rows if r["language"] == lang]
        if not group:
            continue
        stats = dict(
            n=len(group),
            errors=sum(r["errors"] for r in group),
            units=sum(r["units"] for r in group),
        )
        stats["error_pct"] = round(100 * stats["errors"] / stats["units"], 2)
        for key in ("first_ms", "tail_ms"):
            values = sorted(r[key] for r in group if r[key] is not None)
            stats[key] = dict(
                n=len(values),
                median=statistics.median(values) if values else None,
                p95=values[math.ceil(0.95 * len(values)) - 1] if values else None,
            )
        result[lang] = stats
    return result


class Replay:
    def __init__(self, audio):
        self.audio = audio
        self.first = None
        self.start = time.perf_counter()

    def wait(self, end):
        delay = self.start + min(end, len(self.audio)) / RATE - time.perf_counter()
        if delay > 0:
            time.sleep(delay)

    def show(self, text):
        if self.first is None and any(c.isalnum() for c in text):
            self.first = round((time.perf_counter() - self.start) * 1000)


def load(engine, step):
    repo, sha = MODELS[engine]
    if engine in ("whisper", "turbo"):
        from faster_whisper import WhisperModel
        from huggingface_hub import snapshot_download

        model = WhisperModel(
            snapshot_download(repo, revision=sha, allow_patterns=["*.json", "*.bin", "*.txt"]),
            device="cuda",
            compute_type="default",
        )

        def decode(audio, lang):
            segments, _ = model.transcribe(audio, language=lang, beam_size=5, task="transcribe")
            return "".join(s.text for s in segments).strip()
    else:
        import torch
        from transformers import AutoProcessor

        proc = AutoProcessor.from_pretrained(repo, revision=sha)
        if engine == "nemotron":
            from transformers import AutoModelForRNNT

            model = AutoModelForRNNT.from_pretrained(repo, revision=sha).cuda().eval()
            proc.set_num_lookahead_tokens(3)
            return lambda replay, lang: stream_nemotron(model, proc, replay, lang)

        from transformers import Qwen3ASRForConditionalGeneration

        model = (
            Qwen3ASRForConditionalGeneration.from_pretrained(
                repo, revision=sha, dtype=torch.bfloat16
            )
            .cuda()
            .eval()
        )

        def decode(audio, lang):
            batch = proc.apply_transcription_request(audio, language=lang, return_tensors="pt")
            batch = batch.to("cuda", dtype=model.dtype)
            tokens = model.generate(**batch, max_new_tokens=256, do_sample=False)
            return proc.decode(
                tokens[0, batch.input_ids.shape[1] :], return_format="transcription_only"
            )

    def prefix(replay, lang):
        n = len(replay.audio)
        for end in range(step, n + step, step):
            replay.wait(end)
            text = decode(replay.audio[:end], lang)
            replay.show(text)
        return text

    return prefix


def stream_nemotron(model, proc, replay, lang):
    import numpy as np

    locale = {"en": "en-US", "ja": "ja-JP", None: "auto"}[lang]
    audio = replay.audio

    def chunk(start, length):
        replay.wait(start + length)
        data = audio[start : start + length]
        if len(data) < length:
            data = np.pad(data, (0, length - len(data)))
        return proc(
            data,
            sampling_rate=RATE,
            is_streaming=True,
            is_first_audio_chunk=start == 0,
            language=locale,
            return_tensors="pt",
        ).to("cuda", dtype=model.dtype)

    first = chunk(0, proc.num_samples_first_audio_chunk)

    def features():
        frames = proc.num_mel_frames_first_audio_chunk
        yield first.input_features[:, :frames, :]
        hop = proc.feature_extractor.hop_length
        while frames * hop < len(audio):
            start = frames * hop - proc.feature_extractor.n_fft // 2
            yield chunk(start, proc.num_samples_per_audio_chunk).input_features
            frames += proc.num_mel_frames_per_audio_chunk

    class Watch:
        def put(self, tokens):
            if replay.first is None:
                replay.show(proc.decode(tokens.flatten(), skip_special_tokens=True))

        def end(self):
            pass

    inputs = dict(first, input_features=features())
    output = model.generate(**inputs, streamer=Watch(), return_dict_in_generate=True)
    return proc.decode(output.sequences[0], skip_special_tokens=True).strip()


def main():
    import pynvml as nv
    import soundfile as sf

    parser = argparse.ArgumentParser()
    parser.add_argument("engine", choices=MODELS)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--step-ms", type=int, default=1000)
    args = parser.parse_args()
    if args.step_ms <= 0:
        parser.error("step must be positive")
    items = [
        json.loads(s)
        for s in args.manifest.read_text().splitlines()
        if s.strip() and not s.lstrip().startswith("//")
    ]
    if not items or len({item["id"] for item in items}) != len(items):
        parser.error("manifest must be nonempty with distinct clip IDs")
    nv.nvmlInit()
    gpu = nv.nvmlDeviceGetHandleByIndex(0)
    peak = 0
    stop = threading.Event()

    def sample():
        nonlocal peak
        while not stop.wait(0.02):
            for p in nv.nvmlDeviceGetComputeRunningProcesses(gpu):
                if p.pid == os.getpid():
                    peak = max(peak, p.usedGpuMemory)

    thread = threading.Thread(target=sample, daemon=True)
    thread.start()
    run = load(args.engine, args.step_ms * 16)
    rows = []
    for i, item in enumerate(items):
        lang = item["language"]
        root = args.manifest.parent
        ref = item["reference"]
        if ref.endswith(".txt") and (root / ref).is_file():
            ref = (root / ref).read_text()
        tokens = units(ref, lang)
        audio, rate = sf.read(root / item["audio"], dtype="float32")
        if not tokens or audio.ndim != 1 or rate != RATE or not 0 < len(audio) <= RATE * 30:
            raise ValueError(f"Expected reference and 0-30s mono 16kHz audio: {item['id']}")
        hint = None if lang == "ja-en" else lang
        if not i:
            print("warmup", run(Replay(audio), hint), flush=True)
        replay = Replay(audio)
        hyp = run(replay, hint)
        replay.show(hyp)
        tail = round((time.perf_counter() - replay.start - len(audio) / RATE) * 1000)
        row = dict(
            id=item["id"],
            language=lang,
            samples=len(audio),
            hypothesis=hyp,
            errors=distance(tokens, units(hyp, lang)),
            units=len(tokens),
            first_ms=replay.first,
            tail_ms=tail,
        )
        print(row, flush=True)
        rows.append(row)
    stop.set()
    thread.join()
    if not peak:
        raise RuntimeError("No NVML samples for process on GPU 0")
    report = dict(
        engine=args.engine,
        model=MODELS[args.engine],
        gpu=nv.nvmlDeviceGetName(gpu),
        step_ms=320 if args.engine == "nemotron" else args.step_ms,
        peak_mib=round(peak / 2**20),
        summary=summarize(rows),
        rows=rows,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
