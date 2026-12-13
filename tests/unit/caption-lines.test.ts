import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updateLines, type CaptionLine } from '../../src/features/new-recording/ui/captionLines.js';

const source: CaptionLine = { id: 0, type: 'partial', language: 'ja', text: '今日は', endMs: 800 };
const preview = { id: 0, type: 'translation', final: false, endMs: 800, text: '今天' } as const;

test('late translations stay with the right original and never replace a final with a draft', () => {
  const draft = updateLines([source], preview);
  const final = updateLines(draft, { ...source, endMs: 2400, type: 'final', text: '今日は晴れです' });
  assert.equal(final[0].translation, undefined);
  const next = updateLines(final, { ...source, id: 1, language: 'en', text: 'After lunch' });
  const done = updateLines(next, { ...preview, final: true, endMs: 2400, text: '今天是晴天' });
  assert.deepEqual(updateLines(done, preview), done);
  assert.equal(done[0].translation, '今天是晴天');
  assert.equal(done[1].translation, undefined);
});

test('history retains older originals and accepts delayed translations', () => {
  let lines = updateLines([source], { ...preview, text: null });
  assert.equal(lines[0].text, source.text);
  assert.equal(lines[0].translation, null);
  for (let id = 1; id <= 4; id++) lines = updateLines(lines, { ...source, id });
  assert.equal(lines.length, 5);
  assert.equal(updateLines(lines, preview)[0].translation, '今天');
});
