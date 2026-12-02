// Run: node tests/coach-suggest.test.js
// Checks that the AI Coach suggestion chips follow the chat (js/coach-suggest.js).
globalThis.Theory = require('../js/theory.js');
const CS = require('../js/coach-suggest.js');
const assert = require('assert');
const key = { rootPc: 0, scaleId: 'major' };
const q = (content) => ({ role: 'user', content });
const a = (content) => ({ role: 'assistant', kind: 'ai', content });

let s = CS.suggest({ msgs: [], mode: 'scale', key });
assert.strictEqual(s.length, 3);
assert.ok(s.some((x) => /C major/.test(x)), 'empty chat uses the current key: ' + s);

const chat = [q('What chords fit C major?'), a('C Dm Em F G Am B°')];
s = CS.suggest({ msgs: chat, mode: 'scale', key });
assert.ok(!s.includes('What chords fit C major?'), 'never repeats a question already asked');
assert.ok(/chord progression/i.test(s[0]), 'first chip follows up the last topic: ' + s);

s = CS.suggest({ msgs: [q('tell me about dorian'), a('Dorian is... (Answer cut short at the length limit. Ask "continue" for the rest.)')], mode: 'scale', key });
assert.strictEqual(s[0], 'continue', 'a cut-off answer offers continue');
assert.ok(s.some((x) => /Dorian/.test(x)), 'mode follow-up: ' + s);

// Offline: AI-only follow-ups are left out, and canAnswer filters the rest.
s = CS.suggest({ msgs: chat, mode: 'scale', key, offline: true, canAnswer: (x) => !/7th/.test(x) });
assert.ok(!s.some((x) => /7th|home/.test(x)), 'offline drops AI-only chips: ' + s);
assert.strictEqual(s.length, 3);

s = CS.suggest({ msgs: [], mode: 'jam', key: { rootPc: 9, scaleId: 'minor' }, chord: { name: 'Am' }, song: true });
assert.ok(s.some((x) => /Am/.test(x)), 'jam chips name the chord playing now: ' + s);
console.log('coach-suggest: all checks passed');
