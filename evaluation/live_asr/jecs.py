"""Convert local JECS v1 neutral code-switching clips. Do not redistribute."""

import io
import json
import re
import sys
import zipfile
from pathlib import Path

import soundfile as sf
from scipy.signal import resample_poly


def prepare(archive, root, count):
    root.mkdir(parents=True, exist_ok=True)
    rows = []
    with zipfile.ZipFile(archive) as z:
        base = "jecs_ver1/neutral/"
        lines = z.read(base + "transcripts_cs.txt").decode("utf-8").splitlines()
        for line in lines[:count]:
            key, ref = line.split(": ", 1)
            name = key + ".wav"
            audio, rate = sf.read(
                io.BytesIO(z.read(base + "wav24kHz16bit/" + name)), dtype="float32"
            )
            if rate != 24000:
                raise ValueError(rate)
            sf.write(root / name, resample_poly(audio, 2, 3), 16000)
            rows.append(
                dict(
                    id=key,
                    language="ja-en",
                    audio=name,
                    reference=ref.replace("*", " "),
                    phrases=re.findall(r"\*([^*]+)\*", ref),
                )
            )
    (root / "manifest.jsonl").write_text(
        "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    )


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))
