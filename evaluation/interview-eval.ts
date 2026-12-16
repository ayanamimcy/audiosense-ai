/**
 * Does the right prepared answer card come up for an interviewer's question, and does
 * nothing come up when there is nothing to answer?
 *
 *   npm run eval:interview -- --python <python with torch + transformers> [--set dev|test]
 *     [--questions path --cards path] [--model cl-nagoya/ruri-v3-30m] [--repeat 5]
 *     [--llm-url http://127.0.0.1:8080/v1] [--llm-model name] [--reasoning-effort none]
 *     [--label name]
 *
 * Compares keyword, vector, hybrid, and hybrid + LLM selection. Embeddings run locally on CPU.
 * The selection arm sends questions and candidate cards to LLM_API_BASE_URL (or --llm-url);
 * without a key or --llm-url it is skipped. Tune on `dev`, never on `test`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import config from '../lib/config.js';
import { normalizeForCer } from '../lib/evaluation/metrics.js';
import {
  buildSelectionMessages, cardPhrasings, cardsForApplication, fuseCandidates, isAcknowledgement, lacksReferent,
  parseSelection, rankByKeyword, rankByVector, retrievalText, type AnswerCard, type QuestionContext,
} from '../lib/interview/matching.js';

interface Question {
  id: string;
  kind: string;
  application: string;
  question: string;
  context?: QuestionContext;
  /** Acceptable card ids; empty means no card may be shown automatically. */
  expected: string[];
}

interface Outcome {
  id: string;
  kind: string;
  candidates: string[];
  /** Card shown automatically; null when the arm declined, undefined when it could not decide. */
  chosen: string | null | undefined;
  failure?: string;
  latencyMs: number;
}

const SHOWN = 3;

function readArg(name: string, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] : null;
}

const root = path.join(path.dirname(new URL(import.meta.url).pathname), 'interview');
const set = readArg('set', 'dev');
const questionsPath = path.resolve(readArg('questions', path.join(root, `${set}.jsonl`)));
const cards = JSON.parse(fs.readFileSync(path.resolve(readArg('cards', path.join(root, 'cards.json'))), 'utf8')) as AnswerCard[];
const questions = fs.readFileSync(questionsPath, 'utf8').split('\n').filter((line) => line.trim())
  .map((line) => JSON.parse(line) as Question);
const embeddingModel = readArg('model', 'cl-nagoya/ruri-v3-30m');
const repeat = Math.max(1, Number(readArg('repeat', '5')));
const pool = Math.max(SHOWN, Number(readArg('pool', '5')));
const timeoutMs = Number(readArg('timeout', '2000'));
const llmUrl = readArg('llm-url', config.llm.baseUrl);
const llmModel = readArg('llm-model', config.llm.model);
// Reasoning models need this: thinking tokens would use up the timeout.
const reasoningEffort = readArg('reasoning-effort');
const label = readArg('label', path.basename(questionsPath, '.jsonl'));
// The configured key belongs to the configured host; do not send it to a --llm-url override.
const llmKey = llmUrl === config.llm.baseUrl ? config.llm.apiKey : 'local';

const ids = new Set(cards.map((card) => card.id));
const phrasings = new Set(cards.flatMap((card) => cardPhrasings(card).map(normalizeForCer)));
for (const question of questions) {
  const visible = new Set(cardsForApplication(cards, question.application).map((card) => card.id));
  const bad = question.expected.filter((id) => !ids.has(id) || !visible.has(id));
  if (bad.length) throw new Error(`${question.id}: expected cards missing or outside the application: ${bad.join(', ')}`);
  if (phrasings.has(normalizeForCer(question.question))) throw new Error(`${question.id}: question is copied into a card`);
}

const worker = spawn(readArg('python', 'python3'), [path.join(root, 'embed.py'), '--model', embeddingModel], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, CUDA_VISIBLE_DEVICES: '' },
});
worker.on('error', (error) => { throw error; });
const replies = readline.createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
async function reply() {
  const next = await replies.next();
  if (next.done) throw new Error('Embedding worker exited. Pass --python for an environment with torch and transformers.');
  return JSON.parse(next.value) as { vectors: number[][] };
}
async function embed(texts: string[], kind: 'query' | 'document') {
  worker.stdin.write(`${JSON.stringify({ texts, kind })}\n`);
  return (await reply()).vectors;
}

