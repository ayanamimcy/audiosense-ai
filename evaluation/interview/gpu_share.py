"""Live captions with and without card selection on the same GPU.

Replays Japanese WAVs (mono 16 kHz) against /ws/captions at wall-clock speed and optionally
sends selection requests at a fixed interval. Reports lag and whole-device memory.
"""
import argparse
import asyncio
import json
from pathlib import Path
import time
import urllib.request

import numpy as np
import soundfile as sf
from websockets.asyncio.client import connect

RATE = 16000


def spread(values):
    values = sorted(values)
    if not values:
        return None
    pick = lambda p: round(values[max(0, int(np.ceil(len(values) * p)) - 1)])
    return {"n": len(values), "p50": pick(0.5), "p95": pick(0.95), "max": round(values[-1])}


def build_audio(paths, seconds):
    """Alternate separate questions (2.5 s pauses) with joined speech that hits the 28 s limit."""
    clips = [sf.read(path, dtype="int16") for path in paths]
    assert all(rate == RATE and clip.ndim == 1 for clip, rate in clips)
    parts, total, joined = [], 0, False
    while total < seconds * RATE:
        for clip, _ in clips:
            parts += [clip, np.zeros(int(RATE * (0.3 if joined else 2.5)), dtype="int16")]
            total += len(parts[-1]) + len(clip)
        joined = not joined
    return np.concatenate(parts + [np.zeros(RATE * 3, dtype="int16")])


def ask(url, payload):
    started = time.perf_counter()
    request = urllib.request.Request(url + "/chat/completions", payload, {"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        response.read()
    return (time.perf_counter() - started) * 1000


async def sample_memory(samples):
    process = await asyncio.create_subprocess_exec(
        "nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits", "--loop-ms=200",
        stdout=asyncio.subprocess.PIPE)
    try:
        async for line in process.stdout:
            samples.append(int(line))
    finally:
        process.kill()
        await process.wait()


async def main(args):
    audio = build_audio(args.wav, args.seconds)
    payload = args.request.read_bytes() if args.request else None
    memory, events, selections = [], [], []
    sampler = asyncio.create_task(sample_memory(memory))
    async with connect(args.url, max_size=65536, open_timeout=60) as ws:
        opened = time.perf_counter()
        ready = json.loads(await asyncio.wait_for(ws.recv(), 180))
        assert ready == {"type": "ready", "target": "zh"}, ready
        ready_ms = round((time.perf_counter() - opened) * 1000)
        start = time.perf_counter()

        async def send():
            for offset in range(0, len(audio), 1600):
                packet = audio[offset:offset + 1600]
                await asyncio.sleep(max(0, start + (offset + len(packet)) / RATE - time.perf_counter()))
                await ws.send(packet.tobytes())
            await ws.send("stop")

        async def select():
            due = start + args.warmup
            while due < start + len(audio) / RATE:
                await asyncio.sleep(max(0, due - time.perf_counter()))
                selections.append(await asyncio.to_thread(ask, args.llm_url, payload))
                due = max(due + args.interval, time.perf_counter())

        sender = asyncio.create_task(send())
        selector = asyncio.create_task(select()) if payload else None
        while True:
            event = json.loads(await asyncio.wait_for(ws.recv(), 60))
            if event["type"] == "done":
                break
            events.append({**event, "at": (time.perf_counter() - start) * 1000})
        await sender
        if selector:
            await selector
    sampler.cancel()
    await asyncio.gather(sampler, return_exceptions=True)

    # Translation weights keep loading after "ready". Ignore that period.
    warm = [event for event in events if event["endMs"] > args.warmup * 1000]
    finals = {event["id"]: event for event in warm if event["type"] == "final" and event["text"]}
    translated = [event for event in warm if event["type"] == "translation" and event["final"]]
    print(json.dumps({
        "label": args.label, "audioSeconds": round(len(audio) / RATE), "readyMs": ready_ms,
        "previewLagMs": spread([event["at"] - event["endMs"] for event in warm if event["type"] == "partial"]),
        "finalLagMs": spread([event["at"] - event["endMs"] for event in finals.values()]),
        "translationLagMs": spread([event["at"] - finals[event["id"]]["at"]
                                    for event in translated if event["text"] and event["id"] in finals]),
        "missingTranslations": len(finals) - sum(bool(event["text"]) for event in translated),
        "selectionMs": spread(selections), "peakMiB": max(memory),
        "text": "".join(event["text"] for event in finals.values()) if args.show_text else None,
    }, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("wav", type=Path, nargs="+")
    parser.add_argument("--label", required=True)
    parser.add_argument("--url", default="ws://127.0.0.1:8765/ws/captions?language=ja&target=zh")
    parser.add_argument("--seconds", type=int, default=150)
    parser.add_argument("--warmup", type=int, default=20)
    parser.add_argument("--request", type=Path, help="chat completion JSON body; enables selection load")
    parser.add_argument("--interval", type=float, default=5)
    parser.add_argument("--llm-url", default="http://127.0.0.1:18080/v1")
    parser.add_argument("--show-text", action="store_true")
    asyncio.run(main(parser.parse_args()))
