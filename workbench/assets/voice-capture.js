// The device clock, including the 44.1 kHz fractional phase, continues across render quanta.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.history = new Float32Array(256);
    this.n = 0;
    this.next = 0;
    this.phases = new Map();
    this.frame = new DataView(new ArrayBuffer(3200));
    this.size = this.power = 0;
    this.port.onmessage = () => { this.flush(); this.port.postMessage({done:true}); };
  }
  kernel(phase) {
    if (this.phases.has(phase)) return this.phases.get(phase);
    // Windowed sinc, pass speech up to ~7 kHz and reject the alias band above 8 kHz.
    const taps = new Float32Array(161), cutoff = Math.min(.46, 6950 / sampleRate);
    let sum = 0;
    for (let i = 0; i < taps.length; i++) {
      const x = (i - 80 + phase / 16000) * Math.PI;
      const w = .42 - .5 * Math.cos(i * Math.PI / 80) + .08 * Math.cos(i * Math.PI / 40);
      sum += taps[i] = w * (x ? Math.sin(2 * cutoff * x) / x : 2 * cutoff);
    }
    for (let i = 0; i < taps.length; i++) taps[i] /= sum;
    this.phases.set(phase, taps);
    return taps;
  }
  flush() {
    if (!this.size) return;
    const pcm = this.frame.buffer.slice(0, this.size * 2);
    this.port.postMessage({pcm, rms: Math.sqrt(this.power / this.size)}, [pcm]);
    this.power = this.size = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    for (let j = 0; j < channels[0].length; j++, this.n++) {
      let value = 0;
      for (const channel of channels) value += channel[j];
      this.history[this.n & 255] = value / channels.length;
      while (this.next < (this.n + 1) * 16000) {
        const taps = this.kernel(this.next % 16000);
        let y = 0;
        for (let k = 0; k < taps.length; k++) y += taps[k] * this.history[(this.n-k) & 255];
        y = Math.min(1, Math.max(-1, y));
        this.frame.setInt16(this.size * 2, Math.round(y * (y < 0 ? 32768 : 32767)), true);
        this.power += y * y;
        if (++this.size === 1600) this.flush();
        this.next += sampleRate;
      }
    }
    return true;
  }
}
registerProcessor('vernier-pcm', VoiceCapture);
