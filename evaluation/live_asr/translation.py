"""Replay bilingual captions, measure server process VRAM and score FLEURS Chinese."""
import argparse
import asyncio
import json
from pathlib import Path
from urllib.request import urlretrieve

import pyarrow.parquet as pq
import pynvml as nv
from sacrebleu.metrics import CHRF
import soundfile as sf

from captions import replay


def references(root):
    path = root / "zh.parquet"
    if not path.exists():
        urlretrieve("https://huggingface.co/api/datasets/google/fleurs/parquet/cmn_hans_cn/test/0.parquet", path)
    rows = pq.read_table(path, columns=["id", "raw_transcription"]).to_pylist()
    return {r["id"]: r["raw_transcription"] for r in rows}


async def main(args):
    refs = references(args.root)
    nv.nvmlInit()
    gpu = nv.nvmlDeviceGetHandleByIndex(0)
    peak = 0

    async def sample():
        nonlocal peak
        while True:
            for proc in nv.nvmlDeviceGetComputeRunningProcesses(gpu):
                if proc.pid == args.pid:
                    peak = max(peak, proc.usedGpuMemory)
            await asyncio.sleep(.02)

    monitor = asyncio.create_task(sample())
    rows = []
    try:
        for manifest in args.manifests:
            for line in manifest.read_text().splitlines():
                item = json.loads(line)
                audio, rate = sf.read(manifest.parent/item["audio"], dtype="int16")
                assert rate == 16000 and audio.ndim == 1
                events, elapsed = await replay(args.url+"?target=zh", audio)
                finals = [e for e in events if e["type"] == "final" and e["text"]]
                zh = [e for e in events if e["type"] == "translation" and e["text"]]
                by_id = {e["id"]: e for e in zh if e["final"]}
                if not finals or set(by_id) != {e["id"] for e in finals}:
                    raise RuntimeError(f"Missing translation for {item['id']}")
                key = item["id"]
                group = item["language"] if not key.startswith("JECS") else "jecs"
                hyp = "".join(by_id[e["id"]]["text"] for e in finals)
                delays = [by_id[e["id"]]["receivedMs"] - e["receivedMs"] for e in finals]
                row = dict(id=key, group=group, chinese=hyp, lagMs=delays,
                           firstMs=zh[0]["receivedMs"], doneMs=elapsed-round(len(audio)/16),
                           events=events)
                rows.append(row)
                print(key, delays, hyp, flush=True)
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        nv.nvmlShutdown()
    if not peak:
        raise RuntimeError("Check --pid for the runtime process")
    scores = {}
    for lang in ["ja", "en"]:
        subset = [r for r in rows if r["group"] == lang]
        if subset:
            targets = [refs[int(r["id"].split("-")[1])] for r in subset]
            scores[lang] = CHRF().corpus_score([r["chinese"] for r in subset], [targets]).score
    result = dict(peakMiB=round(peak/2**20), chrF=scores, rows=rows)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2)+"\n")
    print(result["peakMiB"], scores)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("manifests", type=Path, nargs="+")
    parser.add_argument("--url", default="ws://127.0.0.1:8765/ws/captions")
    parser.add_argument("--pid", required=True, type=int)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--output", required=True, type=Path)
    asyncio.run(main(parser.parse_args()))
