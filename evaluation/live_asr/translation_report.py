"""Report only aggregate timing and quality, without printing subtitle text."""
import json
import math
from pathlib import Path
from statistics import median
import sys


def timing(ms):
    if not ms:
        return "—"
    return f"{median(ms):g} / {sorted(ms)[math.ceil(.95*len(ms))-1]}"


def table(result):
    rows = result["rows"]
    print("| Group | Clips | Finals | First Chinese ms | Source final → Chinese final ms | chrF |")
    print("|---|---:|---:|---:|---:|---:|")
    for group in ["ja", "en", "ja-en", "jecs", "all"]:
        subset = [r for r in rows if group == "all" or r["group"] == group]
        if not subset:
            continue
        first = [r["firstMs"] for r in subset]
        delays = [ms for r in subset for ms in r["lagMs"]]
        score = result["chrF"].get(group)
        formatted = f"{score:.2f}" if score is not None else "—"
        print(f"| {group} | {len(subset)} | {len(delays)} | {timing(first)} | {timing(delays)} | {formatted} |")
    print(f"\nRuntime peak GPU memory was {result['peakMiB']} MiB.")


if __name__ == "__main__":
    table(json.loads(Path(sys.argv[1]).read_text()))
