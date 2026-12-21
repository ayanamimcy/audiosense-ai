import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, beforeEach, test } from 'node:test';
import type { AnswerCard } from '../../lib/interview/matching.js';
import { AnswerRequest, conversation, parseDraft, recentAudio, relatedCards, type AnswerApi, type AnswerView } from '../../src/features/interview-replay/model/answerDraft.js';

let chunks: string[] = [];
let status = 200;
let request: any;
let authorization: string | undefined;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  request = JSON.parse(body);
  authorization = req.headers.authorization;
  res.statusCode = status;
  for (const chunk of chunks) {
    res.write(chunk);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  res.end();
});
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
Object.assign(process.env, {
  INTERVIEW_ANSWER_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  INTERVIEW_ANSWER_MODEL: 'writer', INTERVIEW_ANSWER_REASONING_EFFORT: 'low',
  INTERVIEW_ANSWER_API_KEY: '', LLM_API_KEY: 'general-purpose',
});
const { buildAnswerMessages, writeAnswer } = await import('../../lib/interview/answer.js');
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { status = 200; });

const card = (id: string, points = ['答え。']): AnswerCard => ({ id, application: null, project: null, question: `${id}の質問`, variants: [], points });
const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const input = { heard: '別の案はありましたか', context: '会話です', cards: [card('a')] };
const write = async () => {
  let text = '';
  await writeAnswer(input, (part) => { text += part; }, new AbortController().signal);
  return text;
};

test('streams text, also when an event is split between chunks', async () => {
  const second = delta('ました。');
  chunks = [delta('検討し'), second.slice(0, 20), second.slice(20), 'data: [DONE]\n\n'];
  assert.equal(await write(), '検討しました。');
  assert.equal(request.model, 'writer');
  assert.equal(request.reasoning_effort, 'low');
  assert.equal(authorization, undefined, 'the general LLM key must not be used');
  assert.match(request.messages[0].content, /\[a\] aの質問\n答え。/);
  assert.match(request.messages[1].content, /【直前の音声】\n別の案はありましたか$/);
});

test('cut-off streams and provider errors are failures', async () => {
  chunks = [delta('検討し')];
  await assert.rejects(write(), /stopped early/);
  status = 429;
  chunks = [];
  await assert.rejects(write(), /429/);
});

test('oversized material and conversation are limited', () => {
  const [system, user] = buildAnswerMessages({ heard: 'x', context: `old${'あ'.repeat(3000)}new`, cards: [card('a', ['い'.repeat(39_000)]), card('b', ['う'.repeat(2000)])] });
  assert.ok(system.content.includes('[a]') && !system.content.includes('[b]'));
  assert.ok(user.content.includes('new') && !user.content.includes('old'));
});

const ids = new Set(['q01', 'q45']);

test('a draft can be read while it arrives, and unknown sources are dropped', () => {
  assert.equal(parseDraft('', ids), null);
  assert.deepEqual(parseDraft('検討しま', ids), { status: 'answer', lead: '検討しま', points: [] });
  assert.deepEqual(parseDraft('はい、しました。\n・実装を担当 [q45][会話]\n・十年担当 [q99]\n・途中 [q4', ids)!.points, [
    { text: '実装を担当', sources: ['q45', '会話'] },
    { text: '十年担当', sources: [] },
    { text: '途中', sources: [] },
  ]);
  assert.deepEqual(parseDraft('A\n- 二つ [q01, q45]', ids)!.points[0].sources, ['q01', 'q45']);
});

test('cited cards are added after the search results', () => {
  const draft = parseDraft('A\n・x [q45][会話]\n・y [q01]', ids);
  assert.deepEqual(relatedCards({ candidates: ['q01', 'q02'], draft }), ['q01', 'q02', 'q45']);
  assert.deepEqual(relatedCards({ candidates: ['q02'], draft: null }), ['q02']);
});

test('missing facts and unclear questions are told apart from answers', () => {
  assert.deepEqual(parseDraft('資料なし：時期を補ってください。', ids), { status: 'missing', lead: '時期を補ってください。', points: [] });
  assert.deepEqual(parseDraft('資料なし：確認してください。\n・可能です [q01]', ids)!.points, []);
  assert.equal(parseDraft('聞き取り不明です。もう一度お願いします。', ids)!.lead, 'もう一度お願いします。');
  assert.deepEqual(parseDraft('資料なし：確認してください。\n・可能です [q01]', ids)!.points, []);
  assert.equal(parseDraft('聞き取り不明：もう一度', ids)!.status, 'unclear');
});

test('only the last 30 seconds and final captions are used', () => {
  const pcm = Int16Array.from({ length: 16000 * 40 }, (_, index) => Math.floor(index / 16000));
  const audio = recentAudio(pcm, 35_000);
  assert.deepEqual([audio.length, audio[0], audio.at(-1)], [480_000, 5, 34]);
  assert.equal(recentAudio(pcm, 2000).length, 32_000);
  assert.equal(conversation([{ type: 'final', text: 'a' }, { type: 'final', text: 'b' }, { type: 'partial', text: 'c' }]), 'a\nb');
});

test('asking again replaces the draft in progress', async () => {
  const views: AnswerView[] = [];
  const release: (() => void)[] = [];
  let asked = 0;
  const api: AnswerApi = {
    recognize: async () => `質問${(asked += 1)}`,
    // Ignores the signal on purpose: a late answer must be dropped anyway.
    write: ({ heard }, handlers) => new Promise((resolve) => { release.push(() => { handlers.onText(`${heard}の答え`); resolve(); }); }),
  };
  const drafts = new AnswerRequest(api, ids, (view) => views.push(view));
  const first = drafts.ask(new Int16Array(1), '');
  await new Promise(setImmediate);
  const second = drafts.ask(new Int16Array(1), '');
  await new Promise(setImmediate);
  release[1]();
  release[0]();
  await Promise.all([first, second]);
  assert.equal(views.at(-1)!.phase, 'done');
  assert.equal(views.at(-1)!.draft!.lead, '質問2の答え');
  assert.ok(!views.some((view) => view.draft?.lead.startsWith('質問1')));
});

test('silence asks to try again and failures keep what was heard', async () => {
  let view!: AnswerView;
  const run = (api: AnswerApi) => new AnswerRequest(api, ids, (value) => { view = value; }).ask(new Int16Array(1), '');
  await run({ recognize: async () => '', write: async () => assert.fail('nothing to answer') });
  assert.equal(view.draft!.status, 'unclear');
  await run({ recognize: async () => '質問', write: async () => { throw new Error('down'); } });
  assert.deepEqual([view.phase, view.heard], ['failed', '質問']);
});

test('spoken answer keeps references out of the opening sentence while streaming', () => {
  assert.equal(parseDraft('私が担当しました。 [q0', ids)?.lead, '私が担当しました。');
  const draft = parseDraft('私が担当しました。 [q01]\n再試行も実装しました。 [q45]', ids)!;
  assert.equal(draft.lead + draft.points.map(p => p.text).join(''), '私が担当しました。再試行も実装しました。');
  assert.deepEqual(relatedCards({ candidates: [], draft }), ['q01', 'q45']);
});
