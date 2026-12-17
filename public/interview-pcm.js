// Input 0 is the interviewer, input 1 the user. Both leave as one interleaved 16 kHz stream, so
// they cannot drift apart. A missing input becomes silence and keeps its time.
const FRAMES = 1600; // 100 ms

class InterviewPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(FRAMES * 2);
    this.offset = 0;
    this.peaks = [0, 0];
    this.port.onmessage = () => { this.stopped = true; };
  }

  process(inputs) {
    if (this.stopped) return false;
    for (let i = 0; i < 128; i += 1) {
      for (let track = 0; track < 2; track += 1) {
        const channels = inputs[track];
        let sample = 0;
        for (const channel of channels) sample += channel[i] / channels.length;
        this.peaks[track] = Math.max(this.peaks[track], Math.abs(sample));
        this.frame[this.offset * 2 + track] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
      }
      this.offset += 1;
      if (this.offset === FRAMES) {
        this.port.postMessage({ pcm: this.frame, peaks: this.peaks }, [this.frame.buffer]);
        this.frame = new Int16Array(FRAMES * 2);
        this.offset = 0;
        this.peaks = [0, 0];
      }
    }
    return true;
  }
}

registerProcessor('interview-pcm', InterviewPCM);
