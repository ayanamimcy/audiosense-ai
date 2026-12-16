import { useEffect, useRef, useState } from 'react';
import { Download, MessageSquareText, Play, Square } from 'lucide-react';
import { AnswerRequest, conversation, EMPTY_ANSWER, recentAudio, type AnswerApi } from '@/features/interview-replay/model/answerDraft';
import type { CaptionSocket } from '@/features/interview-replay/model/captionReplay';
import { scoreTurns, summarize, type Scenario, type TurnResult } from '@/features/interview-replay/model/metrics';
import type { CardView, Suggest, Suggestion } from '@/features/interview-replay/model/questionTracker';
import { runReplay } from '@/features/interview-replay/model/runReplay';
import { updateLines, type CaptionLine } from '@/features/new-recording/ui/captionLines';
import { apiFetch, apiJson } from '@/shared/api/base';
import { cn } from '@/shared/lib/cn';
import { consumeSseStream } from '@/shared/lib/sse-stream';
import { Field, inputClassName, primaryButtonClassName, secondaryButtonClassName, SectionHeading, ToggleRow } from '@/shared/ui/form';
import { AnswerPanel, type Card } from './AnswerPanel';

const RATE = 16000;
const NO_CARD: CardView = { card: null, tentative: false, candidates: [], manual: null };
const MANUAL_REASONS: Record<string, string> = {
  'no-referent': 'It is not clear what the question refers to.',
  timeout: 'Choosing a card took too long.',
  unavailable: 'Automatic choice is unavailable.',
};

async function decode(context: AudioContext, file: File) {
  const audio = await context.decodeAudioData(await file.arrayBuffer());
  const offline = new OfflineAudioContext(1, Math.ceil(audio.duration * RATE), RATE);
  const source = offline.createBufferSource();
  source.buffer = audio;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  return { audio, pcm: Int16Array.from(samples, (value) => Math.max(-32768, Math.min(32767, Math.round(value * 32768)))) };
}

function suggestFor(application: string): Suggest {
  return async (request, onCandidates, signal) => {
    const response = await apiFetch('/api/interview/suggest', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, application }),
    });
    if (!response.ok) throw new Error('Suggestion failed');
    let result: Suggestion = { status: 'manual', reason: 'unavailable' };
    await consumeSseStream(response, {
      onDelta: (value) => onCandidates(value.cards),
      onDone: (value) => { result = value; },
    });
    return result;
  };
}

