import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, beforeEach, test } from 'node:test';
import type { AnswerCard } from '../../lib/interview/matching.js';

// One fake server plays both the local embedding runtime and the selection model.
let embedDelay = 0;
let llmDelay = 0;
let reply = '1';
let llmCalls = 0;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const json = (value: unknown) => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(value));
  if (req.url === '/interview/embeddings') {
    const { texts } = JSON.parse(body) as { texts: string[] };
    return setTimeout(() => json({ vectors: texts.map((text) => (text.includes('転職') ? [1, 0] : [0, 1])) }), embedDelay);
  }
  llmCalls += 1;
  return setTimeout(() => json({ choices: [{ message: { content: reply } }] }), llmDelay);
});
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
Object.assign(process.env, { LOCAL_AUDIO_ENGINE_URL: url, INTERVIEW_LLM_BASE_URL: url, LLM_API_KEY: 'general-purpose' });
const { prepareCards, suggest } = await import('../../lib/interview/suggest.js');
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { embedDelay = 0; llmDelay = 0; reply = '1'; llmCalls = 0; });

const card = (id: string, question: string): AnswerCard => ({ id, application: null, project: null, question, variants: [], points: [] });
const cards = [card('salary', '希望年収はいくらですか'), card('leaving', '転職理由は何ですか')];
await prepareCards(cards);

async function ask(question: string, signal = new AbortController().signal) {
  const seen: { cards: string[]; keywordOnly: boolean }[] = [];
  const result = await suggest({ question, cards, context: {} }, (value) => seen.push(value), signal);
  return { result, seen };
}

test('candidates arrive first, then the selected card', async () => {
  const { result, seen } = await ask('転職のきっかけは何ですか');
  assert.deepEqual(seen, [{ cards: ['leaving', 'salary'], keywordOnly: false }]);
  assert.deepEqual(result, { status: 'selected', card: 'leaving' });
});

test('slow embeddings degrade to keywords', async () => {
  embedDelay = 400;
  const { result, seen } = await ask('転職のきっかけは何ですか');
  assert.deepEqual(seen, [{ cards: ['leaving'], keywordOnly: true }]);
  assert.equal(result.status, 'selected');
});

test('timeouts and replies outside the candidates leave the choice to the user', async () => {
  reply = '9';
  assert.deepEqual((await ask('転職のきっかけは何ですか')).result, { status: 'manual', reason: 'unavailable' });
  llmDelay = 2500;
  assert.deepEqual((await ask('転職のきっかけは何ですか')).result, { status: 'manual', reason: 'timeout' });
});

test('acknowledgements and questions without a referent never reach the model', async () => {
  assert.deepEqual(await ask('はい、なるほど'), { result: { status: 'none' }, seen: [] });
  const { result, seen } = await ask('それはなぜですか');
  assert.deepEqual(result, { status: 'manual', reason: 'no-referent' });
  assert.equal(seen.length, 1);
  assert.equal(llmCalls, 0);
});

test('a withdrawn request stops instead of reporting a fallback', async () => {
  const abort = new AbortController();
  llmDelay = 500;
  const pending = ask('転職のきっかけは何ですか', abort.signal);
  setTimeout(() => abort.abort(), 50);
  await assert.rejects(pending, { name: 'AbortError' });
});
