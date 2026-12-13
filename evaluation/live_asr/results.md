# Live ASR comparison · 2026-12-13

Whisper large-v3-turbo had the lowest Japanese CER and tied Qwen3-ASR 1.7B for English WER. On JECS, Qwen had the lowest MER. Nemotron 3.5 ASR 0.6B returned final text fastest in all four groups. Faster Whisper small used the least memory. All four exceeded 50% MER on joined utterances. Evaluate language detection per utterance before deploying to bilingual meetings.

## JECS · intra-sentence Japanese and English

| Model | Set | N | Errors / units | Error % | First ms p50 / p95 | Tail ms p50 / p95 | Peak MiB |
|---|---|---:|---:|---:|---:|---:|---:|
| whisper | ja-en | 12 | 61 / 169 | 36.09 | 1081.0 / 1108 | 114.5 / 179 | 868 |
| turbo | ja-en | 12 | 67 / 169 | 39.64 | 1199.5 / 1211 | 224.0 / 359 | 2052 |
| nemotron | ja-en | 12 | 61 / 169 | 36.09 | 622.5 / 950 | 45.5 / 86 | 2754 |
| qwen | ja-en | 12 | 57 / 169 | 33.73 | 1274.0 / 1337 | 559.0 / 719 | 4266 |

- whisper retained 2/12 marked phrases.
- turbo retained 1/12 marked phrases.
- nemotron retained 1/12 marked phrases.
- qwen retained 2/12 marked phrases.

## FLEURS · Japanese, English and joined utterances

| Model | Set | N | Errors / units | Error % | First ms p50 / p95 | Tail ms p50 / p95 | Peak MiB |
|---|---|---:|---:|---:|---:|---:|---:|
| whisper | ja | 6 | 37 / 155 | 23.87 | 1569.0 / 3078 | 126.5 / 181 | 1124 |
| whisper | en | 6 | 9 / 92 | 9.78 | 1062.5 / 2075 | 112.0 / 125 | 1124 |
| whisper | ja-en | 6 | 157 / 242 | 64.88 | 2635.5 / 3803 | 200.0 / 5127 | 1124 |
| turbo | ja | 6 | 10 / 155 | 6.45 | 1117.0 / 1148 | 165.5 / 187 | 2116 |
| turbo | en | 6 | 5 / 92 | 5.43 | 1115.5 / 1127 | 152.0 / 161 | 2116 |
| turbo | ja-en | 6 | 128 / 242 | 52.89 | 1198.5 / 1309 | 236.5 / 435 | 2116 |
| nemotron | ja | 6 | 49 / 155 | 31.61 | 2706.0 / 3832 | 43.5 / 52 | 2754 |
| nemotron | en | 6 | 16 / 92 | 17.39 | 1411.0 / 1906 | 43.5 / 74 | 2754 |
| nemotron | ja-en | 6 | 124 / 242 | 51.24 | 2702.0 / 7348 | 43.0 / 54 | 2754 |
| qwen | ja | 6 | 25 / 155 | 16.13 | 1152.0 / 1190 | 743.0 / 1997 | 4850 |
| qwen | en | 6 | 5 / 92 | 5.43 | 1137.0 / 1240 | 770.0 / 982 | 4850 |
| qwen | ja-en | 6 | 145 / 242 | 59.92 | 1779.5 / 3238 | 764.5 / 2025 | 4850 |

## Reading these results

Each row pools final-text edit counts across the group. Use CER for Japanese, WER for English and MER for both mixed sets. The tables give median / p95 wall-clock milliseconds. The small sample makes p95 equal to the slowest observation in each row. Peak MiB is process GPU memory across a whole run, repeated for each of its language groups.

The JECS speaker switches language within a sentence. The four-edit advantage for Qwen is small. All four engines often rendered English as katakana. For instance, all four rendered *open* as オープン. That can preserve meaning, but it fails a search for the English spelling. Phrase retention requires an exact contiguous sequence of normalized tokens. Source spelling is preserved even for unusual spellings.

The FLEURS switch test joins two different utterances in alternating language order. There is no model reset at the boundary. Speaker, vocabulary and recording level can change together. Several final transcripts omit one language entirely. These pairs reuse the monolingual audio and should not be counted as independent recordings.

First latency includes leading silence. A first preview can be incorrect or disappear later. Tail latency starts at the known end of the file. A live application would add endpoint detection, transport and rendering. The 320 ms Nemotron setting controls encoder chunks. Qwen and Whisper repeatedly decode growing prefixes at a 1 s cadence, including the final prefix at EOF. The results compare these implementations and cannot establish a lower bound on any model's latency.

## Reproduction details

