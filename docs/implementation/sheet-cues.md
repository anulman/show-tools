# Sheets cue language

`terse-v2` is the explicit mapping notation version for whitespace-separated actions. Each action is `[press] operation [(source)] [execution]`. Operations are `cr`, `cx`, `r`, `c`, `x`, `p`, `g`, and `h`; compound operations are indivisible. Counts are one-based; `e`, `&`, and `a` are sixteenths. Numeric parentheses before an operation silently establish the press count. Alphabetic parentheses after it identify a source. A leading subdivision uses count one; subsequent subdivisions inherit the last explicit count within the same cell. Each cell resets that anchor.

`(3)&r4 (4)&cr1` presses at 3& and 4&, records on 4, then commits and arms at the following bar's 1. `&cx2` presses at 1& and stores on 2 without launching playback. A numbered execution earlier than its press denotes the next measure; `b` explicitly denotes the next bar. `(4)&cx(lead)b` stores lead next bar. `4er(day)&` and `4ec(day)&` press at 4e and execute at 4&. `x(day)3` has no authored press position and executes on 3. A missing press position means the written bar supplies the cue. Timed presses use the song’s configured acceptance window.

`1p &p 2p &p 3p &p 4p &p` contains eight manual hits. Word playback is finite per hit; guitar playback loops. `3h` sustains one held note until release. `1g` replaces a loop with an ongoing gated instrument mode, permitting repeated press/hold/release until `x` or ordinary `p` exits. A blank cell adds no cue. `4x` or `1x` with no active voice is an intentional dry press. An unnamed `p` on a word pad selects by chart beat parity. Use `pp` below for an ordered pair of word clips. Named sources, immutable takes, and hardware banks are separate concepts.

## Canonical interchange and current execution boundary

`compiled-song.ts` calls `parseSheetCues` at Sheets ingestion. `terse-v2` preserves every valid cell as typed `authoredCues` in the canonical MusicXML performance metadata, including sources, press positions, and execution measure offsets. The reader checks these against the displayed command even in capability-blocked documents. Removing archived Sheets JSON does not lose them. Inspection prints each authored action and timing.

Schema 7 and native packet 7 carry explicit launch policy, playback mode, source name, shared press group, next-measure beat offset, and capture replacement policy. Canonical Performance metadata version 2 migrates version 1 at its boundary. Native packet 6 rows normalize into the same native action representation. Legacy-default DYC still encodes its original packet bytes.

`cx` publishes a complete retained source without launching it. `c` and `cr` retain autoplay. Grid arm, commit, and commit-and-arm run by default at their written boundaries. The mushroom can discard the pending or active recording and queue a restart. Already committed takes stay available. A loop `p`, a stop `x`, or a gate `g` waits for a press. If the normal window has passed, the next press on that row uses the latest reached playback cue or group in the current pass. It applies any unused loop starts, stops, and gate transitions from that group. It uses the written execution point if it is still ahead. A late gate press starts the held note and leaves the loop off when the button is released. Recovery skips finite hits, standalone held notes, and tempo taps. A newer playback cue supersedes older ones on that row. `+` shares one press while preserving each action's execution boundary. Commit publication precedes explicit launches, and an explicit guitar `p` replaces the preceding guitar selection. Guitar capture replacement is an explicit source binding and occurs at capture begin. It is independent of looping playback mode.

Mapping source bindings identify named retained sources independently of physical controls. Word `p` uses finite retrigger playback selected by chart count parity. Guitar `p` loops with source-relative phase. `h` and `g` require an explicit prepared sustain slice, including its original effect-state checkpoint. Release stops the held source, and gated mode remains available for another press until `x` or normal `p`. Missing sustain regions or unbound source effect profiles fail visibly. Named takes carry an explicit prepared profile independently of their bank. Different source profiles sharing a bank preserve independent effects, playback and stops; Guitar aliases intentionally share their replacement profile. Non-numeric Pickup columns with cues also fail visibly until their explicit measure durations and display-label timeline are represented.

