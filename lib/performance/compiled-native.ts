import { CONTROL_IDS, INPUT_PACKET_MAGIC, inputBindingRows } from './model.js';
import { decodeCompiledSong, samplePitchPlayback } from './compiled-song.js';
import type { CompiledSong } from './compiled-song.js';
import { PF } from './wasm-abi.js';

export function encodeCompiledProgram(input: unknown): Float64Array {
  return encodeProgram(decodeCompiledSong(input));
}

function encodeProgram(song: CompiledSong): Float64Array {
  if (!song.executable || song.diagnostics.some(d => d.severity === 'error')) throw new Error('Resolve the song inspection errors before loading audio.');
  if (!song.cueWindow) throw new Error('The song has no approved cue window.');
  const voices = new Map(song.voices.map((voice, index) => [voice.id, index]));
  const takes = new Map(song.takes.map((take, index) => [take.id, index]));
  const selections = new Map(song.selections.map((selection, index) => [selection.id, index]));
  const indexOf = (map: ReadonlyMap<string, number>, id: string): number => {
    const index = map.get(id);
    if (index === undefined) throw new Error(`Unknown compiled resource ${id}.`);
    return index;
  };
  const optionalIndex = (map: ReadonlyMap<string, number>, id: string | null) => id === null ? -1 : indexOf(map, id);
  const groups = new Map([...new Set(song.cues.flatMap(cue => cue.groupId === null ? [] : [cue.groupId]))].map((id, index) => [id, index]));
  const members = song.selections.flatMap((selection, index) => selection.takeIds.flatMap((id, member) => [index, indexOf(takes, id), selection.gains[member]]));
  let inactive = song.voices.length;
  const binding = CONTROL_IDS.map(button => {
    const voice = song.voices.find(voice => voice.buttonId === button);
    if (!voice) return inactive++;
    return indexOf(voices, voice.id);
  });
  const kinds: Record<CompiledSong['cues'][number]['kind'], number> = { arm: PF.ARM, commit: PF.COMMIT, 'commit-arm': PF.COMMIT_ARM, stop: PF.STOP, play: PF.PLAY };
  const profileRows = song.takes.flatMap((take, index) => take.profile === undefined || take.profile === indexOf(voices, take.voiceId) ? [] : [index, take.profile]);
  const profiles = profileRows.length ? [PF.COMPILED_PROFILES_MAGIC, profileRows.length / PF.COMPILED_PROFILES_FIELDS, ...profileRows] : [];
  const tailBar = song.chart.bars.at(-1);
  const tail = tailBar?.label === 'Tail' ? [PF.COMPILED_TAIL_MAGIC, song.tail ? 1 : 0, tailBar.bar] : [];
  const muteToggleMask = song.voices.reduce((mask, voice) => voice.muteToggle ? mask | (1 << CONTROL_IDS.indexOf(voice.buttonId)) : mask, 0);
  const legacy = !muteToggleMask && song.inputBindings === undefined && !song.releaseCapturePairs?.length && !song.playbackPairs?.length && !profileRows.length && !song.readyLayerAnchorIds?.length && song.notationVersion === 'dyc-v1' && !song.externalSamples?.length && !song.noteBanks?.length && !song.knobCues?.length && !song.preflight && !tail.length && song.cues.every(cue =>
    !cue.captureReplacement && !cue.guaranteedStop && cue.launchPolicy === 'autoplay' && cue.playbackMode === 'loop' && cue.groupId === null && cue.sourceName === null
    && (cue.execution.kind !== 'beat' || !cue.execution.barOffset));
  const cueFields = legacy ? PF.COMPILED_LEGACY_CUE_FIELDS : PF.COMPILED_CUE_FIELDS;
  const header = [PF.COMPILED_MAGIC, legacy ? PF.COMPILED_LEGACY_VERSION : PF.COMPILED_VERSION, song.meter.numerator, song.chart.bars.length,
    song.chart.bpm, song.chart.annotatedThroughBar, song.cueWindow.earlyMs, song.cueWindow.lateMs,
    song.takes.length, song.cues.length, members.length / PF.COMPILED_MEMBER_FIELDS, song.playback.length, ...binding];
  const takeRows = song.takes.flatMap(take => {
    if (!take.captureEnd || !take.loopEnd) throw new Error(`Take ${take.id} has no capture/loop boundary.`);
    return [indexOf(voices, take.voiceId), take.begin.bar, take.begin.beat, take.captureEnd.bar, take.captureEnd.beat, 1,
      take.loopEnd.bar, take.loopEnd.beat, indexOf(takes, take.phraseAnchorTakeId)];
  });
  const cueRows = song.cues.flatMap(cue => [CONTROL_IDS.indexOf(cue.buttonId), indexOf(voices, cue.voiceId), cue.bar,
    cue.cueBeat ?? -1, kinds[cue.kind], cue.guaranteedStop ? PF.COMPILED_GUARANTEED_STOP_TIMING : cue.execution.kind === 'now' ? 0 : cue.execution.kind === 'next-bar' ? 1 : 2,
    cue.execution.kind === 'beat' ? cue.execution.beat : 0, optionalIndex(takes, cue.takeId),
    optionalIndex(takes, cue.commitTakeId), optionalIndex(selections, cue.selectionId), cue.tempoBeatHint,
    ...(legacy ? [] : [cue.launchPolicy === 'store' ? 1 : 0, { loop: 0, 'one-shot': 1, held: 2, gated: 3, 'quantized-one-shot': PF.QUANTIZED_ONESHOT_MODE }[cue.playbackMode],
      cue.execution.kind === 'beat' ? cue.execution.barOffset ?? 0 : 0, optionalIndex(groups, cue.groupId), cue.captureReplacement ? 1 : 0])]);
  const playback = song.playback.flatMap(cue => [cue.bar, indexOf(voices, cue.voiceId), indexOf(selections, cue.selectionId)]);
  const rotation = song.rotation ? [PF.COMPILED_ROTATION_MAGIC, song.rotation.windows.length, song.rotation.inactivityBeats,
    ...song.rotation.windows.flatMap(window => [window.begin.bar, window.begin.beat, window.end.bar, window.end.beat])] : [];
  const windowRows = song.selections.flatMap((selection, index) => {
    if (selection.window.kind === 'full' || selection.window.kind === 'sustain' || selection.window.kind === 'intro-loop') return [];
    if (selection.window.kind === 'slice') return [index, selection.window.beginCount, selection.window.endCount, selection.window.loopCounts];
    const take = song.takes.find(take => take.id === selection.takeIds[0]);
    if (!take?.loopEnd) throw new Error('Missing prefix capture period.');
    const counts = (take.loopEnd.bar - take.begin.bar) * song.meter.numerator + take.loopEnd.beat - take.begin.beat;
    return [index, 0, selection.window.endCount, counts];
  });
  const windows = windowRows.length ? [PF.COMPILED_WINDOW_MAGIC, windowRows.length / PF.COMPILED_WINDOW_FIELDS, ...windowRows] : [];
  const introLoops = [false, true].flatMap(overlap => {
    const rows = song.selections.flatMap((selection, index) => selection.window.kind === 'intro-loop'
      && Boolean(selection.window.overlapFinalEighth) === overlap
      ? [index, selection.window.repeatBeginCount, selection.window.endCount] : []);
    return rows.length ? [overlap ? PF.COMPILED_OVERLAP_LOOP_MAGIC : PF.COMPILED_INTRO_LOOP_MAGIC,
      rows.length / PF.COMPILED_INTRO_LOOP_FIELDS, ...rows] : [];
  });
  const externalRows = (song.externalSamples ?? []).flatMap(sample =>
    [sample, ...sample.additionalWindows ?? []].flatMap(({ begin, end }) => [sample.slot, begin.bar, begin.beat, end.bar, end.beat]));
  const external = externalRows.length ? [PF.COMPILED_EXTERNAL_MAGIC, externalRows.length / PF.COMPILED_EXTERNAL_FIELDS, ...externalRows] : [];
  const notes = song.noteBanks?.length ? [PF.COMPILED_NOTES_MAGIC, song.noteBanks.reduce((count, bank) => count + bank.notes.length, 0),
    ...song.noteBanks.flatMap(bank => bank.notes.flatMap(note => [CONTROL_IDS.indexOf(bank.buttonId), note.slot, note.at.bar, note.at.beat, bank.toleranceMs]))] : [];
  const notePressRows = (song.noteBanks ?? []).flatMap(({ buttonId, onPress }) => onPress ? [
    CONTROL_IDS.indexOf(buttonId), onPress.slot, onPress.after ? CONTROL_IDS.indexOf(onPress.after.buttonId) : -1, onPress.after?.slot ?? -1,
  ] : []);
  const notePress = notePressRows.length ? [PF.COMPILED_NOTE_PRESS_MAGIC, notePressRows.length / PF.COMPILED_NOTE_PRESS_FIELDS, ...notePressRows] : [];
  const requiredBank = song.noteBanks?.find(bank => bank.capture?.requiredBeforeStart)?.capture;
  const tuningGain = requiredBank?.playbackGain;
  const tuning = requiredBank?.target ? [tuningGain === undefined ? PF.COMPILED_TUNING_MAGIC : PF.COMPILED_TUNING_GAIN_MAGIC,
    requiredBank.slots.length, requiredBank.profile, requiredBank.target.root,
    { major: 0, 'natural-minor': 1, chromatic: 2 }[requiredBank.target.scale], ...requiredBank.slots,
    ...(tuningGain === undefined ? [] : [tuningGain])] : [];
  const sustains = song.selections.flatMap((selection, index) => selection.window.kind === 'sustain' ? [index] : []);
  const autoSustains = sustains.length ? [PF.COMPILED_SUSTAIN_MAGIC, sustains.length, ...sustains] : [];
  const expressed = song.selections.flatMap((selection, index) =>
    selection.window.kind === 'sustain' && selection.window.knobExpression === 'wah-bend' ? [index] : []);
  const knobExpression = expressed.length ? [PF.COMPILED_WAH_BEND_MAGIC, expressed.length, ...expressed] : [];
  const optInTakes = new Set(song.selections.flatMap(selection =>
    selection.window.kind === 'sustain' && selection.window.rockGuitar ? selection.takeIds : []));
  const guitarSources = new Set(['guitar']);
  for (const source of [...song.parts, ...song.sourceProfiles ?? []]) {
    if (source.name.trim().toLowerCase() === 'guitar') guitarSources.add(source.id);
  }
  const guitarEffects = new Map(song.voices.map(voice => [voice.id, voice.guitarEffect]));
  const rockTakes = song.takes.flatMap((take, index) => {
    const sourceVoice = take.sourceVoiceId ?? take.voiceId;
    const guitar = guitarSources.has(sourceVoice);
    const effect = guitarEffects.get(sourceVoice) ?? (guitar ? guitarEffects.get(take.voiceId) : undefined);
    return effect === 'rock' || (effect !== 'off' && (guitar || optInTakes.has(take.id))) ? [index] : [];
  });
  const rockGuitar = rockTakes.length ? [PF.COMPILED_GUITAR_TAKES_MAGIC, rockTakes.length, ...rockTakes] : [];
  const inputRows = inputBindingRows(song.inputBindings ?? []);
  const inputs = song.inputBindings === undefined ? [] : [INPUT_PACKET_MAGIC, inputRows.length, ...inputRows.flat()];
  const edges = song.releaseCapturePairs?.length || song.playbackPairs?.length ? [PF.COMPILED_EDGE_MAGIC,
    song.releaseCapturePairs?.length ?? 0, song.playbackPairs?.length ?? 0,
    ...(song.releaseCapturePairs ?? []).flatMap(pair => [indexOf(takes, pair.firstTakeId), pair.secondTakeId === undefined ? -1 : indexOf(takes, pair.secondTakeId)]),
    ...(song.playbackPairs ?? []).flatMap(pair => [CONTROL_IDS.indexOf(pair.buttonId), pair.first.bar, pair.first.beat, indexOf(selections, pair.firstSelectionId), indexOf(selections, pair.secondSelectionId)]),
  ] : [];
  const pitches = song.samplePitches?.length ? [PF.COMPILED_SAMPLE_PITCH_MAGIC, song.samplePitches.length,
    ...song.samplePitches.flatMap(pitch => {
      const target = samplePitchPlayback(song, pitch);
      if (!target) throw new Error('Pitched sample must address one playback.');
      return [target.kind === 'cue' ? -1 : target.step, target.index, pitch.midi];
    }),
  ] : [];
  const knob = song.knobCues?.length ? [PF.COMPILED_KNOB_MAGIC, song.knobCues.length,
    ...song.knobCues.flatMap(cue => [
      cue.at.bar, cue.at.beat, cue.direction === 'cw' ? 1 : -1,
      cue.voiceIds.reduce((mask, id) => mask | (1 << indexOf(voices, id)), 0),
      cue.action === 'resume' ? 1 : 0, { now: 0, 'next-bar': 1, 'guaranteed-next-bar': 2 }[cue.execution],
    ])] : [];
  const preflight = song.preflight ? [PF.COMPILED_PREFLIGHT_MAGIC, song.preflight.cues.length, song.preflight.referenceMidi ?? -1,
    ...song.preflight.cues.map(cue => indexOf(takes, cue.takeId))] : [];
  const followModes = Boolean(song.loopFollowTracks?.length || song.rhythmFollowTracks?.length);
  const follow = [
    { tracks: song.followTracks ?? [], mode: PF.FOLLOW_SLICE },
    { tracks: song.loopFollowTracks ?? [], mode: PF.FOLLOW_LOOP },
    { tracks: song.rhythmFollowTracks ?? [], mode: PF.FOLLOW_HIT },
  ].flatMap(({ tracks, mode }) => tracks.flatMap(track => track.events.map(event => ({
    ...event, voice: indexOf(voices, track.voiceId), mode: event.lowPass ? PF.FOLLOW_LOW_PASS_LOOP : mode,
  })))).sort((a, b) => a.at.bar - b.at.bar || a.at.beat - b.at.beat || a.voice - b.voice);
  const followRows = follow.length ? [followModes ? PF.COMPILED_FOLLOW_MODES_MAGIC : PF.COMPILED_FOLLOW_MAGIC, follow.length,
    ...follow.flatMap(event => [event.at.bar, event.at.beat, event.voice, optionalIndex(selections, event.selectionId),
      ...(followModes ? [event.mode] : [])])] : [];
  const readyLayers = song.readyLayerAnchorIds?.length ? [PF.COMPILED_READY_LAYERS_MAGIC, song.readyLayerAnchorIds.length,
    ...song.readyLayerAnchorIds.map(id => indexOf(takes, id))] : [];
  const muteToggles = muteToggleMask ? [PF.COMPILED_MUTE_TOGGLE_MAGIC, muteToggleMask] : [];
  const fields = [...header, ...takeRows, ...cueRows, ...members, ...playback, ...rotation, ...windows, ...introLoops, ...external, ...notes, ...notePress, ...profiles, ...autoSustains, ...knobExpression, ...rockGuitar, ...edges, ...pitches, ...knob, ...tail, ...preflight, ...tuning, ...followRows, ...readyLayers, ...muteToggles, ...inputs];
  if (header.length !== PF.COMPILED_HEADER_FIELDS || takeRows.length !== song.takes.length * PF.COMPILED_TAKE_FIELDS
    || cueRows.length !== song.cues.length * cueFields || fields.some(value => !Number.isFinite(value))) throw new Error('Invalid compiled native program layout.');
  if (song.meter.denominator !== (song.meter.numerator === 6 ? 8 : 4)) throw new Error('This native build supports 4/4 and 6/8 compiled programs.');
  return Float64Array.from(fields);
}

function programBytes(program: Float64Array): Uint8Array {
  const bytes = new Uint8Array(program.length * 8);
  const view = new DataView(bytes.buffer);
  program.forEach((value, index) => view.setFloat64(index * 8, value, true));
  return bytes;
}

export function decodeCompiledProgram(input: unknown):
  | { kind: 'blocked'; song: CompiledSong }
  | { kind: 'encoded'; song: CompiledSong; bytes: Uint8Array } {
  const song = decodeCompiledSong(input);
  if (!song.executable) return { kind: 'blocked', song };
  return { kind: 'encoded', song, bytes: programBytes(encodeProgram(song)) };
}

export function compiledProgramBytes(input: unknown): Uint8Array {
  return programBytes(encodeCompiledProgram(input));
}