async function select(question: Question, candidates: AnswerCard[]) {
  const response = await fetch(`${llmUrl}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llmKey}` },
    body: JSON.stringify({
      model: llmModel,
      messages: buildSelectionMessages(question.question, candidates, question.context),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : { temperature: 0 }),
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  return parseSelection(body.choices?.[0]?.message?.content || '', candidates);
}

await reply();
const vectorsById = new Map<string, number[][]>();
for (const card of cards) vectorsById.set(card.id, await embed(cardPhrasings(card), 'document'));

const useLlm = Boolean(llmKey);
const arms: Record<string, Outcome[]> = { keyword: [], vector: [], hybrid: [], ...(useLlm ? { 'hybrid+llm': [] } : {}) };
if (useLlm) {
  // Connection setup and model warm-up are not part of the per-question latency.
  await select(questions[0], cardsForApplication(cards, questions[0].application).slice(0, pool)).catch(() => undefined);
}

for (let round = 0; round < repeat; round += 1) {
  for (const question of questions) {
    const add = (arm: string, outcome: Omit<Outcome, 'id' | 'kind'>) => (
      arms[arm].push({ id: question.id, kind: question.kind, ...outcome })
    );
    if (isAcknowledgement(question.question)) {
      for (const arm of Object.keys(arms)) add(arm, { candidates: [], chosen: null, latencyMs: 0 });
      continue;
    }
    const visible = cardsForApplication(cards, question.application);
    const started = performance.now();
    const text = retrievalText(question.question, question.context);
    const keyword = rankByKeyword(text, visible);
    const keywordMs = performance.now() - started;
    const [query] = await embed([text], 'query');
    const vector = rankByVector(query, visible, visible.map((card) => vectorsById.get(card.id)!));
    const vectorMs = performance.now() - started - keywordMs;
    const hybrid = fuseCandidates(question.question, visible, { keyword, vector }, question.context);
    const hybridMs = performance.now() - started;
    const top = (ranked: string[], latencyMs: number) => ({ candidates: ranked.slice(0, SHOWN), chosen: ranked[0] ?? null, latencyMs });
    add('keyword', top(keyword.map((item) => item.id), keywordMs));
    add('vector', top(vector.map((item) => item.id), vectorMs));
    add('hybrid', top(hybrid, hybridMs));
    if (!useLlm) continue;
    if (lacksReferent(question.question, question.context)) {
      add('hybrid+llm', { candidates: hybrid.slice(0, SHOWN), chosen: null, latencyMs: 0 });
      continue;
    }

    const candidates = hybrid.slice(0, pool).map((id) => visible.find((card) => card.id === id)!);
    const asked = performance.now();
    let chosen: string | null | undefined;
    let failure: string | undefined;
    try {
      chosen = await select(question, candidates);
      if (chosen === undefined) failure = 'invalid reply';
    } catch (error) {
      failure = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : String(error);
    }
    add('hybrid+llm', { candidates: hybrid.slice(0, SHOWN), chosen, failure, latencyMs: performance.now() - asked });
  }
}
worker.stdin.end();

const byId = new Map(questions.map((question) => [question.id, question]));
const positives = questions.filter((question) => question.expected.length).length;
const negatives = questions.length - positives;
const summary = Object.fromEntries(Object.entries(arms).map(([arm, outcomes]) => {
  // Retrieval is deterministic. Selection is scored by its worst round so luck cannot pass it.
  const rounds = Array.from({ length: repeat }, (_, i) => outcomes.slice(i * questions.length, (i + 1) * questions.length));
  const count = (test: (outcome: Outcome, question: Question) => boolean) => (
    rounds.map((items) => items.filter((item) => test(item, byId.get(item.id)!)).length)
  );
  const correct = (item: Outcome, q: Question) => Boolean(item.chosen && q.expected.includes(item.chosen));
  const timed = outcomes.filter((item) => item.latencyMs > 0).map((item) => item.latencyMs);
  return [arm, {
    inTop3: Math.min(...count((item, q) => item.candidates.some((id) => q.expected.includes(id)))),
    correct: Math.min(...count(correct)),
    wrongCard: Math.max(...count((item, q) => q.expected.length > 0 && Boolean(item.chosen) && !correct(item, q))),
    falseAlarms: Math.max(...count((item, q) => !q.expected.length && Boolean(item.chosen))),
    failures: outcomes.filter((item) => item.failure).length,
    p50Ms: percentile(timed, 0.5),
    p95Ms: percentile(timed, 0.95),
  }];
}));

console.log(`${path.basename(questionsPath)}: ${positives} answerable, ${negatives} not · ${cards.length} cards · ${repeat} rounds, worst shown · ${embeddingModel}${useLlm ? ` · ${llmModel}` : ''}`);
for (const [arm, s] of Object.entries(summary)) {
  console.log(`${arm.padEnd(11)} top3 ${s.inTop3}/${positives}  correct ${s.correct}/${positives}  wrong card ${s.wrongCard}  false alarms ${s.falseAlarms}/${negatives}  failures ${s.failures}  p50 ${s.p50Ms?.toFixed(1)}ms  p95 ${s.p95Ms?.toFixed(1)}ms`);
}
if (!useLlm) console.log('hybrid+llm skipped: set LLM_API_KEY or pass --llm-url');

console.log('\nErrors by arm (union of all rounds):');
for (const [arm, outcomes] of Object.entries(arms)) {
  const errors = new Set(outcomes.flatMap((item) => {
    const q = byId.get(item.id)!;
    const ok = q.expected.length ? Boolean(item.chosen && q.expected.includes(item.chosen)) : !item.chosen && !item.failure;
    return ok ? [] : [`  ${item.id} ${item.kind}: ${item.failure || item.chosen || 'none'} (want ${q.expected.join('/') || 'none'}; top3 ${item.candidates.join(', ') || '-'})`];
  }));
  console.log(`${arm}\n${[...errors].join('\n') || '  none'}`);
}

const outDir = path.join(root, '../results/interview');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${label}.json`);
fs.writeFileSync(outFile, `${JSON.stringify({
  label, createdAt: new Date().toISOString(), questions: path.basename(questionsPath), embeddingModel,
  llm: useLlm ? { model: llmModel, host: new URL(llmUrl).host, timeoutMs, reasoningEffort: reasoningEffort || null } : null, pool, repeat, summary, arms,
}, null, 2)}\n`);
console.log(`\nWrote ${path.relative(process.cwd(), outFile)}`);
