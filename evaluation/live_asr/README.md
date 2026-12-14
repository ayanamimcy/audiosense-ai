# Live ASR benchmark

Compare four local engines on the same short clips. The benchmark runs one GPU process at a time outside the app, worker and database. See [the measured comparison](results.md).

## Run on Linux with CUDA

Use a fresh shell with an NVIDIA GPU at physical index 0, an up-to-date driver, Python 3.12 and uv. The tested machine has CUDA 12 libraries and supports CUDA 13 PyTorch. Allow space for several GB of weights and dependencies. Run from the repository root.

```bash
B=evaluation/live_asr
D=evaluation/results/live_asr
mkdir -p "$D"
uv venv "$D/venv" --python 3.12
source "$D/venv/bin/activate"
uv pip install torch==2.14.1 --torch-backend=cu130
uv pip install -r "$B/requirements.txt"

python "$B/fleurs.py" "$D/fleurs" 6
bash "$B/run.sh" "$D/fleurs/manifest.jsonl" "$D/fleurs-run"
```

For sentence-internal switches, obtain **jecs_ver1.zip** from the [JECS authors](https://sites.google.com/site/shinnosuketakamichi/research-topics/jecs_corpus) if your use qualifies under their terms. Use a separate output directory for each dataset. Keep recordings and transcripts private.

```bash
python "$B/jecs.py" /path/to/jecs_ver1.zip "$D/jecs" 12
bash "$B/run.sh" "$D/jecs/manifest.jsonl" "$D/jecs-run"
python "$B/compare.py" --jecs "$D/jecs/manifest.jsonl" "$D/jecs-run"/{whisper,turbo,nemotron,qwen}.json
```

The last command also checks whether each marked English phrase appears as consecutive normalized tokens anywhere in the transcript. A katakana rendering does not count as an English match.

For your own clips, supply a UTF-8 JSONL manifest. Paths are relative to the manifest. Use mono 16 kHz WAV clips up to 30 s, one utterance per file. The reference can also be a path ending in .txt. Use unique IDs.

```json
{"id":"demo","language":"ja-en","audio":"demo.wav","reference":"今日の meeting は午後です。"}
```

To rerun one engine, use `python "$B/bench.py" qwen "$D/fleurs/manifest.jsonl" "$D/fleurs-run/qwen.json"`. To regenerate the table, pass the JSON files for one dataset to `compare.py`. Run metric tests with `python3 -m unittest discover -s evaluation/live_asr`. Raw JSON files and terminal logs include hypotheses. Use a new output directory per experiment to avoid overwriting past results.

## Protocol

- **Input**. Decode the file into memory before timing. Supply Japanese or English for `ja` and `en`, auto-detect for `ja-en`. Warm up once on the first clip. Replay all clips at wall-clock speed. Late updates queue without skipping. Model downloads and loading are outside the latency measurements.
- **Whisper**. Faster Whisper small (Systran) and large-v3-turbo (mobiuslabsgmbh), default compute type and beam 5. **Qwen**. Qwen's Transformers-format 1.7B checkpoint, BF16, greedy decoding, 256 new tokens maximum. Whisper and Qwen decode the available prefix every 1,000 ms and once at the last sample. Use `--step-ms` to tune this interval. This measures a simple preview implementation, including repeat work. Qwen's vLLM streaming path is not measured.
- **Nemotron**. NVIDIA 3.5 ASR 0.6B, FP32, native cached RNNT streaming via Transformers, three lookahead tokens (320 ms setting). Zero-pad the incomplete final chunk and release it at EOF. The first emitted alphanumeric token counts as a partial.
- **Latency**. First = clip start to first nonempty alphanumeric preview, including any leading silence and possibly unstable text. Tail = last sample to final decoded text. Times include preprocessing, model execution, text decoding and any backlog. No network, browser, VAD endpointing, translation or UI. Empty previews have no first time. Median and nearest-rank p95 use observed values only.
- **Accuracy**. Score only final text. Normalize NFKC and case, remove apostrophes and replace punctuation with spaces. Japanese CER uses nonspace characters, English WER uses whitespace words. Mixed MER uses one unit per Japanese character or contiguous ASCII alphanumeric token. Pool edit counts before dividing by reference units. Numerals, kanji/kana and katakana transliterations remain distinct. Different metrics cannot be averaged into a single accuracy score.
- **Memory**. NVML process GPU usage sampled every 20 ms from loading through warm-up and replay, including non-PyTorch allocations. Peak applies to the entire run. Very short spikes may be missed. Use a single visible GPU, no MPS and host PID namespace.
- **Data**. [Google FLEURS](https://huggingface.co/datasets/google/fleurs) (Conneau et al., CC BY 4.0), first N distinct test IDs per language lasting 4–9 s. A second pass pairs Japanese clip i with English clip (i+1) mod N, alternating order with 300 ms silence. These artificial switches reuse the monolingual clips. JECS v1 (Takamichi et al.) uses the first N neutral CS lines in archive order, resampled from 24 to 16 kHz, with emphasis markers removed. Its single bilingual speaker reads scripted sentences. Neither dataset measures spontaneous meeting performance.

## Replay against the actual caption service

With the Python runtime running, use the same manifest and its real-time WebSocket endpoint. Each clip opens a new connection. The default URL is ws://127.0.0.1:8765/ws/captions. Override with --url when testing an isolated runtime. Use a private interface. The service accepts one caption stream per process.

```bash
python "$B/captions.py" "$D/fleurs/manifest.jsonl" "$D/live-fleurs.json"
python "$B/captions.py" "$D/jecs/manifest.jsonl" "$D/live-jecs.json"
```

These JSON files include partial and final messages with receipt times. Use the embedded summary for this test. The client does not sample remote GPU memory.

## Chinese translation with process memory sampling

Use a separate environment for the Python runtime (see main README). The replay client uses the benchmark requirements. Run the client on the same host as the service. Replace 12345 with the runtime PID visible to NVML. Warm up once with a bilingual clip, then replay in a single process.

```bash
python "$B/translation.py" "$D/fleurs/manifest.jsonl" "$D/jecs/manifest.jsonl" \
  --pid 12345 --root "$D" --output "$D/bilingual.json"
```

This downloads the FLEURS Mandarin test parquet into the root directory. It matches Chinese references by FLEURS ID, scores corpus chrF on the monolingual subsets only, and checks every nonempty source final has a Chinese final. First Chinese time starts at replay. Final translation lag runs from the source final to the matching Chinese final. Both include local WebSocket transport. Peak process MiB is sampled every 20 ms across both models. Keep the JSON local as it contains all previews and translations.

Generate an aggregate table with `python "$B/translation_report.py" "$D/bilingual.json"`.

## Dedicated translation vs general instruction following

Run the following in the Python runtime environment with the project runtime installed or its src directory on PYTHONPATH. Use the same bilingual.json captured above. Both processes reuse the live Simplified Chinese prompt, greedy generation and the 128-token limit. Run sequentially on an idle GPU.

```bash
python "$B/translator_ab.py" hy --input "$D/bilingual.json" --output "$D/hy-paired.json"
python "$B/translator_ab.py" qwen --input "$D/bilingual.json" --output "$D/qwen-paired.json"
```

The first three text requests warm up the model. The timed requests cover each source final in order plus eight illustrative meeting sentences without audio. Each output contains the source, translation and elapsed milliseconds. No history, term list or external API is used.

For a separate live comparison, start the benchmark-only server with one model at a time. Use the PID of this service in the replay client described above, point --url at ws://127.0.0.1:18766/ws/captions and give each run its own output file.

```bash
LOCAL_AUDIO_ENGINE_DEVICE=cuda LOCAL_AUDIO_ENGINE_HOST=127.0.0.1 LOCAL_AUDIO_ENGINE_PORT=18766 \
  python "$B/translator_ab.py" qwen --serve
```

This changes the weights only in the test process. The application default remains HY-MT1.5-1.8B.

### Fixed-window Japanese replay

Run `meeting.py` in a private output directory. It writes meeting text to the current directory.
Use a fresh process for each model, a mono 16 kHz WAV, and the manifest from
`fleurs.py`. Provide the absolute path to each local checkpoint.

```sh
export HF_HUB_OFFLINE=1 OMP_NUM_THREADS=4
python "$BENCH/meeting.py" haas "$WAV" "$HAAS_NEMO" --manifest "$FLEURS"
python "$BENCH/meeting.py" dialogue "$WAV" "$DIALOGUE_NEMO" --manifest "$FLEURS"
python "$BENCH/meeting.py" sense "$WAV" "$SENSEVOICE_DIR" --manifest "$FLEURS"
```

The 4070 run used Python 3.12, Haas-ASR acc614f, NeMo 2.7.3, Triton 3.8.0
(3.9.0 failed to load KDA), FunASR 1.4.29 and kaldi-native-fbank 1.23.3.
Checkpoint revisions were third-intelligence/Haas-ja-v1.0 660728d,
dena-ai/Haas-ja-v1.0-dialogue 8722f3f and FunAudioLLM/SenseVoiceSmall 3847d57.
The meeting had 74 non-overlapping 24 s windows including the shorter tail.
No external VAD, beam tuning or proofreading was applied. Latency covers
30 independent 3 s clips after one warmup. Peak allocation uses PyTorch's
allocator during inference. CER uses only six Japanese FLEURS clips and
the same normalization as bench.py. Do not infer meeting CER from this sample.

### Paired replay with HY-MT

Run `hybrid_replay.py` outside the repo. Add the project's `python-runtime/src`
to PYTHONPATH for CaptionTranslator. Pre-cache HY-MT and the ASR weights.
Use the environment from meeting.py for Haas and SenseVoice, and the Qwen
environment from bench.py for mixed Qwen replay. ROOT contains the FLEURS
manifest and jecs-phrases/manifest.jsonl.

```sh
python "$BENCH/hybrid_replay.py" haas "$ROOT" --model "$HAAS_NEMO" --wav "$WAV" --paced
python "$BENCH/hybrid_replay.py" english "$ROOT" --model "$SENSEVOICE_DIR" --paced
python "$BENCH/hybrid_replay.py" mixed "$ROOT" --model "$SENSEVOICE_DIR" --paced
python "$BENCH/hybrid_replay.py" qwen "$ROOT" --paced
```

Each run holds one ASR and one translator on GPU, re-decodes the growing
prefix every second, then translates the final text. The Japanese test uses
12 selected six-second excerpts from a long meeting (minimum 1614 s).
Do not publish the output files. They contain recognized and translated text.
With --paced, first and tail measure delay from clip start to first nonempty
text and from clip end to final Chinese translation. Without pacing these are
estimates. Percentiles use milliseconds. Peak MiB covers PyTorch allocations
after warm-up. The test excludes VAD endpoint detection and network/UI time.
