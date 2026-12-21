import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { QuestionTracker, type CardView, type SuggestRequest, type Suggestion } from '../../src/features/interview-replay/model/questionTracker.js';
import { scoreTurns, summarize } from '../../src/features/interview-replay/model/metrics.js';

function setup() {
  const requests: (SuggestRequest & { signal: AbortSignal; candidates: (ids: string[]) => void; answer: (value: Suggestion) => Promise<void> })[] = [];
  const views: CardView[] = [];
  const tracker = new QuestionTracker((request, candidates, signal) => new Promise((resolve) => {
    requests.push({ ...request, signal, candidates, answer: async (value) => { resolve(value); await tick(); } });
  }), (view) => views.push(view));
  const say = (type: 'partial' | 'final', id: number, text: string, pause = false) => tracker.handle({ type, id, text, endMs: 0, pause });
  return { tracker, requests, views, say };
}

test('the final reuses the answer requested at the pause', async () => {
  const { requests, views, say } = setup();
  say('partial', 0, '志望動機を');
  assert.equal(requests.length, 0);
  say('partial', 0, '志望動機を教えてください', true);
  await requests[0].answer({ status: 'selected', card: 'motivation' });
  assert.deepEqual([views.at(-1)?.card, views.at(-1)?.tentative], ['motivation', true]);
  say('final', 0, '志望動機を教えてください。');
  assert.equal(requests.length, 1);
  assert.deepEqual([views.at(-1)?.card, views.at(-1)?.tentative], ['motivation', false]);
});

test('going on after a pause withdraws the card and ignores its late answer', async () => {
  const { requests, views, say } = setup();
  say('partial', 0, '転職理由ではなく', true);
  await requests[0].answer({ status: 'selected', card: 'leaving' });
  say('partial', 0, '転職理由ではなく当社を');
  assert.equal(views.at(-1)?.card, null);
  say('partial', 0, '転職理由ではなく当社を選んだ理由は', true);
  say('final', 0, '転職理由ではなく当社を選んだ理由はなんですか');
  assert.equal(requests[1].signal.aborted, true);
  await requests[2].answer({ status: 'selected', card: 'motivation' });
  await requests[1].answer({ status: 'selected', card: 'leaving' });
  assert.deepEqual([views.at(-1)?.card, views.at(-1)?.tentative], ['motivation', false]);
});

test('acknowledgements, translations and manual choices keep the current card', async () => {
  const { tracker, requests, views, say } = setup();
  say('final', 0, '転職理由は何ですか');
  await requests[0].answer({ status: 'selected', card: 'leaving' });
  const shown = views.length;
  say('final', 1, 'なるほど');
  await requests[1].answer({ status: 'none' });
  tracker.handle({ type: 'translation' });
  assert.equal(views.length, shown);
  say('final', 2, 'それはなぜですか');
  assert.equal(requests[2].previousQuestion, '転職理由は何ですか');
  requests[2].candidates(['a', 'b']);
  await requests[2].answer({ status: 'manual', reason: 'timeout' });
  assert.deepEqual(views.at(-1), { card: 'leaving', tentative: false, candidates: ['a', 'b'], manual: 'timeout' });
});

test('a turn is scored by when the right card came to stay', () => {
  const view = (card: string | null, tentative = false): CardView => ({ card, tentative, candidates: [], manual: null });
  const turns = [
    { id: 'q', kind: 'negation', question: '', startMs: 0, endMs: 2000, expected: ['b'] },
    { id: 'ack', kind: 'none', question: '', startMs: 9000, endMs: 9500, expected: [] },
  ];
  const results = scoreTurns(turns, {
    events: [{ at: 4300, event: { type: 'final', id: 0, endMs: 4100, text: 'x' } }],
    views: [{ at: 1000, view: view('a', true) }, { at: 1500, view: view(null) }, { at: 2700, view: view('b', true) }, { at: 4400, view: view('b') }],
  });
  assert.deepEqual([results[0].correctMs, results[0].finalMs, results[0].settledMs, results[0].wrong, results[0].ok], [700, 2300, 2400, ['a'], true]);
  assert.equal(results[1].ok, true);
  const summary = summarize(results, turns);
  assert.deepEqual([summary.correct, summary.falseAlarms, summary.wrongFlashes], [1, 0, 1]);
});
