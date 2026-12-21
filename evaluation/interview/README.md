# Interview card matching

Measures whether an interviewer's question brings up the right prepared card, and whether
nothing is shown when there is nothing to answer. All people, companies and projects are fictional.

```bash
# Python environment needs torch and transformers >= 4.56. The embedding model (37M
# parameters) runs on CPU and is downloaded on first use.
npm run eval:interview -- --python /path/to/venv/bin/python --set dev
npm run eval:interview -- --python /path/to/venv/bin/python --set test --label test-<model>
```

The `hybrid+llm` arm sends questions and candidate cards to `LLM_API_BASE_URL` using
`LLM_API_KEY`, or to `--llm-url` (an OpenAI-compatible server) with `--llm-model`. Without
either it is skipped. Do not point it at an external service with real interview material
unless the owner agreed to that.

- `dev.jsonl` is for tuning. `test.jsonl` is for a decision: once its errors have been used to
  change the matching code or prompt, it is a second dev set and needs replacing.
- Keep a private set written by someone else, from real phrasing, outside Git for the final
  decision: `--questions /path/private.jsonl --cards /path/cards.json`. Result files hold card
  and question ids, not question text.
- `expected: []` means no card may be shown automatically.
- `top3` is what the user can still pick by hand. `correct` is the card shown automatically.
  Across rounds the worst one is reported. Timeouts and invalid replies are never correct.
- `hybrid` latency covers embedding and ranking. `hybrid+llm` latency is the LLM request alone.

## Results · 2026-12-16

i9-13900H, 4 CPU threads, ruri-v3-30m, 5 candidates sent to the LLM. Qwen3-4B-Instruct-2507
(BF16) ran on an RTX 4070 Ti SUPER with no captions running, 5 rounds. gpt-6-luna ran through an
OpenAI-compatible gateway with `--reasoning-effort none`, 3 rounds.

| `test`, 20 answerable + 10 not | In top 3 | Correct | Wrong card | False alarms | p95 ms |
|---|---:|---:|---:|---:|---:|
| keyword | 12/20 | 5/20 | 13 | 4/10 | 0.2 |
| vector | 18/20 | 17/20 | 3 | 8/10 | 7.8 |
| hybrid | 20/20 | 17/20 | 3 | 8/10 | 8.0 |
| hybrid + Qwen3-4B | 20/20 | 20/20 | 0 | **4/10** | 100.4 |
| hybrid + gpt-6-luna | 20/20 | 20/20 | 0 | 0/10 | **1606.7** |

The accuracy gate is top 3 ≥ 19, correct ≥ 17 and no false alarms. The latency gate is a selection
p95 of 1.5 s. Each model misses one:

- Qwen3-4B raises false alarms. Three of the four are questions with no referent and no context
  (「それはなぜですか」). The fourth matched overseas travel to the remote-work card.
- gpt-6-luna is accurate but slow: p50 1024 ms, and 1 of 84 requests hit the 2 s timeout.

Parameters were chosen on `dev`, and neither the code nor the prompt changed between the two `test`
runs. On `dev`, d13 (「どうして弊社なのでしょうか」) fails for both models because retrieval leaves the
right card out of the five candidates. The cards, questions and prompt share one author, so real
interviews will score lower.

### After the follow-up rule

Questions that open with a reference and have no context are no longer decided automatically, and
follow-ups are searched together with the previous question. With Qwen3-4B, `dev` (now 16 + 10)
gives 14/16 correct, 2 wrong cards and 0/10 false alarms. `test` gives 20/20 and 1/10 (t30), but
its errors prompted this change, so that is a regression check and **not** a pass. A new set is
needed. Still wrong on `dev`: d13, and d26, where 「それはどうしてですか」 after the salary question
selects the reason for leaving.

## Sharing one GPU with live captions · 2026-12-16

Runtime captions (Haas-ja-v1.0-dialogue + HY-MT1.5-1.8B) and Qwen3-4B BF16 in a second process on
an RTX 4070 Ti SUPER, 16,376 MiB, torch 2.8.0, transformers 4.57.6. Each run replays 176 s of six
FLEURS clips at wall-clock speed. The first 20 s are excluded. Lag is measured from `endMs`, so the
2.08 s endpoint silence is not included. Translation lag starts at the source final. Values are
p50 / p95 ms, with 15 finals per run, so p95 is the slowest one.

