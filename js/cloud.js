/* Cloud AI (OpenAI): for computers too slow for the local Qwen coach or the AI helper.
 * Settings › Cloud AI takes the user's own OpenAI API key. It is kept only in this browser's
 * localStorage (mt.openaiKey), apart from the other settings, and goes only to api.openai.com.
 *
 * What it does:
 *   - Coach answers from an OpenAI text model (CoachKit.Coach uses chat() below when coach.cloud is set).
 *   - Jam Mode: an OpenAI audio model listens to up to 45 s of the song and names the instruments,
 *     which one carries the lead, and the style (recognise()).
 * What it does not do: OpenAI has no model that separates a song into instrument tracks or
 * transcribes exact notes and chords, so those stay with the built-in engine (or the AI helper). */
(function (root) {
  'use strict';
  const API = 'https://api.openai.com/v1';
  const KEY_STORE = 'mt.openaiKey';

  // Picked December 2026. The lists only fill the dropdowns; "Test key" adds whatever else the key can use.
  const COACH_MODELS = [
    { id: 'gpt-6-luna', label: 'GPT-6 Luna (default, cheapest)' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna (cheap)' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra (better, ~10× cost)' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (best, ~20× cost)' },
  ];
  const AUDIO_MODELS = [
    { id: 'gpt-audio-1.5', label: 'GPT Audio 1.5 (default)' },
    { id: 'gpt-audio-mini', label: 'GPT Audio mini (cheaper, retiring)' },
  ];
  const DEFAULT_COACH = COACH_MODELS[0].id, DEFAULT_AUDIO = AUDIO_MODELS[0].id;

  // The instrument names the app knows (icons, keyboard sounds and the AI helper use the same ids).
  const INSTRUMENTS = ['drums', 'drum-machine', 'percussion', 'bass', 'double-bass', 'vocals', 'choir', 'rap', 'electric-guitar', 'acoustic-guitar',
    'slide-guitar', 'banjo', 'mandolin', 'ukulele', 'sitar', 'piano', 'electric-piano', 'harpsichord', 'organ', 'synth', 'strings', 'brass',
    'saxophone', 'flute', 'clarinet', 'woodwinds', 'harp', 'mallets', 'bells', 'accordion', 'harmonica', 'bagpipes', 'theremin', 'scratching'];
  const NAMES = { 'drum-machine': 'Drum machine', 'double-bass': 'Double bass', 'electric-guitar': 'Electric guitar', 'acoustic-guitar': 'Acoustic guitar',
    'slide-guitar': 'Slide guitar', 'electric-piano': 'Electric piano', saxophone: 'Saxophone', mallets: 'Mallets (marimba, vibes)', rap: 'Rap vocals' };
  const nameOf = (id) => NAMES[id] || id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, ' ');

  function getKey() { try { return (localStorage.getItem(KEY_STORE) || '').trim(); } catch (e) { return ''; } }
  function setKey(k) { try { if (k) localStorage.setItem(KEY_STORE, k.trim()); else localStorage.removeItem(KEY_STORE); } catch (e) { /* storage unavailable */ } }
  const maskKey = (k) => (k ? k.slice(0, 3) + '…' + k.slice(-4) : '');

  class CloudError extends Error { constructor(code, message) { super(message); this.code = code; } }

  // Turns an OpenAI error response into a message people can act on.
  async function httpError(res) {
    let j = null, txt = '';
    try { txt = await res.text(); j = JSON.parse(txt); } catch (e) { /* not JSON */ }
    const e = (j && j.error) || {}, msg = e.message || txt.slice(0, 200);
    if (res.status === 401) return new CloudError('bad_key', 'OpenAI did not accept the API key. Check it in Settings › Cloud AI.');
    if (res.status === 429 && /quota|billing|credit/i.test(msg + ' ' + (e.code || ''))) return new CloudError('quota', 'The OpenAI account has no credit left. Add credit at platform.openai.com › Billing.');
    if (res.status === 429) return new CloudError('rate_limit', 'OpenAI is rate-limiting this key. Wait a moment and try again.');
    if (res.status === 404 || /model/i.test(e.param || '') || e.code === 'model_not_found') return new CloudError('no_model', 'This key can\'t use that model: ' + msg);
    if (/context|too many tokens|maximum/i.test(msg)) return new CloudError('too_long', 'The conversation got too long for the model.');
    return Object.assign(new CloudError('http', 'OpenAI answered with error ' + res.status + (msg ? ': ' + msg : '.')), { param: e.param || '', raw: msg });
  }

  async function call(path, key, init) {
    if (!key) throw new CloudError('no_key', 'Add your OpenAI API key in Settings › Cloud AI first.');
    let res;
    try {
      res = await fetch(API + path, Object.assign({}, init, { headers: Object.assign({ Authorization: 'Bearer ' + key }, init && init.body ? { 'Content-Type': 'application/json' } : {}) }));
    } catch (e) {
      if (init && init.signal && init.signal.aborted) throw e;
      throw new CloudError('unreachable', 'Could not reach OpenAI. Check the internet connection.');
    }
    if (!res.ok) throw await httpError(res);
    return res;
  }

  // Checks the key and returns the model ids it can use.
  async function listModels(key, signal) {
    const res = await call('/models', key, { signal });
    const data = await res.json().catch(() => ({}));
    return (data.data || []).map((m) => m.id).sort();
  }

  /* Chat Completions request for the coach. Reasoning models (GPT-5 and later) get reasoning_effort
   * "none" so answers start at once; older models reject that, so it is dropped and retried. */
  const unsupported = (e) => e.code === 'http' && /reasoning|unsupported|unrecognized|not supported/i.test(e.param + ' ' + e.raw);
  async function chat(key, model, messages, opts) {
    opts = opts || {};
    const body = { model, messages, stream: !!opts.stream, max_completion_tokens: opts.maxTokens || 1200 };
    if (opts.effort !== false) body.reasoning_effort = 'none';
    try {
      return await call('/chat/completions', key, { method: 'POST', body: JSON.stringify(body), signal: opts.signal });
    } catch (e) {
      if (opts.effort !== false && unsupported(e)) return chat(key, model, messages, Object.assign({}, opts, { effort: false }));
      throw e;
    }
  }

  // ---- Audio ------------------------------------------------------------------------------
  // Up to three 15 s stretches (intro side, middle, later on) at 16 kHz mono: enough to hear the
  // band, about 1.4 MB to upload, and roughly 1–2 cents of audio tokens.
  function excerpt(samples, sampleRate, maxSec) {
    maxSec = maxSec || 45;
    const sr = 16000;
    const x = root.Analysis && sampleRate !== sr ? root.Analysis.resample(samples, sampleRate, sr) : samples;
    const rate = root.Analysis && sampleRate !== sr ? sr : sampleRate;
    const total = x.length / rate;
    if (total <= maxSec) return { data: x, sampleRate: rate, seconds: total };
    const len = Math.floor(15 * rate), gap = Math.floor(0.4 * rate);
    const starts = [0.2, 0.5, 0.75].map((f) => Math.max(0, Math.min(x.length - len, Math.floor(f * x.length - len / 2))));
    const out = new Float32Array(3 * len + 2 * gap);
    starts.forEach((s, i) => out.set(x.subarray(s, s + len), i * (len + gap)));
    return { data: out, sampleRate: rate, seconds: out.length / rate };
  }
  // 16-bit PCM WAV, base64.
  function wavBase64(data, sampleRate) {
    let peak = 0;
    for (let i = 0; i < data.length; i++) { const a = Math.abs(data[i]); if (a > peak) peak = a; }
    const g = peak > 0 ? Math.min(4, 0.9 / peak) : 1;   // normalise quiet songs
    const buf = new ArrayBuffer(44 + 2 * data.length), v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + 2 * data.length, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, 2 * data.length, true);
    for (let i = 0; i < data.length; i++) { const s = Math.max(-1, Math.min(1, data[i] * g)); v.setInt16(44 + 2 * i, Math.round(s * 32767), true); }
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  const LISTEN_PROMPT = [
    'You are listening to a song (up to three short excerpts joined by brief silences). Name the instruments you can clearly hear.',
    'Use only these instrument ids: ' + INSTRUMENTS.join(', ') + '.',
    'Answer with JSON only, no other text, in this shape:',
    '{"instruments":[{"id":"electric-guitar","confidence":0.9,"role":"lead"}],"lead":"electric-guitar","genre":"rock","key":"A minor","bpm":120,"description":"One short sentence about the sound."}',
    'key is your best guess of the key as a note name plus major or minor (or null if unclear); bpm is the tempo in beats per minute (or null).',
    'confidence is 0 to 1. role is one of lead, rhythm, bass, drums, vocals, pad. lead is the id of the instrument playing the main melody or riff',
    '(not the vocals unless nothing else carries a melody). List at most 8 instruments, most prominent first. Leave out anything you are unsure of.',
  ].join(' ');

  function parseJson(text) {
    const s = String(text || ''), a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
  }
  // "F# minor" / "Bb major" / "A min" -> { rootPc, scaleId }
  function parseKey(x) {
    const m = /^\s*([A-Ga-g])\s*(#|♯|b|♭|sharp|flat)?\s*(major|minor|maj|min|m)?\b/i.exec(String(x || ''));
    if (!m) return null;
    const pc = ({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 })[m[1].toUpperCase()] + (/^(#|♯|sharp)$/i.test(m[2] || '') ? 1 : /^(b|♭|flat)$/i.test(m[2] || '') ? -1 : 0);
    return { rootPc: (pc + 12) % 12, scaleId: /^(minor|min|m)$/i.test(m[3] || '') ? 'minor' : 'major' };
  }
  const normId = (x) => String(x || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/^guitar$/, 'electric-guitar').replace(/^sax$/, 'saxophone').replace(/^(voice|vocal|singer|lead-vocals)$/, 'vocals');
  function clean(j) {
    const seen = new Set(), list = [];
    for (const f of (j && Array.isArray(j.instruments) ? j.instruments : [])) {
      const id = normId(f.id || f.name);
      if (!INSTRUMENTS.includes(id) || seen.has(id)) continue;
      seen.add(id);
      list.push({ id, name: nameOf(id), confidence: Math.max(0, Math.min(1, +f.confidence || 0.5)), role: String(f.role || '').toLowerCase() });
    }
    let lead = normId(j && j.lead);
    if (!seen.has(lead)) { const l = list.find((f) => f.role === 'lead'); lead = l ? l.id : null; }
    return { instruments: list.slice(0, 8), lead, key: parseKey(j && j.key), bpm: j && +j.bpm >= 40 && +j.bpm <= 240 ? Math.round(+j.bpm) : null, genre: j && j.genre ? String(j.genre).slice(0, 40) : '', description: j && j.description ? String(j.description).slice(0, 200) : '' };
  }

  /* Names the instruments in a song. samples: mono Float32Array.
   * Resolves to { instruments: [{id, name, confidence, role}], lead, genre, description, model, seconds, listened }. */
  async function recognise(samples, sampleRate, opts) {
    opts = opts || {};
    const key = opts.key || getKey(), model = opts.model || DEFAULT_AUDIO, t0 = performance.now();
    const ex = excerpt(samples, sampleRate, 45);
    const content = [{ type: 'text', text: LISTEN_PROMPT }, { type: 'input_audio', input_audio: { data: wavBase64(ex.data, ex.sampleRate), format: 'wav' } }];
    const body = { model, modalities: ['text'], messages: [{ role: 'user', content }], max_completion_tokens: 600 };
    let res;
    try {
      res = await call('/chat/completions', key, { method: 'POST', body: JSON.stringify(body), signal: opts.signal });
    } catch (e) {
      // Some audio models only answer with text + audio; ask for both and read the transcript.
      if (!(e.code === 'http' && /modalit|audio/i.test(e.param + ' ' + e.raw))) throw e;
      Object.assign(body, { modalities: ['text', 'audio'], audio: { voice: 'alloy', format: 'wav' } });
      res = await call('/chat/completions', key, { method: 'POST', body: JSON.stringify(body), signal: opts.signal });
    }
    const data = await res.json().catch(() => ({}));
    const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
    const j = parseJson(msg.content || (msg.audio && msg.audio.transcript));
    if (!j) throw new CloudError('bad_answer', 'OpenAI\'s answer could not be read. Try again.');
    return Object.assign(clean(j), { model, seconds: (performance.now() - t0) / 1000, listened: Math.round(ex.seconds) });
  }

  root.CloudAI = { API, COACH_MODELS, AUDIO_MODELS, DEFAULT_COACH, DEFAULT_AUDIO, INSTRUMENTS, CloudError, getKey, setKey, maskKey, listModels, chat, recognise, parseKey, excerpt, wavBase64, parseJson, clean };
})(typeof window !== 'undefined' ? window : globalThis);
