import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupRecording } from '../../lib/audio-engine/recording-segments.js';

const first = { id: 'a', start: 0, end: 2, text: '来週の', language: 'ja', speaker: 'A' };
const next = { ...first, id: 'b', start: 2.6, end: 4, text: '予定です。' };

test('repair fragments without losing words, timestamps or English spaces', () => {
  const segments = [first, next].map(s => ({ ...s, words: [s] }));
  const [merged] = groupRecording(segments);
  assert.equal(merged.text, '来週の予定です。');
  assert.deepEqual(merged.words, [first, next]);
  assert.deepEqual([merged.start, merged.end], [0, 4]);
  assert.equal(first.text, '来週の');
  assert.equal(groupRecording([{ ...first, language: 'en', text: 'Next' },
    { ...next, language: 'en', text: 'week' }])[0].text, 'Next week');
});

test('preserve language, speaker, punctuation, long pauses and paragraph duration limits', () => {
  const hints = { joins: new Set([1]), target: 'en' };
  for (const patch of [{ language: 'en' }, { speaker: 'B' }, { start: 3.5 }, { end: 21 }]) {
    assert.equal(groupRecording([first, { ...next, ...patch }], 'ja', hints).length, 2);
  }
  assert.equal(groupRecording([{ ...first, text: '何時ですか？' }, next], 'ja', hints).length, 2);
  const sentence = { ...first, text: '確認します。', translation: 'Let me check.', originalText: '確認します' };
  const following = { ...next, translation: 'The schedule.' };
  assert.equal(groupRecording([sentence, following]).length, 2);
  const [paragraph] = groupRecording([sentence, following], 'ja', hints);
  assert.equal(paragraph.originalText, '確認します予定です。');
  assert.equal(paragraph.translation, 'Let me check. The schedule.');
  assert.equal(groupRecording([sentence, next], 'ja', hints).length, 2);
});
