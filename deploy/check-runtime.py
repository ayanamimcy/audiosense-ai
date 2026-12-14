"""One-shot check inside a new, idle runtime. No user recordings or external APIs."""
import asyncio
import json
import os
import time
import urllib.request

from websockets.asyncio.client import connect

port = int(os.environ.get("LOCAL_AUDIO_ENGINE_PORT", "8765"))
base = f"http://127.0.0.1:{port}"


def request(path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(base + path, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=180) as response:
        return json.load(response)


async def captions(language):
    async with connect(f"ws://127.0.0.1:{port}/ws/captions?language={language}&target=zh",
                       close_timeout=120) as ws:
        ready = json.loads(await asyncio.wait_for(ws.recv(), 120))
        if ready.get("type") != "ready" or ready.get("target") != "zh":
            raise RuntimeError("Live captions unavailable")
        await ws.send("stop")
        if json.loads(await asyncio.wait_for(ws.recv(), 120))["type"] != "done":
            raise RuntimeError("Caption stream did not close cleanly")


if __name__ == "__main__":
    stages = request("/health")["runtime"]["recordingStages"]
    if stages["active"]:
        raise SystemExit("Runtime busy. Retry when idle.")
    start = time.monotonic()
    for language in ("auto", "ja"):
        asyncio.run(captions(language))
    response = request("/recordings/review", {
        "segments": ["会議は明日です。", "We will meet at noon."],
        "languages": ["ja", "en"], "target": "zh", "proofread": True,
    })
    rows = response["segments"]
    if len(rows) != 2 or not all(row["ok"] and row["translation"] for row in rows):
        raise RuntimeError("Review or translation failed")
    print(f"Stream handshake and two review translations OK in {time.monotonic()-start:.1f}s")
    print(json.dumps(request("/health")["runtime"]["recordingStages"]))