Canonical external sample windows permit finite prepared samples with up to 32 simultaneous tails. Preparation copies validated PCM while stopped. Ordered `noteBanks` hold explicit sample slots and chart onsets; a manual hit chooses the next unplayed eligible note within its configured tolerance, skips missed notes, and never autoplays. Canonical assets carry portable WAV bytes, SHA-256 and license provenance. Normal browser and native package preparation verify and load them while stopped. For Christmas and Tribulations, tapping Start on the phone requests motion permission and waits for a still grip, one normal shake, and a brief pause before starting the count-in. Calibration is silent and adjusts sensitivity for that run. A selected wrist mode refreshes its direction from the same stroke. Use Enable shake on the phone if another device starts the run. The motion adapter forwards manual hits over the existing control route. Native windows ignore out-of-range motion and permit overlapping finite tails. Physical sensor thresholds and musical suitability still require operator audition.

For a voice with a sampled-variant mapping, `cxb` stores a whole-bar variant capture at the next bar and keeps each recorded bar available for later play cues.

Add `~b` to an explicit in-bar loop commit to fill the rest of the measure with silence. For an eight-bar loop, write `r(steady)1` in the first bar and `cx(steady)4~b` in bar eight. This records 31 beats and loops for 32. The written padding determines the loop period. Effects may ring through the silence. Use `c` instead of `cx` to launch at the commit point.

Use `p~2` or `p~1..2` to loop numbered phrases from one committed take. Label the whole captured bars on the mapped voice row with prefixes such as `/1/-` and `/2/-`. Each requested phrase must occupy a contiguous set of bars, and a range must run in order without gaps. The compiler reads the captured bars. A capture that repeats an identical sequence of labels uses the first full cycle for phrase selections. For `/1/ /2/ /1/ /2/`, `p~2` selects the second captured bar and `p~1..2` selects the first two. Later arrangement labels can describe the performance freely. For example, two captured bars marked `/1/` followed by two marked `/2/` let `p~2` loop the last two bars and `pb~1..2` launch all four at the next bar line.

Put bare `follow` in a Lead-in cell before the pad's mapped Lead-in column. Keep the arm and commit cues in their usual cells. Each named take supplies one marker through the identical marks on its fully recorded bars. A primed marker on the voice row switches to the corresponding recorded loop on the downbeat. The same marker on consecutive bars keeps the loop playing in phase. A blank or unprimed cell releases the loop.

On a loop row, `follow r4&` records from the count-in pickup and selects one recorded bar per sampled mark at the preceding 4&. End that capture with `c4&` and end playback with `x4&`. In You Wanted a Hit, `-'` selects the first straight kick bar and `!'` selects the last captured bar, the fill.

All My Friends uses bare `follow` to switch between named Piano 1 loops. Captures may run between downbeats or matching pickups in the last beat. For a pickup capture, mark the pattern in the bars after the initial pickup through the bar containing the closing pickup. Here `!'` selects `roll` and `-'` selects `straight`, with chart-driven switches on the downbeat.

On a mapped follow row, put `follow(4)` or `follow(3&)` in the lead-in and use the same count on the row’s `r` and `c`. One continuous capture supplies all the slices. The commit stores it. The engine starts each slice at the written seam. Use one `x` with a written count or `xb` for the final automatic release.

- For Piano, put the written pitches on the voice row and mark sampled destinations with an apostrophe. The slice starts a bar earlier at the configured seam and matches the ordered pair of pitches. For example, the entrance to `A3'` after `G3` uses the captured G3-to-A3 window with its 4& pickup.
- For Guitar, mark the four source repetitions inline with `/1/` through `/4/`. The compiler matches each seam-to-seam window by its incoming held pitch, attacks, and releases. A fresh phrase starts with /1/, ordinary repeats use /2/ and /3/, and the longer written suffix uses /4/. A held C4 uses the captured sustain after the attack. A written `p3&` on the follow row forces the /1/ entrance at that seam. You can press along with an automatic restart or release.


The legacy `dyc-v1` ingestion path explicitly migrates `clb`, `1p*`, and numeric capture cutoffs before the same parser. Cutoffs retain `silence-to-bar-end`; terse numeric suffixes preserve the full source through their actual endpoint. Existing canonical documents remain typed data and are never recompiled from archived JSON. The legacy version remains accepted for existing songs; this milestone does not rewrite their canonical files or the live chart.

