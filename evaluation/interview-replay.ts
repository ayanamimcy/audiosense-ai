/**
 * Full path from speech to card: live captions, pause previews, retrieval and selection,
 * measured from the annotated end of each question.
 *
 *   npm run eval:interview-replay -- --dir <wav + labels from synthesize.py> \
 *     --email you@example.com --password ... [--url http://127.0.0.1:3000] [--modes final,pause] [--repeat 2] [--label name]
 *
 * Needs the app running with INTERVIEW_REPLAY=true. Runs the same code as the replay page.
 */
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { consumeSseStream } from '../src/shared/lib/sse-stream.js';
import type { CaptionSocket } from '../src/features/interview-replay/model/captionReplay.js';
import { percentile, scoreTurns, summarize, type Scenario, type TurnResult } from '../src/features/interview-replay/model/metrics.js';
import type { Suggest, Suggestion } from '../src/features/interview-replay/model/questionTracker.js';
import { runReplay } from '../src/features/interview-replay/model/runReplay.js';

function readArg(name: string, fallback?: string) {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (value && !value.startsWith('--')) return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing --${name}`);
}

/** Reads the 16 kHz mono PCM16 WAVs written by synthesize.py. */
function readPcm(file: string) {
  const data = fs.readFileSync(file);
  let offset = 12;
  while (data.toString('ascii', offset, offset + 4) !== 'data') {
    if (data.toString('ascii', offset, offset + 4) === 'fmt ') {
      const [format, channels, rate] = [data.readUInt16LE(offset + 8), data.readUInt16LE(offset + 10), data.readUInt32LE(offset + 12)];
      if (format !== 1 || channels !== 1 || rate !== 16000) throw new Error(`${file} must be 16 kHz mono PCM16`);
    }
    offset += 8 + data.readUInt32LE(offset + 4);
  }
  const bytes = data.subarray(offset + 8, offset + 8 + data.readUInt32LE(offset + 4));
  return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}

const url = readArg('url', 'http://127.0.0.1:3000');
const dir = path.resolve(readArg('dir'));
const modes = readArg('modes', 'final,pause').split(',');
const repeat = Number(readArg('repeat', '1'));
const label = readArg('label', 'replay');

const login = await fetch(`${url}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: readArg('email'), password: readArg('password') }),
});
if (!login.ok) throw new Error(`Login failed: ${login.status}`);
const headers = { Cookie: login.headers.getSetCookie()[0].split(';')[0], Origin: url };
const prepared = await fetch(`${url}/api/interview/replay`, { headers });
if (!prepared.ok) throw new Error(`Replay is unavailable (${prepared.status}). Is INTERVIEW_REPLAY=true set?`);

const requests: { candidatesMs: number | null; totalMs: number; status: string }[] = [];
const suggestFor = (application: string): Suggest => async (request, onCandidates, signal) => {
  const started = performance.now();
  let candidatesMs: number | null = null;
  let result = { status: 'manual', reason: 'unavailable' } as Suggestion;
  const response = await fetch(`${url}/api/interview/suggest`, {
    method: 'POST', signal, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, application }),
  });
  await consumeSseStream(response, {
    onDelta: (value) => { candidatesMs = performance.now() - started; onCandidates(value.cards); },
    onDone: (value) => { result = value; },
  });
  requests.push({ candidatesMs, totalMs: performance.now() - started, status: result.status === 'manual' ? result.reason : result.status });
  return result;
};

const report: Record<string, unknown> = { label, createdAt: new Date().toISOString(), repeat };
for (const mode of modes) {
  requests.length = 0;
  const results: TurnResult[] = [];
  const turns = [];
  for (let round = 0; round < repeat; round += 1) {
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.labels.json')).sort()) {
      const scenario = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as Scenario;
      const query = `language=ja&target=zh${mode === 'pause' ? '&mode=interview' : ''}`;
      const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/api/captions?${query}`, { headers });
      const log = await runReplay({
        socket: socket as unknown as CaptionSocket,
        pcm: readPcm(path.join(dir, file.replace('.labels.json', '.wav'))),
        scenario, suggest: suggestFor(scenario.application), signal: new AbortController().signal,
      });
      results.push(...scoreTurns(scenario.turns, log));
      turns.push(...scenario.turns);
      // The runtime answers 1013 until the previous session has released its models.
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
  }
  const summary = summarize(results, turns);
  const timing = {
    candidatesP95: percentile(requests.flatMap((item) => item.candidatesMs ?? []), 0.95),
    totalP95: percentile(requests.map((item) => item.totalMs), 0.95),
    statuses: Object.fromEntries([...new Set(requests.map((item) => item.status))].map((status) => [status, requests.filter((item) => item.status === status).length])),
  };
  report[mode] = { summary, requests: timing, turns: results };
  console.log(`\n== ${mode}`, JSON.stringify(summary), '\nrequests', requests.length, JSON.stringify(timing));
  for (const item of results) {
    console.log(`${item.ok ? ' ' : '✗'} ${item.id} pause ${item.pauseMs} correct ${item.correctMs} final ${item.finalMs} settled ${item.settledMs} on ${item.endedOn}${item.wrong.length ? ` wrong ${item.wrong}` : ''} | ${item.recognized}`);
  }
}
const outDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'results/interview');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${label}.json`), `${JSON.stringify(report, null, 2)}\n`);
