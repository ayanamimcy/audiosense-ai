"""Build a small reproducible FLEURS replay set. See README for attribution."""

import io
import json
import sys
from pathlib import Path
from urllib.request import urlretrieve

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf


def prepare(root, count):
    root.mkdir(parents=True, exist_ok=True)
    rows = []
    samples = {}
    for lang, locale in [("ja", "ja_jp"), ("en", "en_us")]:
        path = root / f"{locale}.parquet"
        if not path.exists():
            url = (
                f"https://huggingface.co/api/datasets/google/fleurs/parquet/{locale}/test/0.parquet"
            )
            urlretrieve(url, path.with_suffix(".part"))
            path.with_suffix(".part").replace(path)
        samples[lang] = []
        seen = set()
        for batch in pq.ParquetFile(path).iter_batches(batch_size=16):
            for item in batch.to_pylist():
                if item["id"] in seen:
                    continue
                audio, rate = sf.read(io.BytesIO(item["audio"]["bytes"]), dtype="float32")
                if rate != 16000 or not 4 <= len(audio) / rate <= 9:
                    continue
                seen.add(item["id"])
                key = f"{lang}-{item['id']}"
                text = item["raw_transcription"]
                sf.write(root / f"{key}.wav", audio, rate)
                rows.append(dict(id=key, language=lang, audio=f"{key}.wav", reference=text))
                samples[lang].append((key, audio, text))
                if len(seen) == count:
                    break
            if len(seen) == count:
                break
        if len(seen) != count:
            raise ValueError(f"Not enough {locale} clips")
    for i in range(count):
        a, b = samples["ja"][i], samples["en"][(i + 1) % count]
        if i % 2:
            a, b = b, a
        key = a[0] + "_" + b[0]
        sf.write(root / f"{key}.wav", np.concatenate([a[1], np.zeros(4800), b[1]]), 16000)
        rows.append(dict(id=key, language="ja-en", audio=f"{key}.wav", reference=a[2] + " " + b[2]))
    (root / "manifest.jsonl").write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)
    )


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), int(sys.argv[2]))