| Load | Preview lag | Final lag | Translation lag | Selection | Whole-device peak MiB |
|---|---:|---:|---:|---:|---:|
| captions only | 164 / 216 | 189 / 254 | 188 / 331 | — | 6161 |
| captions only, repeat | 159 / 210 | 184 / 250 | 186 / 328 | — | 6172 |
| 4B loaded, idle | 161 / 215 | 187 / 250 | 326 / 648 | — | 14295 |
| one selection per 5 s | 162 / 223 | 186 / 249 | 534 / 962 | 105 / 131 | 14305 |
| one selection per 5 s, repeat | 161 / 216 | 186 / 249 | 184 / 329 | 104 / 116 | 14287 |
| selections back to back | 194 / 280 | 238 / 331 | 412 / 726 | 98 / 141 | 14329 |

Source captions are unaffected at a realistic rate. Translation lag varied between runs without a
clear link to the selection load. The peak includes about 1 GB used by the desktop and leaves about
2 GB free. Not covered: two live caption tracks, sessions longer than three minutes, and file
transcription or review while the 4B model is loaded.

```bash
python evaluation/interview/llm_server.py   # second process, port 18080
python evaluation/interview/gpu_share.py ja-*.wav --label load --request body.json --interval 5
```

`body.json` is a chat completion request from `buildSelectionMessages`. Wait a few seconds between
runs: the runtime answers 1013 until the previous session has released its models.

## Speech to card replay · 2026-12-16

`replay/*.json` are two scripted interviews, 26 turns including acknowledgements, corrections after
a pause, follow-ups and questions without a card. `synthesize.py` speaks them with Open JTalk, so
the end of every question is known to the sample.

```bash
pip install pyopenjtalk scipy soundfile
python evaluation/interview/synthesize.py evaluation/interview/replay/*.json --output /tmp/replay
python evaluation/interview/llm_server.py          # or any OpenAI-compatible server
# Run the Python runtime, then the app with:
#   INTERVIEW_REPLAY=true INTERVIEW_LLM_BASE_URL=http://127.0.0.1:18080/v1
npm run eval:interview-replay -- --dir /tmp/replay --email you@example.com --password ... --repeat 2
```

The same replay runs in the browser at `/interview-replay`: choose a WAV and its labels. To use a
real recording, write a labels file with `application` and `turns` (`id`, `kind`, `question`,
`startMs`, `endMs`, `expected`, optional `project`). `endMs` is the annotated end of speech.

With `mode=interview` the runtime reports the text after 544 ms of quiet (`"pause": true`). The card
is requested then, marked tentative, withdrawn if the speaker goes on, and settled by the final.

Same machine and models as above, captions, translation and selection on one GPU, two rounds
(38 answerable, 14 not). Delays are p50 / p95 ms from the annotated end of speech.

| | Final captions only | With pause previews | Target |
|---|---:|---:|---:|
| Correct | 38/38 | 38/38 | |
| False alarms | 0/14 | 0/14 | 0 |
| Right card shown | 2470 / 2587 | 889 / 980 | p95 ≤ 1500 |
| Final caption | 2292 / 2420 | 2289 / 2420 | not slower |
| Wrong card shown briefly | 0 | 4 | |

Candidates arrived in 42 ms p95 and the whole request took 194 ms p95. The four brief wrong cards are
the same two turns in both rounds (a10, h09): the speaker pauses for 900 ms after naming another
topic, and the card is withdrawn when they go on.

In an earlier single pass right after the runtime started, the first question took 2347 ms because
the translation weights were still loading. That pass also showed a wrong card for
「それは大変でしたね」, which led to the comment rule in `isAcknowledgement`.

Limits: a synthetic voice with clean audio, scripts written by the author of the matching code and
used while developing it, one machine over loopback. Real interviewers hesitate, overlap and are
misheard. Questions split by more than 2.08 s of silence are still treated as two.

## Answers on request · 2026-12-16

One real 64-minute interview, used with the candidate's consent and kept out of the repository,
changed the plan. Automatic cards did not survive it: 7/14 correct, 16/32 false alarms, right card
p50 / p95 2619 / 3097 ms. With hand-corrected questions the 4B model still picked a card for 23 of 28
questions that had none. Two thirds of the questions had no card, and many were follow-ups to what
the candidate had just said.

So the replay page now works on request. Press Space when the question ends:

1. The last 30 seconds are recognized again with large-v3, locally (`POST /api/interview/recognize`).
2. Cards are searched with the last 60 characters, without a model choosing one.
3. `INTERVIEW_ANSWER_*` drafts one sentence and two or three points from the conversation and the
   cards, each with its source (`POST /api/interview/answer`). Text and cards leave the machine if
   that server is external; audio does not.

Automatic cards remain behind a switch, for measuring.

