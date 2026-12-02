// Run: node tests/quicksplit.test.js
// Renders a demo song in full and with one instrument group at a time, runs the quick split, and checks
// that each track follows its own instruments better than the full mix does (a correlation test: the
// quick split is approximate, so the bar is "clearly better than doing nothing", not studio quality).
const Theory = require('../js/theory.js');
globalThis.Theory = Theory;
const Analysis = require('../js/analysis.js');
require('../js/quicksplit.js');
const QS = globalThis.QuickSplit;
const assert = require('assert');

const song = Object.assign({}, Analysis.DEMO_SONGS[1]);
const ALL = ['drums', 'bass', 'guitar', 'keys', 'lead', 'pad'];
const only = (keep) => Analysis.renderDemoSong(Object.assign({}, song, { style: Object.assign({}, song.style, { mute: ALL.filter((x) => !keep.includes(x)) }) }), QS.SR);
const full = Analysis.renderDemoSong(song, QS.SR);
const corr = (a, b) => { let ab = 0, aa = 0, bb = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; } return ab / Math.sqrt(aa * bb + 1e-12); };
const mono = (r) => { const m = new Float32Array(r.left.length); for (let i = 0; i < m.length; i++) m[i] = (r.left[i] + r.right[i]) / 2; return m; };

const t0 = Date.now();
const out = QS.split(full.left, full.right, null, true);   // the demo has no singer, as OpenAI would report
const secs = (Date.now() - t0) / 1000, dur = full.left.length / QS.SR;
console.log(`split ${dur.toFixed(0)} s of audio in ${secs.toFixed(1)} s`);
const mix = mono(full);
let fails = 0;
for (const [stem, keep] of [['drums', ['drums']], ['bass', ['bass']], ['other', ['guitar', 'keys', 'lead', 'pad']]]) {
  const truth = mono(only(keep));
  const cStem = corr(out[stem], truth), cMix = corr(mix, truth);
  console.log(`${stem.padEnd(6)} track vs its instruments: ${cStem.toFixed(2)} (the full mix: ${cMix.toFixed(2)})`);
  if (!(cStem > cMix + 0.1)) { fails++; console.log('  FAIL: not clearly better than the mix'); }
}
// The four tracks add back up to (nearly) the original.
const sum = new Float32Array(mix.length);
for (const k of ['drums', 'bass', 'vocals', 'other']) if (out[k]) for (let i = 0; i < sum.length; i++) sum[i] += out[k][i];
const rec = corr(sum, mix);
console.log('tracks summed vs the mix: ' + rec.toFixed(3));
assert(rec > 0.98, 'the tracks should add back up to the song');
assert(secs < dur, 'should run faster than real time');
assert.strictEqual(fails, 0);
const withVocals = QS.split(full.left.subarray(0, QS.SR * 5), full.right.subarray(0, QS.SR * 5));
assert(withVocals.vocals && withVocals.vocals.length === QS.SR * 5, 'stereo songs get a vocals track');
assert.strictEqual(QS.split(full.left.subarray(0, QS.SR * 5), null).vocals, null, 'mono songs get no vocals track');
console.log('quick split: ok');
