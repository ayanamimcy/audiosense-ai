import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSelectionMessages, cardsForApplication, fuseCandidates, isAcknowledgement, lacksReferent, parseSelection,
  rankByKeyword, rankByVector, retrievalText, type AnswerCard,
} from '../../lib/interview/matching.js';

const card = (id: string, question: string, extra: Partial<AnswerCard> = {}): AnswerCard => ({
  id, application: null, project: null, question, variants: [], points: [], ...extra,
});

test('cards of another application are never visible', () => {
  const cards = [card('shared', '自己紹介'), card('a', '志望動機', { application: 'a' }), card('b', '志望動機', { application: 'b' })];
  assert.deepEqual(cardsForApplication(cards, 'a').map((item) => item.id), ['shared', 'a']);
});

test('only pure acknowledgements are skipped', () => {
  for (const text of ['はい', 'はい、なるほど。', 'そうなんですね、ありがとうございます', 'なるほど、それは大変でしたね。']) assert.equal(isAcknowledgement(text), true, text);
  for (const text of ['はい、では自己紹介をお願いします', 'なるほど、それはなぜですか', '次は志望動機ですね', 'それはどのくらいですか']) assert.equal(isAcknowledgement(text), false, text);
});

test('keyword ranking ignores grammar shared by every question', () => {
  const cards = [card('salary', '希望年収はいくらですか'), card('leaving', '転職理由は何ですか')];
  assert.deepEqual(rankByKeyword('なぜですか', cards), []);
  assert.equal(rankByKeyword('転職の理由を教えてください', cards)[0].id, 'leaving');
});

test('vector ranking uses the best phrasing of each card', () => {
  const cards = [card('a', 'a'), card('b', 'b', { variants: ['b2'] })];
  assert.deepEqual(rankByVector([1, 0], cards, [[[0.6, 0.8]], [[0, 1], [1, 0]]]).map((item) => item.id), ['b', 'a']);
});

test('the selected project only affects questions that refer back', () => {
  const cards = [card('pay', '役割', { project: 'pay' }), card('inv', '役割', { project: 'inv' })];
  const rankings = { keyword: [], vector: [{ id: 'pay' }, { id: 'inv' }] };
  assert.equal(fuseCandidates('その中で担当した部分は？', cards, rankings, { project: 'inv' })[0], 'inv');
  assert.equal(fuseCandidates('決済で担当した部分は？', cards, rankings, { project: 'inv' })[0], 'pay');
});

test('selection replies outside the candidate list are rejected', () => {
  const cards = [card('a', 'a'), card('b', 'b')];
  assert.equal(parseSelection(' 2\n', cards), 'b');
  assert.equal(parseSelection('0', cards), null);
  for (const reply of ['3', '', 'カード1', '1 or 2']) assert.equal(parseSelection(reply, cards), undefined, reply);
  assert.equal(JSON.parse(buildSelectionMessages('質問', cards)[1].content).cards.length, 2);
});

test('a question without a referent is left to the user unless context supplies one', () => {
  for (const text of ['それはなぜですか', 'なるほど、それはなぜですか', 'その時はどうされたんですか', 'もう少し詳しく教えていただけますか']) {
    assert.equal(lacksReferent(text), true, text);
    assert.equal(lacksReferent(text, { previousQuestion: '転職理由は何ですか' }), false, text);
  }
  for (const text of ['それでは自己紹介をお願いします', 'その他に質問はありますか', '志望動機をもう少し詳しく教えてください', '在庫管理でなぜその技術を選んだのですか']) {
    assert.equal(lacksReferent(text), false, text);
  }
});

test('a follow-up is searched together with the previous question', () => {
  const context = { previousQuestion: '希望年収はいくらですか' };
  assert.equal(retrievalText('それはどうしてですか', context), '希望年収はいくらですか それはどうしてですか');
  assert.equal(retrievalText('転職理由は何ですか', context), '転職理由は何ですか');
});
