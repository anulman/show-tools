import { readArrangementRhythm } from './arrangement-rhythm.js';
import { Schema } from 'effect';
import { CONTROL_IDS, type Chart, type ChartBar, type ChartSection } from './model.js';
import { PF } from './wasm-abi.js';
import { parseStandaloneReference, parsePreflightCue, parseSheetCues, type SheetCue } from './sheet-cues.js';
import { compileSheetFollow } from './sheet-follow.js';
import { columnName } from './columns.js';
import { ExternalSampleAssetSchema, decodeExternalSampleWav } from './external-assets.js';
import { SongSourceSchema } from './song-source.js';
import { InputBindingsSchema } from './input-bindings.js';

const list = <S extends Schema.Constraint>(schema: S) => Schema.mutable(Schema.Array(schema));
const Finite = Schema.Number.check(Schema.isFinite());
const validInactivityBeats = (value: number) => value > 0 && value <= 1 && Number.isInteger(value * 960);
const ButtonSchema = Schema.Literals(['L1', 'L2', 'R1', 'R2']);
const CueKindSchema = Schema.Literals(['arm', 'commit', 'commit-arm', 'stop', 'play']);
export const ExecutionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('now') }),
  Schema.Struct({ kind: Schema.Literal('next-bar') }),
  Schema.Struct({ kind: Schema.Literal('beat'), beat: Finite, barOffset: Schema.optionalKey(Schema.Literals([0, 1])) }),
]);
const PointSchema = Schema.Struct({ bar: Schema.Int, beat: Finite });
const SourceRefSchema = Schema.Struct({ sheetId: Schema.Int, a1: Schema.String, text: Schema.String, note: Schema.String });
const PartRoleSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('pad'), buttonId: ButtonSchema }),
  Schema.Struct({ kind: Schema.Literal('default-live') }),
  Schema.Struct({ kind: Schema.Literal('rotation-live') }),
]);
const PartSchema = Schema.Struct({ id: Schema.String, name: Schema.String, source: SourceRefSchema, role: PartRoleSchema, profile: Schema.Int });
const RotationWindowSchema = Schema.Struct({ begin: PointSchema, end: PointSchema, source: SourceRefSchema, endSource: SourceRefSchema, sources: list(SourceRefSchema) });
export const RotationSchema = Schema.Struct({ voiceId: Schema.String, inactivityBeats: Finite, windows: list(RotationWindowSchema) });
const ActionFields = {
  kind: CueKindSchema, cueBeat: Schema.NullOr(Finite), execution: ExecutionSchema,
  captureTail: Schema.Literals(['none', 'silence-to-bar-end']), tempoBeatHint: Schema.Literals([0, 1]),
};
const AuthoredCueSchema = Schema.Struct({
  bar: Schema.Int, buttonId: ButtonSchema, voiceId: Schema.String, source: SourceRefSchema,
  actions: list(Schema.Struct({ group: Schema.optionalKey(Schema.Int), operation: Schema.Literals(['cr', 'cx', 'ru', 'r', 'c', 'x', 'pp', 'po', 'p', 'g', 'h']), pressBeat: Schema.NullOr(Finite), sourceName: Schema.NullOr(Schema.String),
    padToBarEnd: Schema.optionalKey(Schema.Literal(true)),
    playbackPhrases: Schema.optionalKey(Schema.Struct({ first: Schema.Int, last: Schema.Int })),
    repeatBars: Schema.optionalKey(Schema.Struct({ first: Schema.Int, last: Schema.Int, overlapFinalEighth: Schema.optionalKey(Schema.Literal(true)) })),
    execution: Schema.Union([Schema.Struct({ kind: Schema.Literal('now') }), Schema.Struct({ kind: Schema.Literal('next-bar') }),
      Schema.Struct({ kind: Schema.Literal('beat'), beat: Finite, barOffset: Schema.Literals([0, 1]) })]) })),
});
const KnobActionFields = {
  voiceIds: list(Schema.NonEmptyString),
  action: Schema.Literals(['stop', 'resume']),
  execution: Schema.Literals(['now', 'next-bar', 'guaranteed-next-bar']),
};
const KnobCueSchema = Schema.Struct({
  ...KnobActionFields,
  at: PointSchema,
  direction: Schema.Literals(['cw', 'ccw']),
  source: SourceRefSchema,
});
const CueWindowSchema = Schema.Struct({ earlyMs: Finite, lateMs: Finite, ties: Schema.Literal('reject') });
const TunerTargetSchema = Schema.Struct({
  root: Schema.Int,
  scale: Schema.Literals(['major', 'natural-minor', 'chromatic']),
});
const NoteCaptureFields = { profile: Schema.Int, slots: list(Schema.Int), requiredBeforeStart: Schema.optionalKey(Schema.Literal(true)),
  playbackGain: Schema.optionalKey(Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))) };
const NoteBankCaptureSchema = Schema.Struct({ ...NoteCaptureFields, target: Schema.optionalKey(TunerTargetSchema) });
type NoteBankCapture = typeof NoteBankCaptureSchema.Type;
function validNoteCapture({ profile, slots, target, requiredBeforeStart, playbackGain }: NoteBankCapture): boolean {
  return profile >= 0 && profile < PF.VOICE_PROFILES && slots.length > 0 && slots.length <= 13
    && new Set(slots).size === slots.length && slots.every(slot => slot >= 0 && slot < 64)
    && (!requiredBeforeStart || target !== undefined)
    && (playbackGain === undefined || requiredBeforeStart === true)
    && (target === undefined || target.root >= 0 && target.root <= 115 && slots.length === (target.scale === 'chromatic' ? 13 : 8));
}
const OverrideSchema = Schema.Struct({
  a1: Schema.String, notation: Schema.String, ...ActionFields,
});
const NotePressSchema = Schema.Struct({
  slot: Schema.Int,
  after: Schema.optionalKey(Schema.Struct({ buttonId: ButtonSchema, slot: Schema.Int })),
});

const GuitarEffectSchema = Schema.Literals(['rock', 'off']);

