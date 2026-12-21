import { TryQuestion } from './TryQuestion';
import { Startup } from '@/features/interview-live/model/startup';
import { ProfileEditor } from './ProfileEditor';
import { personalCards, type LiveScope, type SavedProfile } from '../../../../lib/shared/interview-profile';
import { useEffect, useRef, useState } from 'react';
import { Download, MessageSquareText, Mic, MonitorUp, PictureInPicture2, Square, Trash2 } from 'lucide-react';
import { useAppDataContext } from '@/app/providers/app-data-context';
import { useAuthContext } from '@/features/auth';
import { InterviewCapture, openMicrophone, shareMeeting, type Track } from '@/features/interview-live/model/capture';
import { CaptionLink, type LinkSocket, type LinkStatus } from '@/features/interview-live/model/captionLink';
import { RecentTrack } from '@/features/interview-live/model/recentTrack';
import { StereoRecorder } from '@/features/interview-live/model/stereoRecorder';
import { canFloat, FloatingWindow, openFloatingWindow } from '@/features/interview-live/ui/FloatingWindow';
import { answerApi } from '@/features/interview-replay/model/answerApi';
import { AnswerRequest, conversation, EMPTY_ANSWER } from '@/features/interview-replay/model/answerDraft';
import { AnswerPanel, type Card } from '@/features/interview-replay/ui/AnswerPanel';
import { updateLines, type CaptionLine } from '@/features/new-recording/ui/captionLines';
import { removeBackup, type RecordingFile } from '@/features/new-recording/ui/recordingBackup';
import { RECORDING_NAVIGATION_EVENT } from '@/features/recording-draft/model/recording-draft-context';
import { apiFetch, apiJson } from '@/shared/api/base';
import { cn } from '@/shared/lib/cn';
import { Field, inputClassName, primaryButtonClassName, secondaryButtonClassName, SectionHeading, ToggleRow } from '@/shared/ui/form';

const SPEAKER: Record<Track, string> = { remote: 'Interviewer', self: 'You' };
const CAPTION_STATUS: Record<LinkStatus, string> = {
  starting: 'Loading the caption models…', live: 'Captions are live.', reconnecting: 'Captions interrupted. Reconnecting…', stopped: '',
};
const AUDIBLE = 0.01;

interface Session {
  scope: LiveScope;
  capture: InterviewCapture;
  link: CaptionLink;
  recorder: StereoRecorder | null;
  answers: AnswerRequest;
  remote: RecentTrack;
  lines: CaptionLine[];
  releaseScreen: () => void;
}

/** Keeps the screen on; browsers drop the lock whenever the page is hidden. */
function keepScreenOn() {
  const abort = new AbortController();
  let lock: WakeLockSentinel | undefined;
  const acquire = async () => {
    if (document.hidden) return;
    lock = await navigator.wakeLock?.request('screen').catch(() => undefined);
    if (abort.signal.aborted) void lock?.release();
  };
  document.addEventListener('visibilitychange', () => void acquire(), { signal: abort.signal });
  void acquire();
  return () => { abort.abort(); void lock?.release(); };
}

function releaseScope(scope: LiveScope) {
  void apiFetch('/api/interview/session', {
    method: 'DELETE', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scope),
  }).catch(() => {});
}

function openCaptions(scope: LiveScope) {
  const url = new URL('/api/captions', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ language: 'ja', target: 'zh', mode: 'answer', tracks: '2', ...scope }).toString();
  return new WebSocket(url) as unknown as LinkSocket;
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

function explain(error: unknown) {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return 'Access was cancelled or blocked. Allow the microphone and, on macOS, Screen & System Audio Recording for your browser.';
  }
  if (error instanceof DOMException && error.name === 'NotFoundError') return 'No microphone was found.';
  return error instanceof Error ? error.message : 'Could not start.';
}

export default function InterviewPage() {
  const { currentUser } = useAuthContext();
  const { currentWorkspaceId } = useAppDataContext();
  if (!currentWorkspaceId) return null;
  return <WorkspaceInterview key={JSON.stringify([currentUser.id, currentWorkspaceId])} currentWorkspaceId={currentWorkspaceId} />;
}

