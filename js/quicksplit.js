/* Quick split: an approximate instrument separation that runs in the browser, for OpenAI mode
 * (Settings › Cloud AI), where the AI helper's Demucs isn't used. OpenAI names the instruments
 * but has no model that separates audio, so the split itself is classic signal processing:
 *   - drums: the percussive part of a harmonic/percussive split (median filtering of the spectrogram,
 *     Fitzgerald 2010: steady tones are smooth across time, hits are smooth across frequency);
 *   - bass: the harmonic part below about 200 Hz;
 *   - vocals (stereo songs only): the harmonic part between 150 Hz and 7 kHz that sits in the centre
 *     of the stereo image, where singers are almost always mixed;
 *   - everything else: what's left, named with the instruments OpenAI heard.
 * It is much rougher than Demucs: expect bleed between the tracks, and instruments that share a
 * range can't be pulled apart. Runs in a worker (this same file) when it can.
 *
 * Page:   QuickSplit.run(buffer, { instruments, signal, onProgress }) -> Promise<{ info, stems }>
 *         (the same shape as AIHelper.separate, so the Instruments mixer can use either).
 * Worker: {type:'split', left, right, sr} -> {type:'progress', p} | {type:'done', stems:{id: Float32Array}} */
(function (root) {
  'use strict';
  const SR = 22050, N = 1024, HOP = 512, BINS = N / 2 + 1, MED_T = 17, MED_F = 17;

  // ---- FFT (radix-2, in place) ----------------------------------------------------------------
  const REV = new Uint16Array(N), COS = new Float32Array(N / 2), SIN = new Float32Array(N / 2);
  for (let i = 0, bits = Math.log2(N); i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); REV[i] = r; }
  for (let i = 0; i < N / 2; i++) { COS[i] = Math.cos(2 * Math.PI * i / N); SIN[i] = Math.sin(2 * Math.PI * i / N); }
  function fft(re, im, inverse) {
    for (let i = 0; i < N; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    const s = inverse ? 1 : -1;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let k = 0; k < half; k++) {
          const c = COS[k * step], sn = s * SIN[k * step], a = i + k, b = a + half;
          const tr = re[b] * c - im[b] * sn, ti = re[b] * sn + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  // sqrt-Hann at 50% overlap: analysis × synthesis windows sum to exactly 1.
  const WIN = new Float32Array(N);
  for (let i = 0; i < N; i++) WIN[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));

  // Median of a small array (it is reordered).
  function median(a, n) {
    let lo = 0, hi = n - 1; const k = n >> 1;
    while (lo < hi) {
      const p = a[(lo + hi) >> 1]; let i = lo, j = hi;
      while (i <= j) { while (a[i] < p) i++; while (a[j] > p) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
      if (k <= j) hi = j; else if (k >= i) lo = i; else break;
    }
    return a[k];
  }

  /* left, right: Float32Array at 22.05 kHz (right null for mono). Returns { drums, bass, vocals|null, other }.
   * noVocals: leave the centre in "other" (OpenAI heard no singing, so it's probably a lead instrument). */
  function split(left, right, onProgress, noVocals) {
    const len = left.length, frames = Math.max(1, Math.ceil((len + N) / HOP));
    const stereo = !!right, vocals = stereo && !noVocals;
    const re = new Float32Array(frames * BINS), im = new Float32Array(frames * BINS), mag = new Float32Array(frames * BINS);
    const centre = stereo ? new Float32Array(frames * BINS) : null;
    const fr = new Float32Array(N), fi = new Float32Array(N);
    const at = (t, i) => { const x = t * HOP - N / 2 + i; return x >= 0 && x < len ? x : -1; };
    // 1. STFT of left + i·right in one complex FFT, then unpacked into the two channels' spectra.
    for (let t = 0; t < frames; t++) {
      for (let i = 0; i < N; i++) { const x = at(t, i); fr[i] = x < 0 ? 0 : left[x] * WIN[i]; fi[i] = x < 0 || !stereo ? 0 : right[x] * WIN[i]; }
      fft(fr, fi, false);
      for (let k = 0; k < BINS; k++) {
        const m = (N - k) % N;
        const lr = (fr[k] + fr[m]) / 2, li = (fi[k] - fi[m]) / 2;          // left channel
        const rr = (fi[k] + fi[m]) / 2, ri = (fr[m] - fr[k]) / 2;          // right channel
        const o = t * BINS + k;
        if (stereo) {
          re[o] = (lr + rr) / 2; im[o] = (li + ri) / 2;
          const pl = lr * lr + li * li, pr = rr * rr + ri * ri;
          centre[o] = pl + pr > 1e-12 ? 2 * Math.abs(lr * rr + li * ri) / (pl + pr) : 0;   // 1 = same in both speakers
        } else { re[o] = lr; im[o] = li; }
        mag[o] = Math.hypot(re[o], im[o]);
      }
      if (onProgress && t % 400 === 0) onProgress(0.3 * t / frames);
    }
    // 2. Harmonic estimate: median across time for every bin.
    const harm = new Float32Array(frames * BINS), buf = new Float32Array(MED_T);
    for (let k = 0; k < BINS; k++) {
      for (let t = 0; t < frames; t++) {
        let n = 0;
        for (let d = -(MED_T >> 1); d <= MED_T >> 1; d++) { const u = t + d; if (u >= 0 && u < frames) buf[n++] = mag[u * BINS + k]; }
        harm[t * BINS + k] = median(buf, n);
      }
      if (onProgress && k % 64 === 0) onProgress(0.3 + 0.3 * k / BINS);
    }
    // 3. Masks per frame (percussive estimate: median across frequency), then the inverse STFT,
    //    two stems per complex inverse FFT.
    const out = { drums: new Float32Array(len), bass: new Float32Array(len), vocals: vocals ? new Float32Array(len) : null, other: new Float32Array(len) };
    const hz = (k) => k * SR / N;
    const bassW = new Float32Array(BINS), vocW = new Float32Array(BINS);
    for (let k = 0; k < BINS; k++) {
      const f = hz(k);
      bassW[k] = f <= 160 ? 1 : f >= 260 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * (f - 160) / 100);
      vocW[k] = f < 120 || f > 8000 ? 0 : f < 200 ? (f - 120) / 80 : f > 6000 ? (8000 - f) / 2000 : 1;
    }
    const col = new Float32Array(MED_F), perc = new Float32Array(BINS);
    const aR = new Float32Array(N), aI = new Float32Array(N), bR = new Float32Array(N), bI = new Float32Array(N);
    const put = (dst1, dst2, xr, xi, t) => {
      fft(xr, xi, true);
      for (let i = 0; i < N; i++) { const x = at(t, i); if (x < 0) continue; dst1[x] += xr[i] / N * WIN[i]; if (dst2) dst2[x] += xi[i] / N * WIN[i]; }
    };
    for (let t = 0; t < frames; t++) {
      const base = t * BINS;
      for (let k = 0; k < BINS; k++) {
        let n = 0;
        for (let d = -(MED_F >> 1); d <= MED_F >> 1; d++) { const u = k + d; if (u >= 0 && u < BINS) col[n++] = mag[base + u]; }
        perc[k] = median(col, n);
      }
      aR.fill(0); aI.fill(0); bR.fill(0); bI.fill(0);
      for (let k = 0; k < BINS; k++) {
        const o = base + k, h = harm[o] * harm[o], p = perc[k] * perc[k], tot = h + p;
        const mh = tot > 1e-20 ? h / tot : 0.5, mp = 1 - mh;
        const mb = mh * bassW[k];
        const mv = vocals ? mh * (1 - bassW[k]) * vocW[k] * Math.pow(centre[o], 8) : 0;
        const mo = Math.max(0, mh - mb - mv);
        const xr = re[o], xi = im[o];
        // Stem spectra are Hermitian (real output), so pack drums + i·bass and vocals + i·other.
        const m = (N - k) % N;
        aR[k] += mp * xr - mb * xi; aI[k] += mp * xi + mb * xr;
        bR[k] += mv * xr - mo * xi; bI[k] += mv * xi + mo * xr;
        if (k > 0 && k < N / 2) {
          aR[m] += mp * xr + mb * xi; aI[m] += -mp * xi + mb * xr;
          bR[m] += mv * xr + mo * xi; bI[m] += -mv * xi + mo * xr;
        }
      }
      put(out.drums, out.bass, aR, aI, t);
      put(out.vocals || new Float32Array(0), out.other, bR, bI, t);
      if (onProgress && t % 400 === 0) onProgress(0.6 + 0.4 * t / frames);
    }
    return out;
  }

  // ---- Worker side ------------------------------------------------------------------------------
  const inWorker = typeof importScripts === 'function' && typeof document === 'undefined';
  if (inWorker) {
    self.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type !== 'split') return;
      try {
        let last = 0;
        const out = split(m.left, m.right, (p) => { if (p - last > 0.02) { last = p; self.postMessage({ type: 'progress', p }); } }, m.noVocals);
        const list = Object.values(out).filter(Boolean).map((a) => a.buffer);
        self.postMessage({ type: 'done', stems: out }, list);
      } catch (e) { self.postMessage({ type: 'error', message: e.message || String(e) }); }
    };
    return;
  }

  // ---- Page side --------------------------------------------------------------------------------
  const FAMILY_OF = { drums: ['drums', 'drum-machine', 'percussion', 'scratching'], bass: ['bass', 'double-bass'], vocals: ['vocals', 'choir', 'rap'] };
  const NAME = { drums: 'Drums', bass: 'Bass', vocals: 'Vocals', other: 'Melody & chords' };
  const rms = (a) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, a.length / 4)); };

  function runInWorker(left, right, opts) {
    return new Promise((resolve, reject) => {
      let w;
      try { w = new Worker('js/quicksplit.js'); } catch (e) { reject(Object.assign(new Error('no worker'), { workerFailed: true })); return; }
      const stop = () => { w.terminate(); reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })); };
      if (opts.signal) opts.signal.addEventListener('abort', stop, { once: true });
      w.onerror = (e) => { e.preventDefault && e.preventDefault(); w.terminate(); reject(Object.assign(new Error('worker failed'), { workerFailed: true })); };
      w.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'progress') { if (opts.onProgress) opts.onProgress(m.p); return; }
        w.terminate();
        if (opts.signal) opts.signal.removeEventListener('abort', stop);
        if (m.type === 'done') resolve(m.stems); else reject(new Error(m.message));
      };
      const transfer = [left.buffer].concat(right ? [right.buffer] : []);
      w.postMessage({ type: 'split', left, right, noVocals: opts.noVocals }, transfer);
    });
  }

  /* buffer: the song's AudioBuffer. opts.instruments: what OpenAI heard ([{id, name, confidence}]), may be empty. */
  async function run(buffer, opts) {
    opts = opts || {};
    const A = root.Analysis, prog = (p, stage) => opts.onProgress && opts.onProgress(p, stage);
    prog(0, 'Preparing the song');
    const ch = (c) => { const d = buffer.getChannelData(c); return A && buffer.sampleRate !== SR ? A.resample(d, buffer.sampleRate, SR) : new Float32Array(d); };
    if (A == null && buffer.sampleRate !== SR) throw new Error('Quick split needs the analysis engine.');
    let left = ch(0), right = buffer.numberOfChannels > 1 ? ch(1) : null;
    // A "stereo" file whose channels are identical is really mono: no stereo cue for the vocals.
    if (right) { let d = 0; for (let i = 0; i < left.length; i += 97) d += Math.abs(left[i] - right[i]); if (d / (left.length / 97) < 1e-4) right = null; }
    const stereo = !!right;
    const heard = (opts.instruments || []).filter((f) => f.confidence >= 0.4);
    const noVocals = heard.length > 0 && !heard.some((f) => FAMILY_OF.vocals.includes(f.id));
    let out;
    const onProgress = (p) => prog(0.05 + 0.9 * p, 'Splitting the instruments on this computer');
    try { out = await runInWorker(left, right, { signal: opts.signal, onProgress, noVocals }); }
    catch (e) {
      if (!e.workerFailed) throw e;
      left = ch(0); right = stereo ? ch(1) : null;           // the transfer may have emptied them
      await new Promise((r) => setTimeout(r, 0));
      out = split(left, right, onProgress, noVocals);
    }
    prog(0.97, 'Building the tracks');
    const inFam = (fam) => heard.filter((f) => FAMILY_OF[fam].includes(f.id));
    const pitched = heard.filter((f) => !Object.values(FAMILY_OF).some((l) => l.includes(f.id)));
    pitched.sort((x, y) => (y.id === opts.lead) - (x.id === opts.lead));   // the lead first: Riff Mode takes its sound from the first
    const total = rms(out.drums) + rms(out.bass) + (out.vocals ? rms(out.vocals) : 0) + rms(out.other) || 1;
    const stems = ['drums', 'bass', 'vocals', 'other'].filter((id) => out[id]).map((id) => {
      const data = out[id], level = rms(data), list = id === 'other' ? pitched : inFam(id);
      const share = level / total;
      // Present when OpenAI heard it, or when the track carries real energy (OpenAI can miss a quiet bass).
      const present = list.length > 0 || share > 0.1;
      const ab = new AudioBuffer({ length: data.length, sampleRate: SR, numberOfChannels: 1 });
      ab.copyToChannel(data, 0);
      return { id, label: NAME[id] + (list.length ? ': ' + list.map((f) => f.name.toLowerCase()).join(', ') : ''), family: id === 'other' ? 'pitched' : id,
        instruments: list.map((f) => f.id), present, levelDb: 20 * Math.log10(level + 1e-9), buffer: ab };
    });
    const notes = ['Quick split (approximate): made on this computer with signal processing, guided by the instruments OpenAI heard. Expect some bleed between tracks; instruments that share a range stay together in "Melody & chords".'];
    if (!stereo && !noVocals) notes.push('This song is mono, so the vocals can\'t be pulled out and stay in "Melody & chords".');
    prog(1, 'Done');
    return { info: { quick: true, sampleRate: SR, recognition: heard.length > 0, instruments: heard.map((f) => Object.assign({}, f, { separated: false })), notes }, stems };
  }

  root.QuickSplit = { run, split, SR };
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
