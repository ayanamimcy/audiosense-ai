"""Replay a manifest against the runtime's /ws/captions endpoint."""
import argparse
import asyncio
import json
import time
from pathlib import Path

import soundfile as sf
from websockets.asyncio.client import connect

from bench import distance, summarize, units


async def replay(url, audio):
    async with connect(url, max_size=65536) as ws:
        assert json.loads(await asyncio.wait_for(ws.recv(), 120))["type"] == "ready"
        start = time.perf_counter()

        async def send():
            for offset in range(0, len(audio), 1024):
                packet = audio[offset:offset+1024]
                await asyncio.sleep(max(0, start + (offset+len(packet))/16000 - time.perf_counter()))
                await ws.send(packet.tobytes())
            await ws.send("stop")

        events = []
        async with asyncio.TaskGroup() as group:
            group.create_task(send())
            while True:
                event = json.loads(await asyncio.wait_for(ws.recv(), 40))
                elapsed = round((time.perf_counter()-start)*1000)
                if event["type"] == "done":
                    return events, elapsed
                events.append(dict(event, receivedMs=elapsed))


async def main(args):
    rows = []
    for line in args.manifest.read_text().splitlines():
        if not line.strip() or line.lstrip().startswith("//"):
            continue
        item = json.loads(line)
        lang = item["language"]
        ref = item["reference"]
        root = args.manifest.parent
        if ref.endswith(".txt") and (root / ref).is_file():
            ref = (root / ref).read_text()
        audio, rate = sf.read(root / item["audio"], dtype="int16")
        assert rate == 16000 and audio.ndim == 1
        events, elapsed = await replay(args.url, audio)
        finals = [e for e in events if e["type"] == "final" and e["text"]]
        hyp = " ".join(e["text"] for e in finals)
        first = next((e["receivedMs"] for e in events if e["text"]), None)
        tokens = units(ref, lang)
        row = dict(id=item["id"], language=lang, samples=len(audio), hypothesis=hyp,
                   errors=distance(tokens, units(hyp, lang)), units=len(tokens), events=events,
                   languages=[e["language"] for e in finals], first_ms=first,
                   tail_ms=elapsed-round(len(audio)/16))
        print(row["id"], row["languages"], first, row["tail_ms"], hyp, flush=True)
        rows.append(row)
    report = dict(engine="turbo-vad", summary=summarize(rows), rows=rows)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False)+"\n")
    print(report["summary"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--url", default="ws://127.0.0.1:8765/ws/captions")
    asyncio.run(main(parser.parse_args()))