function WorkspaceInterview({ currentWorkspaceId }: { currentWorkspaceId: string }) {
  const { currentUser } = useAuthContext();
  const startup = useRef<Startup | null>(null);
  const [profiles, setProfiles] = useState<SavedProfile[] | null>(null);
  const [selected, setSelected] = useState('');
  const [editor, setEditor] = useState<'new' | 'edit' | null>(null);
  const profile = profiles?.find(row => row.id === selected);
  const application = profile?.name ?? '';
  const cards: Card[] = profile ? personalCards(profile) : [];
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [microphone, setMicrophone] = useState('');
  const [searchNotice, setSearchNotice] = useState('');
  const [provider, setProvider] = useState<{ host: string | null; model: string }>();
  const [generate, setGenerate] = useState(false);
  const [record, setRecord] = useState(false);
  const [phase, setPhase] = useState<'setup' | 'starting' | 'live' | 'finishing'>('setup');
  const [error, setError] = useState('');
  const [captions, setCaptions] = useState<LinkStatus>('stopped');
  const [translated, setTranslated] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [audible, setAudible] = useState({ remote: false, self: false });
  const [ended, setEnded] = useState({ remote: false, self: false });
  const [lines, setLines] = useState<CaptionLine[]>([]);
  const [answer, setAnswer] = useState(EMPTY_ANSWER);
  const [opened, setOpened] = useState<string | null>(null);
  const [file, setFile] = useState<RecordingFile | null>(null);
  const [fileUrl, setFileUrl] = useState('');
  const [downloaded, setDownloaded] = useState(false);
  const [floating, setFloating] = useState<Window | null>(null);
  const session = useRef<Session | null>(null);
  const meters = useRef<Record<Track, HTMLMeterElement | null>>({ remote: null, self: null });

  useEffect(() => {
    setSearchNotice('');
    if (!profile) return;
    const { id, workspaceId, revision } = profile;
    const abort = new AbortController();
    void apiJson<{ ready: boolean }>('/api/interview/prepare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, workspaceId, revision }), signal: abort.signal,
    }).then(({ ready }) => {
      if (!ready && !abort.signal.aborted) setSearchNotice('Using keyword search. Local embeddings are unavailable.');
    }).catch(() => {
      if (!abort.signal.aborted) setSearchNotice('Could not prepare cards. Check your connection or reload the application.');
    });
    return () => abort.abort();
  }, [profile]);
  const live = phase === 'live';
  const unsaved = phase !== 'setup' || (!!file && !downloaded);

  useEffect(() => {
    void apiJson<{host: string | null; model: string}>('/api/interview/config').then(setProvider).catch(() => {});
    apiJson<SavedProfile[]>('/api/interview/profiles?workspaceId=' + encodeURIComponent(currentWorkspaceId))
      .then((value) => {
        setProfiles(value);
        setSelected(value[0]?.id ?? '');
      })
      .catch(() => setError('The interview assistant is not available. Start the app with INTERVIEW_REPLAY=true and the local runtime running.'));
    const list = () => navigator.mediaDevices?.enumerateDevices()
      // Names stay empty until the microphone has been allowed once.
      .then((devices) => setMicrophones(devices.filter((item) => item.kind === 'audioinput' && item.label && item.deviceId !== 'default')));
    void list();
    navigator.mediaDevices?.addEventListener('devicechange', list);
    return () => {
      navigator.mediaDevices?.removeEventListener('devicechange', list);
      close();
    };
  }, []);

  useEffect(() => {
    if (!file) return setFileUrl('');
    const url = URL.createObjectURL(file);
    setFileUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (!unsaved) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    const beforeNavigation = (event: Event) => {
      if (!window.confirm('Leave the interview? Capture stops. An undownloaded recording stays in this browser and can be recovered under New recording.')) event.preventDefault();
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener(RECORDING_NAVIGATION_EVENT, beforeNavigation);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener(RECORDING_NAVIGATION_EVENT, beforeNavigation);
    };
  }, [unsaved]);

  useEffect(() => {
    if (!live) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // One key always works, also while a button has focus. Enter still presses buttons.
      if (event.code !== 'Space' || event.repeat || (event.target as HTMLElement).closest('input, select, textarea')) return;
      event.preventDefault();
      draft();
    };
    const windows = floating ? [window, floating] : [window];
    windows.forEach((item) => item.addEventListener('keydown', onKeyDown));
    return () => windows.forEach((item) => item.removeEventListener('keydown', onKeyDown));
  }, [live, floating]);

  useEffect(() => () => floating?.close(), [floating]);

  function close() {
    startup.current?.cancel();
    startup.current = null;
    const current = session.current;
    session.current = null;
    if (!current) return;
    current.answers.cancel();
    current.link.dispose();
    releaseScope(current.scope);
    void current.recorder?.stop();
    current.capture.close();
    current.releaseScreen();
  }

  function draft() {
    const current = session.current;
    if (!current) return;
    setOpened(null);
    void current.answers.ask(current.remote.read(), conversation(current.lines));
  }

  async function start() {
    if (!profile || startup.current || session.current) return;
    const pending = new Startup();
    startup.current = pending;
    const release = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop());
    setError('');
    setPhase('starting');
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Sharing sound needs desktop Chrome over HTTPS or localhost.');
      // First: the share dialog needs the click that started this.
      const meeting = pending.own(await shareMeeting(), release);
      const self = pending.own(await openMicrophone(microphone), release);
      const { id, revision, workspaceId } = profile;
      const scope = pending.own(await apiJson<LiveScope>('/api/interview/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, revision, workspaceId }),
      }), releaseScope);
      const remote = new RecentTrack(0);
      const heard = { remote: false, self: false };
      let packets = 0;
      let link: CaptionLink | null = null;
      const capture = pending.own(await InterviewCapture.open({ remote: meeting, self }, {
        onPacket(stereo, peaks) {
          remote.push(stereo);
          link?.push(stereo);
          if ((packets += 1) % 10 === 0) setSeconds(packets / 10);
          (['remote', 'self'] as const).forEach((track, index) => {
            if (meters.current[track]) meters.current[track].value = Math.sqrt(peaks[index]);
            if (!heard[track] && peaks[index] > AUDIBLE) {
              heard[track] = true;
              setAudible({ ...heard });
            }
          });
        },
        onEnded: (track) => setEnded((previous) => ({ ...previous, [track]: true })),
      }), item => item.close());
      setLines([]);
      setSeconds(0);
      setAudible({ remote: false, self: false });
      setEnded({ remote: false, self: false });
      setAnswer(EMPTY_ANSWER);
      setOpened(null);
      link = pending.own(new CaptionLink(() => openCaptions(scope), (event) => {
        const current = session.current;
        if (!current) return;
        current.lines = updateLines(current.lines, event);
        setLines(current.lines);
      }, (status, withTranslation) => {
        setCaptions(status);
        if (status === 'live') setTranslated(withTranslation);
      }), item => item.dispose());
      session.current = {
        scope,
        capture, link, remote, lines: [], releaseScreen: pending.own(keepScreenOn(), release => release()),
        answers: new AnswerRequest(answerApi(application, scope, generate), new Set(cards.map((item) => item.id)), setAnswer),
        recorder: record ? new StereoRecorder(capture.recording, JSON.stringify([currentUser.id, currentWorkspaceId]), setError) : null,
      };
      pending.commit();
      startup.current = null;
      setPhase('live');
    } catch (cause) {
      pending.cancel();
      if (startup.current !== pending) return;
      startup.current = null;
      setError(explain(cause));
      setPhase('setup');
    }
  }

  async function float() {
    if (floating) return setFloating(null);
    try {
      setFloating(await openFloatingWindow('Interview', () => setFloating(null)));
    } catch {
      setError('Could not open the floating window. Close any other floating video and try again.');
    }
  }

  async function stop() {
    const current = session.current;
    if (!current) return;
    setPhase('finishing');
    // The recording first: captions may take seconds or fail.
    const recorded = await current.recorder?.stop() ?? null;
    setDownloaded(false);
    setFile(recorded);
    await current.link.stop();
    close();
    setFloating(null);
    setPhase('setup');
  }

  async function reopen(track: Track) {
    const original = session.current;
    if (!original) return;
    try {
      const stream = track === 'remote' ? await shareMeeting() : await openMicrophone(microphone);
      if (session.current !== original) return stream.getTracks().forEach((item) => item.stop());
      session.current.capture.replace(track, stream);
      setEnded((previous) => ({ ...previous, [track]: false }));
      setError('');
    } catch (cause) {
      setError(explain(cause));
    }
  }

  async function discard() {
    if (!file || (!downloaded && !window.confirm('Delete this recording? It cannot be recovered.'))) return;
    try {
      if (file.backupId) await removeBackup(file.backupId);
      setFile(null);
    } catch {
      setError('Could not delete the copy in this browser.');
    }
  }

  // The question to answer: what the interviewer said last, and its translation.
  const asked = lines.filter((line) => line.track !== 'self').sort((a, b) => a.endMs - b.endMs).at(-1);
  const lostTracks = (['remote', 'self'] as const).filter((track) => ended[track]);
  const shown = [...lines].sort((a, b) => a.endMs - b.endMs).slice(-6);

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-10">
      <SectionHeading title="Interview" description="Audio goes to the caption server. Press Space after a question to see a draft and matching source cards." />
      {searchNotice && <p role="status" className="text-sm text-amber-800">{searchNotice}</p>}
      {error ? <p role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p> : null}

      {phase === 'setup' || phase === 'starting' ? (
        <>
          {editor && <ProfileEditor initial={editor === 'edit' ? profile : undefined} workspaceId={currentWorkspaceId} onFinish={saved => {
            setEditor(null);
            if (saved === undefined) return;
            const rows = (profiles ?? []).filter(p => p.id !== (saved?.id ?? selected));
            setProfiles(saved ? [saved, ...rows] : rows);
            setSelected(saved?.id ?? rows[0]?.id ?? '');
          }} />}
          <fieldset disabled={phase !== 'setup' || !profiles || !!editor} className="grid gap-4 sm:grid-cols-2">
            <Field label="Application">
              <select className={inputClassName} value={selected} onChange={event => setSelected(event.target.value)}>
                {profiles?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
              <div className="mt-2 flex gap-3 text-sm text-teal-800">
                <button onClick={() => setEditor('new')}>Add application</button>
                {profile && <button onClick={() => setEditor('edit')}>Edit materials</button>}
              </div>
            </Field>
            <Field label="Your microphone" hint="Use headphones, or the interviewer is also heard in your track.">
              <select className={inputClassName} value={microphone} onChange={(event) => setMicrophone(event.target.value)}>
                <option value="">Default microphone</option>
                {microphones.map((item) => <option key={item.deviceId} value={item.deviceId}>{item.label}</option>)}
              </select>
            </Field>
            <div className="sm:col-span-2">
              <ToggleRow label={provider?.host ? 'Draft with ' + provider.model : 'Drafting unavailable · local card search only'}
                description={provider?.host ? 'On request, send recent conversation, résumé, job description and prepared answers to ' + provider.host + '. Audio stays on the caption server.' : 'Set INTERVIEW_ANSWER_BASE_URL on the server to enable streaming drafts.'}
                checked={generate} onChange={setGenerate} disabled={!provider?.host || phase !== 'setup'} />
              <ToggleRow label="Record both sides" description="Only if everyone has agreed. Saved in this browser until you download or delete it." checked={record} onChange={setRecord} disabled={phase !== 'setup' || !profile} />
            </div>
          </fieldset>
          {profile && !editor && phase === 'setup' && <TryQuestion key={profile.revision + String(generate)}
            profile={profile} cards={cards} generate={generate} release={releaseScope} />}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="button" className={primaryButtonClassName} disabled={phase !== 'setup' || !!editor || !application || (!!file && !downloaded)} onClick={() => void start()}>
              <MonitorUp className="h-4 w-4" /> Choose the meeting and start
            </button>
            <p className="text-sm text-stone-600">In the dialog, pick the meeting tab, or the window or screen of a meeting app, and turn on audio.</p>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={primaryButtonClassName} disabled={!live} onClick={draft}><MessageSquareText className="h-4 w-4" /> {generate ? 'Draft an answer' : 'Find talking points'}</button>
            <button type="button" className={secondaryButtonClassName} disabled={!live} onClick={() => void stop()}><Square className="h-4 w-4" /> End</button>
            {canFloat() ? (
              <button type="button" className={secondaryButtonClassName} aria-pressed={!!floating} disabled={!live} onClick={() => void float()}>
                <PictureInPicture2 className="h-4 w-4" /> {floating ? 'Close floating window' : 'Float above the meeting'}
              </button>
            ) : null}
            <p className="text-sm tabular-nums text-stone-800">{session.current?.recorder ? 'Recording' : 'Not recording'} · {clock(seconds)}</p>
            <p role="status" className="text-sm text-stone-600">{phase === 'finishing' ? 'Finishing…' : CAPTION_STATUS[captions]}{captions === 'live' && !translated ? ' Translation unavailable.' : ''}</p>
          </div>
          <dl className="mt-4 grid gap-3 sm:grid-cols-2">
            {(['remote', 'self'] as const).map((track) => (
              <div key={track} className="flex items-center gap-3 text-sm">
                <dt className="w-20 shrink-0 text-stone-800">{SPEAKER[track]}</dt>
                <dd className="flex min-w-0 flex-1 items-center gap-3">
                  <meter ref={(element) => { meters.current[track] = element; }} aria-label={`${SPEAKER[track]} level`} min={0} max={1} className="h-3 w-28" />
                  {ended[track] ? (
                    <button type="button" className="inline-flex items-center gap-1 text-red-800 underline" onClick={() => void reopen(track)}>
                      {track === 'remote' ? <MonitorUp className="h-4 w-4" /> : <Mic className="h-4 w-4" />} Stopped. Connect again
                    </button>
                  ) : !audible[track] ? <span className="text-amber-800">No sound yet</span> : null}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}

      {floating && session.current ? (
        <FloatingWindow target={floating}>
          <div className="flex h-screen flex-col bg-canvas text-stone-900">
            <header className="shrink-0 border-b border-stone-200 px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <button type="button" className={primaryButtonClassName} disabled={!live} onClick={draft}><MessageSquareText className="h-4 w-4" /> {generate ? 'Draft an answer' : 'Find talking points'}</button>
                <p className="text-xs tabular-nums text-stone-600">{session.current.recorder ? 'Recording' : 'Not recording'} · {clock(seconds)}</p>
              </div>
              {captions !== 'live' ? <p role="status" className="mt-2 text-xs text-amber-800">{CAPTION_STATUS[captions]}</p> : null}
              {/* Reconnecting needs the browser's own dialog, which only opens from the main page. */}
              {lostTracks.length ? <p role="alert" className="mt-2 text-xs text-red-800">{lostTracks.map((track) => SPEAKER[track]).join(' and ')}: sound stopped. Reconnect in the main window.</p> : null}
              {/* Fixed height with the newest words at the bottom, so the answer below never moves. */}
              <div className="mt-2 flex h-24 flex-col justify-end overflow-hidden text-sm">
                {asked ? <><p lang="ja" className="text-stone-800">{asked.text.slice(-90)}</p><p lang="zh-Hans" className="text-teal-800">{asked.translation?.slice(-60)}</p></> : <p className="text-stone-500">The interviewer’s words appear here.</p>}
              </div>
            </header>
            <AnswerPanel className="min-h-0 flex-1 overflow-y-auto px-4 py-3" view={answer} cards={cards ?? []} opened={opened} onOpen={setOpened} />
          </div>
        </FloatingWindow>
      ) : null}

      {file && fileUrl ? (
        <section aria-label="Recording" className="mt-6 rounded-xl border border-stone-200 p-5">
          <p className="text-sm text-stone-800">Left is the interviewer, right is you.</p>
          <audio controls src={fileUrl} className="mt-3 w-full" />
          <div className="mt-3 flex gap-3">
            <a href={fileUrl} download={`interview-${file.name}`} className={secondaryButtonClassName} onClick={() => setDownloaded(true)}><Download className="h-4 w-4" /> Download</a>
            <button type="button" className={secondaryButtonClassName} onClick={() => void discard()}><Trash2 className="h-4 w-4" /> Delete from this browser</button>
          </div>
        </section>
      ) : null}

      {phase !== 'setup' || lines.length ? (
        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <section aria-label="Captions">
            <ol className="flex flex-col gap-3">
              {shown.map((line) => (
                <li key={line.id} className={cn(line.track === 'self' && 'border-l-2 border-stone-300 pl-3')}>
                  <p className="text-xs text-stone-500">{SPEAKER[line.track ?? 'remote']}</p>
                  <p lang="ja" className={line.type === 'partial' ? 'text-stone-500' : 'text-stone-900'}>{line.text}</p>
                  {line.translation ? <p lang="zh-Hans" className="text-sm text-teal-800">{line.translation}</p> : null}
                </li>
              ))}
            </ol>
          </section>
          <AnswerPanel view={answer} cards={cards ?? []} opened={opened} onOpen={setOpened} />
        </div>
      ) : null}
    </div>
  );
}
