import { useEffect, useRef, useState } from 'react';
import { Download, Play, Square } from 'lucide-react';
import type { CaptionSocket } from '@/features/interview-replay/model/captionReplay';
import { scoreTurns, summarize, type Scenario, type TurnResult } from '@/features/interview-replay/model/metrics';
import type { CardView, Suggest, Suggestion } from '@/features/interview-replay/model/questionTracker';
import { runReplay } from '@/features/interview-replay/model/runReplay';
import { updateLines, type CaptionLine } from '@/features/new-recording/ui/captionLines';
import { apiFetch, apiJson } from '@/shared/api/base';
import { cn } from '@/shared/lib/cn';
import { consumeSseStream } from '@/shared/lib/sse-stream';
import { Field, inputClassName, primaryButtonClassName, secondaryButtonClassName, SectionHeading, ToggleRow } from '@/shared/ui/form';

interface Card {
  id: string;
  question: string;
  points: string[];
}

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

export default function InterviewReplayPage() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [error, setError] = useState('');
  const [wav, setWav] = useState<File | null>(null);
  const [labels, setLabels] = useState<File | null>(null);
  const [pauses, setPauses] = useState(true);
  const [status, setStatus] = useState<'idle' | 'starting' | 'playing'>('idle');
  const [lines, setLines] = useState<CaptionLine[]>([]);
  const [view, setView] = useState(NO_CARD);
  const [result, setResult] = useState<{ turns: TurnResult[]; summary: ReturnType<typeof summarize> } | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => {
    apiJson<{ cards: Card[] }>('/api/interview/replay')
      .then((value) => setCards(value.cards))
      .catch(() => setError('Interview replay is not available. Start the app with INTERVIEW_REPLAY=true and the local runtime running.'));
    return () => stop.current?.abort();
  }, []);

  async function start() {
    if (!wav || !labels) return;
    const abort = new AbortController();
    stop.current = abort;
    // Created inside the click so the browser allows playback.
    const context = new AudioContext();
    setError('');
    setStatus('starting');
    setLines([]);
    setView(NO_CARD);
    setResult(null);
    try {
      const scenario = JSON.parse(await labels.text()) as Scenario;
      if (!scenario.application || !Array.isArray(scenario.turns)) throw new Error('This is not a replay labels file.');
      const { audio, pcm } = await decode(context, wav);
      const url = new URL('/api/captions', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = new URLSearchParams({ language: 'ja', target: 'zh', ...(pauses ? { mode: 'interview' } : {}) }).toString();
      const log = await runReplay({
        socket: new WebSocket(url) as unknown as CaptionSocket,
        pcm,
        scenario,
        suggest: suggestFor(scenario.application),
        signal: abort.signal,
        onStart() {
          setStatus('playing');
          const source = context.createBufferSource();
          source.buffer = audio;
          source.connect(context.destination);
          source.start();
        },
        onEvent: (event) => setLines((previous) => updateLines(previous, event)),
        onView: setView,
      });
      const turns = scoreTurns(scenario.turns, log);
      setResult({ turns, summary: summarize(turns, scenario.turns) });
    } catch (cause) {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'Replay failed.');
    } finally {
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
      <SectionHeading title="Interview replay" description="Plays an annotated recording through live captions and card matching. Nothing is uploaded or saved." />
      {error ? <p role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p> : null}

      <fieldset disabled={status !== 'idle' || !cards} className="grid gap-4 sm:grid-cols-2">
        <Field label="Recording (WAV)">
          <input type="file" accept=".wav,audio/wav" className={cn(inputClassName, 'py-1.5')} onChange={(event) => setWav(event.target.files?.[0] ?? null)} />
        </Field>
        <Field label="Labels (JSON)">
          <input type="file" accept=".json,application/json" className={cn(inputClassName, 'py-1.5')} onChange={(event) => setLabels(event.target.files?.[0] ?? null)} />
        </Field>
        <div className="sm:col-span-2">
          <ToggleRow label="Suggest at short pauses" description="Off: cards wait for the final caption." checked={pauses} onChange={setPauses} disabled={status !== 'idle'} />
        </div>
      </fieldset>
      <div className="mt-4 flex items-center gap-3">
        {status === 'idle' ? (
          <button type="button" className={primaryButtonClassName} disabled={!wav || !labels || !cards} onClick={() => void start()}><Play className="h-4 w-4" /> Start</button>
        ) : (
          <button type="button" className={secondaryButtonClassName} onClick={() => stop.current?.abort()}><Square className="h-4 w-4" /> Stop</button>
        )}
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
        <section aria-label="Answer card" aria-live="polite" className="min-h-48 rounded-xl border border-stone-200 p-5">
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
        </section>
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
