import { recordingFile, removeBackup, saveChunk, type Backup, type RecordingFile } from '@/features/new-recording/ui/recordingBackup';

/** Records both tracks into one stereo file, with a copy in this browser in case the tab closes. */
export class StereoRecorder {
  private readonly recorder: MediaRecorder;
  private readonly info: Backup;
  private readonly chunks: Blob[] = [];
  private backedUp = true;
  private readonly stopped: Promise<void>;

  constructor(stream: MediaStream, owner: string, onProblem: (message: string) => void) {
    const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((item) => MediaRecorder.isTypeSupported(item))!;
    this.recorder = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 96_000 });
    this.info = { id: crypto.randomUUID(), owner, created: Date.now(), type, metadata: {} };
    this.recorder.ondataavailable = ({ data }) => {
      if (!data.size) return;
      const index = this.chunks.push(data) - 1;
      if (!this.backedUp) return;
      void saveChunk(this.info, index, data).catch(() => {
        if (!this.backedUp) return;
        this.backedUp = false;
        onProblem('This browser could not keep a backup. Keep this tab open until you have downloaded the recording.');
        void removeBackup(this.info.id).catch(() => {});
      });
    };
    this.recorder.onerror = () => onProblem('Recording stopped because of an error. Captions continue.');
    this.stopped = new Promise((resolve) => { this.recorder.onstop = () => resolve(); });
    this.recorder.start(1000);
  }

  async stop(): Promise<RecordingFile | null> {
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    await this.stopped;
    return this.chunks.length ? recordingFile(this.info, this.chunks, false, this.backedUp) : null;
  }
}
