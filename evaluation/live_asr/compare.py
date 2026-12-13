"""Render aggregate results without exposing transcripts."""

import argparse
import json
from pathlib import Path

from bench import units


def phrase_hits(phrases, rows):
    hits = total = 0
    for row in rows:
        tokens = units(row["hypothesis"], "ja-en")
        for text in phrases[row["id"]]:
            target = units(text, "ja-en")
            hits += any(tokens[i : i + len(target)] == target for i in range(len(tokens)))
            total += 1
    return hits, total


def table(paths, manifest=None):
    print(
        "| Model | Set | N | Errors / units | Error % | First ms p50 / p95 | Tail ms p50 / p95 | Peak MiB |"
    )
    print("|---|---|---:|---:|---:|---:|---:|---:|")
    expected = None
    coverage_lines = []
    if manifest:
        phrases = {
            r["id"]: r["phrases"] for r in map(json.loads, manifest.read_text().splitlines())
        }
    for path in paths:
        report = json.loads(Path(path).read_text())
        keys = [(r["id"], r["language"], r["samples"], r["units"]) for r in report["rows"]]
        if expected is not None and expected != keys:
            raise ValueError(f"Clip list differs in {path}")
        expected = keys
        if manifest:
            hits, total = phrase_hits(phrases, report["rows"])
            coverage_lines.append(f"- {report['engine']} retained {hits}/{total} marked phrases.")
        for lang, s in report["summary"].items():
            first, tail = s["first_ms"], s["tail_ms"]
            coverage = "" if first["n"] == s["n"] else f" ({first['n']} emitted)"
            print(
                f"| {report['engine']} | {lang} | {s['n']} | {s['errors']} / {s['units']} "
                f"| {s['error_pct']} | {first['median']} / {first['p95']}{coverage} "
                f"| {tail['median']} / {tail['p95']} | {report['peak_mib']} |"
            )
    if coverage_lines:
        print()
        print(*coverage_lines, sep="\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--jecs", type=Path)
    parser.add_argument("reports", nargs="+")
    args = parser.parse_args()
    table(args.reports, args.jecs)