function answerApi(application: string): AnswerApi {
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

export default function InterviewReplayPage() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [error, setError] = useState('');
  const [wav, setWav] = useState<File | null>(null);
  const [labels, setLabels] = useState<File | null>(null);
  const [application, setApplication] = useState('');
  const [automatic, setAutomatic] = useState(false);
  const [pauses, setPauses] = useState(true);
  const [answer, setAnswer] = useState(EMPTY_ANSWER);
  const [opened, setOpened] = useState<string | null>(null);
  const draftNow = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<'idle' | 'starting' | 'playing'>('idle');
  const [lines, setLines] = useState<CaptionLine[]>([]);
  const [view, setView] = useState(NO_CARD);
  const [result, setResult] = useState<{ turns: TurnResult[]; summary: ReturnType<typeof summarize> } | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => {
    apiJson<{ cards: Card[] }>('/api/interview/replay')
      .then((value) => {
        setCards(value.cards);
        setApplication(value.cards.find((item) => item.application)?.application ?? '');
      })
      .catch(() => setError('Interview replay is not available. Start the app with INTERVIEW_REPLAY=true and the local runtime running.'));
    return () => stop.current?.abort();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // Also while a card button has focus, so one key always works. Enter still presses buttons.
      if (event.code !== 'Space' || event.repeat || !draftNow.current || target.closest('input, select, textarea')) return;
      event.preventDefault();
      draftNow.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const applications = [...new Set((cards ?? []).flatMap((item) => item.application ?? []))];
  const ready = !!wav && !!cards && (automatic ? !!labels : !!application);

  async function start() {
    if (!ready || !wav) return;
    const abort = new AbortController();
    stop.current = abort;
    // Created inside the click so the browser allows playback.
    const context = new AudioContext();
    setError('');
    setStatus('starting');
    setLines([]);
    setView(NO_CARD);
    setAnswer(EMPTY_ANSWER);
    setOpened(null);
    setResult(null);
    let request: AnswerRequest | null = null;
    try {
      const scenario = automatic ? JSON.parse(await labels!.text()) as Scenario : { application, turns: [] };
      if (!scenario.application || !Array.isArray(scenario.turns)) throw new Error('This is not a replay labels file.');
      const { audio, pcm } = await decode(context, wav);
      const url = new URL('/api/captions', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = new URLSearchParams({ language: 'ja', target: 'zh', ...(!automatic ? { mode: 'answer' } : pauses ? { mode: 'interview' } : {}) }).toString();
      let heardLines: CaptionLine[] = [];
      if (!automatic) request = new AnswerRequest(answerApi(application), new Set(cards!.map((item) => item.id)), setAnswer);
      const log = await runReplay({
        socket: new WebSocket(url) as unknown as CaptionSocket,
        pcm,
        scenario,
        suggest: automatic ? suggestFor(scenario.application) : null,
        signal: abort.signal,
        onStart() {
          setStatus('playing');
          const source = context.createBufferSource();
          source.buffer = audio;
          source.connect(context.destination);
          source.start();
          const started = performance.now();
          if (request) {
            const drafts = request;
            draftNow.current = () => {
              setOpened(null);
              void drafts.ask(recentAudio(pcm, performance.now() - started), conversation(heardLines));
            };
          }
        },
        onEvent(event) {
          heardLines = updateLines(heardLines, event);
          setLines(heardLines);
        },
        onView: setView,
      });
      if (automatic) {
        const turns = scoreTurns(scenario.turns, log);
        setResult({ turns, summary: summarize(turns, scenario.turns) });
      }
    } catch (cause) {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'Replay failed.');
    } finally {
      draftNow.current = null;
      // A finished recording may still be waiting for its last draft.
      if (abort.signal.aborted) request?.cancel();
      void context.close();
      setStatus('idle');
    }
  }

  function download() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
    link.download = 'interview-replay.json';
    link.click();
    URL.revokeObjectURL(link.href);
  }

  const card = cards?.find((item) => item.id === view.card);
  const others = view.candidates.filter((id) => id !== view.card).map((id) => cards?.find((item) => item.id === id)).filter((item) => !!item);
  const ms = (value: number | null) => (value === null ? '—' : `${value} ms`);

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-10">
      <SectionHeading title="Interview replay" description="Plays a recording through live captions and drafts an answer when you ask. Nothing is saved. Drafting sends recent text and your cards to the configured model, but no audio." />
      {error ? <p role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p> : null}

      <fieldset disabled={status !== 'idle' || !cards} className="grid gap-4 sm:grid-cols-2">
        <Field label="Recording">
          <input type="file" accept="audio/*,.wav,.m4a" className={cn(inputClassName, 'py-1.5')} onChange={(event) => setWav(event.target.files?.[0] ?? null)} />
        </Field>
        {automatic ? (
          <Field label="Labels (JSON)">
            <input type="file" accept=".json,application/json" className={cn(inputClassName, 'py-1.5')} onChange={(event) => setLabels(event.target.files?.[0] ?? null)} />
          </Field>
        ) : (
          <Field label="Application">
            <select className={inputClassName} value={application} onChange={(event) => setApplication(event.target.value)}>
              {applications.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </Field>
        )}
        <div className="space-y-3 sm:col-span-2">
          <ToggleRow label="Show cards automatically" description="For measuring an annotated recording. It often shows cards nobody asked for." checked={automatic} onChange={setAutomatic} disabled={status !== 'idle'} />
          {automatic ? <ToggleRow label="Suggest at short pauses" description="Off: cards wait for the final caption." checked={pauses} onChange={setPauses} disabled={status !== 'idle'} /> : null}
        </div>
      </fieldset>
      <div className="mt-4 flex items-center gap-3">
        {status === 'idle' ? (
          <button type="button" className={primaryButtonClassName} disabled={!ready} onClick={() => void start()}><Play className="h-4 w-4" /> Start</button>
        ) : (
          <button type="button" className={secondaryButtonClassName} onClick={() => stop.current?.abort()}><Square className="h-4 w-4" /> Stop</button>
        )}
        {!automatic && status === 'playing' ? (
          <button type="button" className={primaryButtonClassName} onClick={() => draftNow.current?.()}><MessageSquareText className="h-4 w-4" /> Draft an answer</button>
        ) : null}
        <p role="status" className="text-sm text-stone-600">{status === 'starting' ? 'Waiting for the caption models…' : status === 'playing' ? 'Playing. Keep this tab visible.' : ''}</p>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <section aria-label="Captions">
          <ol className="flex flex-col gap-3">
            {lines.slice(-4).map((line) => (
              <li key={line.id}>
                <p lang="ja" className={line.type === 'partial' ? 'text-stone-500' : 'text-stone-900'}>{line.text}</p>
                <p lang="zh-Hans" className="text-sm text-teal-800">{line.translation ?? ''}</p>
              </li>
            ))}
          </ol>
        </section>
        {!automatic ? <AnswerPanel view={answer} cards={cards ?? []} opened={opened} onOpen={setOpened} /> : <section aria-label="Answer card" aria-live="polite" className="min-h-48 rounded-xl border border-stone-200 p-5">
          {card ? (
            <>
              <p className="text-xs font-medium text-stone-500">{view.tentative ? 'Candidate' : 'Matched'}</p>
              <h3 lang="ja" className="mt-1 font-semibold text-stone-900">{card.question}</h3>
              <ul lang="ja" className={cn('mt-3 list-disc space-y-1 pl-5 text-lg', view.tentative && 'text-stone-500')}>
                {card.points.map((point) => <li key={point}>{point}</li>)}
              </ul>
            </>
          ) : <p className="text-sm text-stone-500">Matched cards appear here.</p>}
          {view.manual ? <p className="mt-4 text-sm text-amber-800">{MANUAL_REASONS[view.manual] ?? MANUAL_REASONS.unavailable}</p> : null}
          {others.length ? (
            <ul lang="ja" className="mt-4 border-t border-stone-200 pt-3 text-sm text-stone-600">
              {others.map((item) => <li key={item.id}>{item.question}</li>)}
            </ul>
          ) : null}
        </section>}
      </div>

      {result ? (
        <section aria-label="Results" className="mt-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-stone-800">
              Correct {result.summary.correct}/{result.summary.answerable} · False alarms {result.summary.falseAlarms}/{result.summary.notAnswerable} · Wrong card shown {result.summary.wrongFlashes} times · Right card p50 {ms(result.summary.correctMs.p50)}, p95 {ms(result.summary.correctMs.p95)}
            </p>
            <button type="button" className={secondaryButtonClassName} onClick={download}><Download className="h-4 w-4" /> Download</button>
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-stone-500"><tr>{['Turn', 'Recognized', 'Card', 'Right card', 'Final caption', 'Wrong cards'].map((title) => <th key={title} scope="col" className="py-2 pr-4 font-medium">{title}</th>)}</tr></thead>
              <tbody>
                {result.turns.map((turn) => (
                  <tr key={turn.id} className={cn('border-t border-stone-200', !turn.ok && 'bg-red-50')}>
                    <td className="py-2 pr-4">{turn.id}</td>
                    <td lang="ja" className="py-2 pr-4">{turn.recognized}</td>
                    <td className="py-2 pr-4">{turn.endedOn ?? 'none'}{turn.ok ? '' : ' (wrong)'}</td>
                    <td className="py-2 pr-4 tabular-nums">{ms(turn.correctMs)}</td>
                    <td className="py-2 pr-4 tabular-nums">{ms(turn.finalMs)}</td>
                    <td className="py-2 pr-4">{turn.wrong.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
