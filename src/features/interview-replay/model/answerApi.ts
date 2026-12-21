import { apiFetch } from '@/shared/api/base';
import { consumeSseStream } from '@/shared/lib/sse-stream';
import type { LiveScope } from '../../../../lib/shared/interview-profile';
import type { AnswerApi } from './answerDraft';

export function answerApi(application: string, scope?: LiveScope, generate = false): AnswerApi {
  return {
    async recognize(audio, signal) {
      const response = await apiFetch('/api/interview/recognize', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/octet-stream', ...(scope && { 'X-Interview-Scope': JSON.stringify(scope) }) }, body: new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength) as BodyInit,
      });
      if (!response.ok) throw new Error('Recognition failed');
      return ((await response.json()) as { text: string }).text;
    },
    async write(input, handlers, signal) {
      const response = await apiFetch('/api/interview/answer', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, application, scope, generate }),
      });
      if (!response.ok) throw new Error('Answer failed');
      let done = false;
      await consumeSseStream(response, {
        onDelta: value => {
          if (value.cards) handlers.onCandidates(value.cards);
          else handlers.onText(value.text);
        },
        onDone: result => {
          if (scope && result.fallback) handlers.onManual?.();
          done = true;
        },
      });
      if (!done) throw new Error('Answer stopped early');
    },
  };
}
