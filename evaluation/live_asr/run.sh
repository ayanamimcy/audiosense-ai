#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then
    echo "Usage: $0 MANIFEST OUTPUT_DIR" >&2
    exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
nvidia="$(python -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/nvidia"
mkdir -p "$2"
for engine in whisper turbo nemotron qwen; do
    (
        if [[ $engine == whisper || $engine == turbo ]]; then
            export LD_LIBRARY_PATH="$nvidia/cudnn/lib:$nvidia/cublas/lib:/usr/local/cuda/lib64:${LD_LIBRARY_PATH:-}"
        fi
        python "$here/bench.py" "$engine" "$1" "$2/$engine.json"
    )
done
python "$here/compare.py" "$2"/{whisper,turbo,nemotron,qwen}.json | tee "$2/comparison.md"
