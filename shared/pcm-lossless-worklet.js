// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// AudioWorklet for lossless sound from another PC (windows/sound-renderer.js, windows/monitor.js and
// shared/mic-renderer.js, each a 'pcm' data channel):
// 48 kHz stereo float32, interleaved, pushed as it arrives. A fixed buffer (`target` frames) and, instead
// of dropping audio or padding it with silence when the two computers' clocks drift apart, a rate a few
// hundred ppm off 1 (cubic interpolation): inaudible, and the buffer stays where it is.
'use strict';

const MAX_SKEW = 0.002; // ±0.2 %: 3.5 cents at most, far beyond any real clock drift (~±100 ppm)

class PcmLossless extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    const o = (opts && opts.processorOptions) || {};
    this.target = Math.max(240, Math.min(9600, o.target | 0 || 960)); // frames (960 = 20 ms)
    this.cap = 48000 * 2; // 2 s ring, frames
    this.L = new Float32Array(this.cap);
    this.R = new Float32Array(this.cap);
    this.w = 0; // write index (frames, unbounded; masked by % cap)
    this.r = 0; // read position (fractional)
    this.fill = 0; // smoothed fill, frames
    this.primed = false;
    this.under = 0;
    this.skips = 0;
    this.port.onmessage = (e) => {
      if (e.data instanceof Float32Array) this.push(e.data);
      else if (e.data && e.data.target) this.target = Math.max(240, Math.min(9600, e.data.target | 0));
    };
  }

  push(f) {
    const n = f.length >> 1;
    for (let i = 0; i < n; i++) {
      const k = (this.w + i) % this.cap;
      this.L[k] = f[i * 2];
      this.R[k] = f[i * 2 + 1];
    }
    this.w += n;
    // Far too much queued (the window stalled, a burst after a gap): back to the target in one step.
    if (this.w - this.r > this.target * 4 + 4800) {
      this.r = this.w - this.target;
      this.fill = this.target;
      this.skips++;
    }
  }

  at(buf, i) {
    return buf[((i % this.cap) + this.cap) % this.cap];
  }

  // 4-point cubic Hermite (Catmull-Rom) at fractional position p.
  sample(buf, p) {
    const i = Math.floor(p);
    const t = p - i;
    const y0 = this.at(buf, i - 1), y1 = this.at(buf, i), y2 = this.at(buf, i + 1), y3 = this.at(buf, i + 2);
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * t + c2) * t + c1) * t + y1;
  }

  process(_in, outputs) {
    const [l, r] = outputs[0];
    const n = l.length;
    let avail = this.w - this.r;
    if (!this.primed) {
      if (avail >= this.target) {
        this.primed = true;
        this.r = this.w - this.target; // start exactly at the target
        this.fill = this.target;
      } else {
        l.fill(0);
        if (r) r.fill(0);
        return true;
      }
    }
    // Rate from how far the (smoothed) fill is from the target: a slow, gentle pull back to it.
    this.fill += (avail - this.fill) * 0.002;
    const err = (this.fill - this.target) / this.target;
    const rate = 1 + Math.max(-MAX_SKEW, Math.min(MAX_SKEW, err * 0.01));
    for (let i = 0; i < n; i++) {
      if (this.w - this.r < 3) { // ran dry: silence for the rest, then wait for the target again
        l.fill(0, i);
        if (r) r.fill(0, i);
        this.primed = false;
        this.under++;
        break;
      }
      l[i] = this.sample(this.L, this.r);
      if (r) r[i] = this.sample(this.R, this.r);
      this.r += rate;
    }
    // Rebase both positions now and then so the fractional read keeps its precision.
    if (this.r > 1e9) { const b = Math.floor(this.r / this.cap) * this.cap; this.r -= b; this.w -= b; }
    return true;
  }
}

registerProcessor('pcm-lossless', PcmLossless);
