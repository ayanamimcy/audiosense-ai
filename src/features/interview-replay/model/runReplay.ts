import { replayCaptions, type CaptionSocket } from './captionReplay';
import type { ReplayLog, Scenario } from './metrics';
import { QuestionTracker, type CardView, type Suggest } from './questionTracker';

/** Plays one recording through live captions and, with `suggest`, automatic card selection. */
export async function runReplay(input: {
  socket: CaptionSocket;
  pcm: Int16Array;
  scenario: Scenario;
  suggest: Suggest | null;
  signal: AbortSignal;
  onStart?: () => void;
  onEvent?: (event: any) => void;
  onView?: (view: CardView) => void;
}): Promise<ReplayLog> {
  const log: ReplayLog = { events: [], views: [] };
  let started = 0;
  const tracker = input.suggest && new QuestionTracker(input.suggest, (view) => {
    log.views.push({ at: performance.now() - started, view });
    input.onView?.(view);
  });
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    await replayCaptions(input.socket, input.pcm, {
      onStart() {
        started = performance.now();
        // Stands in for the user picking a project when the interviewer turns to it.
        for (const turn of tracker ? input.scenario.turns : []) {
          timers.push(setTimeout(() => tracker!.selectProject(turn.project ?? null), turn.startMs));
        }
        input.onStart?.();
      },
      onEvent(event, at) {
        log.events.push({ at, event });
        input.onEvent?.(event);
        tracker?.handle(event);
      },
    }, input.signal);
  } finally {
    timers.forEach(clearTimeout);
  }
  return log;
}
