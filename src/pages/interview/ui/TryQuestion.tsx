import { useEffect, useRef, useState } from 'react';
import { apiJson } from '@/shared/api/base';
import { secondaryButtonClassName, inputClassName } from '@/shared/ui/form';
import { answerApi } from '@/features/interview-replay/model/answerApi';
import { AnswerRequest, EMPTY_ANSWER } from '@/features/interview-replay/model/answerDraft';
import { AnswerPanel, type Card } from '@/features/interview-replay/ui/AnswerPanel';
import type { LiveScope, SavedProfile } from '../../../../lib/shared/interview-profile';

export function TryQuestion({ profile, cards, generate, release }: {
  profile: SavedProfile;
  cards: Card[];
  generate: boolean;
  release: (scope: LiveScope) => void;
}) {
  const [question, setQuestion] = useState('');
  const [view, setView] = useState(EMPTY_ANSWER);
  const [opened, setOpened] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function preview() {
    pending.current?.abort();
    const abort = new AbortController();
    pending.current = abort;
    setOpened(null);
    setView({ ...EMPTY_ANSWER, phase: 'writing' });
    let scope: LiveScope | undefined;
    try {
      const { id, revision, workspaceId } = profile;
      scope = await apiJson<LiveScope>('/api/interview/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, revision, workspaceId }),
      });
      if (abort.signal.aborted) return;
      const request = new AnswerRequest({
        ...answerApi(profile.name, scope, generate),
        recognize: async () => question.trim(),
      }, new Set(cards.map(card => card.id)), setView);
      abort.signal.addEventListener('abort', () => request.cancel(), { once: true });
      await request.ask(new Int16Array(), '');
    } catch {
      if (!abort.signal.aborted) setView({ ...EMPTY_ANSWER, phase: 'failed' });
    } finally {
      if (scope) release(scope);
    }
  }

  return <details className="mt-4 rounded-xl border border-stone-200 p-4">
    <summary className="cursor-pointer text-sm font-medium">Try a question without recording</summary>
    <div className="my-3 flex gap-2">
      <input className={inputClassName} maxLength={1000} aria-label="Practice question" placeholder="転職のきっかけは何ですか？"
        value={question} onChange={event => setQuestion(event.target.value)} />
      <button className={secondaryButtonClassName} disabled={!question.trim()} onClick={() => void preview()}>
        {generate ? 'Draft answer' : 'Search cards'}
      </button>
    </div>
    {view.phase !== 'idle' && <AnswerPanel view={view} cards={cards} opened={opened} onOpen={setOpened} />}
  </details>;
}
