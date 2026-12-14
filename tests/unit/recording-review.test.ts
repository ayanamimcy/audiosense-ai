import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeReview } from '../../lib/tasks/recording-review.js';
import { buildTranscriptionResult } from '../../lib/audio-engine/normalize.js';

const segment = { id: 's1', speaker: 'A', text: '本番感狂', start: 1, end: 3 };
const review = { id: 0, text: '本番環境', zh: '生产环境' };

test('review preserves timing, speaker and the unedited transcript', () => {
  assert.deepEqual(mergeReview([segment], [review]), [
    { ...segment, originalText: segment.text, text: review.text, translation: review.zh },
  ]);
  assert.deepEqual(mergeReview([segment], [{ ...review, zh: null }]), [{ ...segment, text: review.text, originalText: segment.text }]);
});

test('review rejects missing or misaligned segments', () => {
  assert.throws(() => mergeReview([segment], []), /count mismatch/);
  assert.throws(() => mergeReview([segment], [{ ...review, id: 1 }]), /order mismatch/);
});

test('bilingual review keeps English spaces and VAD boundaries at language switches', async () => {
  const sentence = 'The cabbage juice changes color depending on how acidic, basic, alkaline the chemical is.';
  const words = sentence.split(' ').map((text, i) => ({ text, start: i / 2, end: (i + 1) / 2 }));
  const result = await buildTranscriptionResult({
    providerName: 'local-python',
    providerCapabilities: { diarization: 'mergeable', wordTimestamps: true, translation: true, asyncPolling: false },
    request: { filePath: 'recording.webm', bilingualRecording: true },
    providerResponse: { payload: { segments: [
      { text: sentence, start: 0, end: 7, words },
      { text: '群島や湖では', start: 7.5, end: 9 },
    ] } },
  });
  assert.deepEqual(result.segments.map(s => s.text), [sentence, '群島や湖では']);
});

test('source-only and matching language reviews keep corrections without duplicate translations', () => {
  const corrected = { ...review, translation: null, zh: undefined };
  const expected = { ...segment, originalText: segment.text, text: review.text };
  assert.deepEqual(mergeReview([segment], [corrected], 'off'), [expected]);
  assert.deepEqual(mergeReview([{ ...segment, language: 'ja' }], [corrected], 'ja'),
    [{ ...expected, language: 'ja' }]);
  assert.equal(mergeReview([segment], [{ ...review, translation: 'Production' }], 'en')[0].translation, 'Production');
});
