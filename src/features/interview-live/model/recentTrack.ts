const RATE = 16000;

/** Keeps the last seconds of one track of interleaved stereo audio. */
export class RecentTrack {
  private readonly samples: Int16Array;
  private position = 0;

  constructor(private readonly channel: 0 | 1, seconds = 30) {
    this.samples = new Int16Array(RATE * seconds);
  }

  push(stereo: Int16Array) {
    for (let i = this.channel; i < stereo.length; i += 2) {
      this.samples[this.position % this.samples.length] = stereo[i];
      this.position += 1;
    }
  }

  /** Oldest sample first. */
  read() {
    if (this.position <= this.samples.length) return this.samples.slice(0, this.position);
    const start = this.position % this.samples.length;
    const result = new Int16Array(this.samples.length);
    result.set(this.samples.subarray(start));
    result.set(this.samples.subarray(0, start), this.samples.length - start);
    return result;
  }
}
