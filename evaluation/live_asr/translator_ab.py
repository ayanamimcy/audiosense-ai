"""Isolated translation A/B. Run in the runtime environment, one model per process."""
import argparse
import json
import time
from pathlib import Path

from local_audio_runtime import caption_translation

MEETING = [
    "金曜のリリースは見送らせていただければと思います。",
    "明日までに対応できないことはないですが、確約はできません。",
    "先方には、まだ発注しないでくださいとお伝えください。",
    "来週火曜の午後3時ではなく、水曜の午前10時に変更になりました。",
    "本番環境へのデプロイは、セキュリティレビューが終わるまで保留です。",
    "API の rate limit を毎分120回から60回に下げても、既存ユーザーには適用しません。",
    "We rolled back the deployment, not the database migration.",
    "The budget was cut by 15 percent, not to 15 percent.",
]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model", choices=["hy", "qwen"])
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.model == "qwen":
        # Only affect this benchmark process. Both use the exact runtime prompt and decoding.
        caption_translation.MODEL = "Qwen/Qwen3-4B-Instruct-2507"
        caption_translation.REVISION = "cdbee75f17c01a7cc42f958dc650907174af0554"
    if args.serve:
        from local_audio_runtime.server import main as serve
        serve()
        return
    if not args.input or not args.output:
        parser.error("provide --input bilingual.json and --output run.json")
    data = json.loads(args.input.read_text())
    inputs = [(r["id"], e["text"]) for r in data["rows"] for e in r["events"]
              if e["type"] == "final" and e["text"]]
    model = caption_translation.CaptionTranslator("cuda")
    for _, text in inputs[:3]:
        model(text)
    results = []
    for key, source in inputs + [(f"meeting-{i}", s) for i, s in enumerate(MEETING)]:
        start = time.perf_counter()
        zh = model(source)
        elapsed = round((time.perf_counter() - start) * 1000)
        results.append(dict(id=key, source=source, zh=zh, ms=elapsed))
    args.output.write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