## Knob-controlled backing

A knob action with `next-bar` execution requires a recognized turn and applies on the following downbeat. For an essential restart, set the mapping's resume action to `guaranteed-next-bar`. The same downbeat restores the backing if the gesture was missed.

Set `muteToggle` on a pad's control mapping to toggle its playback mute during a song. Written actions such as recording and committing still get the press when they are due. While muted, the voice keeps its place in the written rhythm or loop. Home uses this for Wood Block and Cowbell.

List the cells for essential breaks in the mapping's `guaranteedStops`. Each listed cell contains a stop with a written press beat, such as `2x`, or a next-bar stop such as `xb` or `x(drum+spit)b`. Playback stops at the written boundary with or without the pad press. I Can Change uses guaranteed stops on beat 2 of bars 12 and 64 and guaranteed restarts on the downbeats of bars 13 and 65 for Disco Beat and Tom Toms.

## Pre-song reference note

Write `ref(b3)` by itself in one cell in the Tuner or Lead-in column. The Big red button row is a good place for it. On Start from the beginning, Mushroom plays the reference through the browser. A fresh Mushroom press starts the count-in after the note finishes. Starts from later bars skip the standalone reference when there are no pre-song takes to record. Use `ref(bb3)` for B-flat. Charts with a required tuning bank already supply their own reference notes.

## Counted pre-song vocal takes

Write one `pre(name)4&~2b` cue in the Lead-in cell on each vocal button row. The pickup is counted from the final count-in beat. Write `pre(name)1` to start on the first downbeat after the count-in. The default length is two complete bars, plus the pickup if written. Use `~1b` through `~4b` to specify the number of complete bars. An optional `ref(E4)` before the first `pre` plays one reference note. For example, write `ref(E4) pre(ahoh)4&~2b` on R1 and `pre(lala)4e~2b` on R2.

Write `pre(name)u~2b` for a manual take. Holding the named pad plays one bar of count-in. Release it where you want to start recording, then press it again to commit. The written number of bars is the automatic limit measured from release at the setup tempo.

Start opens the setup while a take is missing. Each mushroom press advances one waiting step, top to bottom. The reference plays once without a pitch confirmation. Counted takes get their own click count-in and store automatically. After the last take saves, the Desk waits for a fresh mushroom press to start the song count-in. The mushroom cancels setup while a reference, count-in, or recording is active. Completed takes survive Stop and a restart of the same song.

For immediate playback, write `p(ahoh)` or `p(lala)` in the song on the same pad row as its preflight capture. The marked bars guide the performer. The pad can trigger its take throughout playback. Each press starts a one-shot and skips a detected quiet lead-in. The full pickup and recording remain available in exported samples.

Use `1po(ahoh)1` or `(4)&po(lala)4&` for quantized one-shot playback. The press guide and launch position must match. A standalone press can queue the cue from the start of its written bar. After the written onset, a press starts at the corresponding offset until the stored phrase ends, including across barlines. Cues grouped with another action accept up to a quarter count early and ⅝ count late. Each accepted cue plays the remaining take once at the tempo set when the note starts. This works for in-song captures as well. Use `3&po(lead)3&+r(ahoh)4` to play the saved lead and arm a later count in the same bar from the same press.

## Verification

`npm run verify:formal:cues` checks the actual parser across its bounded domain and exercises source mutations. The MusicXML verifier checks its own domain and mutations. `terse-wasm.test.ts` executes the shared C++ through real WASM and checks stored silence, finite/parity retriggers, prepared hold/gate release, grouped replacement and missed groups, source phase, external overlap, and ordered manual note hits.

The capture proof explicitly models launch policy. Its conditional successful-autoplay property remains intact, and a separate store-only property forbids publication from creating playback. The current main bound explores 11,894 distinct states with three take identities, two banks per take and three beginnings. Six model mutants and seven actual-source mutants exercise the protected policies. See the source-pinned capture receipt and exclusions in `verification/capture/RESULTS.md`.

