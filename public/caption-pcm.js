// The AudioContext resamples microphone input to 16 kHz before this worklet.
class CaptionPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(1024);
    this.offset = 0;
    this.port.onmessage = () => {
      if (this.offset) this.port.postMessage(this.frame.slice(0, this.offset).buffer);
      this.port.postMessage('stop');
      this.stopped = true;
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const samples = inputs[0][0];
    if (!samples) return true;
    for (const sample of samples) {
      this.frame[this.offset++] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(1024);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('caption-pcm', CaptionPCM);
