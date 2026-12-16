/**
 * Drafts an answer for every annotated question of a recording, through the same endpoints and
 * client code as the replay page, while live captions run on the same GPU.
 *
 *   npm run eval:interview-answer -- --wav full.wav --labels full.labels.json --output private/answers.json \
 *     --email you@example.com --password ... [--url http://127.0.0.1:3000] [--reaction 500]
 *
 * Labels: { application, captions: [{ endMs, text }], turns: [{ id, question, endMs }] }, with times
 * in the recording. `captions` are the live captions used as conversation. The output contains
 * the recognized conversation, so keep it outside the repository.
 */
import fs from 'node:fs';
import WebSocket from 'ws';
import { consumeSseStream } from '../src/shared/lib/sse-stream.js';
import { AnswerRequest, conversation, recentAudio, relatedCards, type AnswerApi, type AnswerView } from '../src/features/interview-replay/model/answerDraft.js';
import { replayCaptions, type CaptionSocket } from '../src/features/interview-replay/model/captionReplay.js';
import { percentile } from '../src/features/interview-replay/model/metrics.js';
import { readArg, readPcm } from './wav-args.js';

const url = readArg('url', 'http://127.0.0.1:3000');
const reaction = Number(readArg('reaction', '500'));
const output = readArg('output');
const pcm = readPcm(readArg('wav'));
const labels = JSON.parse(fs.readFileSync(readArg('labels'), 'utf8')) as {
  application: string;
  captions: { endMs: number; text: string }[];
  turns: { id: string; question: string; endMs: number }[];
};

const login = await fetch(`${url}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: readArg('email'), password: readArg('password') }),
});
if (!login.ok) throw new Error(`Login failed: ${login.status}`);
const headers = { Cookie: login.headers.getSetCookie()[0].split(';')[0], Origin: url };
const prepared = await fetch(`${url}/api/interview/replay`, { headers });
if (!prepared.ok) throw new Error(`Replay is unavailable (${prepared.status}). Is INTERVIEW_REPLAY=true set?`);
const cardIds = new Set(((await prepared.json()) as { cards: { id: string }[] }).cards.map((card) => card.id));

const api: AnswerApi = {
  async recognize(audio, signal) {
    const response = await fetch(`${url}/api/interview/recognize`, {
      method: 'POST', signal, headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength) as BodyInit,
    });
    if (!response.ok) throw new Error(`Recognition failed: ${response.status}`);
    return ((await response.json()) as { text: string }).text;
  },
  async write(input, handlers, signal) {
    const response = await fetch(`${url}/api/interview/answer`, {
      method: 'POST', signal, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, application: labels.application }),
    });
    let done = false;
    await consumeSseStream(response, {
      onDelta: (value) => (value.cards ? handlers.onCandidates(value.cards) : handlers.onText(value.text)),
      onDone: () => { done = true; },
    });
    if (!done) throw new Error('Answer stopped early');
  },
};

// Keeps the caption models as busy as in an interview. Its text is not used.
const stop = new AbortController();
const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/api/captions?language=ja&target=zh&mode=answer`, { headers });
const ready = Promise.withResolvers<void>();
const load = replayCaptions(socket as unknown as CaptionSocket, pcm, { onStart: ready.resolve, onEvent() {} }, stop.signal)
  .catch((error) => { if (!stop.signal.aborted) { ready.reject(error); throw error; } });
await ready.promise;
await new Promise((resolve) => setTimeout(resolve, 8000));

const results = [];
for (const turn of labels.turns) {
  const pressed = turn.endMs + reaction;
  const context = conversation(labels.captions.filter((line) => line.endMs <= pressed).map((line) => ({ type: 'final', text: line.text })));
  const started = performance.now();
  const times: Record<'heard' | 'cards' | 'text' | 'lead' | 'done', number | null> = { heard: null, cards: null, text: null, lead: null, done: null };
  let view!: AnswerView;
  await new AnswerRequest(api, cardIds, (value) => {
    view = value;
    const at = Math.round(performance.now() - started);
    if (value.heard) times.heard ??= at;
    if (value.candidates.length) times.cards ??= at;
    if (value.draft) times.text ??= at;
    // The first sentence is complete once the first point begins, or the draft ends.
    if (value.draft?.points.length || (value.phase === 'done' && value.draft)) times.lead ??= at;
    if (value.phase === 'done') times.done ??= at;
  }).ask(recentAudio(pcm, pressed), context);
  results.push({ id: turn.id, question: turn.question, ms: times, related: relatedCards(view), ...view });
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
stop.abort();
await load;

const count = (test: (item: (typeof results)[number]) => boolean) => results.filter(test).length;
const spread = (key: 'heard' | 'cards' | 'text' | 'lead' | 'done') => {
  const values = results.flatMap((item) => item.ms[key] ?? []);
  return `${percentile(values, 0.5)} / ${percentile(values, 0.95)}`;
};
console.log(`${results.length} questions · answered ${count((item) => item.phase === 'done' && item.draft?.status === 'answer')} · missing ${count((item) => item.draft?.status === 'missing')} · unclear ${count((item) => item.draft?.status === 'unclear')} · failed ${count((item) => item.phase === 'failed')}`);
console.log(`points without a source ${results.flatMap((item) => (item.draft?.status === 'answer' ? item.draft.points : [])).filter((point) => !point.sources.length).length}`);
console.log(`ms from key press, p50 / p95: heard ${spread('heard')} · cards ${spread('cards')} · first words ${spread('text')} · first sentence ${spread('lead')} · complete ${spread('done')}`);
fs.writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 });