See [setup and protocol](README.md). Single GPU, Ubuntu 24.04, RTX 4070 Ti SUPER 16,376 MiB, driver 620.85.02, Python 3.12.15, torch 2.14.1+cu130, Transformers 5.27.1. Faster Whisper 1.2.1 used the server project's configured small model and the additional large-v3-turbo model, both with default compute type with CTranslate2 4.9.3 in an isolated environment. The app pins CTranslate2 4.7.1. No translation, diarization or concurrent model serving. One warm-up per process. One measured pass per set.

- [FLEURS](https://huggingface.co/datasets/google/fleurs), Conneau et al., [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Test split, six IDs per language plus six generated pairs, 168.4 seconds including the reused audio. Japanese IDs 1731, 1910, 1908, 1972, 1827, 1978. English IDs 1675, 1728, 1972, 1914, 1776, 1802.
- [JECS v1](https://sites.google.com/site/shinnosuketakamichi/research-topics/jecs_corpus), Takamichi et al., neutral CS 0000–0011, 39.21 seconds, one bilingual speaker. Text under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), emphasis markers removed for scoring. Audio subject to separate usage terms. No recordings distributed.

## Turbo with streaming Silero VAD · runtime WebSocket replay

One pass against the Python service on the same GPU. Each 64 ms PCM packet was sent at wall-clock speed after the service signalled ready. The timer includes leading silence, without model load or browser startup. Measurements use the runtime's default compute type. First is the first nonempty preview or final. The last column measures the time from the last file sample until the server acknowledged stop. When a pause already finalized the text, that time can be close to zero. It excludes any silence before EOF.

| Set | N | Turbo whole clip | Turbo + VAD | First median | Stop to done median |
|---|---:|---:|---:|---:|---:|
| Japanese CER | 6 | 6.45% | 6.45% | 2780 ms | 2 ms |
| English WER | 6 | 5.43% | 5.43% | 1270 ms | 156 ms |
| FLEURS joined MER | 6 | 52.89% | 7.02% | 1961 ms | 3 ms |
| JECS within-sentence MER | 12 | 39.64% | 40.83% | 1074 ms | 203 ms |

All six joined pairs had the expected language order. One Japanese utterance was split into two Japanese segments. The gain is on pauses between utterances. Within a sentence, English loanwords are often rendered in katakana. The small difference for JECS amounts to two more edits. The full-clip baseline supplies language hints for single-language clips, while live mode picks between Japanese and English on every segment. Live mode also uses gain adjustment, greedy previews, temperature zero and no timestamp tokens. This comparison measures the entire change.

A separate Chrome test used a simulated microphone playing the first FLEURS pair through the application, authenticated WebSocket proxy and remote GPU runtime. Timing numbers above are from the server replay only.

## Japanese and English to Simplified Chinese · 2026-12-13

Whisper large-v3-turbo, Silero VAD and Tencent HY-MT1.5-1.8B BF16 ran together on the RTX 4070 Ti SUPER. The server used Transformers 4.57.6 with torch 2.14.1+cu130 and CTranslate2 4.9.3. The project CUDA image pins torch 2.8.0 and CTranslate2 4.7.1. This was a source checkout test with cached weights, without rebuilding the production image.

Times below are median / nearest-rank p95. First Chinese includes leading silence and may be tentative. Final lag measures only the additional wait after a source segment is finalized. The client replayed audio at real speed over loopback WebSocket, one session per clip, after a bilingual warm-up. The preliminary cold run took 5.27 s from replay start to first Chinese on the first joined clip, with weights already downloaded. Loading and download time before the server ready signal is excluded.

| Group | Clips | Finals | First Chinese ms | Source final → Chinese final ms | chrF |
|---|---:|---:|---:|---:|---:|
| ja | 6 | 6 | 2875 / 3267 | 284 / 481 | 20.74 |
| en | 6 | 6 | 1326 / 2078 | 202 / 297 | 26.97 |
| ja-en | 6 | 13 | 1928.5 / 3190 | 173 / 308 | — |
| jecs | 12 | 12 | 1138 / 1280 | 131 / 779 | — |
| all | 30 | 37 | 1199.5 / 3190 | 179 / 481 | — |

Runtime peak GPU memory was 7086 MiB.

NVML sampled the server PID every 20 ms, excluding the desktop. The peak includes both models, allocator caches and runtime overhead. All 37 nonempty source finals matched a Chinese final by segment ID and audio end time. The server also emitted 94 interim translations. The JA and EN groups use distinct FLEURS clips. Joined clips reuse their audio. JECS is one bilingual speaker. Do not interpret these small groups as estimates of meeting accuracy.

Corpus chrF (SacreBLEU 2.6.0, default settings, higher is better) compares the Chinese translation of recognized speech with one Mandarin FLEURS reference matched by ID. This is character overlap, not a percent-correct score. Paraphrases, divergent references and ASR errors affect the result. Joined and JECS clips have no direct reference score.

### Manual review

- JA 1908 preserved the distinction between verbs and objects. EN 1972 retained the negation about dinosaurs. EN 1776 retained the range 150–200.
- JA 1827 lost the subject of the sentence before translation. Whisper heard 近く instead of 地殻. Both distances survived in Chinese.
- EN 1914 lost the distinction between hidden and expressed variation. JECS 0009 misinterpreted loan products as low-budget products even though the Japanese text contained ローンプロダクト.
- In Chrome, a simulated microphone played the first Japanese-to-English pair through the authenticated API proxy to the remote GPU. Both original lines and their Chinese translations appeared together. Stop returned the last translation and completion event before the normal recording upload.

## General-purpose LLM comparison · 2026-12-13

Qwen3-4B-Instruct-2507 replaced HY-MT only inside an isolated test process. Both used BF16, the same Chinese instruction, no history or glossary, greedy generation and the same 128-token cap. Same GPU and replay protocol as above. All 37 final source strings and segment IDs matched between runs. Qwen returned 37 final and 93 interim translations. The table shows Qwen medians / p95.

| Group | Clips | Finals | First Chinese ms | Source final → Chinese final ms | chrF |
|---|---:|---:|---:|---:|---:|
| ja | 6 | 6 | 2864.5 / 3216 | 265.5 / 376 | 22.49 |
| en | 6 | 6 | 1335 / 2126 | 374 / 542 | 35.96 |
| ja-en | 6 | 13 | 1957 / 3221 | 283 / 567 | — |
| jecs | 12 | 12 | 1189 / 1313 | 349.5 / 1116 | — |
| all | 30 | 37 | 1247 / 3216 | 320 / 567 | — |

Runtime peak GPU memory was 11468 MiB.

The general model used 4,382 MiB more at peak. Overall live median translation lag increased from 179 to 320 ms. For the six Japanese-only utterances, the gap was just 18.5 ms in Qwen's favor. These are single runs at different times, with variable GPU clocks and concurrent ASR work. The sample is too small to rank Japanese quality reliably. The higher chrF for Qwen indicates closer wording to these references, not a semantic accuracy percentage.

With ASR disabled and the same 37 fixed texts, median / p95 request times were 429 / 778 ms for HY-MT and 245 / 540 ms for Qwen. Each isolated run used three warm-up requests. Use the WebSocket figures for live UX.

Qwen correctly translated ローンプロダクト as a loan product and preserved the two categories of genetic variation. HY-MT misinterpreted both. Both missed 地殻 after the ASR error. In eight additional text-only meeting examples, Qwen correctly retained the direction of an API rate-limit change but added an absolute promise to a Japanese statement explicitly withholding one. HY-MT preserved uncertainty there. Both lost the production-environment qualifier in 本番環境. No cloud API, contextual prompting, quantization or model-specific optimization was tested.

### Post-recording review smoke test

Chrome played `ja-1731_en-1728.wav` once through a simulated microphone. The isolated app and worker used SQLite and connected to the RTX 4070 Ti SUPER runtime over SSH. Live HY-MT captions appeared in both languages. After stop, the worker reprocessed the WebM with Turbo and VAD, then requested contextual correction and translation from Qwen3-4B-Instruct-2507. Speaker labeling was unavailable without an HF token.

The 15-second recording took 7.416 seconds from task creation to completion, including 1.4 seconds in the transcription pipeline. The database and UI each showed two timestamped bilingual segments. The English sentence retained its spaces and stayed intact across the language boundary. The Chinese translation repeated 碱性 for “basic, alkaline”. This single run does not establish long-recording latency or accuracy.

A separate six-segment text probe corrected 本番感狂 to 本番環境 while preserving the negative instruction. It left 近く unchanged despite a preceding sentence about 月の地殻. Review can still miss homophones.

### Longer pauses and GPU stage isolation

On the same RTX 4070 Ti SUPER, the Chrome 15 s mixed-language replay with the 800 ms silence threshold yielded separate Japanese and English captions, then two timestamped bilingual entries. Whole-device peaks sampled at 200 ms intervals were 6,257 MiB live, 2,761 MiB during file transcription and 8,727 MiB during review. After completion the device used 1,027 MiB. The English translation still repeated 碱性. The earlier live latency figures above use the old 448 ms threshold.

In a separate review-only probe with the same 21 synthetic meeting sentences, peak memory fell from 10,632 MiB with Whisper resident to 8,953 MiB after releasing it. Review took 29.9 s and 30.2 s respectively. The probe did not request paragraph joins. These single-run samples can miss short peaks and include other GPU users.

For a controlled pause check, trim ja-1731 and en-1728 to 25 ms around samples above 10% of peak amplitude, then insert 550 ms of silence. Repeating the Japanese clip produced two final events at 448 ms and one at 800 ms, retaining both utterances. Japanese followed by English produced two final events under both settings. This checks boundaries on a small fixture, not overall transcription accuracy.
