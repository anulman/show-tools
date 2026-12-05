import test from 'node:test';
import assert from 'node:assert/strict';
import { keyboardFocusBlocksShortcut } from '../keyboard-focus.js';
import { effectSummary } from '../voice-effects.js';
import { applyBackupVocalWetMix, backupVocalProfiles, initialVoiceEffects } from '../../../lib/performance/vocal-effects.js';
import song from '../../../songs/dance-yrself-clean.js';
import someoneGreat from '../../../songs/someone-great.js';
import { DEFAULT_LIVE_PROFILE, ROTATION_LIVE_PROFILE, VOICE_PROFILE_COUNT } from '../../../lib/performance/model.js';

test('Space leaves focused disclosures, actions and links to their native keyboard behavior', () => {
  assert.equal(keyboardFocusBlocksShortcut('Space', false, true), true);
  assert.equal(keyboardFocusBlocksShortcut('Space', false, false), false);
  assert.equal(keyboardFocusBlocksShortcut('KeyQ', false, true), false);
  assert.equal(keyboardFocusBlocksShortcut('KeyQ', true, false), true);
  assert.equal(keyboardFocusBlocksShortcut('Space', true, true), true);
});

test('capture voices start dry while live vocals retain their approved independent stacks', () => {
  const configurations = initialVoiceEffects(song.compiled);
  assert.equal(configurations.length, VOICE_PROFILE_COUNT);
  assert.equal(new Set(configurations.map(configuration => configuration.profile)).size, VOICE_PROFILE_COUNT);
  const backup = configurations.find(configuration => configuration.profile === ROTATION_LIVE_PROFILE);
  assert.deepEqual(backup?.effects.map(effect => [effect.kind, effect.wet]), [['slapback', 1], ['chorus', 1]]);
  for (const configuration of configurations.filter(item => item.profile < DEFAULT_LIVE_PROFILE)) assert.deepEqual(configuration.effects, []);
  assert.notEqual(configurations[0].effects, configurations[1].effects, 'dry arrays are independent');
  const main = configurations.find(configuration => configuration.profile === DEFAULT_LIVE_PROFILE);
  assert.deepEqual(main?.effects, [{ kind: 'slapback', delayMs: 100, feedback: 0, wet: .25 }]);
  assert.notEqual(main?.effects[0], backup?.effects[0], 'live profiles do not share mutable stage objects');
});

test('Someone Great applies hall reverb to both Sweep Synth takes only', () => {
  const compiled = someoneGreat.compiled;
  assert(compiled);
  const sweep = compiled.takes.filter(take => take.voiceId === 'sweep-synth');
  assert.deepEqual(sweep.map(take => take.sourceName), ['low', 'high']);
  assert.equal(sweep[0].profile, sweep[1].profile);
  const effected = initialVoiceEffects(compiled).filter(configuration => configuration.effects.length);
  assert.deepEqual(effected, [{ profile: sweep[0].profile, effects: [{ kind: 'hall-reverb', wet: .51 }] }]);
  assert.equal(effectSummary(effected[0].effects), 'Hall Reverb · 51%');
});

test('saved backup vocal settings keep their other parameters with a fully wet mix', () => {
  const saved = [
    { profile: 0, effects: [{ kind: 'chorus', rateHz: 1.2, depthMs: 3, baseDelayMs: 18, wet: .4 }] },
    { profile: 1, effects: [{ kind: 'slapback', delayMs: 130, feedback: .2, wet: .5 }] },
  ] satisfies Parameters<typeof applyBackupVocalWetMix>[0];
  const profiles = backupVocalProfiles({ parts: (song.compiled?.parts ?? [])
    .filter(part => part.profile < 2)
    .map(part => ({ ...part, name: part.profile === 0 ? 'Backup Vox 1' : 'Vocals' })) });
  const [backup, lead] = applyBackupVocalWetMix(saved, profiles);
  assert.deepEqual(backup?.effects, [{ ...saved[0].effects[0], wet: 1 }]);
  assert.equal(lead, saved[1]);
  assert.equal(saved[0].effects[0].wet, .4);
});

test('effect summaries retain the supplied processing order and parameter units', () => {
  const slapback = { kind: 'slapback', delayMs: 112, feedback: .2, wet: .3 } satisfies Parameters<typeof effectSummary>[0][number];
  const chorus = { kind: 'chorus', rateHz: .8, depthMs: 5, baseDelayMs: 20, wet: .35 } satisfies Parameters<typeof effectSummary>[0][number];
  assert.equal(effectSummary([slapback, chorus]), 'Slapback · 112 ms · 30% → Chorus · 0.8 Hz · 35%');
  assert.equal(effectSummary([chorus, slapback]), 'Chorus · 0.8 Hz · 35% → Slapback · 112 ms · 30%');
  assert.equal(effectSummary([]), 'Dry');
});

test('legacy dry preparation includes no hidden default or backup effect stages', () => {
  const configurations = initialVoiceEffects();
  assert.equal(configurations.length, VOICE_PROFILE_COUNT);
  assert(configurations.every(configuration => configuration.effects.length === 0));
});

test('knob stepping preserves effect bounds and decimal precision', async () => {
  const { steppedKnobValue } = await import('../effect-knob.js');
  assert.equal(steppedKnobValue(1000, 40, 250, 1), 250);
  assert.equal(steppedKnobValue(-10, 0, .7, .01), 0);
  assert.equal(steppedKnobValue(.804, .05, 5, .05), .8);
  assert.equal(steppedKnobValue(4.76, 0, 9, .1), 4.8);
  assert.equal(steppedKnobValue(.29 + .01, 0, 1, .01), .3);
  assert.equal(steppedKnobValue(40, 10, 40, .1), 40);
});