Signed rotation velocity is measured in native frame time relative to the baseline captured at button-down. By default, prepared held and gated playback clamps pitch change to three semitones in either direction and resets on release. Initial defaults are 24 rotation units per second per semitone and a 100 ms stale-velocity window, configurable while stopped. Hardware bindings and physical tuning remain unverified.

A periodic source can set `knobExpression: 'wah-bend'` for its `g` cues. Drunk Girls uses it for the L2 Guitar gates. Each press starts at the recorded pitch with the wah centered. Clockwise rotation raises pitch and the wah center frequency. Counterclockwise rotation lowers both. The bend affects the whole note and stops at three semitones in either direction. The wah uses a 30% wet mix. Release ends the note and the next press starts centered.

## Standalone release recording

Write `ru(ahoh)` and a later `cx(ahoh)` on the same one-shot pad row. Hold the pad in the arm bar, release as you begin singing, and press to save the take. A count such as `4&ru(ahoh)` supplies a narrower arming guide. The release and save use your actual gestures. An uncounted `cx` saves on a press or, if missed, two counts past the end of its bar. A counted `cx` uses its count as the guide plus two counts of grace. Multiple pads can have their own sequences, with one microphone capture active at a time.

Use `p(lead)3&+ru(ahoh)` to play an earlier named one-shot on the opening press while arming the new recording. The release starts the new take. Use the named `p(ahoh)` in later bars to play it on hit.

## Release-to-record word pairs

Use this pattern on one cue row with two named one-shot sources:

| Written count | Cue | Input |
| --- | --- | --- |
| 4 | `4ru(drunk)` | Press and hold before count 4. Release as you start singing “Drunk.” |
| 1 | `1cx(drunk)+1ru(girls)` | Press and hold while you finish “Drunk.” Release to store “Drunk” and start recording “Girls” at the same instant. |
| 3 | `3cx(girls)` | Press to store “Girls” when you finish singing. |

The counts guide your gestures. You can begin the first hold as early as the start of its bar or one count before the first guide, whichever comes first. The first and second releases always record the first and second words in order. The final press stores the second word. If you miss that press, the second clip saves automatically two counts after its cut guide or at the end of the selected range, whichever comes first. The second release must have started recording. Stop, Panic, input retirement, and microphone loss discard the unfinished clip and retain any already-stored clip.

Write `4pp(drunk+girls)` to open a two-press playback window around 4 and the next 1. It starts a half count before 4 and ends a half count after 1. The first press plays “Drunk” and the second plays “Girls.” Each accepted press plays its word immediately, even between the two guides. A missing clip uses its press and leaves the other clip available for its own press. The clips can overlap. Use `2pp(drunk+girls)` for 2 and 3, or `2pp(drunk+girls) 4pp(drunk+girls)` for both pairs. A standalone timed one-shot such as `1p(g)` accepts a press up to three eighths of a count early or late. A timed hold such as `3h(b)` accepts a press up to a quarter count early or late. Release the button whenever you want the held word to end. Keep other cues on the same row outside the paired playback window.

On a paired-playback part, mark the intended pitch next to a sampled hit in its arrangement row, for example `2(E3)' 3(E4)'`. The first and second `pp` presses follow their own marked counts, even across a bar line. You can also mark a single timed `p` on that row. A press still plays the whole clip immediately. The engine measures each word separately and shifts its pitch without changing its duration. Unmarked hits and recordings without a clear voiced pitch play at their captured pitch.

The Drunk Girls worksheet has separate recordings of “Drunk” for Girls and Boys. Use these names and cells.

| Cell | Displayed bar | Cue |
| --- | --- | --- |
| P24 | 4 | `4ru(d1)` |
| Q24 | 5 | `1cx(d1)+1ru(g) 3cx(g)` |
| X22 | 12 | `4ru(d2)` |
| Y22 | 13 | `1cx(d2)+1ru(b) 3cx(b)` |

For later playback, pair `d1+g` on R2 and `d2+b` on L1. The nine pickup measures offset the engine's chronological bar numbers. Preserve standalone held or gated cues outside the ordered pairs.

## Pre-song note capture

