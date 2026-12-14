import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Download, Loader2, Mic, RefreshCw, Square, Trash2 } from 'lucide-react';
import { apiFetch } from '@/shared/api/base';
import { formatTime } from '@/shared/lib/format';
import { cn } from '@/shared/lib/cn';
import { useAppDataContext } from '@/app/providers/app-data-context';
import { RECORDING_NAVIGATION_EVENT, useRecordingDraft } from '@/features/recording-draft/model/recording-draft-context';
import { buildUploadMetadata, type RecordingOptionsValue } from './RecordingOptions';
import { CaptionReader } from './CaptionReader';
import { useAuthContext } from '@/features/auth';
import { monitorRecording, type CaptureState } from './recordingSession';
import { listBackups, recoverBackup, recordingFile, removeBackup, saveChunk, type Backup, type RecordingFile } from './recordingBackup';
import { useLiveCaptions } from './useLiveCaptions';

export type RecordPanelBusyState = 'recording' | 'captions' | 'uploading' | null;

function formatFileSize(bytes: number) {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function RecordPanel({
  options,
  onBusyChange,
  onUploadSuccess,
}: {
  options: RecordingOptionsValue;
  onBusyChange: (state: RecordPanelBusyState) => void;
  onUploadSuccess: (taskId?: string) => void | Promise<void>;
}) {
  const { userSettings, currentWorkspaceId } = useAppDataContext();
  const { currentUser } = useAuthContext();
  const owner = JSON.stringify([currentUser.id, currentWorkspaceId]);
  const [backups, setBackups] = useState<Backup[]>([]);
  const [backupEnabled, setBackupEnabled] = useState(false);
  const [backupFailed, setBackupFailed] = useState(false);
  const [capture, setCapture] = useState<CaptureState>({ screen: 'requesting', interrupted: false, gap: false });
  const session = useRef<ReturnType<typeof monitorRecording> | null>(null);
  const activeBackup = useRef<string | null>(null);
  const userStopped = useRef(false);
  const starting = useRef(false);
  const mounted = useRef(false);
  const { pendingRecording, setPendingRecording } = useRecordingDraft();
  const [isRecording, setIsRecording] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [showCaptions, setShowCaptions] = useState(true);
  const captions = useLiveCaptions(options.language, options.translateTo);
  const [isUploading, setIsUploading] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [recordingUrl, setRecordingUrl] = useState('');
  const [uploadError, setUploadError] = useState('');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const discardRecordingRef = useRef(false);
  const uploadAttemptRef = useRef(0);
  const uploadAbortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    onBusyChange(isRecording ? (showCaptions ? 'captions' : 'recording') : isUploading ? 'uploading' : null);
  }, [isRecording, isUploading, showCaptions, onBusyChange]);

  useEffect(() => {
    if (!pendingRecording) {
      setRecordingUrl('');
      return;
    }

    const url = URL.createObjectURL(pendingRecording);
    setRecordingUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pendingRecording]);

  useEffect(() => {
    if (!currentWorkspaceId || isRecording || pendingRecording) return;
    let cancelled = false;
    setBackups([]);
    void listBackups(owner).then(items => {
      if (!cancelled) setBackups(items);
    }).catch(() => { if (!cancelled) setBackupFailed(true); });
    return () => { cancelled = true; };
  }, [owner, currentWorkspaceId, isRecording, pendingRecording]);

  function forget(id?: string) {
    if (!id) return;
    void removeBackup(id).catch(() => window.alert('Could not remove the local backup. Check this device before sharing it.'));
  }

  const uploadRecording = async (file: RecordingFile, signal: AbortSignal) => {
    const formData = new FormData();
    formData.append('audio', file);
    const metadata = file.recordingMetadata
      ?? buildUploadMetadata(options, userSettings, 'record');
    for (const [key, value] of Object.entries(metadata)) {
      formData.append(key, value);
    }

    const res = await apiFetch('/api/upload', { method: 'POST', body: formData, signal });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(payload?.error || 'Failed to queue recording.');
    }

    const taskId = payload && typeof payload === 'object' && 'taskId' in payload
      ? String((payload as { taskId?: string }).taskId || '')
      : '';
    if (!taskId) {
      throw new Error('The server did not confirm the recording task. Check your recordings before retrying.');
    }
    return taskId;
  };

  const queueRecording = useCallback(async (file: File) => {
    if (uploadAbortControllerRef.current) return;
    const attempt = uploadAttemptRef.current + 1;
    uploadAttemptRef.current = attempt;
    const controller = new AbortController();
    uploadAbortControllerRef.current = controller;
    setIsUploading(true);
    setUploadError('');

    let taskId: string;
    try {
      taskId = await uploadRecording(file, controller.signal);
    } catch (error: unknown) {
      if (attempt !== uploadAttemptRef.current) return;
      uploadAbortControllerRef.current = null;
      console.error('Upload error:', error);
      setUploadError(
        error instanceof Error && error.name !== 'AbortError'
          ? error.message
          : 'Upload was interrupted.',
      );
      setIsUploading(false);
      return;
    }

    if (attempt !== uploadAttemptRef.current) return;
    uploadAbortControllerRef.current = null;
    forget((file as RecordingFile).backupId);
    setPendingRecording(null);
    setUploadError('');
    setIsUploading(false);
    setRecordingTime(0);

    try {
      await onUploadSuccess(taskId);
    } catch (error) {
      console.error('Recording uploaded, but the task list could not be refreshed:', error);
      window.alert('Recording uploaded successfully, but the task list could not be refreshed. Please refresh the page.');
    }
  }, [onUploadSuccess, options, userSettings]);

  const discardPendingRecording = useCallback(() => {
    discardRecordingRef.current = true;
    uploadAttemptRef.current += 1;
    uploadAbortControllerRef.current?.abort();
    uploadAbortControllerRef.current = null;
    chunksRef.current = [];
    forget((pendingRecording as RecordingFile | null)?.backupId);
    setPendingRecording(null);
    setUploadError('');
    setIsUploading(false);
    setRecordingTime(0);
  }, [pendingRecording, setPendingRecording]);

  const startRecording = async () => {
    if (pendingRecording || isUploading) {
      window.alert('Upload, download, or discard the current recording before starting a new one.');
      return;
    }

    if (starting.current || isRecording) return;
    starting.current = true;
    let input: MediaStream | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 16000,
        },
      });

      input = stream;
      if (!mounted.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      let mimeType = 'audio/webm;codecs=opus';
      if (!MediaRecorder.isTypeSupported(mimeType)) {
        mimeType = 'audio/webm';
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = 'audio/mp4';
        }
      }

      const mediaRecorder = new MediaRecorder(stream, {
        mimeType,
        audioBitsPerSecond: 128000,
      });

      const info: Backup = {
        id: crypto.randomUUID(), owner, created: Date.now(), type: mimeType,
        metadata: buildUploadMetadata(options, userSettings, 'record'),
      };
      const backup = backupEnabled && !!currentWorkspaceId;
      let writing = backup;
      activeBackup.current = backup ? info.id : null;
      userStopped.current = false;
      setBackupFailed(false);
      mediaRecorderRef.current = mediaRecorder;
      discardRecordingRef.current = false;
      chunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        if (!discardRecordingRef.current && event.data?.size) {
          const index = chunksRef.current.push(event.data) - 1;
          if (writing) {
            void saveChunk(info, index, event.data).catch(() => {
              if (!writing) return;
              writing = false;
              setBackupFailed(true);
              forget(info.id);
            });
          }
        }
      };

      mediaRecorder.onerror = () => {
        userStopped.current = false;
        if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
      };
      mediaRecorder.onstop = async () => {
        session.current?.close();
        session.current = null;
        const finishingCaptions = !discardRecordingRef.current && userStopped.current && showCaptions;
        if (!finishingCaptions) captions.dispose();
        const drained = finishingCaptions ? captions.stop() : undefined;
        stream.getTracks().forEach((track) => track.stop());

        if (drained) {
          setFinishing(true);
          await drained;
          setFinishing(false);
        }
        setIsRecording(false);
        if (discardRecordingRef.current) {
          discardRecordingRef.current = false;
          chunksRef.current = [];
          return;
        }
        if (chunksRef.current.length === 0) {
          window.alert('The microphone stopped before any audio was available. Please start a new recording.');
          setIsUploading(false);
          return;
        }

        const file = recordingFile(info, chunksRef.current, !userStopped.current, writing);
        chunksRef.current = [];
        setPendingRecording(file);
        if (userStopped.current) void queueRecording(file);
      };

      mediaRecorder.start(1000);
      session.current = monitorRecording(mediaRecorder, setCapture, setRecordingTime);
      if (showCaptions) captions.start(stream);
      setIsRecording(true);
      setRecordingTime(0);
    } catch (error: unknown) {
      session.current?.close();
      input?.getTracks().forEach(track => track.stop());
      console.error('Error accessing microphone:', error);
      const err = error instanceof Error ? error : null;
      if (err && (err.name === 'NotAllowedError' || err.message?.includes('Permission'))) {
        alert('Microphone access was denied. Please allow microphone access in your browser settings to use this feature.');
      } else {
        alert(err?.message || 'Could not access microphone.');
      }
    } finally {
      starting.current = false;
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && isRecording && mediaRecorderRef.current.state !== 'inactive') {
      userStopped.current = true;
      mediaRecorderRef.current.stop();
    }
  };

  const confirmDiscard = () => {
    if (window.confirm('Discard this recording? It cannot be recovered afterwards.')) {
      discardPendingRecording();
    }
  };

  useEffect(() => {
    if (!isRecording) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const handleNavigationAttempt = (event: Event) => {
      const confirmed = window.confirm('A recording is in progress. Leaving now will discard it.');
      if (!confirmed) {
        event.preventDefault();
        return;
      }

      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        discardRecordingRef.current = true;
        mediaRecorderRef.current.stop();
      }
      forget(activeBackup.current ?? undefined);
      discardPendingRecording();
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener(RECORDING_NAVIGATION_EVENT, handleNavigationAttempt);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener(RECORDING_NAVIGATION_EVENT, handleNavigationAttempt);
    };
  }, [discardPendingRecording, isRecording]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      session.current?.close();
      uploadAttemptRef.current += 1;
      uploadAbortControllerRef.current?.abort();
      discardRecordingRef.current = true;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
    };
  }, []);

  if (pendingRecording) {
    return (
      <div className="flex flex-col items-center rounded-xl border border-stone-200 px-4 py-6 text-center">
        {isUploading ? (
          <Loader2 className="mb-3 h-8 w-8 animate-spin text-stone-500" />
        ) : uploadError ? (
          <AlertCircle className="mb-3 h-8 w-8 text-amber-600" />
        ) : null}
        <p className="text-sm font-medium text-stone-900">{pendingRecording.name}</p>
        <p className="mt-0.5 text-xs text-stone-500">{formatFileSize(pendingRecording.size)}</p>
        {recordingUrl ? (
          <audio className="mt-4 w-full" controls src={recordingUrl} preload="metadata" />
        ) : null}
        <p className={cn('mt-4 text-sm', uploadError ? 'text-amber-800' : 'text-stone-600')}>
          {isUploading
            ? 'Uploading recording — keep this window open.'
            : uploadError
              ? `Upload failed: ${uploadError}`
              : (pendingRecording as RecordingFile).interrupted
                ? 'This recording may be incomplete. Play it back before uploading.'
                : 'Recording is ready to upload.'}
        </p>
        {!isUploading && uploadError ? (
          <p className="mt-1 text-xs text-stone-500">
            The recording is kept in this tab until you upload or discard it. If the upload reached the server before the
            connection dropped, check your recordings before retrying.
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          {!isUploading ? (
            <button
              type="button"
              onClick={() => void queueRecording(pendingRecording)}
              className="inline-flex h-9 items-center gap-2 rounded-lg bg-stone-900 px-4 text-sm font-medium text-white hover:bg-stone-800"
            >
              <RefreshCw className="h-4 w-4" />
              {uploadError ? 'Retry upload' : 'Upload recording'}
            </button>
          ) : null}
          <a
            href={recordingUrl}
            download={pendingRecording.name}
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-stone-200 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50"
          >
            <Download className="h-4 w-4" />
            Download
          </a>
          {!isUploading ? (
            <button
              type="button"
              onClick={confirmDiscard}
              className="inline-flex h-9 items-center gap-2 rounded-lg px-4 text-sm font-medium text-red-700 hover:bg-red-50"
            >
              <Trash2 className="h-4 w-4" />
              Discard
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const protection = isRecording && !finishing && (
    <div className="px-3 py-1 text-center text-xs leading-5 text-stone-600" role="status">
      {capture.interrupted ? (
        <strong className="text-amber-800">Microphone interrupted. Keep the app open or stop to save.</strong>
      ) : capture.screen === 'awake' ? 'Screen kept awake · Keep this app open'
        : capture.screen === 'requesting' ? 'Requesting screen wake lock…'
          : 'Keep this screen on. Locking may interrupt recording.'}
      {(capture.interrupted || capture.screen === 'unavailable') && (
        <button type="button" className="ml-2 p-1 font-medium underline" onClick={() => session.current?.retry()}>Retry</button>
      )}
      {capture.gap && !capture.interrupted && <p className="text-amber-800">Microphone resumed. Some audio may be missing.</p>}
      {backupFailed && <p className="text-amber-800">Local backup failed. Keep this page open.</p>}
    </div>
  );

  if (showCaptions && isRecording) {
    return (
      <CaptionReader protection={protection} interrupted={capture.interrupted} {...captions} elapsed={recordingTime} finishing={finishing} onStop={stopRecording} />
    );
  }

  return (
    <div className="flex flex-col items-center rounded-xl border border-stone-200 px-4 py-4">
      <div className="flex items-center gap-2.5">
        {isRecording ? <span className={cn("h-2.5 w-2.5 rounded-full", capture.interrupted ? "bg-amber-500" : "animate-pulse bg-red-600")} aria-hidden="true" /> : null}
        <span className="text-4xl font-light tabular-nums tracking-wide text-stone-900">{formatTime(recordingTime)}</span>
      </div>
      <button
        type="button"
        onClick={isRecording ? stopRecording : () => void startRecording()}
        disabled={finishing}
        aria-label={isRecording ? 'Stop recording' : 'Start recording'}
        className={cn(
          'mt-3 flex h-14 w-14 items-center justify-center rounded-full text-white shadow-lg transition-transform hover:scale-105 active:scale-95',
          isRecording ? 'bg-red-600 shadow-red-600/25' : 'bg-stone-900 shadow-stone-900/20',
        )}
      >
        {isRecording ? <Square className="h-6 w-6 fill-current" /> : <Mic className="h-6 w-6" />}
      </button>
      <p className="mt-3 text-sm text-stone-600">
        {finishing ? 'Preparing upload…' : isRecording ? 'Recording — press stop to transcribe' : 'Press to start recording'}
      </p>
      {protection}
      {!isRecording && (
        <label className="mt-2 flex items-center gap-2 text-sm text-stone-700">
          <input type="checkbox" checked={showCaptions} onChange={e => setShowCaptions(e.target.checked)} />
          Live captions
        </label>
      )}
      {!isRecording && currentWorkspaceId && (
        <>
          <label className="mt-2 flex items-center gap-2 text-sm text-stone-700">
            <input type="checkbox" checked={backupEnabled} onChange={e => setBackupEnabled(e.target.checked)} />
            Back up audio on this device
          </label>
          {backupEnabled && <p className="mt-1 text-center text-xs text-stone-600">Kept until upload or discard. Reopen Record to recover after an interruption.</p>}
          {backups.filter(item => item.owner === owner).map(item => (
            <button type="button" key={item.id} className="mt-2 text-sm font-medium text-teal-800 underline"
              onClick={async () => {
                try {
                  setPendingRecording(await recoverBackup(item));
                } catch {
                  window.alert('Could not read this backup. Reopen Record to try again.');
                }
              }}>
              Recover recording · {new Date(item.created).toLocaleString()}
            </button>
          ))}
        </>
      )}
    </div>
  );
}
