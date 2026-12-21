import { CONVERSATION, draftSources, relatedCards, type AnswerView } from '@/features/interview-replay/model/answerDraft';

export interface Card {
  id: string;
  application: string | null;
  question: string;
  points: string[];
}

const NOTICES = {
  manual: 'Check the candidate cards or ask a more specific question.',
  missing: 'Your material does not cover this. Fill in the facts yourself.',
  unclear: 'The question was not understood. Ask them to repeat it, or try again.',
};

export function AnswerPanel({ view, cards, opened, onOpen, className = 'min-h-48 rounded-xl border border-stone-200 p-5' }: {
  view: AnswerView;
  cards: Card[];
  opened: string | null;
  onOpen: (id: string | null) => void;
  className?: string;
}) {
  const { phase, heard, draft } = view;
  const card = cards.find((item) => item.id === opened);
  const candidates = relatedCards(view).flatMap((id) => cards.find((item) => item.id === id) ?? []);
  return (
    <section aria-label="Draft answer" className={className}>
      <p role="status" className="text-xs font-medium text-stone-500">
        {{ idle: 'Press Space when the question ends.', listening: 'Listening again…', writing: 'Writing…', done: '回答例', failed: '' }[phase]}
      </p>
      {phase === 'failed' ? <p role="alert" className="mt-1 text-sm text-red-800">Could not finish the draft. Press Space to try again.</p> : null}
      {draft ? (
        <div className="mt-2">
          {draft.status !== 'answer' ? <p className="text-sm text-amber-800">{NOTICES[draft.status]}</p> : null}
          <p lang="ja" className="mt-1 text-xl font-medium leading-relaxed text-stone-900">
            {draft.lead}{draft.points.map(point => point.text).join('')}
          </p>
          {draft.status === 'answer' && <div className="mt-2 flex flex-wrap gap-2 text-xs">
            {draftSources(draft).map(id => id === CONVERSATION
              ? <span key={id} className="text-stone-500">{CONVERSATION}</span>
              : <button key={id} type="button" className="text-teal-800 underline" onClick={() => onOpen(id)}>{id}</button>)}
            {phase === 'done' && (!draft.leadSources?.length || draft.points.some(p => !p.sources.length))
              ? <span className="text-amber-800">Check uncited statements before speaking.</span> : null}
          </div>}
        </div>
      ) : null}
      {candidates.length ? (
        <div className="mt-4 border-t border-stone-200 pt-3">
          <p className="text-xs font-medium text-stone-500">Prepared cards</p>
          <ul lang="ja" className="mt-1 space-y-1">
            {candidates.map((item) => (
              <li key={item.id}>
                <button type="button" aria-expanded={opened === item.id} className="text-left text-sm text-stone-800 underline decoration-stone-300"
                  onClick={() => onOpen(opened === item.id ? null : item.id)}>{item.question}</button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {card ? (
        <div lang="ja" className="mt-4 rounded-lg bg-stone-50 p-4">
          <h3 className="font-semibold text-stone-900">{card.question}</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-stone-900">{card.points.map((point) => <li key={point}>{point}</li>)}</ul>
        </div>
      ) : null}
      {heard ? (
        <details className="mt-4 text-sm text-stone-600">
          <summary>Heard: <span lang="ja">…{heard.slice(-60)}</span></summary>
          <p lang="ja" className="mt-2">{heard}</p>
        </details>
      ) : null}
    </section>
  );
}
