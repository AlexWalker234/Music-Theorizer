/* AI Coach suggestion chips that follow the conversation.
 * Pure function, no DOM and no AI: it reads the chat so far plus what the app is showing (mode, key,
 * chord, song) and picks short follow-up questions. The same chips work with Qwen and the offline helper;
 * in offline mode a check (canAnswer) drops questions the offline helper has no real answer for.
 * Works in the browser (window.CoachSuggest) and Node (module.exports). */
(function (root) {
  'use strict';
  const T = root.Theory || (typeof require === 'function' ? require('./theory.js') : null);

  // A short key name for chip text: "C major", "A minor", "D Dorian".
  function keyShort(key) {
    if (!key || !T || !T.SCALES[key.scaleId]) return null;
    const n = T.SCALES[key.scaleId].name.replace(/ \(.*\)$/, '').replace(/^Natural Minor$/, 'minor').replace(/^Major$/, 'major');
    return T.pcName(key.rootPc, key.rootPc) + ' ' + n;
  }

  // Topics, most specific first. `re` finds the topic in a question or answer; `next` lists follow-ups.
  // A follow-up is a string, or { q, ai: true } for one only the AI answers well (hidden in offline mode).
  // c = { K: key name, CH: chord now, song, songChords, mode }.
  const TOPICS = [
    { id: 'cut', re: /answer cut short/i, next: () => ['continue'] },
    { id: 'pentatonic', re: /pentatonic/i, next: (c) => [
      c.K ? `Which pentatonic fits ${c.K}?` : 'Which pentatonic should I start with?',
      { q: 'How is the blues scale different from pentatonic?', ai: true },
      { q: 'Play a pentatonic lick', ai: true },
      OPENER.playOver(c)] },
    { id: 'blues', re: /\bblues\b|blue note/i, next: () => [
      { q: 'What is a 12-bar blues?', ai: true }, { q: 'Play a blues lick', ai: true }, 'What is a pentatonic scale?'] },
    { id: 'modes', re: /\b(modes?|dorian|phrygian|lydian|mixolydian|locrian|ionian|aeolian)\b/i, next: (c) => [
      { q: 'How is Dorian different from minor?', ai: true },
      { q: 'When would I use Mixolydian?', ai: true },
      { q: c.K ? `Which modes come from ${c.K}?` : 'Which modes come from the major scale?', ai: true }] },
    { id: 'relative', re: /relative (minor|major)|circle of fifths|key signature|sharps|flats/i, next: (c) => [
      { q: c.K ? `How many sharps or flats does ${c.K} have?` : 'How do key signatures work?', ai: true },
      { q: c.K ? `Which keys are closest to ${c.K}?` : 'What is the circle of fifths?', ai: true },
      'Major vs. minor?'] },
    { id: 'majorMinor', re: /major.*minor|minor.*major|sound(s)? (sad|happy|bright|dark)/i, next: (c) => [
      { q: c.K ? `What is the relative minor or major of ${c.K}?` : 'What is a relative minor?', ai: true },
      { q: 'Play a minor scale', ai: true },
      { q: 'Why does minor sound sad?', ai: true }] },
    { id: 'playOver', re: /(what|which).*(play|solo|improv)|play over|what should i play|land(ing)? (on|spots?)|chord tones?/i, next: (c) => [
      c.CH ? `Play me a riff over ${c.CH}` : 'Play me a riff in this key',
      { q: c.CH ? `Which notes clash with ${c.CH}?` : 'Which notes should I avoid?', ai: true },
      { q: 'How do I make a phrase sound finished?', ai: true }] },
    { id: 'progression', re: /progression|I[–-]V[–-]vi[–-]IV|ii[–-]V[–-]I|cadence/i, next: (c) => [
      c.K ? `Play a chord progression in ${c.K}` : 'Play a chord progression',
      { q: 'What is a ii–V–I?', ai: true },
      { q: 'Why does the V chord pull back home?', ai: true }] },
    { id: 'chords', re: /\bchords?\b|triad|harmony|\b7th\b|seventh/i, next: (c) => [
      c.K ? `Play a chord progression in ${c.K}` : 'Play a chord progression',
      { q: 'How do I build a 7th chord?', ai: true },
      { q: c.K ? `Which chord feels most like home in ${c.K}?` : 'What makes a chord feel like home?', ai: true }] },
    { id: 'keyDetect', re: /(why|how).*(key|detect)|confiden|sure|wrong key|analysis/i, next: (c) => [
      { q: 'How can I check the key by ear?', ai: true },
      { q: c.K ? `What is the relative minor or major of ${c.K}?` : 'What is a relative minor?', ai: true },
      c.song ? 'What chords are in this song?' : 'Major vs. minor?'] },
    { id: 'song', re: /\b(song|stems?|bass|drums?|vocals?|guitar part|instruments?)\b/i, next: (c) => [
      c.CH ? `What should I play over ${c.CH}?` : 'What should I play over this chord?',
      { q: 'Which part of the song should I learn first?', ai: true },
      { q: 'Play the bass line idea', ai: true }] },
    { id: 'rhythm', re: /tempo|bpm|rhythm|metronome|time signature|beat|groove|syncopat/i, next: () => [
      { q: 'What is a time signature?', ai: true },
      { q: 'How do I practise with the metronome?', ai: true },
      { q: 'What is syncopation?', ai: true }] },
    { id: 'intervals', re: /interval|half step|whole step|semitone|\b(3rd|5th|third|fifth|octave)\b/i, next: () => [
      { q: 'How do I hear intervals by ear?', ai: true },
      { q: 'What is a perfect fifth?', ai: true },
      'What is a pentatonic scale?'] },
    { id: 'exercise', re: /exercise|practi[cs]e|drill|quiz|hint/i, next: (c) => [
      c.mode === 'learn' ? { q: 'Give me a hint', ai: true } : { q: 'Give me another exercise', ai: true },
      c.K ? `Play the ${c.K} scale` : 'Play a scale',
      { q: 'How long should I practise each day?', ai: true }] },
    { id: 'example', re: /\[\[\s*play|\bplay (me|a|the|it)\b|show me|\briff\b|\blick\b|example/i, next: (c) => [
      { q: 'Play it slower', ai: true },
      c.CH ? `Play me a riff over ${c.CH}` : (c.K ? `Play another riff in ${c.K}` : 'Play another riff'),
      { q: 'How do I practise this?', ai: true }] },
    { id: 'scale', re: /\bscales?\b|\bkey\b|step pattern|formula/i, next: (c) => [
      c.K ? `What chords fit ${c.K}?` : 'What chords fit this key?',
      c.K ? `Play the ${c.K} scale` : 'Play a scale',
      { q: c.K ? `Which modes come from ${c.K}?` : 'What are modes?', ai: true }] },
  ];
  const BY_ID = Object.fromEntries(TOPICS.map((t) => [t.id, t]));

  // A learning path per mode: the first step not yet talked about becomes the "something new" chip.
  const PATH = {
    free: ['scale', 'majorMinor', 'pentatonic', 'chords', 'intervals', 'modes'],
    scale: ['scale', 'chords', 'progression', 'playOver', 'modes', 'relative'],
    jam: ['song', 'playOver', 'chords', 'keyDetect', 'rhythm', 'pentatonic'],
    learn: ['exercise', 'scale', 'intervals', 'chords'],
  };
  // The first question for each step of the path.
  const OPENER = {
    scale: (c) => (c.mode === 'free' && !c.K ? 'What scale am I playing?' : c.K ? `Explain the ${c.K} scale` : 'What is a scale?'),
    majorMinor: () => 'Major vs. minor?',
    pentatonic: () => 'What is a pentatonic scale?',
    chords: (c) => (c.K ? `What chords fit ${c.K}?` : 'What chords fit this key?'),
    progression: (c) => (c.K ? `Play a chord progression in ${c.K}` : 'Play a chord progression'),
    playOver: (c) => (c.CH ? `What should I play over ${c.CH}?` : c.K ? `What can I improvise in ${c.K}?` : 'What should I play over this chord?'),
    modes: () => ({ q: 'What are modes?', ai: true }),
    relative: () => ({ q: 'What is the circle of fifths?', ai: true }),
    intervals: () => ({ q: 'What is an interval?', ai: true }),
    song: () => 'What chords are in this song?',
    keyDetect: () => 'Why this key?',
    rhythm: () => ({ q: 'How do I keep steady time?', ai: true }),
    exercise: (c) => (c.mode === 'learn' ? { q: 'Give me a hint', ai: true } : (c.K ? `Play the ${c.K} scale` : 'Give me an exercise')),
  };

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9#]+/g, ' ').trim();
  const topicsIn = (text) => TOPICS.filter((t) => t.re.test(text || '')).map((t) => t.id);

  /**
   * @param {object} o
   *   msgs: chat messages [{role, content, kind}] (all of them; a 'reset' divider ends what the coach remembers)
   *   mode: 'free' | 'scale' | 'jam' | 'learn' | 'settings'
   *   key: {rootPc, scaleId} or null; chord: {name} or null; song: true when Jam has an analysed song
   *   offline: true when the offline helper answers; canAnswer(q): true when it has a real answer for q
   *   limit: how many chips (default 3)
   * @returns {string[]} questions for the chips
   */
  function suggest(o) {
    const msgs = (o.msgs || []).filter((m) => m && m.kind !== 'loading');
    const c = { K: keyShort(o.key), CH: o.chord && o.chord.name, song: !!o.song, mode: o.mode };
    const limit = o.limit || 3;
    // Everything the user asked in this chat (also before a context reset: no point offering it again).
    const asked = new Set(msgs.filter((m) => m.role === 'user').map((m) => norm(m.content)));
    let lastQ = null, lastA = null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.kind === 'reset') break;
      if (!lastA && m.role === 'assistant' && m.kind !== 'error') lastA = m;
      if (m.role === 'user') { lastQ = m; break; }
    }
    // What has come up since the last reset: those path steps count as covered.
    const recent = [];
    for (let i = msgs.length - 1; i >= 0 && msgs[i].kind !== 'reset'; i--) recent.unshift(msgs[i]);
    const covered = new Set(recent.filter((m) => m.role === 'user').flatMap((m) => topicsIn(m.content)));

    const picks = [], seen = new Set();
    const ok = (s) => {
      const q = typeof s === 'string' ? s : s && s.q;
      if (!q) return null;
      if (o.offline && typeof s === 'object' && s.ai) return null;
      const n = norm(q);
      if (seen.has(n) || asked.has(n)) return null;
      if (o.offline && o.canAnswer && n !== 'continue' && !o.canAnswer(q)) return null;
      return q;
    };
    const take = (list, max) => {
      let n = 0;
      for (const s of list) { if (picks.length >= limit || n >= max) break; const q = ok(s); if (q) { picks.push(q); seen.add(norm(q)); n++; } }
    };

    // 1. Follow-ups to the last exchange: the question's own topics first, else what the answer was about.
    if (lastQ) {
      let ids = topicsIn(lastQ.content);
      if (lastA && /answer cut short/i.test(lastA.content)) ids = ['cut'].concat(ids);
      if (!ids.length && lastA) ids = topicsIn(lastA.content).slice(0, 2);
      if (lastA && /\[\[\s*play/i.test(lastA.content) && !ids.includes('example')) ids.push('example');
      take(ids.flatMap((id) => BY_ID[id].next(c)), limit - 1);
    }
    // 2. One step along the learning path that the chat has not covered yet.
    const path = PATH[o.mode] || PATH.free;
    take(path.filter((id) => !covered.has(id)).map((id) => OPENER[id](c)), 1);
    // 3. Fill up: the rest of the path, then the general openers.
    take(path.map((id) => OPENER[id](c)), limit);
    take(['scale', 'majorMinor', 'pentatonic', 'chords', 'playOver'].map((id) => OPENER[id](c)), limit);
    take([c.K ? `Play the ${c.K} scale` : 'Play a scale', 'Play me a riff', 'Play a chord progression'], limit);
    return picks;
  }

  const CoachSuggest = { suggest, keyShort, TOPICS };
  if (typeof module !== 'undefined' && module.exports) module.exports = CoachSuggest;
  else root.CoachSuggest = CoachSuggest;
})(typeof window !== 'undefined' ? window : globalThis);
