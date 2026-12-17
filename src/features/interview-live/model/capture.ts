export type Track = 'remote' | 'self';

/** Opens the browser's share dialog. The picture is neither shown, recorded nor sent. */
export async function shareMeeting() {
  const options = {
    // Browsers require video. Keep it tiny; stopping it could also end the audio.
    video: { frameRate: 1, width: 320 },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    // Chrome 141+ on macOS can offer the sound of other apps with a window or the screen.
    systemAudio: 'include',
    windowAudio: 'system',
    selfBrowserSurface: 'exclude',
  };
  const stream = await navigator.mediaDevices.getDisplayMedia(options as DisplayMediaStreamOptions);
  stream.getVideoTracks().forEach((track) => { track.enabled = false; });
  if (!stream.getAudioTracks().length) {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error('No meeting sound was shared. Choose the meeting again and turn on “Also share audio” in the dialog.');
  }
  return stream;
}

export function openMicrophone(deviceId?: string) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      // Reduces the interviewer's voice in this track when no headphones are used.
      echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    },
  });
}

export interface CaptureHandlers {
  onPacket: (stereo: Int16Array, peaks: [number, number]) => void;
  onEnded: (track: Track) => void;
}

/** Two live sources on one audio clock: interleaved PCM for captions, stereo for the recorder. */
export class InterviewCapture {
  private readonly sources: Partial<Record<Track, { stream: MediaStream; node: MediaStreamAudioSourceNode }>> = {};

  private constructor(
    private readonly context: AudioContext,
    private readonly worklet: AudioWorkletNode,
    private readonly merger: ChannelMergerNode,
    private readonly destination: MediaStreamAudioDestinationNode,
    private readonly handlers: CaptureHandlers,
  ) {}

  static async open(streams: Record<Track, MediaStream>, handlers: CaptureHandlers) {
    const context = new AudioContext({ sampleRate: 16000 });
    try {
      await context.audioWorklet.addModule('/interview-pcm.js');
      await context.resume();
      const worklet = new AudioWorkletNode(context, 'interview-pcm', { numberOfInputs: 2, numberOfOutputs: 1 });
      const merger = context.createChannelMerger(2);
      const destination = context.createMediaStreamDestination();
      destination.channelCount = 2;
      merger.connect(destination);
      // Silent output; being connected keeps the worklet running.
      worklet.connect(context.destination);
      worklet.port.onmessage = ({ data }) => handlers.onPacket(data.pcm, data.peaks);
      const capture = new InterviewCapture(context, worklet, merger, destination, handlers);
      capture.replace('remote', streams.remote);
      capture.replace('self', streams.self);
      return capture;
    } catch (error) {
      void context.close();
      throw error;
    }
  }

  /** Left is the interviewer, right the user. Unaffected by caption failures or a replaced source. */
  get recording() {
    return this.destination.stream;
  }

  /** Swaps one source. The other track and the recording continue. */
  replace(track: Track, stream: MediaStream) {
    this.release(track);
    const input = track === 'remote' ? 0 : 1;
    const node = this.context.createMediaStreamSource(stream);
    const mono = new GainNode(this.context, { channelCount: 1, channelCountMode: 'explicit' });
    node.connect(mono);
    mono.connect(this.worklet, 0, input);
    mono.connect(this.merger, 0, input);
    this.sources[track] = { stream, node };
    stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (this.sources[track]?.stream === stream) this.handlers.onEnded(track);
    });
  }

  close() {
    this.release('remote');
    this.release('self');
    this.worklet.port.postMessage('stop');
    void this.context.close();
  }

  private release(track: Track) {
    const source = this.sources[track];
    if (!source) return;
    delete this.sources[track];
    source.node.disconnect();
    source.stream.getTracks().forEach((item) => item.stop());
  }
}