```bash
npm run eval:interview-answer -- --wav full.wav --labels full.labels.json --output private/answers.json \
  --email you@example.com --password ...
```

37 questions, key pressed 500 ms after the annotated end, live captions running on the same GPU and
used as conversation, `gpt-6.2-sol` with low effort over the internet:

| | Result |
|---|---:|
| Drafted an answer | 28, of which 26 to the point in the author's reading |
| Said the material has no answer | 7 |
| Asked to repeat the question | 1 |
| Failed, no text within 8 s | 1 |
| Expected card among those listed | 13/14 |
| Question recognized, p50 / p95 | 764 / 1370 ms |
| First sentence, p50 / p95 | 2596 / 4473 ms |
| Complete, p50 / p95 | 3975 / 5627 ms |

Times start at the key press. The run before it had no failures and 2679 / 3482 ms for the first
sentence. Whole-device peak was about 10.8 GB, sampled every 10 s. `mode=answer` loads large-v3 for
the session, so do not combine it with the local 4B model on a 16 GB card.

Limits: one interview, labelled and judged by the author. The 60-character search, the cards added
from the draft and the rule to prefer prepared answers were all chosen on these questions. Both
speakers were on one track without speaker labels. A source shows where a point claims to come from;
it does not prove the point says the same thing.

## Live interviews · 2026-12-16

`/interview` runs the same flow on a live meeting. The browser shares the sound of a meeting tab,
window or screen and opens the microphone. Both leave as one stereo stream on one audio clock:
interviewer left, user right. The runtime (`mode=answer&tracks=2`) keeps separate voice detection on
a shared decoder. Only the interviewer gets previews and translation. Only the interviewer's last
30 seconds are recognized again, and the conversation names both speakers. The optional recording is
one stereo file kept in the browser.

"Float above the meeting" opens an always-on-top window (Document Picture-in-Picture, desktop Chrome)
with the interviewer's last words, their translation, the draft and its cards. Space drafts an answer
while that window or the main page has focus. Anyone you share your whole screen with can see it.

220 s of the real interview, cut into two tracks by hand, first 20 s excluded. Lag behind `endMs`,
p50 / p95 ms:

| | One track | Two tracks |
|---|---:|---:|
| Interviewer previews (32) | 141 / 257 | 129 / 253 |
| Interviewer translation (16) | 320 / 525 | 581 / 1127 |
| Interviewer finals (2) | 230 / 230 | 232 / 232 |
| User finals (8) | — | 323 / 443 |

One run each, with too few finals to judge the tail. Checked in headless Chromium with the meeting
sound injected, so the real share dialog, macOS permissions, echo without headphones and a full-length
interview are untested.

## Private applications and streaming answers · 2026-12-17

Run the database migrations and set `INTERVIEW_REPLAY=true` on the API server. This enables the
interview pages and their caption modes. The shared replay page only reads the bundled fictional
cards. The previous server-wide `INTERVIEW_REPLAY_CARDS` override is ignored. Import personal files
on **/interview** instead. Each saved application belongs to a user and workspace. The server stores
extracted text in the application database, so review it before saving. Word images and layout are
not imported. Check the preview for numbered questions and any omitted notes.

For drafting, configure a dedicated Chat Completions endpoint with `INTERVIEW_ANSWER_BASE_URL`
(including its API version path) and `INTERVIEW_ANSWER_API_KEY`. The model defaults to
`gpt-6.2-sol` with low reasoning effort. The general chat credentials are never reused.
Select **Draft with** only when you intend to send the current application's saved text and recent
conversation to the displayed destination. Try a typed question without recording first. During a
permitted interview, press Space in the main or floating window to request a streamed Japanese
draft. Candidate search runs in parallel. With drafting off or a failed model request, manually
open a suggested original. Check generated claims against their sources. Audio recognition remains
on the configured audio runtime. Recording is separately opt-in.

Recheck the selection-only control with
`npm run eval:interview -- --questions evaluation/interview/conditions.jsonl --label conditions`.
It does not measure the draft generator. On the RTX 4070 Ti SUPER, two rounds with local Qwen3-4B
after revising the prompt matched 20/20 positives and rejected 10/10 negatives on test.jsonl,
plus 3/3 and 3/3 on conditions.jsonl. The original prompt had one false positive. Treat both sets
as regression checks after inspecting the errors. A synthetic 4.17 s Japanese question replayed on
two tracks with a 1 s offset yielded final captions about 2.35 s after the last audible sample on
both tracks in three runs. Warm large-v3 re-recognition took 233–235 ms while Haas was loaded.
This measurement excludes translation, network and GPT generation.
