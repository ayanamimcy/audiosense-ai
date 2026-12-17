import { apiFetch } from '@/shared/api/base';
import { consumeSseStream } from '@/shared/lib/sse-stream';
import type { AnswerApi } from './answerDraft';

export function answerApi(application: string): AnswerApi {
  return {
    async recognize(audio, signal) {
      const response = await apiFetch('/api/interview/recognize', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength) as BodyInit,
      });
      if (!response.ok) throw new Error('Recognition failed');
      return ((await response.json()) as { text: string }).text;
    },
    async write(input, handlers, signal) {
      const response = await apiFetch('/api/interview/answer', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, application }),
      });
      if (!response.ok) throw new Error('Answer failed');
      let done = false;
      await consumeSseStream(response, {
        onDelta: (value) => (value.cards ? handlers.onCandidates(value.cards) : handlers.onText(value.text)),
        onDone: () => { done = true; },
      });
      if (!done) throw new Error('Answer stopped early');
    },
  };
}
