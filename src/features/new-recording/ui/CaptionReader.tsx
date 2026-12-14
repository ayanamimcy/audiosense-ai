import { memo, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, AudioLines, Square } from 'lucide-react';
import { cn } from '@/shared/lib/cn';
import { formatTime } from '@/shared/lib/format';
import type { CaptionLine } from './captionLines';

const Passage = memo(function Passage({ line, target }: { line: CaptionLine; target: string }) {
  const translating = !!target && line.language !== target;
  const tentative = line.type === 'partial';
  return (
    <li className="grid gap-2 border-b border-stone-200 py-5 last:border-0 sm:grid-cols-[5rem_1fr] sm:gap-6 sm:py-7">
      <div className="flex items-center gap-3 text-sm tabular-nums text-stone-500 sm:flex-col sm:items-start sm:gap-1 sm:pt-1">
        <span className="font-semibold tracking-wide">{line.language.toUpperCase()}</span>
        {tentative ? <span className="text-teal-700">Live</span> : <span>{formatTime(line.endMs / 1000)}</span>}
      </div>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p lang={line.language} className={cn('leading-relaxed', translating ? 'text-[0.82em]' : 'font-medium',
          tentative ? 'text-stone-500' : translating ? 'text-stone-700' : 'text-stone-950')}>{line.text}</p>
        {translating && (
          <p lang={target === 'zh' ? 'zh-Hans' : target} className={cn('mt-1.5 font-medium leading-relaxed',
            !line.translation ? 'text-base text-stone-500' : tentative ? 'text-teal-700' : 'text-teal-950')}>
            {line.translation === null ? 'Translation unavailable' : line.translation ?? 'Translating…'}
          </p>
        )}
      </div>
    </li>
  );
});

export function CaptionReader({ lines, target, status, elapsed, finishing, onStop, protection, interrupted }: {
  protection: React.ReactNode;
  interrupted: boolean;
  lines: CaptionLine[];
  target: string;
  status: string;
  elapsed: number;
  finishing: boolean;
  onStop: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [large, setLarge] = useState(false);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !following) return;
    const follow = () => { el.scrollTop = el.scrollHeight; };
    follow();
  }, [lines, following, large]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !following) return;
    const observer = new ResizeObserver(() => { el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, [following]);

  return (
    <section aria-label="Live captions" className="flex h-full flex-col">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-3 px-5 py-3 sm:px-10">
        <p role="status" className="text-sm font-medium text-stone-600">{status}</p>
        <button type="button" aria-pressed={large} aria-label="Large text" title="Large text"
          onClick={() => setLarge(v => !v)}
          className="shrink-0 rounded-lg border border-stone-300 px-3 py-1 text-lg font-semibold hover:bg-stone-100 aria-pressed:bg-stone-900 aria-pressed:text-white">
          A<span className="text-sm">a</span>
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={scroller} tabIndex={0} aria-label="Caption history"
          className="h-full overflow-y-auto overscroll-contain focus-visible:outline-teal-600"
          onScroll={e => {
            const el = e.currentTarget;
            setFollowing(el.scrollHeight - el.clientHeight - el.scrollTop < 24);
          }}>
          {lines.length ? (
            <ol className={cn('mx-auto max-w-5xl px-5 pb-14 sm:px-10',
              large ? 'text-[28px] sm:text-[36px]' : 'text-[21px] sm:text-[26px]')}>
              {lines.map(line => <Passage key={line.id} line={line} target={target} />)}
            </ol>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-4 text-stone-500">
              <AudioLines className="h-10 w-10 text-teal-700" />
              <p>Captions will appear here as you speak.</p>
            </div>
          )}
        </div>
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-white to-transparent" />
        {!following && (
          <button type="button" onClick={() => setFollowing(true)}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full bg-stone-900 px-4 py-2 text-sm text-white shadow-lg">
            <ArrowDown className="h-4 w-4" /> Jump to live
          </button>
        )}
      </div>
      <div className="border-t border-stone-200 bg-stone-50 pb-[env(safe-area-inset-bottom)]">
        {protection}
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-5 py-3 sm:px-10">
          <div className="flex items-center gap-3 text-xl tabular-nums">
            <span className={cn("h-2.5 w-2.5 rounded-full", interrupted ? "bg-amber-500" : "animate-pulse bg-red-600")} />{formatTime(elapsed)}
          </div>
          <button type="button" onClick={onStop} disabled={finishing} aria-label="Stop recording"
            className="flex items-center gap-2 rounded-xl bg-red-600 px-5 py-3 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60">
            <Square className="h-4 w-4 fill-current" /> {finishing ? 'Preparing upload…' : 'Stop recording'}
          </button>
        </div>
      </div>
    </section>
  );
}