A note bank may declare an explicit `capture` profile and ordered sample slots separately from its chart melody. The Tuning panel offers Record selected scale only for that supplied source order and a supporting session. It configures the chosen scale, prepares the ordered slots, and enables the existing shared Listen flow. Stable singing at the current target prepares a rolling clip. Confirm or meaningful rightward knob travel locks that clip and advances the existing target. Tiny raw motion does not lock each note. The initial configurable settings are a 250 ms clip, 150 ms stable pitch, confidence 0.9 and tolerance 35 cents.

Start clears Tuner listening and reference playback while retaining completed notes. Stop and microphone loss discard the unfinished capture window; microphone restoration needs explicit Listen. Replacing the song frees its note bank. Duplicate capture slots and slots reserved by external instruments are rejected. ICC has no authored source-note order yet; fixture order does not supply a song's pitches or replace future standard-score ingestion.

Drunk Girls pickup timing is operator-confirmed (2026-11-14) and implemented: `Pickup0` through `Pickup8` are full four-count bars. `Pickup0` through `Pickup7` form the eight-bar source loop. Playback restarts at `Pickup8`; numbered bar 1 begins one full bar later while the loop continues until an explicit stop. Native chronological measures remain separate from displayed labels. The guitar source starts at Pickup0's 3& and retains its original phase within the declared 32-count period. Native periodic analysis prepares suitable hold and gate windows from captured source without replacing the original recording; unsuitable source remains unavailable for held playback. Actual source quality still needs audition. Complete room input and original effects tails remain retained.

Confirmed full pickup measures use `mapping.prelude` entries with explicit labels and count lengths. Internal measures remain chronological; `ChartBar.label` preserves the displayed pickup or numbered bar. The current profile accepts full measures only and rejects unknown or shortened pickup durations. Drunk Girls contains nine full pickups followed by numbered 1–128. Its initial guitar capture starts at Pickup 0:3&, ends at Pickup 8:1, and has an explicitly declared 32-count loop period; the remaining 2.5 counts are virtual source silence. Playback therefore reaches the source attack again at Pickup 8:3& and continues through numbered 1. `terminalStops` retains the authored Tail `x` as an end marker using the existing transport stop, without adding a Tail duration.

When a Tail column contains a playable cue, `mapping.tail.stopAllCell` binds the Big red button's `1x(all)` cell to a backing cut on Tail count 1. The transport gives a playable Tail one measure after the final numbered bar and silences the click from its first beat. Use `mapping.tail.barCell` for a playable Tail that keeps existing backing playback. Written hits continue to use their own controls. The red button keeps its usual Panic behavior.

A source may declare `sustain: { kind: 'periodic' }` instead of manual sustain cuts. Native preparation examines fixed 80 ms capture windows, downsampled to roughly 8 kHz, using at most 256 comparisons per candidate lag and a 50–1200 Hz search. It rejects silence, constant levels and windows with normalized periodic error at or above 0.15. The analysis favors periodic windows with steady energy from cycle to cycle. The selected window is trimmed to complete cycles and retains its prepared effect-rack checkpoint. Held playback fades in once before processing the effects rack. For loop sources with a coherent pitch, the first few milliseconds of source audio blend into a phase-averaged cycle to hold the tone without replaying its original envelope. Other regions use a one-cycle crossfade at the wrap. It leaves the parent recording intact. Memory and rack snapshots are allocated during program preparation; capture analysis uses bounded loops and no allocations. Packet validation permits one automatic analysis view per take. These engineering defaults provide live preparation before the first h/g; sonic suitability of a particular sung word or guitar sound still needs audition. If no window qualifies, h/g returns `PF_NO_SAMPLE` rather than substituting live microphone or an arbitrary beat.

Rebuild Drunk Girls from an authorized frozen source with `node --import tsx scripts/prepare-drunk-girls.ts SOURCE.json OUTPUT.musicxml`. Inspect the promoted artifact with `./show-tools chart inspect songs/drunk-girls.musicxml`. `node --import tsx scripts/verify-drunk-girls-performance.ts` executes the complete canonical chart in native C++ and WASM at 8/48 kHz with deterministic test input, explicit button-down/up events and test-only effect racks. Its receipt compares take metadata and aggregate stem measurements, not raw PCM byte equality or the sound of an actual performance.