export const SongMappingSchema = Schema.Struct({
  mappingVersion: Schema.Literal(6), notationVersion: Schema.Literals(['dyc-v1', 'terse-v2']), songId: Schema.String,
  spreadsheetId: Schema.String, sheetId: Schema.Int, sheetName: Schema.String,
  titleCell: Schema.String, bpmCell: Schema.String, bpmUnit: Schema.optionalKey(Schema.Literal('quarter')),
  sectionRow: Schema.Int, barRow: Schema.Int, leadInColumn: Schema.Int,
  startBar: Schema.Int, endBar: Schema.Int,
  inputBindings: Schema.optionalKey(InputBindingsSchema),
  terminalStops: Schema.optionalKey(list(Schema.String)),
  guaranteedStops: Schema.optionalKey(list(Schema.NonEmptyString)),
  tail: Schema.optionalKey(Schema.Union([Schema.Struct({ stopAllCell: Schema.NonEmptyString }), Schema.Struct({ barCell: Schema.NonEmptyString })])),
  knobCues: Schema.optionalKey(list(Schema.Struct({ ...KnobActionFields, cell: Schema.String }))),
  prelude: Schema.optionalKey(list(Schema.Struct({ label: Schema.NonEmptyString, counts: Schema.Int }))),
  meter: Schema.Struct({ numerator: Schema.Int, denominator: Schema.Int }),
  controls: list(Schema.Struct({ buttonId: ButtonSchema, voiceId: Schema.String, cueRow: Schema.Int, arrangementRow: Schema.Int, nameNoteCell: Schema.String, follow: Schema.optionalKey(Schema.Literals(['piano', 'guitar'])),
    guitarEffect: Schema.optionalKey(GuitarEffectSchema),
    rhythmFollow: Schema.optionalKey(Schema.Literal(true)),
    muteToggle: Schema.optionalKey(Schema.Literal(true)),
    filteredMarks: Schema.optionalKey(list(Schema.Struct({ mark: Schema.NonEmptyString, sourceMark: Schema.NonEmptyString }))),
    playbackMode: Schema.optionalKey(Schema.Literals(['loop', 'one-shot'])) })),
  tunedNotes: Schema.optionalKey(Schema.Struct({
    capture: Schema.Struct({ ...NoteCaptureFields, ...TunerTargetSchema.fields }),
    toleranceMs: Finite,
    onPress: Schema.optionalKey(list(Schema.Struct({ buttonId: ButtonSchema, ...NotePressSchema.fields }))),
    bindings: list(Schema.Union([
      Schema.Struct({ buttonId: ButtonSchema, slot: Schema.Int }),
      Schema.Struct({ buttonId: ButtonSchema, patterns: list(Schema.Struct({ notation: Schema.NonEmptyString, slot: Schema.Int })) }),
    ])),
  })),
  sourceBindings: Schema.optionalKey(list(Schema.Struct({ buttonId: ButtonSchema, sourceName: Schema.String, voiceId: Schema.optionalKey(Schema.String), profile: Schema.optionalKey(Schema.Int), sourceCell: Schema.optionalKey(Schema.String), captureReplacement: Schema.optionalKey(Schema.Boolean), loopCounts: Schema.optionalKey(Finite), playbackMode: Schema.Literals(['loop', 'one-shot']), default: Schema.optionalKey(Schema.Boolean), sustain: Schema.optionalKey(Schema.Union([Schema.Struct({ beginCount: Finite, endCount: Finite, loopCounts: Finite }), Schema.Struct({ kind: Schema.Literal('periodic'), knobExpression: Schema.optionalKey(Schema.Literal('wah-bend')), rockGuitar: Schema.optionalKey(Schema.Literal(true)) })])) }))),
  liveParts: list(Schema.Struct({ id: Schema.String, labelCell: Schema.String, role: Schema.Literals(['default-live', 'rotation-live']) })),
  rotationRule: Schema.optionalKey(Schema.Struct({ row: Schema.Int, voiceId: Schema.String, inactivityBeats: Finite })),
  cueWindow: Schema.NullOr(CueWindowSchema),
  capturePolicies: list(Schema.Struct({ voiceId: Schema.String, retention: Schema.Literals(['layer', 'variant', 'replace']), gain: Finite })),
  layerGroups: list(Schema.Struct({ id: Schema.String, voiceId: Schema.String, armCells: list(Schema.String), availability: Schema.optionalKey(Schema.Literal('ready')) })),
  variantRules: list(Schema.Struct({ voiceId: Schema.String, row: Schema.Int, fromBar: Schema.Int, sampledOnly: Schema.Boolean })),
  variantReuses: list(Schema.Struct({ cell: Schema.String, notation: Schema.String, sourceArmCell: Schema.String, sourceBar: Schema.optionalKey(Schema.Int), endCount: Finite })),
  overrides: list(OverrideSchema),
  deferredRows: list(Schema.Struct({ row: Schema.Int, reason: Schema.String })),
});
export type SongMapping = typeof SongMappingSchema.Type;
export const decodeSongMapping = Schema.decodeUnknownSync(SongMappingSchema, { onExcessProperty: 'error' });
const DiagnosticSchema = Schema.Struct({ severity: Schema.Literals(['error', 'warning', 'info']), code: Schema.String, message: Schema.String, owner: Schema.String, source: SourceRefSchema });
export const LegacyCueSchema = Schema.Struct({
  id: Schema.String, bar: Schema.Int, buttonId: ButtonSchema, voiceId: Schema.String, ...ActionFields, takeId: Schema.NullOr(Schema.String),
  commitTakeId: Schema.NullOr(Schema.String), selectionId: Schema.NullOr(Schema.String), source: SourceRefSchema,
});
const CueSchema = Schema.Struct({ ...LegacyCueSchema.fields,
  captureReplacement: Schema.Boolean,
  guaranteedStop: Schema.optionalKey(Schema.Literal(true)),
  launchPolicy: Schema.Literals(['autoplay', 'store']), playbackMode: Schema.Literals(['loop', 'one-shot', 'quantized-one-shot', 'held', 'gated']),
  sourceName: Schema.NullOr(Schema.String), groupId: Schema.NullOr(Schema.String),
});
const TakeSchema = Schema.Struct({
  id: Schema.String, voiceId: Schema.String, profile: Schema.optionalKey(Schema.Int), sourceVoiceId: Schema.optionalKey(Schema.String), sourceName: Schema.optionalKey(Schema.NullOr(Schema.String)), slot: Schema.Int, periodCounts: Schema.optionalKey(Finite), begin: PointSchema,
  captureEnd: Schema.NullOr(PointSchema), loopEnd: Schema.NullOr(PointSchema),
  groupId: Schema.NullOr(Schema.String), phraseAnchorTakeId: Schema.String,
  armCueId: Schema.String, commitCueId: Schema.NullOr(Schema.String), phrase: Schema.String,
  retention: Schema.Literals(['layer', 'variant', 'replace', 'unresolved']), gain: Schema.NullOr(Finite),
});
const PreflightSchema = Schema.Struct({
  referenceMidi: Schema.NullOr(Schema.Int),
  referenceSource: Schema.optionalKey(SourceRefSchema),
  cues: list(Schema.Struct({ buttonId: ButtonSchema, takeId: Schema.String, source: SourceRefSchema })),
});
type Preflight = typeof PreflightSchema.Type;
const PadStrings = Schema.Struct({ L1: Schema.String, L2: Schema.String, R1: Schema.String, R2: Schema.String });
export const ChartSchema = Schema.Struct({
  title: Schema.String, bpm: Finite, beatsPerBar: Schema.Int,
  bars: list(Schema.Struct({ bar: Schema.Int, label: Schema.optionalKey(Schema.NonEmptyString), column: Schema.Int, sectionId: Schema.String, section: Schema.String, partial: Schema.Boolean, cues: PadStrings })),
  sections: list(Schema.Struct({ id: Schema.String, label: Schema.String, startBar: Schema.Int, endBar: Schema.Int })),
  spreadsheetId: Schema.String, sheetId: Schema.Int, sheetName: Schema.String, leadInColumn: Schema.Int,
  leadInCues: PadStrings, controlNames: PadStrings, annotatedThroughBar: Schema.Int,
});
const SelectionWindowSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('full') }),
  Schema.Struct({ kind: Schema.Literal('sustain'), knobExpression: Schema.optionalKey(Schema.Literal('wah-bend')), rockGuitar: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ kind: Schema.Literal('prefix'), endCount: Finite }),
  Schema.Struct({ kind: Schema.Literal('slice'), beginCount: Finite, endCount: Finite, loopCounts: Finite }),
  Schema.Struct({ kind: Schema.Literal('intro-loop'), repeatBeginCount: Finite, endCount: Finite, overlapFinalEighth: Schema.optionalKey(Schema.Literal(true)) }),
]);
const ReleaseCapturePairSchema = Schema.Struct({ firstTakeId: Schema.String, secondTakeId: Schema.optionalKey(Schema.String) });
const PlaybackPairSchema = Schema.Struct({
  buttonId: ButtonSchema, first: PointSchema, firstSelectionId: Schema.String, secondSelectionId: Schema.String,
});
const SamplePitchSchema = Schema.Struct({ buttonId: ButtonSchema, at: PointSchema, midi: Schema.Int, source: SourceRefSchema });
const FollowTrackSchema = Schema.Struct({
  buttonId: ButtonSchema, voiceId: Schema.String, source: SourceRefSchema,
  events: list(Schema.Struct({ at: PointSchema, selectionId: Schema.NullOr(Schema.String), lowPass: Schema.optionalKey(Schema.Literal(true)) })),
});
export const CompiledSongSchema = Schema.Struct({
  schemaVersion: Schema.Literal(7), notationVersion: Schema.Literals(['dyc-v1', 'terse-v2']), id: Schema.String, title: Schema.String,
  ticksPerQuarter: Schema.Literal(960), meter: Schema.Struct({ numerator: Schema.Int, denominator: Schema.Int }),
  source: Schema.Struct({ spreadsheetId: Schema.String, sheetId: Schema.Int, sheetName: Schema.String, range: Schema.String, digest: Schema.String }),
  mappingDigest: Schema.String, chart: ChartSchema,
  inputBindings: Schema.optionalKey(InputBindingsSchema),
  voices: list(Schema.Struct({ id: Schema.String, buttonId: ButtonSchema, arrangementRow: Schema.Int,
    guitarEffect: Schema.optionalKey(GuitarEffectSchema), muteToggle: Schema.optionalKey(Schema.Literal(true)) })),
  sourceProfiles: Schema.optionalKey(list(Schema.Struct({ id: Schema.String, profile: Schema.Int, source: SourceRefSchema, name: Schema.String }))),
  parts: list(PartSchema), rotation: Schema.NullOr(RotationSchema),
  cueWindow: Schema.NullOr(CueWindowSchema),
  noteBanks: Schema.optionalKey(list(Schema.Struct({ buttonId: ButtonSchema, toleranceMs: Finite, notes: list(Schema.Struct({ slot: Schema.Int, at: PointSchema })), capture: Schema.optionalKey(NoteBankCaptureSchema), onPress: Schema.optionalKey(NotePressSchema) }))),
  externalSamples: Schema.optionalKey(list(Schema.Struct({
    slot: Schema.Int, voiceId: Schema.String, begin: PointSchema, end: PointSchema,
    additionalWindows: Schema.optionalKey(list(Schema.Struct({ begin: PointSchema, end: PointSchema }))),
    asset: Schema.optionalKey(ExternalSampleAssetSchema),
  }))),
  terminalStops: Schema.optionalKey(list(SourceRefSchema)),
  tail: Schema.optionalKey(Schema.Struct({ bar: Schema.Int, source: SourceRefSchema })),
  knobCues: Schema.optionalKey(list(KnobCueSchema)),
  authoredCues: Schema.optionalKey(list(AuthoredCueSchema)),
  preflight: Schema.optionalKey(PreflightSchema),
  followTracks: Schema.optionalKey(list(FollowTrackSchema)),
  loopFollowTracks: Schema.optionalKey(list(FollowTrackSchema)),
  rhythmFollowTracks: Schema.optionalKey(list(FollowTrackSchema)),
  releaseCapturePairs: Schema.optionalKey(list(ReleaseCapturePairSchema)),
  playbackPairs: Schema.optionalKey(list(PlaybackPairSchema)),
  samplePitches: Schema.optionalKey(list(SamplePitchSchema)),
  cues: list(CueSchema), takes: list(TakeSchema),
  readyLayerAnchorIds: Schema.optionalKey(list(Schema.String)),
  selections: list(Schema.Struct({ id: Schema.String, voiceId: Schema.String, groupId: Schema.String, takeIds: list(Schema.String), gains: list(Finite), window: SelectionWindowSchema })),
  playback: list(Schema.Struct({ bar: Schema.Int, voiceId: Schema.String, selectionId: Schema.String })),
  diagnostics: list(DiagnosticSchema), executable: Schema.Boolean,
});
const LegacyCompiledSongSchema = Schema.Struct({ ...CompiledSongSchema.fields, schemaVersion: Schema.Literal(6), cues: list(LegacyCueSchema) });
export function migrateCompiledCueV6(cue: typeof LegacyCueSchema.Type): typeof CueSchema.Type {
  return { ...cue, captureReplacement: false, launchPolicy: 'autoplay', playbackMode: 'loop', sourceName: null, groupId: null };
}
export type CompiledSong = typeof CompiledSongSchema.Type;
export type CompiledPart = typeof PartSchema.Type;
export type CompiledCue = typeof CueSchema.Type;
export type CompiledTake = typeof TakeSchema.Type;
export type SongDiagnostic = typeof DiagnosticSchema.Type;
export type Execution = typeof ExecutionSchema.Type;
function canGuaranteeStop(cue: CompiledCue): boolean {
  return cue.kind === 'stop' && cue.bar > 0 && (
    (cue.execution.kind === 'now' && cue.cueBeat !== null && cue.groupId === null)
    || (cue.execution.kind === 'next-bar' && cue.cueBeat === null)
  );
}
function isCountInPickup(cue: Pick<CompiledCue, 'bar' | 'kind' | 'cueBeat' | 'execution'>, beats: number): boolean {
  return cue.bar === 0 && cue.kind === 'arm' && cue.cueBeat === null
    && cue.execution.kind === 'beat' && !cue.execution.barOffset && cue.execution.beat >= beats - 1;
}
function cueBoundary(cue: CompiledCue): typeof PointSchema.Type {
  return cue.execution.kind === 'next-bar' ? { bar: cue.bar + 1, beat: 0 }
    : { bar: (cue.bar === 0 && cue.kind === 'arm' && cue.execution.kind === 'beat' ? 0 : Math.max(1, cue.bar)) + (cue.execution.kind === 'beat' ? cue.execution.barOffset ?? 0 : 0), beat: cue.execution.kind === 'beat' ? cue.execution.beat : cue.cueBeat ?? 0 };
}
function pointCount(point: typeof PointSchema.Type, beats: number): number { return (point.bar - 1) * beats + point.beat; }
function validRepeatCapture(take: CompiledTake, beats: number, endCount: number, overlapFinalEighth = false): boolean {
  if (!take.captureEnd) return false;
  const captured = pointCount(take.captureEnd, beats) - pointCount(take.begin, beats);
  if (overlapFinalEighth) return take.begin.beat === beats - .5 && take.captureEnd.beat === 0 && captured === endCount + .5;
  return take.begin.beat === take.captureEnd.beat && (take.begin.beat === 0 || take.begin.beat >= beats - 1) && endCount <= captured;
}
function completeCapturedBars(take: CompiledTake, beats: number, allowPickup: boolean): number {
  if (!take.captureEnd || take.captureEnd.beat !== take.begin.beat
    || take.begin.beat !== 0 && (!allowPickup || take.begin.beat < beats - 1)) return 0;
  return Math.max(0, take.captureEnd.bar - take.begin.bar);
}
type CaptureSlice = Extract<typeof SelectionWindowSchema.Type, { kind: 'slice' }>;
function readyLayerRepeatWindow(take: CompiledTake, range: NonNullable<SheetCue['repeatBars']>, beats: number): CaptureSlice | undefined {
  if (range.overlapFinalEighth || range.last > completeCapturedBars(take, beats, true)) return;
  const beginCount = (range.first - 1) * beats, endCount = range.last * beats;
  return { kind: 'slice', beginCount, endCount, loopCounts: endCount - beginCount };
}
function capturePhraseWindow(take: CompiledTake, range: NonNullable<SheetCue['playbackPhrases']>, beats: number, labelsStartAfterPickup: boolean): CaptureSlice | undefined {
  const bars = completeCapturedBars(take, beats, true);
  if (!bars) return;
  // Plain captures describe the pickup's bar too. The first slice leads into the next bar.
  const firstLabel = take.begin.beat !== 0 && !labelsStartAfterPickup ? 1 : 0;
  const labels = take.phrase.split('|').slice(firstLabel, firstLabel + bars)
    .map(phrase => Number(/^\/([1-9]\d*)\//.exec(phrase)?.[1]));
  const restart = labels.findIndex((label, index) => index > 0 && label < labels[index - 1]);
  const repeated = restart > 0 && labels.length % restart === 0
    && labels.every((label, index) => label === labels[index % restart]);
  const sourceLabels = repeated ? labels.slice(0, restart) : labels;
  const selected = sourceLabels.flatMap((label, index) => label >= range.first && label <= range.last ? [{ label, index }] : []);
  const first = selected[0], last = selected.at(-1);
  if (first?.label !== range.first || last?.label !== range.last
    || selected.some(({ label, index }, i) => i > 0 && (index !== selected[i - 1].index + 1
      || label < selected[i - 1].label || label > selected[i - 1].label + 1))) return;
  const beginCount = first.index * beats, endCount = (last.index + 1) * beats;
  return { kind: 'slice', beginCount, endCount, loopCounts: endCount - beginCount };
}
function isImmediatePreflightPlay(cue: CompiledCue): boolean {
  return cue.kind === 'play' && cue.bar > 0 && cue.playbackMode === 'one-shot' && cue.sourceName !== null
    && cue.cueBeat === null && cue.execution.kind === 'now' && cue.groupId === null && !cue.tempoBeatHint;
}
function samePoint(a: typeof PointSchema.Type, b: typeof PointSchema.Type): boolean { return a.bar === b.bar && a.beat === b.beat; }
function loopCounts(take: CompiledTake, beats: number): number | null { return take.loopEnd ? pointCount(take.loopEnd, beats) - pointCount(take.begin, beats) : null; }
function overlappingCaptures(takes: readonly CompiledTake[], beats: number) {
  const conflicts: { earlier: CompiledTake; later: CompiledTake }[] = [];
  for (let first = 0; first < takes.length; first++) for (let second = first + 1; second < takes.length; second++) {
    const a = takes[first], b = takes[second];
    if (!a.captureEnd || !b.captureEnd) continue;
    if (Math.max(pointCount(a.begin, beats), pointCount(b.begin, beats)) < Math.min(pointCount(a.captureEnd, beats), pointCount(b.captureEnd, beats))) {
      conflicts.push(pointCount(a.begin, beats) <= pointCount(b.begin, beats) ? { earlier: a, later: b } : { earlier: b, later: a });
    }
  }
  return conflicts;
}
type EdgeCueInputs = Pick<CompiledSong, 'authoredCues' | 'chart' | 'cues' | 'meter' | 'selections' | 'takes' | 'voices'>;
function resolveEdgeCues(song: EdgeCueInputs, issue: (message: string, source: typeof SourceRefSchema.Type) => void) {
  const releaseCapturePairs: (typeof ReleaseCapturePairSchema.Type)[] = [], playbackPairs: (typeof PlaybackPairSchema.Type)[] = [];
  const cells = song.authoredCues ?? [];
  const releaseCells = cells.filter(cell => cell.actions.some(action => action.operation === 'ru'));
  const playbackCells = cells.filter(cell => cell.actions.some(action => action.operation === 'pp'));
  if (!releaseCells.length && !playbackCells.length) return { releaseCapturePairs, playbackPairs };
  const beats = song.meter.numerator;
  const armEarly = PF.COMPILED_EDGE_ARM_EARLY_TICKS / 960;
  const captureGrace = PF.COMPILED_EDGE_CAPTURE_GRACE_TICKS / 960;
  const playbackGrace = 2 * PF.COMPILED_EDGE_PLAYBACK_TOLERANCE_TICKS / 960;
  const count = (point: typeof PointSchema.Type) => pointCount(point, beats);
  const groupId = (cell: typeof AuthoredCueSchema.Type, action: SheetCue) =>
    action.group === undefined ? null : `${cell.source.a1}/group-${action.group}`;
  const cues = new Map(song.cues.map(cue => [cue.id, cue]));
  const voiceProfiles = new Map(song.voices.map((voice, index) => [voice.id, index]));
  const effectiveProfile = (take: CompiledTake) => take.profile ?? voiceProfiles.get(take.voiceId);
  const takes = new Map(song.takes.map(take => [take.id, take]));
  const selections = new Map(song.selections.map(selection => [selection.id, selection]));
  const captureWindows: { start: number; end: number }[] = [];
  const fullSelection = (commit: CompiledCue, take: CompiledTake) => {
    const selection = commit.selectionId === null ? undefined : selections.get(commit.selectionId);
    return selection?.window.kind === 'full' && selection.takeIds.length === 1 && selection.takeIds[0] === take.id ? selection : undefined;
  };

  for (const buttonId of CONTROL_IDS) {
    const releases = releaseCells.filter(cell => cell.buttonId === buttonId).flatMap(cell => cell.actions
      .filter(action => action.operation === 'ru').map(action => ({ cell, action })))
      .sort((a, b) => a.cell.bar - b.cell.bar || (a.action.pressBeat ?? 0) - (b.action.pressBeat ?? 0));
    for (let index = 0; index < releases.length; index++) {
      const first = releases[index];
      const next = releases[index + 1];
      const second = next?.action.group !== undefined && next.cell.actions.some(action =>
        action.group === next.action.group && action.operation === 'cx' && action.sourceName === first.action.sourceName) ? next : undefined;
      const armFor = ({ cell, action }: typeof first) => song.cues.find(cue => cue.source.a1 === cell.source.a1
        && cue.buttonId === buttonId && cue.bar === cell.bar && cue.kind === 'arm' && cue.cueBeat === action.pressBeat
        && cue.sourceName === action.sourceName && cue.groupId === groupId(cell, action));
      const firstArm = armFor(first), secondArm = second && armFor(second);
      const firstTake = firstArm?.takeId ? takes.get(firstArm.takeId) : undefined;
      const secondTake = secondArm?.takeId ? takes.get(secondArm.takeId) : undefined;
      const firstCommit = firstTake?.commitCueId ? cues.get(firstTake.commitCueId) : undefined;
      const secondCommit = secondTake?.commitCueId ? cues.get(secondTake.commitCueId) : undefined;
      const timedStore = (cue: CompiledCue | undefined, take: CompiledTake) => cue?.kind === 'commit'
        && cue.buttonId === buttonId && cue.cueBeat !== null && cue.bar > 0 && cue.launchPolicy === 'store'
        && cue.sourceName === take.sourceName && cue.playbackMode === 'one-shot'
        && samePoint(cueBoundary(cue), { bar: cue.bar, beat: cue.cueBeat });
      const fullTake = (take: CompiledTake) => take.retention === 'variant' && take.phraseAnchorTakeId === take.id
        && take.captureEnd !== null && take.loopEnd !== null && samePoint(take.captureEnd, take.loopEnd)
        && take.periodCounts === undefined && !song.selections.some(selection => selection.takeIds.includes(take.id)
          && selection.window.kind !== 'full' && selection.window.kind !== 'sustain');
      if (!second) {
        const group = first.cell.actions.filter(action => first.action.group !== undefined && action.group === first.action.group);
        const playAlongside = !group.length || group.length === 2 && group.some(action =>
          action.operation === 'p' && action.sourceName !== null && action.sourceName !== first.action.sourceName);
        const validCut = firstCommit?.kind === 'commit' && firstCommit.buttonId === buttonId
          && firstCommit.sourceName === first.action.sourceName && firstCommit.bar > 0
          && firstCommit.launchPolicy === 'store' && firstCommit.playbackMode === 'one-shot'
          && firstCommit.groupId === null && !firstCommit.captureReplacement
          && firstCommit.execution.kind === 'now';
        if (first.cell.bar <= 0 || !firstArm || !firstTake?.captureEnd || !firstCommit || !validCut || !playAlongside
          || firstArm.captureReplacement || firstArm.playbackMode !== 'one-shot'
          || !fullTake(firstTake) || !fullSelection(firstCommit, firstTake)) {
          issue('A standalone release capture needs a named one-shot ru and matching cx on the same button. Only one named play may accompany the ru.', first.cell.source);
        } else releaseCapturePairs.push({ firstTakeId: firstTake.id });
        continue;
      }
      index++;
      if (!firstTake || !secondTake || !firstArm || !secondArm || !firstCommit || !secondCommit
        || first.cell.bar <= 0 || second.cell.bar <= 0 || firstArm.playbackMode !== 'one-shot' || secondArm.playbackMode !== 'one-shot'
        || firstArm.captureReplacement || secondArm.captureReplacement || firstCommit.captureReplacement || secondCommit.captureReplacement
        || firstArm.cueBeat === null || secondArm.cueBeat === null || firstArm.groupId !== null || secondCommit.groupId !== null || firstCommit.groupId === null || firstCommit.groupId !== secondArm.groupId
        || firstCommit.source.a1 !== second.cell.source.a1 || firstCommit.cueBeat !== secondArm.cueBeat
        || second.cell.actions.filter(action => action.group === second.action.group).length !== 2
        || firstTake.id === secondTake.id || firstTake.voiceId !== secondTake.voiceId
        || (firstTake.sourceVoiceId ?? firstTake.voiceId) !== (secondTake.sourceVoiceId ?? secondTake.voiceId)
        || effectiveProfile(firstTake) !== effectiveProfile(secondTake) || !firstTake.sourceName || !secondTake.sourceName || firstTake.sourceName === secondTake.sourceName
        || !firstTake.captureEnd || !samePoint(firstTake.captureEnd, secondTake.begin)
        || !timedStore(firstCommit, firstTake) || !timedStore(secondCommit, secondTake) || !fullTake(firstTake) || !fullTake(secondTake)
        || !fullSelection(firstCommit, firstTake) || !fullSelection(secondCommit, secondTake) || !secondTake.captureEnd) {
        issue('Pair two named one-shot release captures in the same source profile. Group the first timed store with the second release arm, and end with a timed store.', first.cell.source);
        continue;
      }
      const window = {
        start: Math.min((firstTake.begin.bar - 1) * beats, count(firstTake.begin) - armEarly),
        end: count(secondTake.captureEnd) + captureGrace,
      };
      if (captureWindows.some(other => window.start < other.end && other.start < window.end)) {
        issue('Release capture sequences cannot share time, including the hold and final-cut windows.', first.cell.source);
        continue;
      }
      captureWindows.push(window);
      releaseCapturePairs.push({ firstTakeId: firstTake.id, secondTakeId: secondTake.id });
    }
  }

  const placed: { pair: typeof PlaybackPairSchema.Type; at: number; source: typeof SourceRefSchema.Type }[] = [];
  const latestTakes = song.takes.slice().reverse();
  for (const cell of playbackCells) for (const action of cell.actions) {
    if (action.operation !== 'pp' || action.pressBeat === null || action.sourceName === null) continue;
    const first = { bar: cell.bar, beat: action.pressBeat }, at = count(first);
    const [firstName, secondName] = action.sourceName.split('+');
    const findSelection = (name: string) => {
      for (const take of latestTakes) {
        if (take.voiceId !== cell.voiceId || take.sourceName !== name || !take.captureEnd
          || count(take.captureEnd) > at - playbackGrace || !take.commitCueId) continue;
        const commit = cues.get(take.commitCueId);
        if (commit?.buttonId !== cell.buttonId || commit.playbackMode !== 'one-shot' || commit.launchPolicy !== 'store') continue;
        const selection = fullSelection(commit, take);
        if (selection) return selection.id;
      }
      return undefined;
    };
    const firstSelectionId = findSelection(firstName), secondSelectionId = findSelection(secondName);
    if (cell.bar < 1 || at + 1 >= song.chart.annotatedThroughBar * beats || !song.voices.some(voice => voice.id === cell.voiceId && voice.buttonId === cell.buttonId)
      || !firstSelectionId || !secondSelectionId || firstSelectionId === secondSelectionId) {
      issue('Paired playback needs two named, committed full one-shot clips in its own button row, and room for both counts in the chart.', cell.source);
      continue;
    }
    const start = at - playbackGrace, end = at + 1 + playbackGrace;
    const conflicts = song.cues.some(cue => {
      if (cue.buttonId !== cell.buttonId || cue.bar < 1) return false;
      const barStart = count({ bar: cue.bar, beat: 0 });
      if (cue.cueBeat === null) return barStart < end && barStart + beats > start;
      const cueAt = barStart + cue.cueBeat;
      return cueAt >= start && cueAt < end;
    });
    if (conflicts) {
      issue('An ordinary cue in the same button row must fall outside the paired playback press window.', cell.source);
      continue;
    }
    placed.push({ pair: { buttonId: cell.buttonId, first, firstSelectionId, secondSelectionId }, at, source: cell.source });
  }
  placed.sort((a, b) => a.at - b.at || a.pair.buttonId.localeCompare(b.pair.buttonId));
  const endByButton = new Map<typeof ButtonSchema.Type, number>();
  for (const { pair, at, source } of placed) {
    if (at < (endByButton.get(pair.buttonId) ?? -1)) {
      issue('Paired playback intervals cannot overlap in one button row.', source);
      continue;
    }
    if (playbackPairs.length >= PF.MAX_EVENTS) {
      issue(`A song can contain at most ${PF.MAX_EVENTS} playback pairs.`, source);
      break;
    }
    endByButton.set(pair.buttonId, at + 1 + 2 * playbackGrace);
    playbackPairs.push(pair);
  }
  return { releaseCapturePairs, playbackPairs };
}
type SamplePitch = typeof SamplePitchSchema.Type;

function sampledNotes(text: string, beats: number) {
  return text.trim().split(/\s+/).flatMap(token => {
    const match = /^([1-9][e&a]?)\(([A-G])([#b♯♭]?)(-?\d)\)'$/.exec(token);
    if (!match) return [];
    const timing = parseArrangementHits(match[1], beats);
    const note = 'C D EF G A B'.indexOf(match[2]) + (match[3] === '#' || match[3] === '♯' ? 1 : match[3] ? -1 : 0);
    const midi = 12 * (Number(match[4]) + 1) + note;
    return timing?.length === 1 ? [{ beat: timing[0], midi }] : [];
  });
}

export function samplePitchPlayback(song: Pick<CompiledSong, 'cues' | 'meter' | 'playbackPairs' | 'selections'>, pitch: SamplePitch) {
  const at = pointCount(pitch.at, song.meter.numerator);
  const pairs = (song.playbackPairs ?? []).flatMap((pair, index) => {
    const step = at - pointCount(pair.first, song.meter.numerator);
    return pair.buttonId === pitch.buttonId && (step === 0 || step === 1) ? [{ kind: 'pair' as const, index, step }] : [];
  });
  const singles = song.cues.flatMap((cue, index) =>
    cue.buttonId === pitch.buttonId && cue.bar === pitch.at.bar && cue.cueBeat === pitch.at.beat
      && cue.kind === 'play' && cue.playbackMode === 'one-shot' && cue.groupId === null
      && song.selections.some(selection => selection.id === cue.selectionId && selection.window.kind === 'full' && selection.takeIds.length === 1)
      ? [{ kind: 'cue' as const, index }] : []);
  const matches = [...pairs, ...singles];
  return matches.length === 1 ? matches[0] : undefined;
}

export function decodeCompiledSong(input: unknown): CompiledSong {
  const version = Schema.decodeUnknownSync(Schema.Struct({ schemaVersion: Schema.Int }))(input).schemaVersion;
  const song = version === 6 ? (() => {
    const legacy = Schema.decodeUnknownSync(LegacyCompiledSongSchema, { onExcessProperty: 'error' })(input);
    return { ...legacy, schemaVersion: 7, cues: legacy.cues.map(migrateCompiledCueV6) } satisfies CompiledSong;
  })() : Schema.decodeUnknownSync(CompiledSongSchema, { onExcessProperty: 'error' })(input);
  const readyLayerAnchors = new Set(song.readyLayerAnchorIds ?? []);
  const preparation = song.preflight?.cues ?? [];
  const preparedTakeIds = new Set(preparation.map(cue => cue.takeId));
  const isPreparationCue = (cue: CompiledCue) => preparedTakeIds.has(cue.takeId ?? '') || preparedTakeIds.has(cue.commitTakeId ?? '');
  if (song.notationVersion === 'terse-v2') {
    if (song.authoredCues === undefined) throw new Error('Terse notation requires typed authored cues.');
    const keys = new Set<string>();
    for (const cell of song.authoredCues) {
      const key = `${cell.bar}/${cell.buttonId}`;
      if (keys.has(key)) throw new Error('Duplicate authored cue cell.');
      keys.add(key);
      const shown = cell.bar === 0 ? song.chart.leadInCues[cell.buttonId] : song.chart.bars.find(bar => bar.bar === cell.bar)?.cues[cell.buttonId];
      const arm = cell.bar === 0 ? markedFollowArm(cell.source.text, song.meter.numerator) : undefined;
      const parsed = parseSheetCues(arm?.token ?? cell.source.text, song.meter.numerator);
      if (shown !== cell.source.text.trim() || parsed.kind !== 'parsed' || canonicalSongJson(parsed.actions) !== canonicalSongJson(cell.actions)) throw new Error('Authored cue display or semantics disagree.');
      if (song.executable) {
        const native = song.cues.filter(cue => cue.bar === cell.bar && cue.buttonId === cell.buttonId && !isPreparationCue(cue));
        const follows = song.followTracks?.some(track => track.buttonId === cell.buttonId);
        const storeFollow = follows || song.rhythmFollowTracks?.some(track => track.buttonId === cell.buttonId);
        const loweredActions = cell.actions.filter(action => action.operation !== 'pp' && !(follows && isFollowMarker(action)));
        if (native.length !== loweredActions.length || loweredActions.some(action => {
          const expected = lowerSheetCue(action);
          const matchesPhrase = (cue: CompiledCue) => {
            if (!action.playbackPhrases && !action.repeatBars) return true;
            const selection = song.selections.find(candidate => candidate.id === cue.selectionId);
            const take = song.takes.find(take => take.id === (action.repeatBars ? cue.commitTakeId : selection?.takeIds[0]));
            const ready = take !== undefined && readyLayerAnchors.has(take.phraseAnchorTakeId);
            if (action.repeatBars && !ready) return true;
            if (!selection || !take || cue.playbackMode !== 'loop' || !ready && selection.takeIds.length !== 1) return false;
            const commitSelectionId = song.cues.find(candidate => candidate.id === take.commitCueId)?.selectionId;
            const introLoop = song.selections.some(candidate => candidate.id === commitSelectionId && candidate.window.kind === 'intro-loop');
            const window = action.repeatBars ? readyLayerRepeatWindow(take, action.repeatBars, song.meter.numerator)
              : action.playbackPhrases && capturePhraseWindow(take, action.playbackPhrases, song.meter.numerator, ready || introLoop);
            return window !== undefined && canonicalSongJson(selection.window) === canonicalSongJson(window);
          };
          return !native.some(cue => matchesPhrase(cue) && (cue.sourceName !== null || cue.voiceId === cell.voiceId) && cue.source.a1 === cell.source.a1 && cue.kind === expected.kind && cue.captureTail === expected.captureTail && cue.cueBeat === expected.cueBeat && canonicalSongJson(cue.execution) === canonicalSongJson(expected.execution) && cue.sourceName === action.sourceName && cue.launchPolicy === (action.operation === 'cx' || (storeFollow && action.operation === 'c') ? 'store' : 'autoplay') && cue.groupId === (action.group === undefined ? null : `${cell.source.a1}/group-${action.group}`) && (action.operation !== 'h' || cue.playbackMode === 'held') && (action.operation !== 'g' || cue.playbackMode === 'gated') && (action.operation === 'po') === (cue.playbackMode === 'quantized-one-shot'));
        })) throw new Error('Authored cues disagree with native lowering.');
      }
    }
    const noteCells = new Map<string, number[]>();
    if (song.executable && song.noteBanks?.some(bank => bank.capture?.target)) {
      for (const bank of song.noteBanks) for (const note of bank.notes) {
        const key = `${note.at.bar}/${bank.buttonId}`;
        const beats = noteCells.get(key) ?? [];
        beats.push(note.at.beat);
        noteCells.set(key, beats);
      }
    }
    for (const bar of [{ bar: 0, cues: song.chart.leadInCues }, ...song.chart.bars]) for (const button of ['L1', 'L2', 'R1', 'R2'] satisfies (keyof typeof bar.cues)[]) {
      const key = `${bar.bar}/${button}`, text = bar.cues[button];
      if (bar.bar === 0 && (preparation.some(entry => entry.buttonId === button) || text === song.preflight?.referenceSource?.text.trim() || song.followTracks?.some(track => track.buttonId === button)
        || text === 'follow' && [...song.loopFollowTracks ?? [], ...song.rhythmFollowTracks ?? []].some(track => track.buttonId === button))) continue;
      const parsed = parseSheetCues(text, song.meter.numerator);
      const beats = noteCells.get(key);
      if (beats) {
        const hits = parseArrangementHits(text, song.meter.numerator);
        if (parsed.kind !== 'invalid' || !hits || hits.length !== beats.length || hits.some((hit, index) => hit !== beats[index]))
          throw new Error('Authored rhythm disagrees with the manual note bank.');
        noteCells.delete(key);
      } else if (song.executable && parsed.kind === 'invalid') throw new Error('Invalid authored cue cannot execute.');
      if (text && parsed.kind === 'parsed' && !keys.has(key)) throw new Error('Authored cue cell is missing.');
    }
    if (noteCells.size) throw new Error('Manual note bank points outside the authored chart.');
  }
  if (!song.executable) return song;
  if (song.diagnostics.some(d => d.severity === 'error') || !song.cueWindow) throw new Error('An executable song cannot contain unresolved errors or cue policy.');
  const beats = song.meter.numerator;
  if (!(beats === 4 && song.meter.denominator === 4 || beats === 6 && song.meter.denominator === 8)
    || song.chart.beatsPerBar !== beats || !Number.isFinite(song.chart.bpm) || song.chart.bpm < 40 || song.chart.bpm > 240) throw new Error('Invalid executable meter or tempo.');
  const bars = song.chart.bars.length;
  if (bars < 1 || bars > 4096 || song.chart.bars.some((bar, index) => bar.bar !== index + 1 || bar.partial
    || !Number.isSafeInteger(bar.column) || bar.column < 1)
    || song.chart.annotatedThroughBar < 1 || song.chart.annotatedThroughBar > bars) throw new Error('Invalid executable measure map.');
  if (song.terminalStops?.some(stop => stop.text.trim() !== 'x') || new Set(song.terminalStops?.map(stop => stop.a1)).size !== (song.terminalStops?.length ?? 0)) throw new Error('Invalid terminal stops.');
  if (song.tail && (song.tail.bar !== bars || song.chart.bars.at(-1)?.label !== 'Tail'
    || song.tail.source.sheetId !== song.source.sheetId || song.tail.source.text.trim() !== '1x(all)'
    || coordinate(song.tail.source.a1).column !== song.chart.bars.at(-1)?.column)) throw new Error('Invalid executable Tail.');
  const labels = song.chart.bars.filter(bar => bar.label !== undefined);
  if (labels.length && (labels.length !== bars || new Set(labels.map(bar => bar.label)).size !== bars)) throw new Error('Invalid executable measure labels.');
  if ([song.cueWindow.earlyMs, song.cueWindow.lateMs].some(value => !Number.isFinite(value) || value < 0 || value > 100)) throw new Error('Invalid executable cue window; use 0 through 100 milliseconds.');
  if (song.voices.length > 4 || new Set(song.voices.map(voice => voice.buttonId)).size !== song.voices.length
    || song.voices.length === 0 && (song.cues.length || song.takes.length || song.selections.length || song.playback.length
      || song.noteBanks?.length || song.terminalStops?.length || song.rotation
      || [song.chart.leadInCues, ...song.chart.bars.map(bar => bar.cues)].some(cues => Object.values(cues).some(cue => cue.trim()))))
    throw new Error('Invalid executable button bindings.');
  const validGain = (value: number) => Number.isFinite(value) && value >= 0 && value <= 4;
  const validBeat = (value: number) => Number.isFinite(value) && value >= 0 && value < beats && Number.isInteger(value * 960);
  const validPoint = (point: typeof PointSchema.Type, end: boolean) => Number.isSafeInteger(point.bar) && point.bar >= 1
    && point.bar <= bars + Number(end) && validBeat(point.beat) && (point.bar <= bars || point.beat === 0);
  const unique = (ids: readonly string[], kind: string) => { if (new Set(ids).size !== ids.length) throw new Error(`Duplicate ${kind} identity.`); };
  unique(song.voices.map(v => v.id), 'voice'); unique(song.cues.map(c => c.id), 'cue'); unique(song.takes.map(t => t.id), 'take'); unique(song.selections.map(s => s.id), 'selection');
  unique(song.chart.bars.map(bar => String(bar.column)), 'chart column');
  unique(song.parts.map(part => part.id), 'part'); unique(song.parts.map(part => String(part.profile)), 'effect profile');
  const sourceValid = (source: typeof SourceRefSchema.Type) => source.sheetId === song.source.sheetId && /^[A-Z]+[1-9]\d*$/.test(source.a1);
  if (song.preflight) {
    const { referenceSource, referenceMidi } = song.preflight;
    if (referenceSource && (!sourceValid(referenceSource) || coordinate(referenceSource.a1).column > song.chart.leadInColumn
      || referenceMidi === null || parseStandaloneReference(referenceSource.text) !== referenceMidi))
      throw new Error('Reference note disagrees with its authored lead-in.');
    if ((preparation.length > 0 && song.notationVersion !== 'terse-v2') || (!preparation.length && !referenceSource) || preparation.length > 4
      || preparedTakeIds.size !== preparation.length || new Set(preparation.map(entry => entry.buttonId)).size !== preparation.length
      || song.noteBanks?.some(bank => bank.capture?.requiredBeforeStart)) throw new Error('Invalid pre-song capture sequence.');
    let previousRow = 0;
    for (const [index, entry] of preparation.entries()) {
      const parsed = parsePreflightCue(entry.source.text, beats);
      const take = song.takes.find(take => take.id === entry.takeId);
      const arm = song.cues.find(cue => cue.id === take?.armCueId);
      const commit = song.cues.find(cue => cue.id === take?.commitCueId);
      const { column, row } = coordinate(entry.source.a1);
      if (!parsed || !sourceValid(entry.source) || column !== song.chart.leadInColumn || row <= previousRow
        || (parsed.referenceMidi !== (index === 0 && !referenceSource ? referenceMidi : null))
        || entry.source.text.trim() !== song.chart.leadInCues[entry.buttonId]
        || !take || take.sourceName !== parsed.sourceName || take.retention !== 'variant' || take.phraseAnchorTakeId !== take.id
        || !samePoint(take.begin, { bar: parsed.beat === 0 ? 1 : 0, beat: parsed.beat }) || !take.captureEnd || !samePoint(take.captureEnd, { bar: parsed.bars + 1, beat: 0 })
        || !arm || arm.kind !== 'arm' || (arm.execution.kind === 'now') !== parsed.gesture || arm.buttonId !== entry.buttonId || arm.cueBeat !== null || arm.playbackMode !== 'one-shot'
        || !commit || commit.kind !== 'commit' || commit.buttonId !== entry.buttonId || commit.cueBeat !== null || commit.launchPolicy !== 'store' || commit.playbackMode !== 'one-shot'
        || canonicalSongJson(arm.source) !== canonicalSongJson(entry.source) || canonicalSongJson(commit.source) !== canonicalSongJson(entry.source))
        throw new Error('Pre-song capture disagrees with its authored lead-in.');
      previousRow = row;
    }
  }

  for (const part of song.parts) {
    const name = (part.source.text.trim() || part.source.note.trim()).replace(/^AF\s*-\s*/, '').trim();
    if (!part.id.trim() || !sourceValid(part.source) || !name || part.name !== name) throw new Error('Invalid executable source part identity.');
    if (part.role.kind === 'pad') {
      const buttonId = part.role.buttonId;
      const index = song.voices.findIndex(voice => voice.id === part.id && voice.buttonId === buttonId);
      if (index < 0 || part.profile !== index) throw new Error('Invalid executable part binding.');
    } else if (part.profile !== (part.role.kind === 'default-live' ? 4 : 5)) throw new Error('Invalid executable live profile.');
  }
  if (song.parts.length < song.voices.length || song.parts.length > 6 || song.voices.some(voice => !song.parts.some(part => part.id === voice.id && part.role.kind === 'pad'))
    || song.parts.filter(part => part.role.kind === 'default-live').length > 1 || song.parts.filter(part => part.role.kind === 'rotation-live').length > 1) throw new Error('Invalid executable voice registry.');
  unique((song.sourceProfiles ?? []).map(profile => profile.id), 'source profile');
  unique((song.sourceProfiles ?? []).map(profile => String(profile.profile)), 'source effect profile');
  for (const profile of song.sourceProfiles ?? []) {
    const name = (profile.source.text.trim() || profile.source.note.trim()).replace(/^AF\s*-\s*/, '').trim();
    if (!profile.id.trim() || !sourceValid(profile.source) || !name || profile.name !== name || !Number.isInteger(profile.profile)
      || profile.profile < 0 || profile.profile >= 6) throw new Error('Invalid executable source profile identity.');
  }
  const profileOwners = [...song.parts, ...song.sourceProfiles ?? []];
  for (const owner of profileOwners) if (profileOwners.some(other => other !== owner
    && (other.profile === owner.profile || other.id === owner.id || other.source.a1 === owner.source.a1)
    && (other.id !== owner.id || other.profile !== owner.profile || canonicalSongJson(other.source) !== canonicalSongJson(owner.source) || other.name !== owner.name))) throw new Error('Conflicting executable source profile ownership.');
  if (song.rotation) {
    if (!song.parts.some(part => part.id === song.rotation?.voiceId && part.role.kind === 'rotation-live')
      || !validInactivityBeats(song.rotation.inactivityBeats)) throw new Error('Invalid executable rotation route.');
    let previousEnd = -1;
    for (const window of song.rotation.windows) {
      const begin = pointCount(window.begin, beats), end = pointCount(window.end, beats);
      if (!validPoint(window.begin, false) || !validPoint(window.end, true) || begin < previousEnd || end <= begin
        || !sourceValid(window.source) || !sourceValid(window.endSource) || window.sources.length < 1
        || window.sources.some(source => !sourceValid(source)) || window.sources[0].a1 !== window.source.a1 || window.sources.at(-1)?.a1 !== window.endSource.a1) throw new Error('Invalid executable rotation window.');
      previousEnd = end;
    }
  }
  if (song.takes.length > 28 || new Set(song.takes.map(t => t.slot)).size !== song.takes.length) throw new Error('Invalid prepared take resource count or slot identity.');
  for (const take of song.takes) {
    const sourceVoiceId = take.sourceVoiceId ?? take.voiceId;
    const profile = take.profile ?? song.voices.findIndex(voice => voice.id === take.voiceId);
    if (!Number.isInteger(profile) || profile < 0 || profile >= 6
      || ![...song.parts, ...song.sourceProfiles ?? []].some(source => source.id === sourceVoiceId && source.profile === profile)) throw new Error('Invalid executable source effect profile.');
    if (!song.voices.some(v => v.id === take.voiceId) || !take.captureEnd || !take.loopEnd || !take.groupId || take.gain === null || !validGain(take.gain)
      || take.retention === 'unresolved' || take.slot < 4 || take.slot >= 32 || !(validPoint(take.begin, false) || take.begin.bar === 0 && validBeat(take.begin.beat) && take.begin.beat >= beats - 1) || !validPoint(take.captureEnd, true) || !validPoint(take.loopEnd, true)
      || pointCount(take.captureEnd, beats) <= pointCount(take.begin, beats) || pointCount(take.loopEnd, beats) < pointCount(take.captureEnd, beats)) throw new Error('Invalid executable take resource.');
    const anchor = song.takes.find(candidate => candidate.id === take.phraseAnchorTakeId);
    const period = loopCounts(take, beats), anchorPeriod = anchor && loopCounts(anchor, beats);
    if (!anchor || anchor.voiceId !== take.voiceId || (anchor.sourceVoiceId ?? anchor.voiceId) !== sourceVoiceId || (anchor.profile ?? song.voices.findIndex(voice => voice.id === anchor.voiceId)) !== profile || anchor.groupId !== take.groupId || anchor.phraseAnchorTakeId !== anchor.id || !period || period !== anchorPeriod
      || anchor.phrase !== take.phrase || pointCount(take.begin, beats) < pointCount(anchor.begin, beats)
      || Math.round((pointCount(take.begin, beats) - pointCount(anchor.begin, beats)) * 960) % Math.round(period * 960) !== 0) throw new Error('Invalid executable phrase group or loop period.');
  }
  unique(song.readyLayerAnchorIds ?? [], 'ready layer anchor');
  for (const id of readyLayerAnchors) {
    if (!song.takes.some(take => take.id === id && take.phraseAnchorTakeId === id)
      || song.takes.some(take => take.phraseAnchorTakeId === id && (take.retention !== 'layer'
        || !completeCapturedBars(take, beats, true) || !take.captureEnd || !take.loopEnd
        || !samePoint(take.captureEnd, take.loopEnd)))) throw new Error('Invalid ready layer group.');
  }
  for (const selection of song.selections) {
    if (!selection.takeIds.length || selection.takeIds.length !== selection.gains.length || new Set(selection.takeIds).size !== selection.takeIds.length
      || selection.gains.some(gain => !validGain(gain)) || selection.takeIds.some(id => !song.takes.some(t => t.id === id && t.voiceId === selection.voiceId && t.groupId === selection.groupId))) throw new Error('Invalid executable take selection.');
    if (selection.window.kind === 'sustain' && (selection.takeIds.length !== 1 || song.playback.some(cue => cue.selectionId === selection.id)
      || song.cues.some(cue => cue.selectionId === selection.id && (cue.kind !== 'play' || !['held', 'gated'].includes(cue.playbackMode))))) throw new Error('Invalid automatic sustain selection.');
    if (selection.window.kind === 'sustain' && selection.window.knobExpression
      && !song.cues.some(cue => cue.selectionId === selection.id && cue.kind === 'play' && cue.playbackMode === 'gated')) {
      throw new Error('Knob expression requires a gated sustain cue.');
    }
    if (selection.window.kind === 'sustain' && selection.window.rockGuitar) {
      const take = song.takes.find(take => take.id === selection.takeIds[0]);
      if (!selection.window.knobExpression || !song.cues.some(cue => cue.id === take?.commitCueId && cue.playbackMode === 'loop'))
        throw new Error('Rock guitar requires a loop source with an expressive gated sustain.');
    }
    if (selection.window.kind === 'prefix') {
      const take = song.takes.find(take => take.id === selection.takeIds[0]);
      const end = selection.window.endCount;
      if (selection.takeIds.length !== 1 || !take?.captureEnd || !take.loopEnd || end <= 0 || !Number.isInteger(end * 960)
        || end >= pointCount(take.captureEnd, beats) - pointCount(take.begin, beats)
        || end >= pointCount(take.loopEnd, beats) - pointCount(take.begin, beats)) throw new Error('Invalid executable selection source window.');
    }
    if (selection.window.kind === 'intro-loop') {
      const take = song.takes.find(take => take.id === selection.takeIds[0]);
      const { repeatBeginCount, endCount, overlapFinalEighth } = selection.window;
      if (selection.takeIds.length !== 1 || !take?.captureEnd || take.phraseAnchorTakeId !== take.id
        || song.takes.some(other => other.id !== take.id && other.groupId === take.groupId)
        || repeatBeginCount < 0 || endCount <= repeatBeginCount
        || [repeatBeginCount, endCount].some(count => !Number.isInteger(count / beats))
        || !validRepeatCapture(take, beats, endCount, overlapFinalEighth)
        || song.playback.some(cue => cue.selectionId === selection.id)
        || song.cues.some(cue => cue.selectionId === selection.id && cue.kind !== 'stop' && cue.playbackMode !== 'loop')
      ) throw new Error('Invalid executable intro and repeat range.');
    }
    if (selection.window.kind === 'slice') {
      const { beginCount, endCount, loopCounts } = selection.window;
      const members = selection.takeIds.map(id => song.takes.find(take => take.id === id));
      const anchor = members[0]?.phraseAnchorTakeId;
      const ready = anchor !== undefined && readyLayerAnchors.has(anchor);
      if ((ready ? loopCounts !== endCount - beginCount || [beginCount, endCount].some(value => !Number.isInteger(value / beats)) : members.length !== 1)
        || beginCount < 0 || endCount <= beginCount || loopCounts < endCount - beginCount
        || [beginCount, endCount, loopCounts].some(value => !Number.isInteger(value * 960))
        || members.some(take => !take?.captureEnd || !take.loopEnd || take.phraseAnchorTakeId !== anchor
          || endCount > pointCount(take.captureEnd, beats) - pointCount(take.begin, beats)
          || beginCount + loopCounts > pointCount(take.loopEnd, beats) - pointCount(take.begin, beats))) throw new Error('Invalid executable capture slice.');
    }
  }
  for (const cue of song.cues) {
    if (cue.bar < 0 || cue.bar > bars || cue.cueBeat !== null && !validBeat(cue.cueBeat)
      || cue.execution.kind === 'beat' && !validBeat(cue.execution.beat)) throw new Error('Invalid executable cue timing.');
    if (cue.guaranteedStop && !canGuaranteeStop(cue)) throw new Error('A guaranteed stop needs a written stop beat or a next-bar boundary.');
    if (!isPreparationCue(cue) && cue.bar === 0 && (cue.kind === 'arm' || cue.kind === 'commit-arm') && cue.execution.kind !== 'next-bar' && !isCountInPickup(cue, beats)) throw new Error('Count-in capture must start on the final count or at the next bar.');
    if (cue.playbackMode === 'quantized-one-shot') {
      const selection = song.selections.find(candidate => candidate.id === cue.selectionId);
      if (cue.groupId !== null) {
        const companions = song.cues.filter(candidate => candidate.groupId === cue.groupId && candidate.id !== cue.id);
        const [arm] = companions;
        if (companions.length !== 1 || arm.kind !== 'arm' || arm.bar !== cue.bar || arm.cueBeat !== cue.cueBeat
          || arm.buttonId !== cue.buttonId || arm.execution.kind !== 'beat' || arm.execution.barOffset
          || cue.cueBeat === null || arm.execution.beat <= cue.cueBeat)
          throw new Error('A grouped quantized play needs one later capture in the same bar.');
      }
      if (cue.kind !== 'play' || cue.bar === 0 || cue.execution.kind !== 'beat' || cue.execution.barOffset
        || cue.execution.beat !== cue.cueBeat || selection?.window.kind !== 'full' || selection.takeIds.length !== 1)
        throw new Error('Invalid quantized one-shot cue.');
    }
    if (cue.selectionId !== null && !isPreparationCue(cue) && cue.playbackMode !== 'quantized-one-shot') {
      const selection = song.selections.find(selection => selection.id === cue.selectionId);
      if (selection?.takeIds.some(id => preparedTakeIds.has(id))
        && !(isImmediatePreflightPlay(cue) && selection.window.kind === 'full' && selection.takeIds.length === 1
          && preparation.some(entry => entry.takeId === selection.takeIds[0] && entry.buttonId === cue.buttonId))) {
        throw new Error('Pre-song captures need quantized playback or an ungrouped, named one-shot on their recording pad.');
      }
    }
    if (cue.tempoBeatHint && (cue.kind !== 'play' || cue.execution.kind !== 'now' || cue.cueBeat !== 0)
      || cue.captureTail !== 'none' && cue.kind !== 'commit') throw new Error('Invalid executable compound cue.');
    if ((cue.kind === 'arm' || cue.kind === 'commit-arm') && cue.takeId === null
      || (cue.kind === 'commit' || cue.kind === 'commit-arm') && cue.commitTakeId === null
      || cue.kind === 'play' && cue.selectionId === null) throw new Error('Invalid executable cue resource.');
    if (!song.voices.some(v => v.id === cue.voiceId)
      || (cue.kind === 'arm' || cue.kind === 'commit' || cue.kind === 'commit-arm') && !song.voices.some(v => v.id === cue.voiceId && v.buttonId === cue.buttonId)
      || cue.takeId !== null && !song.takes.some(t => t.id === cue.takeId && t.voiceId === cue.voiceId)
      || cue.commitTakeId !== null && !song.takes.some(t => t.id === cue.commitTakeId && t.voiceId === cue.voiceId)
      || cue.selectionId !== null && !song.selections.some(s => s.id === cue.selectionId && s.voiceId === cue.voiceId)) throw new Error('Invalid executable cue reference.');
    if (cue.commitTakeId !== null && cue.sourceName !== null && song.takes.find(take => take.id === cue.commitTakeId)?.sourceName !== cue.sourceName) throw new Error('Named commit source disagrees with its recording.');
    if ((cue.kind === 'arm' || cue.kind === 'commit-arm') !== (cue.takeId !== null)
      || (cue.kind === 'commit' || cue.kind === 'commit-arm') !== (cue.commitTakeId !== null)
      || (cue.kind === 'arm' && cue.selectionId !== null)
      || ((cue.kind === 'commit' || cue.kind === 'commit-arm') && cue.selectionId === null)
      || (cue.kind === 'play' && cue.selectionId === null)) throw new Error('Invalid executable capture cue kind.');
  }
  for (const take of song.takes) {
    const arms = song.cues.filter(cue => cue.takeId === take.id);
    const commits = song.cues.filter(cue => cue.commitTakeId === take.id);
    const arm = arms[0], commit = commits[0];
    const capturedCounts = take.captureEnd ? pointCount(take.captureEnd, beats) - pointCount(take.begin, beats) : null;
    if (arms.length !== 1 || commits.length !== 1 || arm.id !== take.armCueId || commit.id !== take.commitCueId
      || cueBoundary(arm).bar !== take.begin.bar || cueBoundary(arm).beat !== take.begin.beat
      || !take.captureEnd || !take.loopEnd || !samePoint(cueBoundary(commit), take.captureEnd)
      || song.notationVersion === 'terse-v2' && commit.captureTail === 'silence-to-bar-end' && (take.periodCounts !== undefined || commit.playbackMode !== 'loop')
      || !(take.periodCounts !== undefined ? take.periodCounts > 0 && Number.isInteger(take.periodCounts * 960) && Math.abs(pointCount(take.loopEnd, beats) - pointCount(take.begin, beats) - take.periodCounts) < 1e-8 : samePoint(take.loopEnd, commit.captureTail === 'silence-to-bar-end' ? { bar: take.captureEnd.bar + 1, beat: 0 } : take.captureEnd))
      || !song.selections.some(selection => selection.id === commit.selectionId && selection.takeIds.includes(take.id)
        && (selection.window.kind === 'full' || selection.window.kind === 'intro-loop' || selection.window.kind === 'slice'
          && (readyLayerAnchors.has(take.phraseAnchorTakeId) || selection.window.endCount === capturedCounts
            && selection.window.beginCount === selection.window.endCount - beats && selection.window.loopCounts === beats)))) {
      throw new Error('Invalid executable capture graph.');
    }
  }
  if (song.playback.some(p => p.bar < 1 || p.bar > bars || !song.selections.some(s => s.id === p.selectionId && s.voiceId === p.voiceId && !s.takeIds.some(id => preparedTakeIds.has(id))))) throw new Error('Invalid executable playback reference.');
  let previousKnobCue = -1;
  for (const cue of song.knobCues ?? []) {
    const parsed = parseKnobCue(cue.source.text, beats);
    const position = pointCount(cue.at, beats);
    if (!validPoint(cue.at, false) || position <= previousKnobCue || !parsed || parsed.beat !== cue.at.beat || parsed.direction !== cue.direction
      || cue.source.sheetId !== song.source.sheetId || coordinate(cue.source.a1).column !== song.chart.bars[cue.at.bar - 1]?.column
      || !cue.voiceIds.length || new Set(cue.voiceIds).size !== cue.voiceIds.length || cue.voiceIds.some(id => !song.voices.some(voice => voice.id === id))
      || (cue.execution !== 'now' && cue.at.bar >= bars)
      || (cue.execution === 'guaranteed-next-bar' && cue.action !== 'resume')) throw new Error('Invalid authored knob cue.');
    previousKnobCue = position;
  }
  if (song.noteBanks) {
    const buttons = new Set<string>(), captureSlots = new Set<number>();
    const authoredCapture = song.noteBanks.find(bank => bank.capture?.target)?.capture;
    if (song.noteBanks.reduce((count, bank) => count + bank.notes.length, 0) > PF.MAX_EVENTS)
      throw new Error('Manual note count exceeds the executable limit.');
    for (const bank of song.noteBanks) {
      if (bank.onPress) {
        const { slot, after } = bank.onPress;
        if (!authoredCapture?.requiredBeforeStart || !authoredCapture.slots.includes(slot)
          || (after && (after.buttonId === bank.buttonId || !authoredCapture.slots.includes(after.slot)
            || !song.noteBanks.some(other => other.buttonId === after.buttonId && other.onPress))))
          throw new Error('Invalid pad-triggered note assignment.');
      }
      if (buttons.has(bank.buttonId) || bank.toleranceMs < 0 || bank.toleranceMs > 100 || !bank.notes.length) throw new Error('Invalid manual note bank.');
      buttons.add(bank.buttonId);
      if (bank.capture) {
        const capture = bank.capture;
        if (!validNoteCapture(capture) || capture.slots.some(slot => captureSlots.has(slot))
          || (authoredCapture && capture !== authoredCapture)
          || bank.notes.some(note => !capture.slots.includes(note.slot))
          || capture.slots.some(slot => song.externalSamples?.some(sample => sample.slot === slot))) throw new Error('Invalid note bank capture order or slot ownership.');
        for (const slot of capture.slots) captureSlots.add(slot);
      }
      let previous = -1;
      for (const note of bank.notes) {
        const at = pointCount(note.at, beats);
        if (note.slot < 0 || note.slot > 63 || !validPoint(note.at, false) || at <= previous)
          throw new Error('Invalid manual note order.');
        if (authoredCapture && !authoredCapture.slots.includes(note.slot))
          throw new Error('Manual note slot is missing from the authored capture order.');
        previous = at;
      }
    }
  }
  if (song.externalSamples) {
    const slots = new Set<number>();
    let windowCount = 0;
    for (const sample of song.externalSamples) {
      if (!Number.isInteger(sample.slot) || sample.slot < 0 || sample.slot > 63 || slots.has(sample.slot)
        || !sample.voiceId.trim()) throw new Error('Invalid external sample chart binding.');
      let previousEnd = -1;
      for (const window of [sample, ...sample.additionalWindows ?? []]) {
        const begin = pointCount(window.begin, beats), end = pointCount(window.end, beats);
        if (++windowCount > PF.MAX_EVENTS || !validPoint(window.begin, false) || !validPoint(window.end, true)
          || begin < previousEnd || end <= begin) throw new Error('Invalid external sample chart window.');
        previousEnd = end;
      }
      if (song.noteBanks?.some(bank => bank.notes.some(note => note.slot === sample.slot))) throw new Error('External sample and note bank cannot own the same slot.');
      if (sample.asset) decodeExternalSampleWav(sample.asset);
      slots.add(sample.slot);
    }
  }
  const selectionReady = (id: string, point: typeof PointSchema.Type) => song.selections.find(selection => selection.id === id)?.takeIds.every(id => {
    const end = song.takes.find(take => take.id === id)?.captureEnd;
    return end && (preparedTakeIds.has(id) || end.bar * beats + end.beat <= point.bar * beats + point.beat);
  });
  if (song.cues.some(cue => cue.selectionId !== null && !selectionReady(cue.selectionId, cueBoundary(cue)))
    || song.playback.some(playback => !selectionReady(playback.selectionId, { bar: playback.bar, beat: 0 }))) throw new Error('An executable selection cannot precede its captures.');
  const followed = new Set<string>();
  if ([...song.followTracks ?? [], ...song.loopFollowTracks ?? [], ...song.rhythmFollowTracks ?? []].reduce((total, track) => total + track.events.length, 0) > PF.MAX_EVENTS)
    throw new Error('Too many compiled follow events.');
  for (const track of song.followTracks ?? []) {
    const markers = (song.authoredCues ?? []).filter(cell => cell.buttonId === track.buttonId)
      .flatMap(cell => cell.actions.filter(isFollowMarker).map(action => ({ action, at: writtenFollowAt(cell.bar, action) })));
    const releases = markers.filter(({ action }) => action.operation === 'x');
    const final = track.events.at(-1);
    const seam = followBeat(track.source.text, beats);
    const captures = song.takes.filter(take => take.voiceId === track.voiceId);
    if (song.notationVersion !== 'terse-v2' || followed.has(track.voiceId)
      || song.playback.some(event => event.voiceId === track.voiceId)
      || !song.voices.some(voice => voice.id === track.voiceId && voice.buttonId === track.buttonId)
      || track.source.sheetId !== song.source.sheetId || coordinate(track.source.a1).column !== song.chart.leadInColumn
      || song.chart.leadInCues[track.buttonId] !== track.source.text.trim()
      || seam === null || captures.length !== 1 || track.events.length < 2
      || final?.selectionId !== null || releases.length !== 1
      || !releases[0].at || !samePoint(releases[0].at, final.at)
      || markers.some(({ action, at }) => action.operation === 'p' && (!at || !track.events.some(event => event.selectionId && samePoint(at, event.at)))))
      throw new Error('Invalid compiled follow track.');
    followed.add(track.voiceId);
    if (track.events.some(({ at, selectionId, lowPass }, index) => {
      if (lowPass || !validPoint(at, false) || (index > 0 && pointCount(at, beats) <= pointCount(track.events[index - 1].at, beats))) return true;
      if (selectionId === null) return false;
      const slice = song.selections.find(candidate => candidate.id === selectionId);
      return at.beat !== seam || slice?.voiceId !== track.voiceId || slice.window.kind !== 'slice'
        || slice.takeIds.length !== 1 || slice.takeIds[0] !== captures[0].id || !selectionReady(selectionId, at);
    })) throw new Error('Invalid compiled follow event.');
  }
  for (const track of song.loopFollowTracks ?? []) {
    const { column, row } = coordinate(track.source.a1);
    if (song.notationVersion !== 'terse-v2' || followed.has(track.voiceId) || !sourceValid(track.source)
      || track.source.text.trim() !== 'follow' || column > song.chart.leadInColumn
      || (column === song.chart.leadInColumn && song.chart.leadInCues[track.buttonId] !== 'follow')
      || song.playback.some(event => event.voiceId === track.voiceId)
      || !song.voices.some(voice => voice.id === track.voiceId && voice.buttonId === track.buttonId)
      || !song.cues.some(cue => cue.voiceId === track.voiceId && cue.kind === 'arm' && coordinate(cue.source.a1).row === row)
      || !track.events[0]?.selectionId) throw new Error('Invalid compiled loop follow track.');
    followed.add(track.voiceId);
    if (track.events.some(({ at, selectionId, lowPass }, index) => {
      const previous = track.events[index - 1];
      if (!validPoint(at, false) || at.beat !== 0 || (lowPass && selectionId === null) || (previous
        && (previous.at.bar >= at.bar || (previous.selectionId === selectionId && previous.lowPass === lowPass)))) return true;
      if (selectionId === null) return false;
      const selection = song.selections.find(candidate => candidate.id === selectionId);
      const take = song.takes.find(take => take.id === selection?.takeIds[0]);
      const commit = song.cues.find(cue => cue.id === take?.commitCueId);
      return !take || !selection || selection.voiceId !== track.voiceId || selection.takeIds.length !== 1
        || preparedTakeIds.has(take.id) || commit?.selectionId !== selectionId || commit.playbackMode !== 'loop'
        || !loopFollowBody(take, selection.window, beats) || !selectionReady(selectionId, at);
    }) || loopFollowConflict(track, song.cues, beats)) throw new Error('Invalid compiled loop follow event.');
  }
  for (const track of song.rhythmFollowTracks ?? []) {
    const { row, column } = coordinate(track.source.a1);
    const captures = song.takes.filter(take => take.voiceId === track.voiceId);
    const [take] = captures;
    const commit = song.cues.find(cue => cue.id === take?.commitCueId);
    if (song.notationVersion !== 'terse-v2' || followed.has(track.voiceId) || !sourceValid(track.source)
      || track.source.text.trim() !== 'follow' || column !== song.chart.leadInColumn || song.chart.leadInCues[track.buttonId] !== 'follow'
      || !song.voices.some(voice => voice.id === track.voiceId && voice.buttonId === track.buttonId)
      || song.playback.some(event => event.voiceId === track.voiceId) || captures.length !== 1 || !take
      || preparedTakeIds.has(take.id) || commit?.launchPolicy !== 'store' || !track.events.length
      || !song.cues.some(cue => cue.voiceId === track.voiceId && cue.kind === 'arm' && coordinate(cue.source.a1).row === row))
      throw new Error('Invalid compiled rhythm follow track.');
    followed.add(track.voiceId);
    const selectionId = track.events[0].selectionId;
    const hit = song.selections.find(selection => selection.id === selectionId);
    if (!hit || hit.voiceId !== track.voiceId || hit.takeIds.length !== 1 || hit.takeIds[0] !== take.id || hit.window.kind !== 'slice'
      || track.events.some((event, index) => event.selectionId !== selectionId || event.lowPass || !validPoint(event.at, false)
        || !selectionReady(hit.id, event.at) || index > 0 && pointCount(event.at, beats) <= pointCount(track.events[index - 1].at, beats)))
      throw new Error('Invalid compiled rhythm follow event.');
  }
  if (overlappingCaptures(song.takes.filter(take => !preparedTakeIds.has(take.id)), beats).length) throw new Error('Executable recording intervals must not overlap. Future arming may overlap an earlier recording.');
  const edges = resolveEdgeCues(song, message => { throw new Error(message); });
  if (song.notationVersion !== 'terse-v2' && (edges.releaseCapturePairs.length || edges.playbackPairs.length))
    throw new Error('Release capture and paired playback require terse-v2.');
  if (canonicalSongJson(song.releaseCapturePairs ?? []) !== canonicalSongJson(edges.releaseCapturePairs)
    || canonicalSongJson(song.playbackPairs ?? []) !== canonicalSongJson(edges.playbackPairs)) throw new Error('Authored edge cues disagree with compiled pairs.');
  const pitched = new Set<string>();
  for (const pitch of song.samplePitches ?? []) {
    const key = `${pitch.buttonId}/${pointCount(pitch.at, beats)}`;
    const location = coordinate(pitch.source.a1);
    if (song.notationVersion !== 'terse-v2' || pitched.has(key) || pitch.midi < 0 || pitch.midi > 127
      || pitch.source.sheetId !== song.source.sheetId
      || !song.voices.some(voice => voice.buttonId === pitch.buttonId && voice.arrangementRow === location.row)
      || song.chart.bars.find(bar => bar.bar === pitch.at.bar)?.column !== location.column
      || !sampledNotes(pitch.source.text, beats).some(note => note.beat === pitch.at.beat && note.midi === pitch.midi)
      || !samplePitchPlayback(song, pitch)) throw new Error('Invalid pitched sample playback.');
    pitched.add(key);
  }
  return song;
}

function canonical(value: Schema.MutableJson): string {
  if (typeof value === 'string') return JSON.stringify(value.replace(/\r\n?/g, '\n'));
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
export function canonicalSongJson(value: unknown): string {
  return canonical(Schema.decodeUnknownSync(Schema.MutableJson)(value)) + '\n';
}
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalSongJson(value));
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}
function coordinate(a1: string): { row: number; column: number } {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(a1);
  if (!match) throw new Error(`Invalid mapped cell ${a1}`);
  const column = Array.from(match[1]).reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
  return { row: Number(match[2]), column };
}
function at(values: readonly (readonly string[])[], row: number, column: number): string { return values[row - 1]?.[column - 1] ?? ''; }
type Action = Pick<CompiledCue, keyof typeof ActionFields>;
/** Explicit boundary migration; archived notation is never interpreted downstream. */
function migrateDycCue(text: string): { text: string; captureTail: Action['captureTail']; tempoBeatHint: 0 | 1 } {
  if (text === 'clb') return { text: 'c', captureTail: 'none', tempoBeatHint: 0 };
  if (text === '1p*') return { text: '1p', captureTail: 'none', tempoBeatHint: 1 };
  return { text, captureTail: /^[1-9]c[1-9]$/.test(text) ? 'silence-to-bar-end' : 'none', tempoBeatHint: 0 };
}
function isFollowMarker(cue: SheetCue): boolean {
  return cue.operation === 'p' || cue.operation === 'x';
}
function writtenFollowAt(bar: number, cue: SheetCue) {
  if (cue.execution.kind === 'next-bar') return { bar: bar + 1, beat: 0 };
  if (cue.execution.kind === 'beat') return { bar: bar + cue.execution.barOffset, beat: cue.execution.beat };
  return null;
}
function markedFollowArm(text: string, beats: number) {
  const match = /^follow\s+(r[1-9]\d*[e&a]?)$/.exec(text.trim());
  if (!match) return undefined;
  const token = match[1];
  const parsed = parseSheetCues(token, beats);
  const action = parsed.kind === 'parsed' ? parsed.actions[0] : undefined;
  return action?.execution.kind === 'beat' && action.execution.beat >= beats - 1
    ? { token, beat: action.execution.beat } : undefined;
}
function followBeat(text: string, beats: number): number | null {
  const arm = markedFollowArm(text, beats);
  if (arm) return arm.beat;
  const match = /^follow\(([1-9]\d*)([e&a]?)\)$/.exec(text.trim());
  if (!match) return null;
  const fraction = { e: .25, '&': .5, a: .75 }[match[2]] ?? 0;
  const beat = Number(match[1]) - 1 + fraction;
  return beat < beats ? beat : null;
}
function lowerSheetCue(cue: SheetCue): Action {
  const execution: Execution = cue.execution.kind !== 'beat' ? cue.execution
    : cue.execution.barOffset === 1 && cue.execution.beat === 0 ? { kind: 'next-bar' }
    : { kind: 'beat', beat: cue.execution.beat, ...(cue.execution.barOffset ? { barOffset: cue.execution.barOffset } : {}) };
  const fields = { cueBeat: cue.pressBeat, execution, captureTail: cue.padToBarEnd ? 'silence-to-bar-end' : 'none', tempoBeatHint: 0 } satisfies Omit<Action, 'kind'>;
  if (cue.operation === 'pp') throw new Error('Paired playback does not lower to an ordinary cue.');
  const kinds = { r: 'arm', ru: 'arm', c: 'commit', cr: 'commit-arm', cx: 'commit', x: 'stop', p: 'play', po: 'play', h: 'play', g: 'play' } satisfies Record<Exclude<SheetCue['operation'], 'pp'>, Action['kind']>;
  return { ...fields, kind: kinds[cue.operation] };
}
export function parseArrangementHits(text: string, beatsPerBar = 4): number[] | null {
  const value = text.trim().replace(/'$/, '');
  if (!value) return [];
  let anchor: number | null = null;
  let index = 0;
  const hits: number[] = [];
  while (index < value.length) {
    const anchored = /^\(([1-9]\d*)\)/.exec(value.slice(index));
    if (anchored) { anchor = Number(anchored[1]) - 1; index += anchored[0].length; continue; }
    const numbered = /^([1-9])/.exec(value.slice(index));
    if (numbered) { anchor = Number(numbered[1]) - 1; hits.push(anchor); index += numbered[0].length; continue; }
    const char = value[index++];
    if (/\s/.test(char)) continue;
    if (char !== 'e' && char !== '&' && char !== 'a') return null;
    if (anchor === null) return null;
    hits.push(anchor + (char === 'e' ? .25 : char === '&' ? .5 : .75));
  }
  return hits.every((beat, i) => beat >= 0 && beat < beatsPerBar && (i === 0 || beat > hits[i - 1])) ? hits : null;
}
function parseKnobCue(text: string, beats: number) {
  const match = /^(.*?)s\((cw|ccw)\)$/.exec(text.trim());
  if (!match) return null;
  const hits = parseArrangementHits(match[1], beats);
  if (hits?.length !== 1) return null;
  const direction: typeof KnobCueSchema.Type.direction = match[2] === 'cw' ? 'cw' : 'ccw';
  return { beat: hits[0], direction };
}
function normalizedPhrase(text: string): string { return text.trim().replace(/'/g, '').replace(/\s+/g, ' '); }

function loopFollowBody(take: CompiledTake, window: typeof SelectionWindowSchema.Type, beats: number) {
  if (!take.sourceName || take.retention !== 'variant' || take.phraseAnchorTakeId !== take.id
    || !take.captureEnd || !take.loopEnd) return;
  if (window.kind === 'full' && completeCapturedBars(take, beats, true) && samePoint(take.captureEnd, take.loopEnd)) {
    const pickup = Number(take.begin.beat > 0);
    return { first: take.begin.bar + pickup, end: take.captureEnd.bar + pickup };
  }
  if (window.kind !== 'intro-loop' || (take.begin.beat !== 0 && !window.overlapFinalEighth)) return;
  const first = take.begin.bar + Number(Boolean(window.overlapFinalEighth)) + window.repeatBeginCount / beats;
  const end = first + (window.endCount - window.repeatBeginCount) / beats;
  if (Number.isInteger(first) && Number.isInteger(end) && end > first && end <= take.captureEnd.bar) return { first, end };
}

function loopFollowConflict(track: typeof FollowTrackSchema.Type, cues: readonly CompiledCue[], beats: number) {
  return cues.find(cue => {
    if (cue.voiceId !== track.voiceId || cue.kind === 'arm'
      || (cue.kind === 'commit' || cue.kind === 'commit-arm') && cue.launchPolicy === 'store') return false;
    const boundary = cueBoundary(cue);
    const destination = boundary.bar + Number(cue.kind === 'commit' && boundary.beat >= beats - 1);
    const selectionId = track.events.findLast(event => event.at.bar <= destination)?.selectionId ?? null;
    if (cue.kind === 'stop') return selectionId !== null && (cue.selectionId === null || cue.selectionId === selectionId);
    return cue.selectionId !== selectionId || cue.playbackMode !== 'loop';
  });
}

export async function compileSheetsSong(sourceInput: unknown, mappingInput: unknown): Promise<CompiledSong> {
  const source = Schema.decodeUnknownSync(SongSourceSchema)(sourceInput);
  const mapping = decodeSongMapping(mappingInput);
  const diagnostics: SongDiagnostic[] = [];
  const ref = (row: number, column: number): typeof SourceRefSchema.Type => {
    const a1 = columnName(column) + row;
    return { sheetId: source.sheetId, a1, text: at(source.values, row, column), note: source.notes[a1] ?? '' };
  };
  const issue = (code: string, message: string, location: typeof SourceRefSchema.Type, severity: SongDiagnostic['severity'] = 'error', owner = 'Performance Engine') => diagnostics.push({ severity, code, message, owner, source: location });
  if (mapping.spreadsheetId !== source.spreadsheetId || mapping.sheetId !== source.sheetId || mapping.sheetName !== source.sheetName) issue('source-identity', 'The mapping worksheet identity does not match the frozen source.', ref(1, 1));
  if (!(mapping.meter.numerator === 4 && mapping.meter.denominator === 4 || mapping.meter.numerator === 6 && mapping.meter.denominator === 8)) issue('meter', 'This native capability supports dominant 4/4 or 6/8. Other meter declarations need an engine capability before execution.', ref(3, 2));
  if (mapping.startBar !== 1 || mapping.endBar < 1 || mapping.endBar > 4096) issue('range', 'The first compiled range must start at bar 1 and contain at most 4096 bars.', ref(mapping.barRow, 1));
  if (mapping.sourceBindings) {
    const names = new Set<string>(), defaults = new Set<string>();
    for (const binding of mapping.sourceBindings) {
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(binding.sourceName) || names.has(binding.sourceName)
        || binding.default && defaults.has(binding.buttonId)) issue('source-binding', 'Source names must be unique and each button can have one default source.', ref(1, 1));
      const control = mapping.controls.find(control => control.buttonId === binding.buttonId);
      if (binding.profile !== undefined && (!Number.isInteger(binding.profile) || binding.profile < 0 || binding.profile >= 6)) issue('source-profile', 'Source profiles must name a prepared profile from zero through five.', ref(control?.cueRow ?? 1, 1));
      if (binding.voiceId !== undefined && binding.voiceId !== control?.voiceId && binding.profile === undefined)
        issue('source-effects-capability', `Source ${binding.sourceName} belongs to ${binding.voiceId}; bind its independent prepared effect profile before execution.`, ref(control?.cueRow ?? 1, 1));
      names.add(binding.sourceName);
      if (binding.default) defaults.add(binding.buttonId);
    }
  }
  if (mapping.controls.length > 4 || new Set(mapping.controls.map(c => c.buttonId)).size !== mapping.controls.length || new Set(mapping.controls.map(c => c.voiceId)).size !== mapping.controls.length) issue('bindings', 'Map up to four distinct input buttons to distinct source voices.', ref(1, 1));
  if (new Set(mapping.overrides.map(o => o.a1)).size !== mapping.overrides.length) issue('duplicate-override', 'Each source cell can have only one explicit override.', ref(1, 1));
  if (new Set(mapping.capturePolicies.map(p => p.voiceId)).size !== mapping.capturePolicies.length) issue('duplicate-capture-policy', 'Each voice can have only one capture retention policy.', ref(1, 1));
  if (mapping.cueWindow === null) issue('cue-window', 'Specify the approved early/late cue window before loading this song.', ref(mapping.barRow, 1));
  else if ([mapping.cueWindow.earlyMs, mapping.cueWindow.lateMs].some(value => value < 0 || value > 100)) issue('cue-window', 'Cue windows must be finite milliseconds from 0 through 100; equal-distance ties reject.', ref(mapping.barRow, 1));
  const titleCell = coordinate(mapping.titleCell), bpmCell = coordinate(mapping.bpmCell);
  const title = at(source.values, titleCell.row, titleCell.column).trim();
  const writtenBpm = Number(at(source.values, bpmCell.row, bpmCell.column));
  const bpm = mapping.bpmUnit === 'quarter' ? writtenBpm * mapping.meter.denominator / 4 : writtenBpm;
  if (!title) issue('title', 'The title cell is empty.', ref(titleCell.row, titleCell.column));
  if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) issue('bpm', 'The initial reference tempo must be 40..240 BPM in chart counts.', ref(bpmCell.row, bpmCell.column));
  const columns = new Map<number, number>();
  const barRow = source.values[mapping.barRow - 1] ?? [];
  const prelude = mapping.prelude ?? [];
  const offset = prelude.length, numberedFinalBar = mapping.endBar + offset;
  if (new Set(prelude.map(measure => measure.label)).size !== offset || numberedFinalBar > 4096)
    issue('prelude', 'Prelude labels must be unique and the complete timeline may contain at most 4096 measures.', ref(mapping.barRow, 1));
  for (const [index, measure] of prelude.entries()) {
    const matches = barRow.flatMap((label, column) => label.trim() === measure.label ? [column + 1] : []);
    if (measure.counts !== mapping.meter.numerator || matches.length !== 1 || /^\d+$/.test(measure.label)) {
      issue('prelude', 'Each prelude label must identify one explicitly declared full measure.', ref(mapping.barRow, matches[0] ?? 1)); continue;
    }
    columns.set(index + 1, matches[0]);
  }
  barRow.forEach((text, index) => {
    if (!/^\d+(?:\*| \(part\))?$/.test(text.trim())) return;
    const sourceBar = Number.parseInt(text, 10);
    if (sourceBar < mapping.startBar || sourceBar > mapping.endBar) return;
    const bar = sourceBar + offset;
    if (columns.has(bar)) issue('duplicate-bar', `Bar ${sourceBar} occurs more than once.`, ref(mapping.barRow, index + 1));
    else columns.set(bar, index + 1);
  });
  let tail: CompiledSong['tail'];
  let tailBar: number | undefined;
  if (mapping.tail) {
    const stopAllCell = 'stopAllCell' in mapping.tail ? mapping.tail.stopAllCell : null;
    const address = coordinate('stopAllCell' in mapping.tail ? mapping.tail.stopAllCell : mapping.tail.barCell);
    const location = ref(address.row, address.column);
    if ((stopAllCell ? location.text.trim() !== '1x(all)' || !/^big red button$/i.test(at(source.values, address.row, 1).trim()) : address.row !== mapping.barRow)
      || barRow[address.column - 1]?.trim() !== 'Tail' || (stopAllCell && barRow.filter(label => label.trim() === 'Tail').length !== 1)
      || address.column <= Math.max(...columns.values()) || numberedFinalBar >= 4096) {
      if (stopAllCell) issue('tail-stop', 'Bind the Big red button cell containing 1x(all) in the single Tail column after the numbered chart.', location);
      else issue('tail-binding', 'Identify the playable Tail column after the numbered chart using its bar cell.', location);
    } else {
      tailBar = numberedFinalBar + 1;
      if (stopAllCell) tail = { bar: tailBar, source: location };
      columns.set(tailBar, address.column);
    }
  }
  const finalBar = tailBar ?? numberedFinalBar;
  for (let bar = 1; bar <= Math.min(finalBar, 4096); bar++) if (!columns.has(bar)) issue('missing-bar', `Measure ${bar} is missing.`, ref(mapping.barRow, 1));
  const chronological = [...columns].sort(([a], [b]) => a - b);
  if (chronological.some(([, column], index) => index > 0 && column <= chronological[index - 1][1]))
    issue('prelude-order', 'Source columns must follow the declared prelude and numbered measures chronologically.', ref(mapping.barRow, 1));
  const terminalStops = (mapping.terminalStops ?? []).map(cell => {
    const address = coordinate(cell), text = at(source.values, address.row, address.column).trim();
    if (text !== 'x' || !mapping.controls.some(control => control.cueRow === address.row)
      || barRow[address.column - 1]?.trim() !== 'Tail' || address.column <= Math.max(...columns.values()))
      issue('terminal-stop', 'A terminal stop must be an authored x in the Tail column after the complete chart.', ref(address.row, address.column));
    return ref(address.row, address.column);
  });
  const mappedColumns = new Set([mapping.leadInColumn, ...columns.values()]);
  for (const control of mapping.controls) for (const [index, text] of (source.values[control.cueRow - 1] ?? []).entries()) {
    const column = index + 1;
    if (column > mapping.leadInColumn && !mappedColumns.has(column) && text.trim() && !terminalStops.some(stop => stop.a1 === `${columnName(column)}${control.cueRow}`)
      && !/^\d+(?:\*| \(part\))?$/.test(barRow[index]?.trim() ?? ''))
      issue('cue-timeline', `Cue belongs to ${barRow[index] || 'an uncounted column'} without an executable chart boundary. Add its explicit timeline before loading audio.`, ref(control.cueRow, column));
  }
  const sectionRow = source.values[mapping.sectionRow - 1] ?? [];
  const sections: ChartSection[] = [], bars: ChartBar[] = [];
  let section: ChartSection | null = null;
  const padRow = (column: number) => ({
    L1: mapping.controls.some(c => c.buttonId === 'L1') ? at(source.values, mapping.controls.find(c => c.buttonId === 'L1')?.cueRow ?? 1, column).trim() : '',
    L2: mapping.controls.some(c => c.buttonId === 'L2') ? at(source.values, mapping.controls.find(c => c.buttonId === 'L2')?.cueRow ?? 1, column).trim() : '',
    R1: mapping.controls.some(c => c.buttonId === 'R1') ? at(source.values, mapping.controls.find(c => c.buttonId === 'R1')?.cueRow ?? 1, column).trim() : '',
    R2: mapping.controls.some(c => c.buttonId === 'R2') ? at(source.values, mapping.controls.find(c => c.buttonId === 'R2')?.cueRow ?? 1, column).trim() : '',
  });
  let previousColumn = 0;
  for (const [bar, column] of [...columns].sort(([a], [b]) => a - b)) {
    let label = '';
    for (let c = previousColumn + 1; c <= column; c++) if (sectionRow[c - 1]?.trim()) label = sectionRow[c - 1].trim();
    previousColumn = column;
    if (bar === tailBar) label = 'Tail';
    if (label) { section = { id: `section-${bar}`, label, startBar: bar, endBar: bar }; sections.push(section); }
    if (!section) { issue('section', 'The first compiled bar needs a section label.', ref(mapping.sectionRow, column)); section = { id: `section-${bar}`, label: 'Unresolved section', startBar: bar, endBar: bar }; sections.push(section); }
    section.endBar = bar;
    if (barRow[column - 1]?.includes('(part)')) issue('partial-bar', 'Specify the short measure length before compiling this range.', ref(mapping.barRow, column));
    bars.push({ bar, ...(offset || tailBar ? { label: barRow[column - 1].trim() } : {}), column, sectionId: section.id, section: section.label, partial: barRow[column - 1]?.includes('(part)') ?? false, cues: padRow(column) });
  }
  const nameFor = (button: typeof ButtonSchema.Type) => {
    const control = mapping.controls.find(c => c.buttonId === button);
    return control ? source.notes[control.nameNoteCell]?.trim() || control.voiceId : button;
  };
  const partName = (location: typeof SourceRefSchema.Type) => (location.text.trim() || location.note.trim()).replace(/^AF\s*-\s*/, '').trim();
  const parts: CompiledPart[] = mapping.controls.map((control, profile) => {
    const noteCell = coordinate(control.nameNoteCell);
    const arrangement = ref(control.arrangementRow, 1);
    const location = arrangement.text.trim() ? arrangement : ref(noteCell.row, noteCell.column);
    const name = partName(location);
    if (!name) issue('part-label', 'A mapped voice needs a source label or note.', location);
    return { id: control.voiceId, name, source: location, role: { kind: 'pad', buttonId: control.buttonId }, profile };
  });
  for (const part of mapping.liveParts) {
    const cell = coordinate(part.labelCell), location = ref(cell.row, cell.column), name = partName(location);
    if (!name || !part.id.trim() || parts.some(existing => existing.id === part.id || existing.role.kind === part.role)) {
      issue('part-binding', 'Live parts need a source label, unique identity, and unique default or rotation role.', location);
    }
    parts.push({ id: part.id, name, source: location, role: { kind: part.role }, profile: part.role === 'default-live' ? 4 : 5 });
  }
  const sourceProfiles: NonNullable<CompiledSong['sourceProfiles']> = [];
  for (const binding of mapping.sourceBindings ?? []) {
    if (binding.profile === undefined) continue;
    const voiceId = binding.voiceId ?? mapping.controls.find(control => control.buttonId === binding.buttonId)?.voiceId;
    const existing = [...parts, ...sourceProfiles].find(part => part.id === voiceId);
    const location = binding.sourceCell ? (() => { const cell = coordinate(binding.sourceCell); return ref(cell.row, cell.column); })() : existing?.source;
    if (!voiceId || !location || !partName(location)) { issue('source-profile', 'A source effect profile needs its voice identity and source label cell.', ref(1, 1)); continue; }
    if ([...parts, ...sourceProfiles].some(part => (part.id === voiceId || part.profile === binding.profile || part.source.a1 === location.a1)
      && (part.id !== voiceId || part.profile !== binding.profile || part.source.a1 !== location.a1))) {
      issue('source-profile', 'Each prepared effect profile belongs to one source voice identity.', location); continue;
    }
    if (!existing) sourceProfiles.push({ id: voiceId, profile: binding.profile, source: location, name: partName(location) });
  }
  let rotation: CompiledSong['rotation'] = null;
  if (mapping.rotationRule) {
    const rule = mapping.rotationRule;
    rotation = { voiceId: rule.voiceId, inactivityBeats: rule.inactivityBeats, windows: [] };
    if (!parts.some(part => part.id === rule.voiceId && part.role.kind === 'rotation-live') || !validInactivityBeats(rule.inactivityBeats)
      || rule.row < 1 || mapping.deferredRows.some(deferred => deferred.row === rule.row)) issue('rotation-rule', 'Declare one rotation-live source part and a positive release grid of at most one counted beat on the 960-tick count lattice, without deferring the same row.', ref(Math.max(1, rule.row), 1));
    if (at(source.values, rule.row, mapping.leadInColumn).trim()) issue('rotation-lead-in', 'Rotation spans must begin in a song measure, after the count-in.', ref(rule.row, mapping.leadInColumn));
    let open: { begin: typeof PointSchema.Type; source: typeof SourceRefSchema.Type; sources: typeof SourceRefSchema.Type[] } | null = null;
    for (const [bar, column] of [...columns].sort(([a], [b]) => a - b)) {
      const location = ref(rule.row, column), text = location.text.replace(/\s+/g, '');
      if (!text) {
        if (open) issue('rotation-continuation', 'An open rotation span needs an explicit d continuation or closing boundary in each measure.', location);
        continue;
      }
      let remaining = text;
      while (remaining) {
        const token = /^(?:\[([1-9])d-|-([1-9])d\]|d)/.exec(remaining);
        if (!token) { issue('rotation-notation', 'Expected [Nd-, d, or -Nd] rotation-span notation.', location); break; }
        remaining = remaining.slice(token[0].length);
        const writtenBeat = Number(token[1] ?? token[2] ?? 1);
        if (writtenBeat > mapping.meter.numerator) { issue('rotation-beat', 'A rotation boundary must lie inside the declared measure.', location); continue; }
        if (token[1]) {
          if (open) { issue('rotation-overlap', 'Close the current rotation span before opening another.', location); continue; }
          open = { begin: { bar, beat: writtenBeat - 1 }, source: location, sources: [location] };
        } else if (token[2]) {
          if (!open) { issue('rotation-close', 'This rotation closing boundary has no preceding opening boundary.', location); continue; }
          const end = { bar, beat: writtenBeat - 1 };
          if (pointCount(end, mapping.meter.numerator) <= pointCount(open.begin, mapping.meter.numerator)) issue('rotation-span', 'A rotation closing boundary must follow its opening boundary.', location);
          if (open.sources.at(-1)?.a1 !== location.a1) open.sources.push(location);
          rotation.windows.push({ begin: open.begin, end, source: open.source, endSource: location, sources: open.sources });
          open = null;
        } else if (!open) issue('rotation-continuation', 'A d continuation needs an open rotation span.', location);
        else if (open.sources.at(-1)?.a1 !== location.a1) open.sources.push(location);
      }
    }
    if (open) issue('rotation-unclosed', 'This rotation span has no closing boundary inside the compiled range.', open.source);
  }
  const chart: Chart = { title, bpm: Number.isFinite(bpm) ? bpm : 0, beatsPerBar: mapping.meter.numerator, bars, sections,
    spreadsheetId: source.spreadsheetId, sheetId: source.sheetId, sheetName: source.sheetName, leadInColumn: mapping.leadInColumn,
    leadInCues: padRow(mapping.leadInColumn), controlNames: { L1: nameFor('L1'), L2: nameFor('L2'), R1: nameFor('R1'), R2: nameFor('R2') }, annotatedThroughBar: finalBar };
  const cues: CompiledCue[] = [];
  const repeatBarsByCue = new Map<string, NonNullable<SheetCue['repeatBars']>>();
  const playbackPhrasesByCue = new Map<string, NonNullable<SheetCue['playbackPhrases']>>();
  const authoredCues: (typeof AuthoredCueSchema.Type)[] = [];
  const referenceColumns = sectionRow.slice(0, mapping.leadInColumn - 1).flatMap((label, index) =>
    label.trim() === 'Tuner' ? [index + 1] : []);
  referenceColumns.push(mapping.leadInColumn);
  const standaloneReferences = referenceColumns.flatMap(column => source.values.flatMap((_row, index) => {
    const cell = ref(index + 1, column);
    const midi = parseStandaloneReference(cell.text);
    if (midi !== null) return [{ cell, midi }];
    if (cell.text.trim().startsWith('ref(') && !parsePreflightCue(cell.text, mapping.meter.numerator))
      issue('preflight-reference', 'Write a reference note such as ref(b3).', cell);
    return [];
  }));
  const [standaloneReference, duplicateReference] = standaloneReferences;
  if (duplicateReference) issue('preflight-reference', 'Write one reference note in the Tuner or Lead-in column.', duplicateReference.cell);
  if (standaloneReference && mapping.tunedNotes?.capture.requiredBeforeStart)
    issue('preflight-tuning', 'The required tuning bank already supplies reference tones.', standaloneReference.cell);
  const stagedPreparation: Array<{ buttonId: CompiledCue['buttonId']; voiceId: string; source: CompiledCue['source']; spec: NonNullable<ReturnType<typeof parsePreflightCue>> }> = [];
  const usedOverrides = new Set<string>();
  const tunedNotes = mapping.tunedNotes;
  const noteBanks: NonNullable<CompiledSong['noteBanks']> = [];
  let noteCapture: NoteBankCapture | undefined;
  if (tunedNotes) {
    const { root, scale, ...capture } = tunedNotes.capture;
    const { slots } = capture;
    noteCapture = { ...capture, target: { root, scale } };
    if (mapping.notationVersion !== 'terse-v2' || !validNoteCapture(noteCapture) || tunedNotes.toleranceMs < 0 || tunedNotes.toleranceMs > 100
      || !tunedNotes.bindings.length || new Set(tunedNotes.bindings.map(binding => binding.buttonId)).size !== tunedNotes.bindings.length
      || tunedNotes.bindings.some(binding => {
        if (!mapping.controls.some(control => control.buttonId === binding.buttonId)) return true;
        if ('slot' in binding) return !slots.includes(binding.slot);
        return !binding.patterns.length || new Set(binding.patterns.map(pattern => pattern.notation)).size !== binding.patterns.length
          || binding.patterns.some(pattern => !slots.includes(pattern.slot) || pattern.notation !== pattern.notation.trim()
            || !parseArrangementHits(pattern.notation, mapping.meter.numerator)?.length);
      })) {
      issue('tuned-note-binding', 'Declare distinct mapped buttons, valid capture slots in scale order, unique rhythm assignments, and a tap window of 0 to 100 ms.', ref(1, 1));
    } else {
      for (const binding of tunedNotes.bindings) {
        const onPress = tunedNotes.onPress?.find(rule => rule.buttonId === binding.buttonId);
        noteBanks.push({ buttonId: binding.buttonId, toleranceMs: tunedNotes.toleranceMs, notes: [],
          ...(onPress ? { onPress: { slot: onPress.slot, ...(onPress.after ? { after: onPress.after } : {}) } } : {}) });
      }
    }
  }
  type StagedFollow = { kind: 'piano' | 'guitar' | 'marked'; beat: number; restarts: number[]; stop?: typeof PointSchema.Type };
  const stagedFollow = new Map<string, StagedFollow>();
  const stagedLoopFollow = new Map<string, typeof SourceRefSchema.Type>();
  for (const { buttonId, voiceId, cueRow, follow, rhythmFollow, playbackMode } of mapping.controls) {
    const loopDirectives = (source.values[cueRow - 1] ?? []).flatMap((text, index) =>
      text.trim() === 'follow' ? [ref(cueRow, index + 1)] : []);
    if (loopDirectives.length) {
      const [loopDirective] = loopDirectives;
      const { column } = coordinate(loopDirective.a1);
      if (loopDirectives.length > 1 || follow || mapping.notationVersion !== 'terse-v2'
        || column > mapping.leadInColumn || (column !== mapping.leadInColumn && barRow[column - 1]?.trim() !== 'Lead-in'))
        issue('loop-follow-directive', 'Write one bare follow in a Lead-in cell of a terse loop cue row.', loopDirectives[1] ?? loopDirective);
      else stagedLoopFollow.set(buttonId, loopDirective);
    }
    const directive = ref(cueRow, mapping.leadInColumn);
    if (rhythmFollow && (directive.text.trim() !== 'follow' || follow))
      issue('rhythm-follow-directive', 'Write bare follow in the lead-in for a rhythm-follow control.', directive);
    const combinedArm = markedFollowArm(directive.text, mapping.meter.numerator);
    if (combinedArm && (follow || rhythmFollow || mapping.notationVersion !== 'terse-v2'))
      issue('follow-directive', 'Use the combined follow and pickup arm on an ordinary loop row.', directive);
    const beat = followBeat(directive.text, mapping.meter.numerator);
    if (follow && (mapping.notationVersion !== 'terse-v2' || beat === null))
      issue('follow-directive', 'Use follow(count) in the lead-in for this mapped arrangement row.', directive);
    const markedFollow = combinedArm || (beat !== null && !rhythmFollow
      && playbackMode === 'loop' && mapping.notationVersion === 'terse-v2');
    const kind = follow ?? (markedFollow ? 'marked' : null);
    const track: StagedFollow | null = kind && beat !== null ? { kind, beat, restarts: [] } : null;
    if (track) stagedFollow.set(buttonId, track);
    const noteBank = noteBanks.find(bank => bank.buttonId === buttonId);
    const binding = tunedNotes?.bindings.find(binding => binding.buttonId === buttonId);
    for (const [bar, column] of [[0, mapping.leadInColumn], ...chronological]) {
      const location = ref(cueRow, column), text = location.text.trim();
      if (!text || (bar === 0 && ((track && !combinedArm) || (text === 'follow' && stagedLoopFollow.has(buttonId))))) continue;
      if (bar === 0 && parseStandaloneReference(text) !== null) continue;
      if (bar === 0 && mapping.notationVersion === 'terse-v2') {
        const spec = parsePreflightCue(text, mapping.meter.numerator);
        if (spec) { stagedPreparation.push({ buttonId, voiceId, source: location, spec }); continue; }
      }
      const override = mapping.overrides.find(o => o.a1 === location.a1);
      const migrated = mapping.notationVersion === 'dyc-v1' ? migrateDycCue(text) : { text, captureTail: 'none', tempoBeatHint: 0 } satisfies ReturnType<typeof migrateDycCue>;
      const parsed = parseSheetCues((bar === 0 ? combinedArm?.token : undefined) ?? migrated.text, mapping.meter.numerator);
      if (override) {
        usedOverrides.add(override.a1);
        if (override.notation !== text) { issue('stale-override', `Override expects ${JSON.stringify(override.notation)}, but the current cell differs.`, location); continue; }
        if (mapping.notationVersion === 'terse-v2') { issue('cue-override', 'Terse cues must describe their complete action in the cell; remove the override.', location); continue; }
      }
      if (!override && parsed.kind === 'invalid') {
        const hits = parseArrangementHits(text, mapping.meter.numerator);
        if (hits?.length && noteBank && binding) {
          const slot = 'slot' in binding ? binding.slot : binding.patterns.find(pattern => pattern.notation === text)?.slot;
          if (bar === 0) issue('tuned-note-count-in', 'Tuned notes can be tapped once the song is playing.', location);
          else if (slot === undefined) issue('tuned-note-pattern', 'Bind this rhythm to a captured note before this cue can execute.', location);
          else for (const beat of hits) noteBank.notes.push({ slot, at: { bar, beat } });
        } else if (hits?.length) {
          issue('manual-tap-capability', `Manual tap positions ${hits.map(beat => beat + 1).join(', ')} need an explicit tuned-note binding before this cue can execute.`, location);
        } else issue('unknown-cue', `Define the exact cue and execution meaning of ${JSON.stringify(text)}.`, location);
        continue;
      }
      if (mapping.notationVersion === 'terse-v2' && parsed.kind === 'parsed') authoredCues.push({ bar, buttonId, voiceId, source: location, actions: parsed.actions });
      const actions: (Action & { authored?: SheetCue })[] = [];
      if (override) actions.push(override);
      else if (parsed.kind === 'parsed') for (const cue of parsed.actions) {
        if (mapping.notationVersion !== 'terse-v2' && (cue.operation === 'ru' || cue.operation === 'pp' || cue.operation === 'po' || cue.padToBarEnd || cue.playbackPhrases)) {
          issue('edge-cue-notation', 'Release capture, paired playback, one-shot playback, written loop padding and phrase selection require terse-v2.', location);
          continue;
        }
        if (track) {
          const timed = cue.pressBeat === null && cue.sourceName === null && cue.group === undefined
            && !cue.padToBarEnd && !cue.playbackPhrases && !cue.repeatBars;
          const at = writtenFollowAt(bar, cue);
          if (!timed || !['r', 'c', 'p', 'x'].includes(cue.operation) || !at) {
            issue('follow-cue', 'Use timed r, c, p or x on a follow row.', location);
            continue;
          }
          if (cue.operation === 'p') {
            if (follow !== 'guitar' || at.bar !== bar || at.beat !== track.beat)
              issue('follow-restart', 'Put a guitar restart on the same count as its follow seam.', location);
            else track.restarts.push(at.bar);
            continue;
          }
          if (cue.operation === 'x') {
            if (track.stop) issue('follow-stop', 'Write one final release for a follow row.', location);
            else track.stop = at;
            continue;
          }
        }
        if (cue.operation === 'pp') continue;
        if (cue.operation === 'po' && bar === 0) {
          issue('one-shot-timing', 'Put quantized one-shot playback on a playable song bar.', location);
          continue;
        }
        const migratedCue: SheetCue = mapping.notationVersion === 'dyc-v1' && cue.execution.kind === 'beat' ? { ...cue, execution: { ...cue.execution, barOffset: 0 } } : cue;
        const lowered = lowerSheetCue(migratedCue);
        actions.push({ ...lowered, captureTail: mapping.notationVersion === 'terse-v2' ? lowered.captureTail : migrated.captureTail, tempoBeatHint: migrated.tempoBeatHint, authored: migratedCue });
      }
      for (const [actionIndex, action] of actions.entries()) {
      if (action.cueBeat !== null && (!Number.isFinite(action.cueBeat) || action.cueBeat < 0 || action.cueBeat >= mapping.meter.numerator)
        || action.execution.kind === 'beat' && (!Number.isFinite(action.execution.beat) || action.execution.beat < 0 || action.execution.beat >= mapping.meter.numerator)) {
        issue('cue-timing', 'Cue and execution beats must lie inside the current measure.', location); continue;
      }
      if (bar === 0 && (action.kind === 'arm' || action.kind === 'commit-arm') && action.execution.kind !== 'next-bar'
        && !isCountInPickup({ bar, ...action }, mapping.meter.numerator)) {
        issue('lead-in-capture-capability', 'Use an execution position on the last count of the count-in, such as r4&, or arm at the next song bar.', location);
      }
      const id = `${mapping.songId}/bar-${bar}/${buttonId}/${action.kind}${actions.length > 1 ? `/${actionIndex + 1}` : ''}`;
      cues.push({ id, bar, buttonId, voiceId, kind: action.kind,
        cueBeat: action.cueBeat, execution: action.execution, captureTail: action.captureTail, tempoBeatHint: action.tempoBeatHint,
        captureReplacement: mapping.sourceBindings?.find(binding => binding.buttonId === buttonId && (action.authored?.sourceName ? binding.sourceName === action.authored.sourceName : binding.default))?.captureReplacement ?? false,
        launchPolicy: action.authored?.operation === 'cx' || ((track || rhythmFollow) && action.authored?.operation === 'c') ? 'store' : 'autoplay',
        playbackMode: action.authored?.operation === 'h' ? 'held' : action.authored?.operation === 'g' ? 'gated' : action.authored?.operation === 'po' ? 'quantized-one-shot' : (mapping.sourceBindings?.find(binding => binding.buttonId === buttonId && (action.authored?.sourceName ? binding.sourceName === action.authored.sourceName : binding.default))?.playbackMode ?? mapping.controls.find(control => control.buttonId === buttonId)?.playbackMode ?? 'loop'),
        sourceName: action.authored?.sourceName ?? null,
        groupId: action.authored?.group === undefined ? null : `${location.a1}/group-${action.authored.group}`,
        takeId: null, commitTakeId: null, selectionId: null, source: location });
      if (action.authored?.repeatBars) repeatBarsByCue.set(id, action.authored.repeatBars);
      if (action.authored?.playbackPhrases) playbackPhrasesByCue.set(id, action.authored.playbackPhrases);
      }
    }
  }
  for (const cell of mapping.guaranteedStops ?? []) {
    const { row, column } = coordinate(cell);
    const location = ref(row, column);
    const matches = cues.filter(cue => cue.source.a1 === location.a1);
    if (!matches.length || matches.some(cue => cue.guaranteedStop || !canGuaranteeStop(cue))
      || (matches.length > 1 && matches.some(cue => cue.execution.kind !== 'next-bar' || !cue.groupId || cue.groupId !== matches[0].groupId))) {
      issue('guaranteed-stop-binding', 'Bind a written stop such as 2x or a next-bar stop such as xb or x(drum+spit)b.', location);
      continue;
    }
    for (const cue of matches) cues[cues.indexOf(cue)] = { ...cue, guaranteedStop: true };
  }
  const playableNoteBanks = noteBanks.filter(bank => bank.notes.length)
    .map((bank, index) => index === 0 && noteCapture ? { ...bank, capture: noteCapture } : bank);
  const pressRules = tunedNotes?.onPress ?? [];
  const pressButtons = new Set(pressRules.map(rule => rule.buttonId));
  if (pressButtons.size !== pressRules.length || pressRules.some(rule =>
    !noteCapture?.requiredBeforeStart || !noteCapture.slots.includes(rule.slot)
    || !playableNoteBanks.some(bank => bank.buttonId === rule.buttonId)
    || (rule.after && (rule.after.buttonId === rule.buttonId || !noteCapture.slots.includes(rule.after.slot)
      || !pressButtons.has(rule.after.buttonId)))))
    issue('tuned-note-press', 'Assign each press-driven pad once, using captured slots and a distinct press-driven predecessor.', ref(1, 1));
  if (playableNoteBanks.reduce((count, bank) => count + bank.notes.length, 0) > PF.MAX_EVENTS)
    issue('tuned-note-limit', `This song exceeds the native limit of ${PF.MAX_EVENTS} manual note events.`, ref(1, 1));
  for (const override of mapping.overrides) if (!usedOverrides.has(override.a1)) issue('unused-override', 'The override does not identify a nonempty control cell inside the compiled range.', { sheetId: source.sheetId, a1: override.a1, text: '', note: '' });
  const knobCues: NonNullable<CompiledSong['knobCues']> = [];
  const boundKnobCells = new Set<string>();
  for (const { cell, voiceIds, action, execution } of mapping.knobCues ?? []) {
    const { row, column } = coordinate(cell);
    const location = ref(row, column);
    const bar = chronological.find(([, cueColumn]) => cueColumn === column)?.[0];
    const gesture = parseKnobCue(location.text, mapping.meter.numerator);
    if (boundKnobCells.has(location.a1) || !/^knob$/i.test(ref(row, 1).text.trim()) || !bar || !gesture
      || !voiceIds.length || new Set(voiceIds).size !== voiceIds.length || voiceIds.some(id => !mapping.controls.some(control => control.voiceId === id))
      || (execution !== 'now' && bar >= finalBar) || (execution === 'guaranteed-next-bar' && action !== 'resume')) {
      issue('knob-cue-binding', 'Bind a single timed clockwise or counterclockwise cue to mapped voices inside the chart.', location);
      continue;
    }
    boundKnobCells.add(location.a1);
    knobCues.push({ at: { bar, beat: gesture.beat }, direction: gesture.direction, voiceIds, action, execution, source: location });
  }
  knobCues.sort((left, right) => pointCount(left.at, mapping.meter.numerator) - pointCount(right.at, mapping.meter.numerator));
  if (knobCues.some((cue, index) => index > 0 && samePoint(cue.at, knobCues[index - 1].at)))
    issue('knob-cue-binding', 'Only one knob cue can occupy a given chart position.', ref(mapping.barRow, 1));
  const mappedRows = new Set(mapping.controls.map(c => c.cueRow));
  if (mapping.rotationRule) mappedRows.add(mapping.rotationRule.row);
  const padRows = source.values.flatMap((cells, index) => /^[LR][12]$/i.test(cells[0]?.trim() ?? '') ? [index + 1] : []);
  const otherRows = mapping.notationVersion === 'dyc-v1' ? [17, 22, 23, 24]
    : source.values.flatMap((cells, index) => /^(knob|big red button|pedal|phone)$/i.test(cells[0]?.trim() ?? '') ? [index + 1] : []);
  for (const row of new Set([...padRows, ...otherRows])) {
    if (mappedRows.has(row)) continue;
    const unboundPad = padRows.includes(row);
    const candidates = unboundPad ? (source.values[row - 1] ?? []).slice(1).map((_, index) => index + 2) : [...mappedColumns];
    const deferred = unboundPad ? undefined : mapping.deferredRows.find(d => d.row === row);
    for (const column of candidates) {
      const cell = ref(row, column);
      if (!cell.text.trim() || boundKnobCells.has(cell.a1) || cell.a1 === tail?.source.a1
        || cell.a1 === standaloneReference?.cell.a1) continue;
      issue(deferred ? 'deferred-control' : 'unbound-control',
        deferred?.reason ?? (unboundPad ? 'This pad cue needs an explicit executable binding.' : 'This control row needs an explicit executable binding or operator-approved deferral.'),
        cell, deferred ? 'info' : 'error', row === 17 ? 'Filters / Video / Performance Engine' : 'Performance Engine');
    }
  }
  const takes: CompiledTake[] = [];
  for (const control of mapping.controls) {
    let open: CompiledTake | null = null;
    const policy = mapping.capturePolicies.find(p => p.voiceId === control.voiceId);
    const defaultSource = mapping.sourceBindings?.find(binding => binding.buttonId === control.buttonId && binding.default)?.sourceName ?? null;
    const ordered = cues.filter(c => c.buttonId === control.buttonId).sort((a, b) => a.bar - b.bar || (a.cueBeat ?? 0) - (b.cueBeat ?? 0));
    for (let index = 0; index < ordered.length; index++) {
      let cue = ordered[index];
      if (cue.kind === 'commit' || cue.kind === 'commit-arm') {
        if (!open) issue('commit-without-take', 'No preceding known arm cue supplies this commit. Resolve any earlier ambiguous cue first.', cue.source);
        else {
          const activeName = open.sourceName ?? defaultSource;
          if (cue.sourceName !== null && activeName !== null && cue.sourceName !== activeName) issue('capture-source-mismatch', `This commit names ${cue.sourceName}, but the active recording is ${activeName}.`, cue.source);
          const end = cueBoundary(cue);
          const sourceBinding = mapping.sourceBindings?.find(binding => binding.sourceName === open?.sourceName);
          const repeatBars = repeatBarsByCue.get(cue.id);
          const explicitPad = mapping.notationVersion === 'terse-v2' && cue.captureTail === 'silence-to-bar-end';
          if (explicitPad && cue.playbackMode !== 'loop') issue('loop-padding-mode', 'Use ~b only for a looping recording.', cue.source);
          const periodCounts = explicitPad || repeatBars?.overlapFinalEighth ? undefined : sourceBinding?.loopCounts;
          const absoluteLoopEnd = periodCounts === undefined ? null : pointCount(open.begin, mapping.meter.numerator) + periodCounts;
          const loopEnd = absoluteLoopEnd !== null ? { bar: Math.floor(absoluteLoopEnd / mapping.meter.numerator) + 1, beat: absoluteLoopEnd % mapping.meter.numerator } : cue.captureTail === 'silence-to-bar-end' ? { bar: end.bar + 1, beat: 0 } : end;
          const begin = open.begin;
          if (end.bar < begin.bar || end.bar === begin.bar && end.beat <= begin.beat) issue('capture-span', 'The commit boundary must follow the capture boundary.', cue.source);
          const sourceName = open.sourceName ?? cue.sourceName ?? defaultSource;
          const sourceVoiceId = mapping.sourceBindings?.find(binding => binding.buttonId === control.buttonId && binding.sourceName === sourceName)?.voiceId ?? control.voiceId;
          const boundProfile = mapping.sourceBindings?.find(binding => binding.buttonId === control.buttonId && binding.sourceName === sourceName)?.profile;
          const phraseStart = begin.bar + Number(Boolean(repeatBars && begin.beat >= mapping.meter.numerator - 1));
          const phraseBars = repeatBars ? end.bar - phraseStart + Number(end.beat > 0) : loopEnd.bar - begin.bar + Number(loopEnd.beat > 0);
          const final: CompiledTake = { ...open, ...(periodCounts === undefined ? {} : { periodCounts }), ...(boundProfile === undefined ? {} : { profile: boundProfile }), sourceVoiceId, sourceName: open.sourceName ?? cue.sourceName ?? defaultSource, captureEnd: end, loopEnd, commitCueId: cue.id,
            phrase: Array.from({ length: Math.max(0, phraseBars) }, (_, offset) => {
              const column = columns.get(phraseStart + offset);
              return column ? normalizedPhrase(at(source.values, control.arrangementRow, column)) : '';
            }).join('|') };
          takes[takes.findIndex(t => t.id === open?.id)] = final;
          cue = { ...cue, commitTakeId: open.id };
          cues[cues.findIndex(c => c.id === cue.id)] = cue;
          open = null;
        }
      }
      if (cue.kind !== 'arm' && cue.kind !== 'commit-arm') continue;
      if (open) issue('overlapping-take', 'This arm occurs before the prior take has a known commit.', cue.source);
      const takeId = `${mapping.songId}/${control.voiceId}/take-${takes.filter(t => t.voiceId === control.voiceId).length + 1}`;
      const take: CompiledTake = { id: takeId, voiceId: control.voiceId, sourceName: cue.sourceName ?? defaultSource, slot: takes.length + 4, begin: cueBoundary(cue), captureEnd: null, loopEnd: null,
        groupId: takeId, phraseAnchorTakeId: takeId,
        armCueId: cue.id, commitCueId: null, phrase: '', retention: policy?.retention ?? 'unresolved', gain: policy?.gain ?? 1 };
      if (!policy) issue('capture-policy', `Specify layer, variant, or replacement retention for ${control.voiceId}. Playback starts at unity gain.`, cue.source);
      else if (!Number.isFinite(policy.gain) || policy.gain < 0 || policy.gain > 4) issue('capture-gain', 'Capture playback gain must be finite and between 0 and 4.', cue.source);
      takes.push(take); open = take;
      cues[cues.findIndex(c => c.id === cue.id)] = { ...cue, takeId };
    }
    if (open) issue('uncommitted-take', 'This capture has no known commit inside the compiled range.', cues.find(c => c.id === open?.armCueId)?.source ?? ref(control.cueRow, mapping.leadInColumn));
  }
  stagedPreparation.sort((left, right) => coordinate(left.source.a1).row - coordinate(right.source.a1).row);
  const preparation: Preflight['cues'] = [];
  for (const [index, entry] of stagedPreparation.entries()) {
    const { spec, source, buttonId, voiceId } = entry;
    const { sourceName } = spec;
    if ((index > 0 || standaloneReference) && spec.referenceMidi !== null)
      issue('preflight-reference', 'Write one reference note, either alone or before the first pre-song capture.', source);
    if (spec.bars + 1 > finalBar) issue('preflight-length', 'The count-in take is longer than the compiled session supports.', source);
    if (tunedNotes?.capture.requiredBeforeStart) issue('preflight-tuning', 'Use either counted pre-song takes or a required tuning bank in a chart.', source);
    if (takes.some(take => take.voiceId === voiceId && take.sourceName === sourceName)) issue('preflight-source', 'Use distinct names for lead-in and in-song captures on a pad.', source);
    const takeId = `${mapping.songId}/${voiceId}/preflight`;
    const captureEnd = { bar: spec.bars + 1, beat: 0 };
    const cueFields = { buttonId, voiceId, sourceName, cueBeat: null, captureTail: 'none', tempoBeatHint: 0, playbackMode: 'one-shot',
      captureReplacement: false, groupId: null, selectionId: null, takeId: null, commitTakeId: null } satisfies Partial<CompiledCue>;
    const arm: CompiledCue = { ...cueFields, source, id: `${takeId}/arm`, kind: 'arm', bar: 0,
      execution: spec.gesture ? { kind: 'now' } : spec.beat === 0 ? { kind: 'next-bar' } : { kind: 'beat', beat: spec.beat }, takeId, launchPolicy: 'autoplay' };
    const commit: CompiledCue = { ...cueFields, source, id: `${takeId}/commit`, kind: 'commit', bar: captureEnd.bar,
      execution: { kind: 'beat', beat: captureEnd.beat }, commitTakeId: takeId, launchPolicy: 'store' };
    const binding = mapping.sourceBindings?.find(binding => binding.buttonId === buttonId && binding.sourceName === sourceName);
    takes.push({ id: takeId, voiceId, ...(binding?.voiceId === undefined ? {} : { sourceVoiceId: binding.voiceId }),
      ...(binding?.profile === undefined ? {} : { profile: binding.profile }), sourceName, slot: takes.length + 4,
      begin: cueBoundary(arm), captureEnd, loopEnd: captureEnd, groupId: takeId, phraseAnchorTakeId: takeId, armCueId: arm.id, commitCueId: commit.id,
      phrase: '', retention: 'variant', gain: mapping.capturePolicies.find(policy => policy.voiceId === voiceId)?.gain ?? 1 });
    cues.push(arm, commit);
    preparation.push({ buttonId, takeId, source });
  }
  const preparedTakeIds = new Set(preparation.map(entry => entry.takeId));
  if (takes.length > 28) issue('take-limit', 'This build supports at most 28 prepared takes in addition to four legacy display channels.', ref(mapping.barRow, 1));
  for (const { earlier, later } of overlappingCaptures(takes.filter(take => !preparedTakeIds.has(take.id)), mapping.meter.numerator)) {
    const arm = cues.find(candidate => candidate.id === earlier.armCueId)?.source.a1 ?? '?';
    const commit = cues.find(candidate => candidate.id === earlier.commitCueId)?.source.a1 ?? '?';
    const location = cues.find(candidate => candidate.id === later.armCueId)?.source ?? ref(mapping.barRow, 1);
    issue('capture-record-overlap', `${later.voiceId} records before ${earlier.voiceId}'s capture ends (${arm} -> ${commit}). Recording intervals must be disjoint; earlier future arming is allowed.`, location);
  }
  const assigned = new Set<string>();
  const groupIds = new Set<string>();
  const readyLayerAnchorIds = new Set<string>();
  const takeSource = (take: CompiledTake) => cues.find(cue => cue.id === take.armCueId)?.source ?? ref(mapping.barRow, 1);
  for (const group of mapping.layerGroups) {
    const fallback = group.armCells[0] ? coordinate(group.armCells[0]) : { row: mapping.barRow, column: 1 };
    const location = ref(fallback.row, fallback.column);
    if (!group.id || groupIds.has(group.id) || !group.armCells.length || new Set(group.armCells).size !== group.armCells.length) {
      issue('layer-group', 'Layer groups need a unique identity and distinct source arm cells.', location); continue;
    }
    groupIds.add(group.id);
    const members = group.armCells.map(cell => takes.find(take => take.voiceId === group.voiceId && takeSource(take).a1 === cell));
    const anchor = members[0];
    if (!anchor || members.some(take => !take)) { issue('layer-group', 'Every declared layer-group arm cell must identify a capture in this voice.', location); continue; }
    const beats = mapping.meter.numerator;
    const period = loopCounts(anchor, beats);
    const ready = group.availability === 'ready';
    const control = mapping.controls.find(control => control.voiceId === group.voiceId);
    if (ready) readyLayerAnchorIds.add(anchor.id);
    const phraseOf = (take: CompiledTake) => {
      if (!ready || !control) return take.phrase;
      const bars = completeCapturedBars(take, beats, true);
      const start = take.begin.bar + Number(take.begin.beat !== 0);
      const cells = Array.from({ length: bars }, (_, offset) => {
        const column = columns.get(start + offset);
        return column ? normalizedPhrase(at(source.values, control.arrangementRow, column)) : '';
      });
      const markers = cells.map(cell => /^\/[1-9]\d*\//.exec(cell)?.[0]);
      return (markers.every(Boolean) ? markers : cells).join('|');
    };
    const anchorPhrase = phraseOf(anchor);
    for (const take of members) {
      if (!take) continue;
      if (assigned.has(take.id) || take.retention !== 'layer') { issue('layer-group', 'Each layered capture belongs to exactly one declared layer group.', takeSource(take)); continue; }
      assigned.add(take.id);
      const actual = loopCounts(take, beats);
      const phrase = phraseOf(take);
      const began = pointCount(take.begin, beats) - pointCount(anchor.begin, beats);
      if (ready && (!completeCapturedBars(take, beats, true) || !take.captureEnd || !take.loopEnd
        || !samePoint(take.captureEnd, take.loopEnd))) {
        issue('layer-group', 'Ready layers require complete recorded bars between matching barline or pickup seams.', takeSource(take));
      } else if (phrase !== anchorPhrase || actual !== period || !period) {
        issue('doubling-invariant', `Group ${group.id} expects phrase ${JSON.stringify(anchorPhrase)} and ${period ?? '?'} counted beats from ${takeSource(anchor).a1}; ${takeSource(take).a1} supplies ${JSON.stringify(phrase)} and ${actual ?? '?'}. No source or period was resized.`, takeSource(take));
      } else if (began < 0 || Math.round(began * 960) % Math.round(period * 960) !== 0) {
        issue('doubling-phase', 'Layer capture must begin at the declared phrase origin modulo its period.', takeSource(take));
      }
      takes[takes.findIndex(candidate => candidate.id === take.id)] = { ...take, phrase, groupId: group.id, phraseAnchorTakeId: anchor.id };
    }
  }
  for (const take of takes) if (take.retention === 'layer' && !assigned.has(take.id)) issue('layer-group', 'Declare the source arm cells and identity of this doubling group.', takeSource(take));
  const selections: CompiledSong['selections'] = [];
  const selectionPhrases = new Map<string, string>();
  for (const take of takes) {
    if (!take.captureEnd || !take.loopEnd || !take.groupId || take.retention === 'unresolved' || take.gain === null) continue;
    const ready = readyLayerAnchorIds.has(take.phraseAnchorTakeId);
    const existing = take.retention === 'layer' ? selections.filter(s => s.groupId === take.groupId && s.voiceId === take.voiceId
      && (!ready || s.window.kind === 'full')).at(-1) : undefined;
    const commitIndex = cues.findIndex(c => c.id === take.commitCueId);
    const commit = cues[commitIndex];
    const repeatBars = repeatBarsByCue.get(take.commitCueId ?? '');
    let window: CompiledSong['selections'][number]['window'] = { kind: 'full' };
    const readyWindow = ready && repeatBars && commit.playbackMode === 'loop'
      ? readyLayerRepeatWindow(take, repeatBars, mapping.meter.numerator) : undefined;
    if (ready && repeatBars && !readyWindow) {
      issue('repeat-range', 'Ready layers require a common loop slice within the recorded bars.', commit.source);
    } else if (repeatBars && !ready) {
      const beats = mapping.meter.numerator;
      const endCount = repeatBars.last * beats;
      const singleTake = !takes.some(other => other.id !== take.id && other.groupId === take.groupId);
      if (!singleTake || commit.playbackMode !== 'loop' || !validRepeatCapture(take, beats, endCount, repeatBars.overlapFinalEighth)) {
        issue('repeat-range', repeatBars.overlapFinalEighth
          ? 'The ^& overlap needs one loop take from the final eighth before section 1 through the downbeat after the last repeated bar.'
          : 'Repeat ranges require one loop take, matching barline or pickup seams, and complete recorded bars inside the capture.', commit.source);
      } else window = { kind: 'intro-loop', repeatBeginCount: (repeatBars.first - 1) * beats, endCount,
        ...(repeatBars.overlapFinalEighth ? { overlapFinalEighth: true } : {}) };
    }
    const fullSelection = { id: `${take.voiceId}/selection-${selections.filter(s => s.voiceId === take.voiceId).length + 1}`, voiceId: take.voiceId,
      groupId: take.groupId,
      takeIds: [...existing?.takeIds ?? [], take.id], gains: [...existing?.gains ?? [], take.gain], window };
    selections.push(fullSelection);
    selectionPhrases.set(fullSelection.id, take.phrase);
    if (readyWindow) selections.push({ ...fullSelection, id: `${fullSelection.id}/commit-slice`, window: readyWindow });
    if (commitIndex >= 0) cues[commitIndex] = { ...cues[commitIndex], selectionId: selections.at(-1)?.id ?? null };
    const commitText = cues[commitIndex]?.source.text.trim();
    const storeSlices = commitText === 'cxb' && mapping.variantRules.some(rule => rule.voiceId === take.voiceId && rule.sampledOnly);
    if (commitText === 'clb' || storeSlices) {
      if (take.begin.beat !== 0 || take.captureEnd.beat !== 0 || take.retention !== 'variant') {
        issue('capture-slices', 'Bar slices require a whole-bar retained-variant capture.', cues[commitIndex].source);
        continue;
      }
      for (let bar = take.begin.bar; bar < take.captureEnd.bar; bar++) {
        const beginCount = (bar - take.begin.bar) * mapping.meter.numerator;
        const selection: CompiledSong['selections'][number] = { id: `${take.id}/bar-${bar}`, voiceId: take.voiceId,
          groupId: take.groupId, takeIds: [take.id], gains: [take.gain],
          window: { kind: 'slice', beginCount, endCount: beginCount + mapping.meter.numerator, loopCounts: mapping.meter.numerator } };
        selections.push(selection);
        const column = columns.get(bar);
        const control = mapping.controls.find(control => control.voiceId === take.voiceId);
        selectionPhrases.set(selection.id, column && control ? normalizedPhrase(at(source.values, control.arrangementRow, column)) : '');
      }
      if (!storeSlices) cues[commitIndex] = { ...cues[commitIndex], selectionId: selections.at(-1)?.id ?? null };
    }
  }
  const playback: CompiledSong['playback'] = [];
  const reusedSelections = new Map<string, string>();
  const reusedCells = new Set<string>();
  for (const reuse of mapping.variantReuses) {
    const cell = coordinate(reuse.cell), location = ref(cell.row, cell.column);
    const bar = [...columns].find(([, column]) => column === cell.column)?.[0];
    const rule = mapping.variantRules.find(rule => rule.row === cell.row && bar !== undefined && bar >= rule.fromBar + offset);
    const sourceTake = takes.find(take => takeSource(take).a1 === reuse.sourceArmCell);
    if (reusedCells.has(reuse.cell)) { issue('duplicate-variant-reuse', 'Each arrangement cell can have only one retained-take reuse.', location); continue; }
    reusedCells.add(reuse.cell);
    if (location.text !== reuse.notation) { issue('stale-variant-reuse', 'The arrangement cell no longer matches its explicit retained-take reuse.', location); continue; }
    if (!rule || bar === undefined || !location.text.trim() || rule.sampledOnly && !location.text.includes("'")) {
      issue('variant-reuse-target', 'A reuse must name a sampled arrangement cell covered by a variant rule.', location); continue;
    }
    if (!sourceTake || sourceTake.voiceId !== rule.voiceId || !sourceTake.captureEnd || !sourceTake.loopEnd || !sourceTake.groupId || sourceTake.gain === null
      || pointCount(sourceTake.captureEnd, mapping.meter.numerator) > pointCount({ bar, beat: 0 }, mapping.meter.numerator)) {
      issue('variant-reuse-source', 'The source arm cell must identify an earlier committed take in the same voice.', location); continue;
    }
    if (reuse.endCount <= 0 || !Number.isInteger(reuse.endCount * 960)
      || reuse.sourceBar !== undefined && reuse.endCount >= mapping.meter.numerator
      || reuse.endCount >= pointCount(sourceTake.captureEnd, mapping.meter.numerator) - pointCount(sourceTake.begin, mapping.meter.numerator)
      || reuse.endCount >= pointCount(sourceTake.loopEnd, mapping.meter.numerator) - pointCount(sourceTake.begin, mapping.meter.numerator)) {
      issue('variant-reuse-window', 'A prefix endpoint must lie strictly inside the captured source and loop on the 960-tick count lattice.', location); continue;
    }
    const beginCount = reuse.sourceBar === undefined ? 0 : (reuse.sourceBar + offset - sourceTake.begin.bar) * mapping.meter.numerator;
    const sourceSlice = reuse.sourceBar === undefined ? undefined : selections.find(selection => selection.takeIds[0] === sourceTake.id
      && selection.window.kind === 'slice' && selection.window.beginCount === beginCount);
    if (reuse.sourceBar !== undefined && !sourceSlice) { issue('variant-reuse-source', 'The source bar must identify a retained capture slice.', location); continue; }
    const window: typeof SelectionWindowSchema.Type = sourceSlice ? { kind: 'slice', beginCount, endCount: beginCount + reuse.endCount, loopCounts: mapping.meter.numerator }
      : { kind: 'prefix', endCount: reuse.endCount };
    const existing = selections.find(selection => JSON.stringify(selection.window) === JSON.stringify(window)
      && selection.takeIds.length === 1 && selection.takeIds[0] === sourceTake.id);
    const selection = existing ?? { id: `${sourceTake.id}/prefix-${reuse.endCount * 960}`, voiceId: sourceTake.voiceId,
      groupId: sourceTake.groupId, takeIds: [sourceTake.id], gains: [sourceTake.gain], window };
    if (!existing) selections.push(selection);
    reusedSelections.set(reuse.cell, selection.id);
  }
  for (const rule of mapping.variantRules) {
    const available = selections.filter(s => s.voiceId === rule.voiceId && selectionPhrases.has(s.id));
    let previous: { bar: number; selection: CompiledSong['selections'][number] } | undefined;
    for (const [bar, column] of columns) {
      const text = at(source.values, rule.row, column);
      if (bar < rule.fromBar + offset || !text.trim() || rule.sampledOnly && !text.includes("'")) continue;
      const reuse = reusedSelections.get(`${columnName(column)}${rule.row}`);
      if (reuse) {
        playback.push({ bar, voiceId: rule.voiceId, selectionId: reuse });
        const selection = selections.find(selection => selection.id === reuse);
        previous = selection ? { bar, selection } : undefined;
        continue;
      }
      const phrase = normalizedPhrase(text);
      const matches = available.filter(s => selectionPhrases.get(s.id) === phrase
        && s.takeIds.every(id => { const end = takes.find(t => t.id === id)?.captureEnd; return end && (end.bar < bar || end.bar === bar && end.beat === 0); }));
      const previousSlice = previous?.selection.window;
      const previousTake = previous?.selection.takeIds[0];
      const continuation = previous?.bar === bar - 1 && previousSlice?.kind === 'slice' ? matches.find(selection => selection.window.kind === 'slice'
        && selection.takeIds[0] === previousTake && selection.window.beginCount === previousSlice.beginCount + previousSlice.loopCounts) : undefined;
      const selection = continuation ?? matches.at(-1);
      if (!selection) issue('unknown-variant', 'No committed retained take matches this normalized arrangement phrase.', ref(rule.row, column));
      else { playback.push({ bar, voiceId: rule.voiceId, selectionId: selection.id }); previous = { bar, selection }; }
    }
  }
  cues.sort((a, b) => a.bar - b.bar || (a.cueBeat ?? 0) - (b.cueBeat ?? 0) || a.buttonId.localeCompare(b.buttonId));
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (cue.kind !== 'play' && !(cue.kind === 'stop' && cue.sourceName !== null)) continue;
    const boundary = cueBoundary(cue);
    const binding = cue.sourceName === null ? mapping.sourceBindings?.find(binding => binding.buttonId === cue.buttonId && binding.default)
      : mapping.sourceBindings?.find(binding => binding.sourceName === cue.sourceName);
    const control = mapping.controls.find(control => control.buttonId === (binding?.buttonId ?? cue.buttonId));
    const playbackMode = cue.playbackMode === 'held' || cue.playbackMode === 'gated' || cue.playbackMode === 'quantized-one-shot' ? cue.playbackMode : binding?.playbackMode ?? control?.playbackMode ?? cue.playbackMode;
    const voiceId = control?.voiceId ?? cue.voiceId;
    if (mapping.notationVersion === 'terse-v2' && cue.kind === 'play' && playbackMode === 'loop' && !control?.playbackMode && !binding)
      issue('playback-mode', 'Declare loop or one-shot playback for this control.', cue.source);
    const immediatePreflight = isImmediatePreflightPlay({ ...cue, playbackMode });
    const available = takes.filter(take => take.voiceId === voiceId && take.captureEnd
      && (preparedTakeIds.has(take.id) ? playbackMode === 'quantized-one-shot'
        || (immediatePreflight && preparation.some(entry => entry.takeId === take.id && entry.buttonId === cue.buttonId))
        : pointCount(take.captureEnd, mapping.meter.numerator) <= pointCount(boundary, mapping.meter.numerator)));
    const selectedSource = cue.sourceName ?? binding?.sourceName ?? null;
    let candidates = selectedSource === null ? available : available.filter(take => take.sourceName === selectedSource);
    if ((playbackMode === 'one-shot' || playbackMode === 'held') && cue.sourceName === null && cue.cueBeat !== null) {
      const parity = Math.floor(cue.cueBeat) % 2;
      const matching = candidates.filter(take => Math.floor(take.begin.beat) % 2 === parity);
      candidates = matching;
    }
    if (playbackMode === 'quantized-one-shot' && selectedSource === null && candidates.length !== 1) {
      issue('one-shot-source', 'Name the one-shot recording when the pad has more than one eligible take.', cue.source);
      continue;
    }
    const previous = candidates.at(-1);
    const phrases = playbackPhrasesByCue.get(cue.id);
    if (phrases) {
      const parent = previous && selections.find(selection => selection.takeIds.includes(previous.id));
      const ready = previous !== undefined && readyLayerAnchorIds.has(previous.phraseAnchorTakeId);
      const window = previous && capturePhraseWindow(previous, phrases, mapping.meter.numerator,
        ready || parent?.window.kind === 'intro-loop');
      if (playbackMode !== 'loop' || !previous || !parent || !ready && parent.takeIds.length !== 1 || !window) {
        const sourceCell = previous ? takeSource(previous).a1 : 'this voice';
        issue('playback-phrases', `Select consecutive, numbered phrases from a capture with matching barline or pickup seams. Check the voice markers inside the take armed at ${sourceCell}.`, cue.source);
        continue;
      }
      const id = `${parent.id}/phrases-${phrases.first}-${phrases.last}`;
      if (!selections.some(selection => selection.id === id)) selections.push({ ...parent, id, window });
      cues[i] = { ...cue, voiceId, playbackMode, selectionId: id };
      continue;
    }
    let selectionId = (cue.sourceName === null && cue.playbackMode === 'loop' ? playback.find(entry => entry.voiceId === cue.voiceId && entry.bar === boundary.bar)?.selectionId : undefined)
      ?? selections.find(selection => previous && selection.takeIds.includes(previous.id))?.id ?? null;
    if (playbackMode === 'quantized-one-shot' && selectionId !== null) {
      const selection = selections.find(candidate => candidate.id === selectionId);
      if (selection?.window.kind !== 'full' || selection.takeIds.length !== 1) {
        issue('one-shot-source', 'Select one complete stored take for quantized one-shot playback.', cue.source);
        selectionId = null;
      }
    }
    if ((playbackMode === 'held' || playbackMode === 'gated') && previous && selectionId !== null) {
      if (!binding?.sustain) issue('sustain-region', 'Declare a trimmed sustain source region before held playback.', cue.source);
      else {
        const selection = selections.find(selection => selection.id === selectionId);
        if (selection) {
          const id = `${selection.id}/held`;
          const sustain = binding.sustain;
          const knobExpression = 'kind' in sustain ? sustain.knobExpression : undefined;
          if (!selections.some(selection => selection.id === id)) {
            selections.push({ ...selection, id, window: 'kind' in sustain
              ? { kind: 'sustain', ...(knobExpression ? { knobExpression } : {}), ...(sustain.rockGuitar ? { rockGuitar: true } : {}) }
              : { kind: 'slice', ...sustain } });
          }
          selectionId = id;
        }
      }
    }
    cues[i] = { ...cue, voiceId, playbackMode, selectionId };
    if (selectionId === null)
      issue(cue.kind === 'stop' ? 'stop-selection' : 'play-selection', 'The named or played cue has no resolved committed source.', cue.source);
  }
  const followTracks: NonNullable<CompiledSong['followTracks']> = [];
  for (const control of mapping.controls) {
    const track = stagedFollow.get(control.buttonId);
    if (!track) continue;
    const source = ref(control.cueRow, mapping.leadInColumn);
    const captures = takes.filter(take => take.voiceId === control.voiceId);
    const [take] = captures;
    const parent = take && selections.find(selection => selection.takeIds.length === 1 && selection.takeIds[0] === take.id && selection.window.kind === 'full');
    if (captures.length !== 1 || !take.captureEnd || !parent || !track.stop || track.stop.bar > finalBar) {
      issue('follow-span', 'A follow row needs one completed capture and one final release within the chart.', source);
      continue;
    }
    const result = compileSheetFollow({
      kind: track.kind, beat: track.beat, beatsPerBar: mapping.meter.numerator,
      bars: chronological.map(([bar, column]) => {
        const cell = ref(control.arrangementRow, column);
        return { bar, a1: cell.a1, text: cell.text };
      }),
      take: { begin: take.begin, end: take.captureEnd }, stop: track.stop, restarts: track.restarts,
    });
    for (const diagnostic of result.issues) {
      const address = diagnostic.a1 ? coordinate(diagnostic.a1) : null;
      issue('follow-arrangement', diagnostic.message, address ? ref(address.row, address.column) : source);
    }
    if (!result.issues.length && result.events.length < 2)
      issue('follow-arrangement', 'Write at least one sampled window before the final release.', source);
    const slices = new Map<string, string>();
    const events = result.events.map(({ at, window }) => {
      if (window === null) return { at, selectionId: null };
      const key = `${window.beginCount}/${window.endCount}/${window.loopCounts}`;
      const existing = slices.get(key);
      if (existing) return { at, selectionId: existing };
      const id = `${take.id}/follow/${key}`;
      selections.push({ ...parent, id, window: { kind: 'slice', ...window } });
      slices.set(key, id);
      return { at, selectionId: id };
    });
    followTracks.push({ buttonId: control.buttonId, voiceId: control.voiceId, source, events });
  }
  const loopFollowTracks: NonNullable<CompiledSong['loopFollowTracks']> = [];
  for (const control of mapping.controls) {
    const { buttonId, voiceId, arrangementRow } = control;
    const directive = stagedLoopFollow.get(buttonId);
    if (!directive || control.rhythmFollow) continue;
    if (control.playbackMode !== 'loop' || mapping.variantRules.some(rule => rule.voiceId === voiceId)) {
      issue('loop-follow-mode', 'Bare follow needs a loop control without another automatic playback rule.', directive);
      continue;
    }
    const variants = new Map<string, { take: CompiledTake; selectionId: string }>();
    for (const take of takes.filter(take => take.voiceId === voiceId)) {
      if (!take.captureEnd) continue;
      const commit = cues.find(cue => cue.id === take.commitCueId);
      const selection = selections.find(selection => selection.id === commit?.selectionId);
      const body = selection && loopFollowBody(take, selection.window, mapping.meter.numerator);
      if (!commit || commit.playbackMode !== 'loop' || !selection || selection.takeIds.length !== 1 || !body || preparedTakeIds.has(take.id)) {
        issue('loop-follow-capture', 'Use a named retained loop with a whole-bar body for bare follow.', commit?.source ?? directive);
        continue;
      }
      const marks = new Set<string>();
      for (let bar = body.first; bar < body.end; bar++) marks.add(normalizedPhrase(at(source.values, arrangementRow, columns.get(bar) ?? 0)));
      const [mark] = marks;
      const captureCell = ref(arrangementRow, columns.get(body.first) ?? mapping.leadInColumn);
      if (marks.size !== 1 || !mark || /\s/.test(mark)) {
        issue('loop-follow-mark', 'Write the same single voice mark throughout the recorded loop body.', captureCell);
        continue;
      }
      if (variants.has(mark)) {
        issue('loop-follow-mark', `Voice mark ${JSON.stringify(mark)} must identify one recorded loop.`, captureCell);
        continue;
      }
      variants.set(mark, { take, selectionId: selection.id });
    }
    const events: typeof FollowTrackSchema.Type.events = [];
    const filters = new Map(control.filteredMarks?.map(({ mark, sourceMark }) => [mark, sourceMark]));
    if (filters.size !== (control.filteredMarks?.length ?? 0) || [...filters].some(([mark, sourceMark]) =>
      !/^[^\s']+$/.test(mark) || variants.has(mark) || !variants.has(sourceMark))) {
      issue('loop-follow-filter', 'Each filtered mark must uniquely refer to a recorded loop mark.', directive);
      continue;
    }
    let previous: typeof events[number] | undefined;
    for (const [bar, column] of chronological) {
      const location = ref(arrangementRow, column);
      const mark = location.text.trim();
      let selectionId: string | null = null;
      const sourceMark = filters.get(normalizedPhrase(mark));
      if (sourceMark || mark.includes("'")) {
        const variant = sourceMark ? variants.get(sourceMark) : /^[^\s']+'$/.test(mark) ? variants.get(normalizedPhrase(mark)) : undefined;
        if (!variant?.take.captureEnd || pointCount(variant.take.captureEnd, mapping.meter.numerator) > pointCount({ bar, beat: 0 }, mapping.meter.numerator)) {
          issue('loop-follow-variant', 'This sampled voice mark needs one matching loop committed by the downbeat.', location);
          continue;
        }
        selectionId = variant.selectionId;
      }
      const lowPass = sourceMark && selectionId ? true : undefined;
      if (selectionId !== (previous?.selectionId ?? null) || lowPass !== previous?.lowPass) {
        previous = { at: { bar, beat: 0 }, selectionId, ...(lowPass ? { lowPass } : {}) };
        events.push(previous);
      }
    }
    if (!events.length) {
      issue('loop-follow-arrangement', 'Mark at least one sampled bar with an apostrophe to follow its recorded loop.', directive);
      continue;
    }
    const track = { buttonId, voiceId, source: directive, events };
    const conflictingCue = loopFollowConflict(track, cues, mapping.meter.numerator);
    if (conflictingCue) issue('loop-follow-cue', 'This cue selects different playback from the followed voice row.', conflictingCue.source);
    loopFollowTracks.push(track);
  }
  const rhythmFollowTracks: NonNullable<CompiledSong['rhythmFollowTracks']> = [];
  for (const control of mapping.controls.filter(control => control.rhythmFollow)) {
    const { voiceId, buttonId, arrangementRow } = control;
    const directive = stagedLoopFollow.get(buttonId);
    if (!directive) continue;
    const captures = takes.filter(take => take.voiceId === voiceId);
    const [take] = captures;
    const parent = take && selections.find(selection => selection.takeIds.length === 1 && selection.takeIds[0] === take.id && selection.window.kind === 'full');
    if (captures.length !== 1 || !take?.captureEnd || take.begin.beat !== 0 || !parent
      || cues.some(cue => cue.voiceId === voiceId && (cue.kind === 'play' || cue.kind === 'stop'))) {
      issue('rhythm-follow-capture', 'Rhythm follow needs one downbeat capture without manual playback cues.', directive);
      continue;
    }
    const beats = mapping.meter.numerator;
    const firstCell = ref(arrangementRow, columns.get(take.begin.bar) ?? mapping.leadInColumn);
    const reading = readArrangementRhythm(firstCell.text, beats);
    if (reading.kind !== 'hits') {
      issue('rhythm-follow-source', 'Write the source strike rhythm in the first recorded bar.', firstCell);
      continue;
    }
    const [beginCount, followingCount = beats] = reading.offsets;
    const endCount = Math.min(followingCount, beginCount + .25);
    const selectionId = take.id + '/rhythm-hit';
    selections.push({ ...parent, id: selectionId, window: { kind: 'slice', beginCount, endCount, loopCounts: endCount - beginCount } });
    const events: typeof FollowTrackSchema.Type.events = [];
    for (const [bar, column] of chronological) {
      if (bar < take.captureEnd.bar) continue;
      const location = ref(arrangementRow, column);
      const reading = readArrangementRhythm(location.text, beats);
      if (reading.kind === 'text') issue('rhythm-follow-pattern', 'Write the individual strike subdivisions for rhythm follow.', location);
      if (reading.kind === 'hits') for (const beat of reading.offsets) {
        const at = { bar, beat };
        if (pointCount(at, beats) >= pointCount(take.captureEnd, beats)) events.push({ at, selectionId });
      }
    }
    if (events.length) rhythmFollowTracks.push({ buttonId, voiceId, source: directive, events });
    else issue('rhythm-follow-arrangement', 'Write a rhythm after the captured bars.', directive);
  }
  if ([...followTracks, ...loopFollowTracks, ...rhythmFollowTracks].reduce((total, track) => total + track.events.length, 0) > PF.MAX_EVENTS)
    issue('follow-limit', `This song exceeds the native limit of ${PF.MAX_EVENTS} follow events.`, ref(1, 1));
  const voices = mapping.controls.map(control => ({
    id: control.voiceId, buttonId: control.buttonId, arrangementRow: control.arrangementRow,
    ...(control.guitarEffect ? { guitarEffect: control.guitarEffect } : {}),
    ...(control.muteToggle ? { muteToggle: true as const } : {}),
  }));
  const { releaseCapturePairs, playbackPairs } = resolveEdgeCues({ authoredCues, cues, takes, selections, chart, voices, meter: mapping.meter },
    (message, source) => issue('edge-cue', message, source));
  const samplePitches: SamplePitch[] = [];
  for (const control of mapping.controls) {
    if (!playbackPairs.some(pair => pair.buttonId === control.buttonId)) continue;
    for (const [bar, column] of columns) {
      if (bar < 1 || bar > finalBar) continue;
      const location = ref(control.arrangementRow, column);
      const used = new Set<number>();
      for (const { beat, midi } of sampledNotes(location.text, mapping.meter.numerator)) {
        const pitch = { buttonId: control.buttonId, at: { bar, beat }, midi, source: location };
        if (midi < 0 || midi > 127 || used.has(beat) || !samplePitchPlayback({ cues, meter: mapping.meter, playbackPairs, selections }, pitch)) {
          issue('sample-pitch', 'Mark one valid note per count with a corresponding one-shot playback.', location);
          continue;
        }
        used.add(beat);
        samplePitches.push(pitch);
      }
    }
  }
  const artifact: CompiledSong = {
    schemaVersion: 7, notationVersion: mapping.notationVersion, id: mapping.songId, title, ticksPerQuarter: 960, meter: mapping.meter,
    source: { spreadsheetId: source.spreadsheetId, sheetId: source.sheetId, sheetName: source.sheetName, range: source.range, digest: await digest(source) },
    mappingDigest: await digest(mapping), chart, voices,
    ...(mapping.inputBindings === undefined ? {} : { inputBindings: mapping.inputBindings }),
    ...(terminalStops.length ? { terminalStops } : {}),
    ...(tail === undefined ? {} : { tail }),
    ...(knobCues.length ? { knobCues } : {}),
    ...(preparation.length || standaloneReference ? { preflight: {
      referenceMidi: standaloneReference?.midi ?? stagedPreparation[0].spec.referenceMidi,
      ...(standaloneReference ? { referenceSource: standaloneReference.cell } : {}),
      cues: preparation,
    } } : {}),
    ...(followTracks.length ? { followTracks } : {}),
    ...(loopFollowTracks.length ? { loopFollowTracks } : {}),
    ...(rhythmFollowTracks.length ? { rhythmFollowTracks } : {}),
    ...(releaseCapturePairs.length ? { releaseCapturePairs } : {}),
    ...(playbackPairs.length ? { playbackPairs } : {}),
    ...(samplePitches.length ? { samplePitches } : {}),
    ...(sourceProfiles.length ? { sourceProfiles } : {}),
    ...(readyLayerAnchorIds.size ? { readyLayerAnchorIds: [...readyLayerAnchorIds] } : {}),
    ...(playableNoteBanks.length ? { noteBanks: playableNoteBanks } : {}),
    parts, rotation, cueWindow: mapping.cueWindow, ...(mapping.notationVersion === 'terse-v2' ? { authoredCues } : {}), cues, takes, selections, playback, diagnostics,
    executable: !diagnostics.some(d => d.severity === 'error'),
  };
  return decodeCompiledSong(artifact);
}

export function inspectCompiledSong(input: unknown): string {
  const song = decodeCompiledSong(input);
  const lines = [`${song.title} (${song.id})`, `Schema ${song.schemaVersion} · ${song.notationVersion} · ${song.executable ? 'executable' : 'BLOCKED'}`,
    `Source ${song.source.sheetName} / gid ${song.source.sheetId} / ${song.source.digest}`, `Range ${song.chart.bars[0]?.bar ?? '?'}..${song.chart.bars.at(-1)?.bar ?? '?'} · ${song.meter.numerator}/${song.meter.denominator}`];
  if (song.preflight?.referenceSource) {
    const { a1, text } = song.preflight.referenceSource;
    lines.push(`PRE-SONG REFERENCE	${a1}	${text}`);
  }
  for (const cue of song.preflight?.cues ?? []) lines.push(`PRE-SONG CAPTURE\t${cue.source.a1}\t${cue.source.text}\t${cue.takeId}`);
  for (const cue of song.knobCues ?? []) lines.push(`KNOB CUE\t${cue.source.a1}\t${cue.direction}\t${cue.action} ${cue.voiceIds.join(', ')}\t${cue.execution}`);
  for (const stop of song.terminalStops ?? []) lines.push(`TERMINAL STOP\t${stop.a1}\t${stop.text}\ttransport end; no extra measure`);
  for (const track of song.followTracks ?? []) lines.push(`FOLLOW\t${track.source.a1}\t${track.source.text}\t${track.voiceId}\t${track.events.length} events`);
  for (const track of song.loopFollowTracks ?? []) lines.push(`LOOP FOLLOW\t${track.source.a1}\t${track.source.text}\t${track.voiceId}\t${track.events.length} events`);
  if (song.tail) lines.push(`TAIL\t${song.tail.source.a1}\t${song.tail.source.text}\tstop backing playback at Tail count 1`);
  for (const part of song.parts) lines.push(`PART\t${part.source.a1}\t${part.name}\t${part.id}\tprofile ${part.profile}\t${part.role.kind}${part.role.kind === 'pad' ? ` ${part.role.buttonId}` : ''}`);
  if (song.rotation) {
    lines.push(`ROTATION\t${song.rotation.voiceId}\trelease after ${song.rotation.inactivityBeats} counted beats of inactivity after accepted jiggle; gate at written end; natural tails`);
    for (const window of song.rotation.windows) lines.push(`ROTATION WINDOW\t${window.source.a1} -> ${window.endSource.a1}\t${window.begin.bar}:${window.begin.beat + 1}..${window.end.bar}:${window.end.beat + 1}\thalf-open\t${window.sources.map(source => source.a1).join(',')}`);
  }
  for (const cell of song.authoredCues ?? []) for (const action of cell.actions) {
    const input = action.operation === 'ru' ? 'release guide' : action.operation === 'pp' ? 'first paired press' : 'press';
    const execution = action.execution.kind === 'beat' ? `bar ${cell.bar + action.execution.barOffset} count ${action.execution.beat + 1}` : action.execution.kind;
    lines.push(`AUTHORED\t${cell.source.a1}\t${cell.buttonId} -> ${cell.voiceId}\t${input} ${action.pressBeat === null ? 'column' : action.pressBeat + 1}\t${action.operation}(${action.sourceName ?? 'default'})\t${execution}`);
  }
  for (const pair of song.releaseCapturePairs ?? []) lines.push(`RELEASE CAPTURE\t${pair.firstTakeId}${pair.secondTakeId ? `\t${pair.secondTakeId}` : ''}`);
  for (const pair of song.playbackPairs ?? []) lines.push(`PAIRED PLAYBACK\t${pair.buttonId}\t${pair.first.bar}:${pair.first.beat + 1}\t${pair.firstSelectionId}\t${pair.secondSelectionId}`);
  for (const bank of song.noteBanks ?? []) {
    const counts = new Map<number, number>();
    for (const note of bank.notes) counts.set(note.slot, (counts.get(note.slot) ?? 0) + 1);
    const slots = [...counts].map(([slot, count]) => `slot ${slot}: ${count}`).join(', ');
    lines.push(`MANUAL NOTES\t${bank.buttonId}\t${bank.notes.length} taps\t±${bank.toleranceMs} ms\t${slots}`);
    if (bank.capture?.target) lines.push(`TUNING SCALE\tMIDI ${bank.capture.target.root} ${bank.capture.target.scale}\tslot order ${bank.capture.slots.join(', ')}`);
  }
  for (const cue of song.cues) {
    const timing = cue.guaranteedStop ? cue.execution.kind === 'next-bar' ? 'guaranteed at next downbeat' : 'guaranteed at cue beat' : cue.execution.kind === 'beat' ? `beat ${cue.execution.beat + 1}` : cue.execution.kind;
    lines.push(`${cue.source.a1}\t${cue.source.text}\t${cue.buttonId} -> ${cue.voiceId}\tbar ${cue.bar} cue ${cue.cueBeat === null ? 'column' : cue.cueBeat + 1}\t${cue.kind} ${timing}\tnew ${cue.takeId ?? '-'} commit ${cue.commitTakeId ?? '-'} selection ${cue.selectionId ?? '-'}\t${cue.captureTail} tempo-hit ${cue.tempoBeatHint ? 'actual press / hint 1' : '-'}`);
  }
  if (song.cueWindow) lines.push(`WINDOW\t${song.cueWindow.earlyMs} ms early / ${song.cueWindow.lateMs} ms late\tties reject`);
  const point = (value: typeof PointSchema.Type | null) => value ? `${value.bar}:${value.beat + 1}` : '?';
  for (const take of song.takes) {
    const arm = song.cues.find(cue => cue.id === take.armCueId)?.source.a1 ?? '?';
    const commit = song.cues.find(cue => cue.id === take.commitCueId)?.source.a1 ?? '?';
    const captured = take.captureEnd ? pointCount(take.captureEnd, song.meter.numerator) - pointCount(take.begin, song.meter.numerator) : null;
    const rest = take.captureEnd && take.loopEnd ? pointCount(take.loopEnd, song.meter.numerator) - pointCount(take.captureEnd, song.meter.numerator) : null;
    lines.push(`TAKE\t${take.id}\t${arm} -> ${commit}\tcapture ${point(take.begin)}..${point(take.captureEnd)} (${captured ?? '?'} counts)\trest ${point(take.captureEnd)}..${point(take.loopEnd)} (${rest ?? '?'} counts, zero source)\tloop ${point(take.begin)}..${point(take.loopEnd)} (${loopCounts(take, song.meter.numerator) ?? '?'} counts)\tgroup ${take.groupId ?? '?'} anchor ${take.phraseAnchorTakeId}\t${take.retention}\t${JSON.stringify(take.phrase)}`);
  }
  for (const selection of song.selections) if (selection.window.kind === 'sustain') lines.push(`SUSTAIN PREPARATION\t${selection.id}\tperiodic source analysis: 80 ms windows; 50..1200 Hz; reject nonperiodic source`);
  for (const selection of song.selections) if (selection.window.kind === 'prefix') lines.push(`SOURCE WINDOW\t${selection.id}\t${selection.takeIds[0]}\t0..${selection.window.endCount} counts, exclusive\toriginal source and loop period retained`);
  for (const selection of song.selections) if (selection.window.kind === 'intro-loop') lines.push(`INTRO LOOP	${selection.id}	${selection.takeIds[0]}	starts at 0; repeats ${selection.window.repeatBeginCount}..${selection.window.endCount} counts, exclusive${selection.window.overlapFinalEighth ? '; layer the final eighth on each repeat' : ''}`);
  for (const selection of song.selections) if (selection.window.kind === 'slice') lines.push(`SOURCE SLICE\t${selection.id}\t${selection.takeIds.join(', ')}\t${selection.window.beginCount}..${selection.window.endCount} counts, exclusive\tloop ${selection.window.loopCounts} counts; captured DSP history retained`);
  for (const diagnostic of song.diagnostics) lines.push(`${diagnostic.severity.toUpperCase()} ${diagnostic.code}\t${diagnostic.source.a1}\t${JSON.stringify(diagnostic.source.text)}\t${diagnostic.message}\towner ${diagnostic.owner}`);
  return lines.join('\n') + '\n';
}
