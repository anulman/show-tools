# How the practice instrument fits together

The Performance Desk is a browser instrument that records your microphone into loops and plays those loops against a song chart. A shared C++ performance engine owns musical time and execution. The browser worklet supplies audio blocks, and the page displays state and submits controls.

The [development guide](development.md) covers starting another session and dividing work. The [practice guide](../ui/practice/README.md) covers performing a take. Source and fixture results describe implementation behavior; installed host capability and physical acceptance require separate evidence.

## Musical time starts with audio frames

A sample frame is one instant in an audio stream. At 48,000 Hz, 48,000 frames represent one second. The C++ clock advances by the number of frames the browser asks it to process. Its beat events carry both a beat ID and a frame timestamp.

The song transport translates those beat IDs into count-in, bar, and beat. A sheet column describes a musical position, but neither Sheets nor the browser's animation timer advances the song.

```mermaid
flowchart LR
	clock["C++ clock compiled to WASM"] -->|"beat ID and audio frame"| transport["C++ song transport"]
```

The default build uses a starting BPM and manual tempo. Microphone input supplies recorded sound. It does not determine tempo in this build. The optional aubio build can follow detected tempo, but the practice UI does not expose that mode.

The C++ performance engine runs inside the audio worklet. Its `pf_process()` call advances the clock and processes the audio block. When a beat falls inside that block, C++ renders up to the crossing, applies the action, then renders the remainder. A queued commit can therefore end a recording and begin its loop at the same boundary.

```mermaid
flowchart LR
	clock["C++ clock compiled to WASM"] -->|"beat ID and audio frame"| transport["C++ song transport"]
	transport -->|"capture and playback at that frame"| samples["C++ sample capture and mixer"]
```

The worklet receives mono microphone PCM and produces separate stereo sample/click and processed-live buses for browser routing. The UI receives snapshots and events after audio decisions. It can stall without becoming the source of beat timing.

Offline product commands remain separate from this audio path. The [deterministic command contract](implementation/deterministic-pipelines.md) rejects invalid inputs or artifacts with actionable diagnostics. Surrounding harness failures request Chief recovery. Neither path schedules audio or supplies a JavaScript fallback for musical execution.

```mermaid
flowchart LR
	clock["C++ clock compiled to WASM"] -->|"beat ID and audio frame"| transport["C++ song transport"]
	transport -->|"capture and playback at that frame"| samples["C++ sample capture and mixer"]
	ui["Practice page"] -->|"acknowledged controls over MessagePort"| transport
	transport -->|"state and events"| ui
```

This is one `AudioWorkletNode`. `PracticeProcessor`, `PerformanceProcessor`, and `BeatProcessor` are classes in its inheritance chain, not separate audio nodes. These classes route browser messages and serialize native state. They do not dispatch musical actions or synthesize clicks in JavaScript.

The main-thread [PracticeAudio adapter](../ui/practice/audio.ts) creates that processor and its local command endpoint. Tracker commands use the node's original port. Practice and sampler commands use a dedicated `MessageChannel`. This local bridge carries controls and observations without a network round trip.

## C++ executes the performance

The [performance engine](../lib/performance/README.md) owns the clock, sampler, and sequencer. Its `pf_process()` entry point advances the clock, finds beat crossings, resolves chart actions, captures input, and renders samples and click audio. The same C++ implementation builds as WASM for browser practice and as a native library. The native host renders the click on its own bus. It writes the processed stereo music mix to the take recorder, and sends a mono fold-down of that music to the left device output. The right device output carries only click. Hardware song click defaults on for each newly prepared song.

The [clock C interface](../lib/beat-tracker/include/beat_tracker.h) supplies phase, beat crossings, command ordering, and optional tempo detection. The [sampler C interface](../lib/sampler/include/sample_engine.h) supplies PCM storage, capture, sparse-hit extraction, retained variants, voices, resampling, gain, mute, and mixing. The [sequencer C interface](../lib/sequencer/include/audio_sequence_engine.h) supplies patterns, quantized launches, playback cues, and capture boundaries.

The performance engine adds song count-in, bar and beat, practice ranges, loop wrapping, chart-action resolution, manual-hit loop resumption, automatic variant selection, channel lights, and control deduplication. It also synthesizes the click. `pf_start()` selects manual tempo and applies the supplied BPM itself. A native caller does not need JavaScript to make those decisions or start the clock.

Stop silences playback and leaves completed takes available. On a mid-song Start, the engine keeps takes completed by the restart point and clears takes it can record again within the selected range. The final beat of a count-in can carry an authored pickup from the preceding bar. Earlier loops wait for a press before re-entering at the current chart position.

Physical pedal taps queue the tempo for the next count 1 in 4/4 and the next count 1 or 4 in 6/8, including during count-in. In 6/8 each tap still represents one written eighth note. During compiled-song playback, a short pedal press becomes tempo evidence on release, using the frame where the press began. Holding the pedal for 350 ms arms the jump preview. The spinner selects a target bar. Physical pads bound only to L1 or R1 move the target one count earlier or later. Without a spinner selection, the count offset is relative to the nearest beat at release. The engine reanchors at the selected count while keeping the current tempo. The engine keeps the last committed takes and blocks the jump while a capture is armed or active. Stop, Panic, and physical input retirement cancel a preview.

Compiled captures index their source frames by chart position. Rhythmic loops use that index to keep their authored length in beats and preserve pitch when tempo changes, including for overdubs recorded at different tempos. One-shots and gated samples use their authored playback modes and continue to use their captured audio duration.

All components link into the same WASM module. The browser's `manual-clock.wasm` filename is retained, but the file now contains the complete performance engine. PCM and musical state stay in its heap.

The TypeScript bridges have narrower jobs:

- [wasm-performance.ts](../lib/performance/wasm-performance.ts) converts a declarative song into native instruction tables, transfers audio blocks, and formats native state and events.
- [wasm-sequencer.ts](../lib/sequencer/wasm-sequencer.ts) maps pattern names and labels to native IDs and reads sequencer state.
- [wasm-sampler.ts](../lib/sampler/wasm-sampler.ts) maps sample and variant names to native IDs and exposes native sample commands and metadata.

The practice worklet calls `pf_process_stems()` for each block. That entry point uses the same C++ clock and musical execution as `pf_process()` while exposing a distinct processed-live stereo stem. It does not call a JavaScript beat handler to decide which sound plays. The old JavaScript sequencer and TypeScript transport implementations are removed. An old WASM artifact without the performance API fails startup instead of falling back to JavaScript scheduling. `pf_abi_version()` checks the binary against the generated interface constants.

The combined browser module has a fixed 448 MiB heap and cannot grow it during audio processing. Song configuration, pattern definition, capture preparation, and file loading are command-time operations that may allocate. Native block processing, beat dispatch, capture, rendering, triggering, and commit do not allocate or reclaim sample or pattern memory. Active voices keep their old buffer when a replacement take commits. Active and queued patterns likewise retain their copied definition when that pattern ID is redefined.

Native diagnostic queries can expose borrowed PCM views in the WASM heap. These views do not transfer ownership to JavaScript. A later preparation, load, or engine disposal can invalidate them, so they are unsuitable for persistent UI storage.

## Input sources retain separate ownership

Canonical songs may contain explicit `inputBindings` from stable physical control IDs to cue-row sets, tempo, or Panic. Absent bindings stay unbound. Packet 7 carries the validated PFI1 extension; native preparation installs it atomically with the song. Hardware installation maps contain observed interfaces, raw inputs and accepted SDK LED channels. They contain no musical target assignments.

The native engine has 32 preallocated input producers. Gateways and the browser worklet assign producer slots and monotonic sessions; clients submit their source role and ordered observations. C++ owns release barriers, selected-row batch ordering, admitted held ownership, queued-action ownership and physical LED images. Stale releases and cleanup cannot release another source. Stop and Start retain bindings. A stopped native song swap with the same input bindings keeps connected producers, their ordered input state, and calibrated jiggle thresholds. The new song begins with fresh cue ownership. If the binding table changes, the swap advances the generation, retires the old producers, and carries the session watermark forward.

Input clients record an attach intent before sending it. The gateway retains its exact assigned native identity and admission revision, and authenticates read-only recovery through the original owner's opaque token. A disconnected endpoint cannot revoke through a replacement client. Candidate input admission waits for authoritative retirement of the old source. Unknown native outcomes remain quarantined; an explicit audio termination resolves them only after the owned controller confirms actual child exit. Server epochs, controller revisions and native revisions remain distinct.

Each browser explicitly chooses keyboard shortcuts or native controls. An unselected browser still supports pointer/touch, with musical DOM keys and wheel disabled. The choice is local to that browser session. Policy changes and blur revoke only keyboard ownership; physical reconnect waits for its own cleanup acknowledgement. Explicit UI Panic remains a global utility with immediate recorder/microphone cleanup. A physically bound Panic stays identified and enters the reserved native priority lane after generation and ownership checks.

Tribulations maps phone acceleration and sharp braking to four declared sample slots. The browser classifies the stroke. Both chart input and audition use the same prepared PCM in the shared C++ mixer. The chart admits hits in bars 137–160. Audition is available while stopped and during playback. Hardware mode binds audition to one authenticated desk connection and releases it when that connection closes. Ending audition clears only its own tails. Transport start, stop, Panic, and song replacement clear audition state.

## A chart supplies actions, and a press performs them

Each song is a loadable module under [songs](../songs/README.md), beside its canonical MusicXML document. `SongScript` supplies a parsed chart, a `Program`, and a practice range. The registry loads the selected module on demand.

The Performance Desk imports complete MusicXML songs, inspects derived instructions and loads executable artifacts while stopped. Sheets JSON and mapping are ingestion inputs only. `compileSheetsSong` interprets that boundary and `importSheetMusicXml` immediately writes and rereads the canonical document. No downstream consumer recompiles archived source JSON. The [cutover guide](implementation/musicxml-cutover.md) defines the profile, commands and verification.

`lib/performance/musicxml-song.ts` reads and writes the `show-tools-song-v3` MusicXML 4.0 profile. Standard elements own title, parts, meter, reference tempo, sections, arrangement words and onset positions. Versioned application metadata owns capture, retained takes, selection windows and controls. A semantic digest covers the interpreted document and song voice metadata, excluding optional import archives and UI selection. Unsupported notation or contradictory displayed commands fail visibly. `musicxml-model.ts` defines the shared parsed report. `musicxml-source-view.ts` projects a bounded sheet-shaped view for catalog discovery and following from that report and typed actions, without consulting the archive.

An operator can publish a complete MusicXML export for the selected song from Desk Settings in Standby. The gateway validates the song and worksheet identities, compiles the replacement with the global button assignments and saved effect defaults, then atomically promotes the chart in a private folder beside the authoring database. The running web service publishes the new chart to connected desks. App bundles continue to supply the baseline catalog. The saved chart is reapplied on restart.

The numbered Desk routes use the same Song selector for performance and rehearsal. For unfinished songs the Desk shows the bundled arrangement and runs a separate cue-free program with the chart’s tempo, meter, and bar range. The generated Hardware catalog carries these validated empty programs beside the existing executable charts. Authored draft marks stay in the source MusicXML. A pad press is acknowledged by the engine and has no chart action until an executable chart is published.

The hardware gateway includes runtime song data in Desk status, bootstrap, and event responses for the browser. Canonical MusicXML and installed song packages retain typed authoring commands. The peripheral bridge reads gateway and engine identity, audio readiness, input routing and lease proofs, and engine-authored lights. Its view, publication, and command decoders ignore chart, effects, tuner, and other browser state. Changes to those fields can ship independently of the bridge.

The [bound Sheets exporter](implementation/sheets-musicxml.md) reads the configured chart through a thin Apps Script adapter and downloads the complete canonical song. Selected rows choose optional musician handouts rather than remove other semantic parts. The rebuilt installer still needs operator installation and Google authorization verification.

Saved song effects and character assignments travel in validated MusicXML voice metadata. The local SQLite/IndexedDB library remains an editor and asset library. Export preserves a staged document's assignments until that exact document is loaded for editing. Imported assignments merge into qualified song bindings without overwriting voices used by other songs. Artwork and recorded audio remain referenced assets.

Captured sources registered as Guitar use the rock amp by default, including alternate Guitar profiles on the same pad. The native program applies it to the Guitar monitor and to playback after the source rack. Guitar capture retains the pre-amp material so gated playback can run the held voicing after the chart's pitch bend and wah. A score can set its voice's `guitarEffect` to `off` to bypass the rock amp, or to `rock` to enable it for a different voice identity.

For discovered parts not managed by the `AF -` prefix, [musician sheets](implementation/musician-sheets.md) provide five-line writing charts with section labels, readable fill annotations and source vocal cues. Explicit musician packages combine all configured voices into one chronological chart, omit absent musicians, and append uncounted Tail writing bars without changing the canonical timeline. `lib/performance/musician-sheets.ts` derives MusicXML and print-native SVG/HTML from the report read from canonical MusicXML. The optional offline PDF renderer consumes those SVG pages; these handouts do not infer instrumental notes or modify performance instructions.

`musician-sheet-plan.ts` condenses literal inactive spans into counted rests while retaining their original cells, and validates explicitly confirmed section references. `musician-annotations.ts` derives section-bounded feel ranges and confirmed vocal annotations. The renderer shares section feel summaries between SVG and MusicXML and anchors vocal text to its source bar. Page-aware headings suppress redundant same-page continuations. Repeated activity markings produce suggestions, not inferred musical equivalence. The MusicXML timeline and PE execution order remain chronological.

Compiled songs separate buttons, logical voices, immutable takes, and retained selections. Schema 7 and Performance metadata version 2 explicitly migrate older canonical data. Packet 7 normalizes alongside legacy packet 6 into one native cue representation. It adds independent launch and playback policies, grouped presses, next-measure beat execution and capture replacement. Four control/mixer banks remain independent of six prepared source profiles. Each immutable take binds its own source profile; Morse/Vocals and Drum/Spit can share controls without sharing capture history or replacing unrelated playback. Source-profile identity is validated against the canonical A-column voice label.

The [terse Sheets cue language](implementation/sheet-cues.md) now executes store-only capture, finite/parity word hits, source-relative loops, prepared hold/gate views, and grouped named actions in C++. Per-action pending slots preserve distinct execution boundaries for a shared press. Native release controls reach held playback. Canonical external sample windows and ordered manual note banks use copied prepared PCM and a bounded pool of overlapping finite voices. The bridges transfer data and controls; they do not schedule these actions. XML-declared external assets are verified and prepared before normal browser/native readiness. Explicit phone motion input reuses the existing control route, while the native authored window decides eligibility. A declared Tuning source order can prepare a scale bank through the shared Tuner and existing Confirm/rightward-motion flow. A Sheets mapping can bind written pad rhythms to captured scale slots, including different slots for different written patterns on one pad. The chart fixes the capture scale. The engine plays the matching slot when you press within the authored window. A mapping can also opt into immediate tuned-pad playback from the first through last written note bar. Each press plays its assigned slot, with an optional alternate selected by the immediately preceding tuned-pad press. The engine clears that history when a run starts or wraps.

`compileChartControls` turns cells into typed actions. The TypeScript bridge uploads those actions as copied instruction data while the engine is stopped. C++ owns the default cue policy. A pad first resolves its current press window. If no cue matches, it can recover a missed playback transition from that pad’s latest reached playback cue or group in the current pass. A blank cell contributes no new instruction.

For example, `rb` during the lead-in automatically queues capture at the first song bar, including when the count-in is skipped. `cb` commits at the next bar and starts the captured loop automatically. `crb` commits and starts the previous take while beginning the next capture at that boundary. `x` stops immediately, and `xb` queues a stop at the next bar. A second tap is not required to start a committed loop.

A scheduled take's authored source endpoint bounds its recording even when its commit cue is missed. Native pending-action processing executes that commit before admitting a source sample at the endpoint. Manual and automatic completion share the same cache publication and effects handoff. A commit-and-arm executes both halves at its declared boundary. The physical mushroom cancels an armed or active draft, preserves committed loops, and queues one restart at the end of the range. Further captures are suppressed until that restart. Loop starts and stops still require a press. A late press respects any upcoming execution boundary and otherwise uses the current chart phase. Finite hits, held and gated attacks, and tempo taps retain their own press rules. Latest UI snapshots expose native take readiness and playback state, while historical event snapshots retain their original observations.

The `ru`, `cx`, and `pp` cues let the engine record two word clips on actual releases and presses, then launch each word from its own quarter-count window around its written beat. The release must come from the input that armed the capture. Losing that input, reaching the deadline, or stopping the transport discards the unfinished take. Both clips can play together.

Number-only notation describes manual hits. Beats are 1 through 4. The subdivisions `e`, `&`, and `a` divide each beat into sixteenths. In `&a]`, the bracket identifies the phrase end, so the hits are 4& and 4a. A generic tap cue plays one hit per press. Without that press, normal loop playback continues.

The complete 218-bar DYC source now retains five captures: one each for Drums & Claps, Bing Bong and Whistle, plus two Cowbell parents covering bars 8–12 and 79–84. The Cowbell `cxb` cues store at the next bar. The sampled-variant mapping retains each bar as a source for later play cues. Legacy `clb` still commits and starts playback from the last bar. C++ snapshots each view's exact source-frame boundaries and original effect state; playback references the immutable parent and preserves evolving history. Sequential matching views continue in order; other sampled bars select their written identity. The shortened phrases at bars 96 and 164 reuse bar 82 through count offset 3.5, excluding its final 4& hit while preserving earlier effect tails. All gains start at unity, and numeric cues use configurable 25 ms early/late windows with ties rejected. `1p*` plays and emits the shared tempo-hit intent at the accepted press frame with beat hint 1; it never rephases time. Explicit marked spans gate backup processing until a full quarter-count of inactivity after the latest accepted jiggle, limited by the written span end. Direction remains available to Video. Native musical time owns the deadline, including tempo changes. The [latest import record](implementation/dyc-latest-import.md) describes the canonical chart revision.

Historical capture fixtures retain the overlapping reservation case in which F21 arms Bing-Bong while R1 records through bar 5. Their recording intervals are disjoint: R1 ends when Bing-Bong begins. Future preparation is permitted during a recording. Native state separates the live route, active capture, and pending reservation; monitoring changes on arm while R1's own rack continues capturing. Shared-boundary commits execute before recording starts in either press order. The first full-source run exposed an overly broad armed-owner guard; the source was not at fault. Older cowbell PCM fixtures establish legacy sampler compatibility only.

A playback prefix is a selection view over an immutable take, not another recording. Native capture observes its exclusive source-frame cutoff against the actual clock and retains that observation per bank. Playback feeds zero source after the cutoff while continuing the selected rack, preserving earlier effects tails. It invalidates the printed-cache shortcut once source history diverges. Selecting a full view restores source admission without changing playback phase or recorded PCM. A view change never authorizes a stopped voice to play.

Drunk Girls is executable from canonical MusicXML, with nine full pickup measures followed by numbered bars 1–128. Its seven captures support finite word hits, named lead and room recordings, the eight-bar guitar loop and prepared held playback. Display labels remain distinct from native chronological measure ordinals. Tribulations is also executable. I Can Change remains a timing-only placeholder and is marked not ready in the song list. All songs begin with empty recorded samples; declared external assets are prepared separately while stopped.

## The UI observes the instrument

The TanStack Performance Desk has a persistent React header and one route per numbered song. The shared Desk runtime owns one live gateway connection for the page. Route loaders read the song chart and effect defaults. Only the explicit song selection command can change the live session. React navigation releases inputs and tools held by that page. Browser mode has its own scoped offline worker. See the [Performance Desk build instructions](development.md#run-the-tanstack-performance-desk).

The [tuner](implementation/tuner.md) is a sibling view inside the same desk. Its injected session capability borrows the existing microphone, WASM instance, worklet, or native PCM owner. `lib/tuner/` owns pitch detection, scale spelling and progression, and reference timing in C++. PF feeds raw input before effects and capture and exposes tuner telemetry separately from song events. The hardware host processes utility audio while transport stays Prepared. Reference audio plays on the browser running the Desk. In Hardware mode the browser renders the observed reference locally and the native host omits the tone from the room mix.

A compiled chart can require scale capture as a Start preflight. The engine holds the requested transport range and count-in while it captures the scale, then starts the run on the final pitch lock. Stop, Panic, or microphone loss cancels unfinished tuning. A completed bank remains available for later Starts while the same chart stays loaded.

[desk.ts](../ui/practice/desk.ts) owns browser interaction and presentation. The TanStack Desk mounts this runtime at the site root and numbered song routes. [model.ts](../lib/performance/model.ts) defines the shared controls and state. The pad grid matches keyboard position, with Q/W above A/S. Escape dismisses an open dialog. Otherwise, it invokes Panic even while a field has focus. Other pad shortcuts avoid fields being edited. The removed foot control is not a record control.

Pad light states come from C++. The UI renders those states. An available unused cue pulses when the loop is inactive. Armed actions, recording, and playing loops glow steadily. A queued stop pulses with diminishing strength until its boundary. Completed stops turn the light off. A redesign can change their appearance while the native engine remains the owner of musical state.

Samples begin at unity gain. Each pad's slider adjusts its channel. The native mute API preserves loop phase; the Performance Desk does not expose a mute button. Stop and Panic cancel pending actions and silence the transport mix. Hardware Stop restores idle microphone monitoring. Panic also silences the monitor. Compiled Stop discards an incomplete draft that cannot satisfy its declared period, preserving any earlier committed take. Browser handlers cancel startup work and release the microphone even when a command fails.

The Performance Desk puts song selection in the header and keeps click, repeat, hardware audio, and button assignments in Settings. Source-backed Vocals and Backup Vocals rows sit above Q/W and A/S. Each effect has an always-visible main-view row with named rotary controls. Slapback exposes Delay, Feedback and Wet; Chorus exposes Rate, Depth, Delay and Wet. Dry voices have no effect rows. Native acknowledgement owns Applied status; knob edits remain drafts until the stopped Apply succeeds. The effect name opens the saved voice library or the hardware stack editor. While transport is stopped, the native host can audition a selected voice through its existing monitor stream. Start restores chart-owned routing. Four pad inputs remain separate from six prepared effect profiles. The default stack follows the chart voice name. Vocals gets Slapback and Backup Vocals gets Slapback followed by Chorus. The chart controls when each voice is routed, including backup rotation intervals. Pad arming keeps its existing immediate monitoring behavior; recording always retains its own source rack.

Initial voice graphs are prepared before compiled capture banks, avoiding a duplicate full-song bank allocation at startup. Native stopped preparation accepts later venue edits atomically with independent profile revisions. Editing one profile preserves compatible resources for the others. Retained takes keep their recorded graph after an edit. Rack snapshots preserve delay and Chorus LFO history, so replay evolves original source rather than reprocessing printed output. The browser records the resulting stems and never adds another dry live path.

## A demo download has a separate audio route

There are two kinds of recording. Sample capture records microphone input into a loop. Demo recording records the performance for download.

The worklet exposes two stereo outputs. Output zero contains rendered samples and click. Output one contains the default live voice after its prepared C++ effects stack. Both outputs connect once to the demo recording destination. There is no separate raw-microphone recording branch. Mono input reaches left and right equally before effects; stereo samples retain their channels.

The Performance Desk uses the browser’s default microphone and AudioContext output. It does not enumerate devices, request an exact input device, or call setSinkId. Device choices belong in browser or system sound settings before Start. Sample/click output reaches speakers through its existing route. Processed live voice reaches speakers through a separate monitoring gate. The operator confirms whether input/output are different physical devices or the same USB audio interface. Either condition permits live monitoring. Same non-USB hardware or unknown identity leaves that gate closed. The adapter does not infer USB classification or compare unrelated input/output device IDs. Microphone loss, replacement, Stop, and disposal invalidate that confirmation. Downloads contain processed live voice independently of the monitor gate.

Live effects are prepared atomically while stopped, before microphone startup and transport Start. The UI configures slapback in this first integrated capability. Native state reports the applied revision and actual live activation. Parameters stay fixed during a run. Start authorizes live processing; Stop/Panic, microphone loss, end, and fatal transport faults clear that authorization and delay state. Later microphone readiness alone cannot rearm it. Rejected parameter or capture commands are not fatal transport faults.

**Start** requests the microphone and prepares demo recording automatically. The lead-in always clicks, even with song click off. The prepared recorder waits until the UI receives the first `playing` state, excluding the lead-in from the download. Its start is therefore tied to a delivered state update rather than a sample-exact worklet export boundary.

After Stop, native MediaRecorder data is decoded locally and sent to a separate [MP3 worker](../ui/practice/mp3-worker.ts). The worker produces stereo 192 kb/s MP3. The page blocks a replacement take while export finishes. A successful export replaces the prior download. A failed export preserves access to the prior completed file.

Samples and finished downloads live in memory. The service worker caches application assets, not performances. Reloading or disposing the audio session loses captured samples. Download a finished take before leaving the page.

Hardware mode records the stereo mix assembled by the native audio pump. The engine reports the song-playing span of each block at its existing beat boundaries, so the recording excludes count-in, idle monitoring, and tuner audio. The pump hands the mix to a bounded queue before device writes. A separate writer encodes PCM16 and publishes the completed WAV by rename. Disk errors and queue overflow fail the demo without stopping the transport. Native Stop, Panic, range completion, and audio shutdown finish the demo.

The gateway serves the latest WAV over the authenticated download route. With no archive configured, it uses the private runtime directory and removes the WAV on normal web service shutdown. An optional private archive directory stores each completed WAV with a stable ID on the EliteDesk. The gateway enumerates pending recordings in bounded batches and serves immutable WAVs by ID. It records an acknowledgement only after the Mac reports a verified write. Host files and acknowledgements survive service restarts. When the profile sets an archive reserve, the gateway reclaims confirmed copies outside the audio owner. The native writer checks its own disk headroom. Running out of archive space fails only the recording. The browser owns its selected directory handle and polls for pending files while the Hardware desk is open. It verifies the selected directory and the WAV contents before acknowledging a save.

Committed sample downloads use a separate read path. `pf_copy_take_audio()` copies at most 4096 frames of processed stereo PCM from the latest committed compiled take into caller-owned storage while transport is stopped. It does not allocate, expose borrowed buffers, render playback, or change sample ownership. The browser worklet transfers those copies; the native host copies them on its owner thread and the gateway authenticates each read. Native run and target identity, or the browser capture generation, fence a multi-chunk export against replacement and restarting. `ui/practice/sample-downloads.ts` builds one ZIP of the selected voices with float WAVs and chart references on the main thread. The desk selects all voices with available takes by default. This exports available source takes, not per-channel performance stems or persistent recording history. Committed printed PCM remains immutable between runs: effect edits preserve the latest cache, recapture requires a new Start, and package preparation creates empty banks in a new controller target. Telemetry publications do not invalidate a download.

## Performance observations and the relay

The C++ engine queues immutable event records with an increasing sequence number and complete transport and channel state. The queue holds 512 records and counts dropped records. The browser formats them as `PracticeEvent`, adds the run ID, and retains the source sequence number. Beat events retain the source frame and sample rate. `PracticeAudio` adds the sheet IDs and explicit column map. This lets observers follow musical position without estimating it from receipt time.

In the EliteDesk desk, enabling hardware audio opens ALSA and monitors the prepared default song voice at unity before transport starts. The native host keeps the Scarlett open while replacing the song program, effects and external samples together when transport is stopped. Switching clears the previous song's in-memory takes; panic silences output until a deliberate Start or another audio session.

In Hardware mode, the EliteDesk emits native performance events on its authenticated `GET /api/events` stream whenever the native engine is active. Connected clients receive these events independently of the browser Desk. [Rhythm Runway](../ui/runway/README.md) opens at `/runway/` on the same Hardware Desk origin. The gateway pairs the loaded MusicXML revision with its projected Runway score. Runway reads the score and native observations with the Desk key and fetches an exact replacement when the loaded revision changes. The browser animates the display. During a pedal bar preview, the transport reports the sounding bar and the preview target separately.

[Phone Shake](practice-quickstart.md#play-phone-percussion) opens at `/shake` on the Hardware Desk origin. It uses the authenticated event stream to follow the selected song and sends calibrated gestures as external controls. The native audio owner checks the run and transport phase before admitting each hit.

The [relay](../lib/relay/README.md) is another separate component. It can forward versioned events and simulated controls for a future hardware producer. It stores no audio. Its default port is 8082; managed practice previews use reserved ports in 20000–29999. The current practice page does not connect to it, and the native producer does not exist yet.

Hardware mode uses the gateway as an alternate control surface for the native host. Browser mode uses local WASM and remains independent on an HTTPS static host. The [native-host handoff](operations/elitedesk-handoff.md) records deployment and verification gates.

## The next features cross different boundaries

The approved effects design processes live mono microphone into stereo through the default or capture-target voice stack, then caches that processed result for sampled playback. Cached audio must not pass through its baked stack again. Logical voice IDs are separate from button IDs. Per-effect venue tuning belongs in the web UI. Eligible monitors and room outputs receive processed live audio when input/output are different physical devices or the same confirmed USB interface. Downloads remain processed independently of that monitoring decision.

The [patches module](../lib/patches/README.md) supplies full-output C++ effects and prepared processed takes. It also contains the standalone [shake percussion instrument](../lib/patches/README.md#trigger-shake-instruments). It generates stereo sound from MIDI-style note events at caller-selected audio frames. Connecting phone motion and mixing those events into a performance require a separate host route. Its standalone [Tribulations guitar](../lib/patches/TRIBULATIONS.md) factory preserves the operator-approved Legato fuzz as a fixed C++ effect with complete snapshots. Production voice catalogs, compiled graph types, and browser controls do not yet expose that factory. Arm immediately switches live processing to the target voice stack. Capture starts at its declared boundary and retains sanitized original mono source, printed stereo PCM, and DSP state. The first playback iteration uses printed PCM while shadow processing original source; later iterations emit the evolving source-processing result. Loop wrap resets only the source cursor. Natural stop tails continue the reached DSP state with zero input. Printed PCM never enters its baked stack again.

The compiled path prepares two cache banks per take while stopped. Overlapping recording intervals reject atomically; future arming for a disjoint interval is allowed. Live-route, active-capture, and pending-reservation state are separate. Detached monitoring tails use prepared snapshots so a still-recording rack keeps consuming original input. At commit, playback takes sole ownership of the completed history; a same-voice new capture begins a fresh source epoch. Latest committed takes retain their graph revision after venue edits. Stopped preparation refreshes reusable banks without replacing that cache. Prepared processing/control application allocates no C++ heap memory. Playback uses unit-rate loops and explicit suffixes; arbitrary seek and live tempo stretching are unsupported.

The [native host](../lib/native-host/README.md) connects the complete engine to synthetic PCM or explicitly configured ALSA devices. Its manual-tempo CMake target excludes aubio and libsndfile. The separate tracker executable still processes WAV files rather than live devices. The stopped native loader accepts portable compiled song instructions. The [persistent gateway](#remote-practice-instrument) owns audio attempts and native process cleanup. The [Mac and Linux peripheral adapters](../lib/peripherals/README.md) deliver identified physical input and engine-authored lights. Installed-device validation and physical acceptance remain target checks.

The native processing path uses prepared buffers and fixed queues. Configuration, preparation, and loading can allocate outside that path. JavaScript state serialization still allocates objects and arrays, so the whole browser worklet is not allocation-free. The native host keeps device processing and engine calls on one owner thread and moves IPC serialization off that thread. Browser correctness tests do not prove hardware audio latency or absence of underruns.

## Why these boundaries exist

The user requested local practice without a deployed relay, UI code under `ui/`, song behavior outside the UI, and an EliteDesk focused on audio. Those instructions establish the architecture's intended direction. The implementation and corrective commits establish the current behavior.

The local WASM clock keeps practice usable on a static host. Song modules keep DYC-specific rules out of generic controls. Deterministic Sheets code makes following repeatable without an LLM in the loop. Centered voice and MP3 export make the recorded demo useful outside the app. The user clarified that the complete musical engine belongs in C++ for both WASM and native execution. That ownership now includes transport, sequencing, chart actions, sampling, mixing, and click generation. TypeScript retains browser adaptation, declarative song loading, and protocol metadata.

The default manual WASM clock excludes aubio. The optional full WASM build and existing native tracker build link GPL-3.0-or-later aubio. The standalone native performance, sequencer, and sampler targets do not use aubio. Effect is MIT-licensed. MP3 export uses an MIT wrapper around LGPL-2.0-or-later LAME. The [MP3 notice](../ui/practice/licenses/README.md) records that copyleft exception.

The rationale above uses this session's explicit requirements, repository code, and commit history. It does not claim an external design review or hardware measurement. Useful changes to inspect with `git show` are `0b34710` for the practice architecture, `75f3afb` for cowbell variants, `91e45b7` for voice centering, `7eb9e09` for Sheets jitter, `fea846a` for lead-in exclusion, and `86fd6ec` for MP3 export.

## Video studies consume explicit time

The [scene authoring store](video-directors/scene-authoring.md) keeps operator script chunks and per-song scene occurrences in a separate local SQLite database at an explicit shared path. It preserves original words, stable scene IDs, unresolved or inclusive bar ranges, current MusicXML revision pins and exact reusable stage versions. Song-scoped revisions and immutable inputs prevent unrelated directors from overwriting one another. Draft exports are derived data; script review and runtime admission remain separate. This store does not migrate the voice catalog, change MusicXML, start a service or execute scenes.

Song directors compose on separately owned Figma song pages under Video (Art). Art owns shared visual assets and their promotion. Video (Procedural) owns scene ingestion and rendering; Performance Engine retains musical ownership. The [director guide](video-directors/README.md) and [registry](video-directors/registry.json) record page ownership, asset requests and renderer handoffs. This organization does not add an automatic Figma-page compiler or complete missing song bindings.

The independent [video studio](../ui/video/README.md) lives under `ui/video/`. Its Street preview composes Figma-derived backgrounds and rigid pixel-art sprites. TypeScript prepares explicit visual state windows into immutable HOLD keys; a generic C++ sampler under `lib/video/` evaluates those keys at a supplied position, natively or through WASM. Pixi and the offline video exporter consume the same sampled actor frames. Neither renderer deforms or crossfades character drawings.

Move-set authoring and artwork correction happen upstream of promotion in Figma. Identity approval is independent of style and source-export parity, and is bound to the approved reference edition and exact drawing/layer hashes. Deterministic preparation and rendering read frozen, hash-checked assets; they never generate, repaint, or redraw the character artwork.

The default fixture keeps every cast member visible. Prepared staging may supply independent body visibility and separate approved poof drawings through a second native HOLD table per actor. Preview and export consume one complete sampled frame; neither reconstructs transition timing. Poofs retain color independently of sampled body grayscale, use the actor's anchor and depth, and do not replace character artwork. Missing staging in legacy inputs decodes once to explicit `all-present` behavior.

Idle selects simple dance, normal performance selects vigorous dance, `!` selects special, and `!!` selects ultra with special fallback only when the character has no ultra. Sampled playback changes presentation to grayscale independently of dance intensity. The main singer stays colored. Backup activity suppresses the main singer to simple dance. The explicit fixture caller supplies activity windows. Full-song preparation separately derives main-vocal eligibility throughout each section starting with a lyric in its leftmost vocals cell and records those spans with source provenance in the private receipt. Unknown marks remain unresolved. Backup eligibility alone does not establish activity.

Visual preparation advances through each actor's authored drawing sequence between written accents. The first written or implicit beat anchors a downbeat; the next drawing waits at least half a counted beat, with later changes permitted a quarter beat apart. For `(4)&a`, beat 4 is the anchor and the two accents follow half and three-quarters of a count later. For `&e3a&`, forward subdivision parsing yields 1&, 2e, 3, 3a, and 4&, with beat 1 as the anchor. Each actor has independent anchors and natural drawing deadlines. Clip timing remains in quarter notes and conversion retains the counted beat unit.

Full-song preparation in `lib/video/song-score.ts` derives planned visual activity from the frozen chart. Outside the main-vocals section rule, blanks select idle and a dash selects normal performance without inheriting earlier emphasis. Cell-level `!!` takes precedence over `!`; beat numbers specify accents. Planned backup activity intersects nonblank cells with the compiler's written rotation spans. This is an authored arrangement, separate from observed knob use or audible execution. Unsupported notation produces source-located diagnostics and blocks preparation. The shorter explicit fixture uses the same visual policy compiler.

With a pinned poof release and approved scene-fit profile, `street-presence.ts` adds activity-driven staging. The singer is already present at song zero and stays onstage throughout. Backup enters at its first eligible cue in each compiled chart section, stays between cues using the existing dance policy, and exits at section end. Other performers enter and exit with their planned activity. A coincident backup section exit and next-section entry retains both cloud events while visibility stays continuous.

Poofs begin half a quarter-note beat before a visibility edge, switch the body under opaque Frame2 at the edge, and finish one quarter-note beat later. Overlapping effects merge into one cloud: the opaque peak holds through the last change before the approved tail plays. Variant selection is stable by actor and transition identity and uses only the fit profile's admitted variants. Cloud scale and offset remain separate from body geometry. Keys and effects use the half-open song duration, so boundary lead-ins and tails are clipped without extending musical time.

Cast preparation reuses the qualified bindings in `lib/voice-catalog/`; it does not introduce another voice-to-character map. Private catalog exports, prepared cast assignments, and source receipts stay outside Git. Its validated in-process time adapter can accept authoritative PE positions, but a complete live per-voice activity, emphasis, and source subscription is not connected. Rendering never advances PE time or replays audio commands. `npm run build:video` is independent of the practice build and leaves the practice offline cache unchanged. The Performance Desk remains the supported audio UI. Actual CRT conversion and audiovisual synchronization remain separate verification tasks.

## Peripheral wiring diagnostics are separate from musical control

[lib/peripherals](../lib/peripherals/README.md) supplies a native operator-run I-PAC probe, capture summaries, and a portable C++ input latch and explicit light math. The Mac and Linux host adapters report actual keyboard and relative-axis input. Guarded LED commands require an explicit operator invocation, observed compatible output descriptor, selected channel, and wiring confirmation. The native host also supplies an isolated four-pulse bench diagnostic. Its timing is diagnostic host IO, not musical scheduling. Enable and pulse commands replace one eight-output enable mask and disable the selected channel's seven peers. Tests open no devices.

[Logical LED recipes](../lib/peripherals/LIGHTS.md) add pure C++ off, steady, smooth pulse, and blink evaluation by opaque LED ID. The PE-coordinated seam accepts explicit levels and PE-authored count-beat position, phase origin, and period. PE exclusively owns musical activation, quantized keyframes, continuous phase, and tempo-change behavior. Hosts sample or deliver engine-authored output without independent musical timers. The evaluator owns no clock, activation policy, or run/device-session gates. Current chart-relative `PF_POSITION_BEAT` wraps on range loops and is not a monotonic phase source. PE snapshot publication and production device delivery remain future integration work.

These tools do not configure firmware or song bindings. Performance Engine still owns musical resolution, applied frames, tempo, and semantic light feedback. Device adapters own actual IO and consumer cadence. The current PF compatibility fixture does not establish the new 6/8 or relative-control contracts, and production browser pad integration remains coordinated work. Local WASM practice remains independent of peripherals and the relay.

## A local library owns voice authoring metadata

The [canonical-data policy](data-retention.md) sets the target ownership: operator authoring data belongs in a database sidecar with backup independent of Git. SQLite is preferred. The following paragraphs describe the current browser-only runtime and the native adapter tested on temporary files. No sidecar host or independent backup is configured. Browser copies must continue to support offline practice without adding a dependency to the audio path.

The Performance Desk's voice editor uses a browser-local SQLite database through `sql.js` in a dedicated catalog worker. IndexedDB stores its complete SQLite snapshot and revision in one transaction. Concurrent tabs use revision checks; a rejected durable write restores the previous in-memory database. This worker is separate from the audio worklet and never advances musical time. There is no catalog server or Sheets/CDP dependency.

The [catalog migration core](implementation/catalog-migration.md) stages lossless v1/v2-to-v3 SQLite conversion, restore-generation metadata and pure offline-replica transitions. A Node-only native file adapter uses the same v3 reader for coherent transactions, revision-checked replacement and consistent local snapshots. It is verified on temporary files and is not wired to the browser worker. Current practice still uses its v2 IndexedDB database. A configured sidecar, coordinated caller cutover and independent off-machine backup remain separate work under the [data-retention policy](data-retention.md).

`lib/voice-catalog/` owns validated voices, ordered effect stages, and qualified sheet bindings `(spreadsheetId, sheetId, labelCell)`. A voice has a stable ID, optional canonical Video character ID, independent avatar-frame token, notes, and zero or more effects. `assets/video/characters.json` is Video-owned identity/provenance metadata. All 51 canonical characters have published static preview avatars. The avatar manifest records five pixel-final snapshots and 46 gallery previews. New assignments start unassigned. Figma node IDs and artwork model IDs are not character identities.

Source rows beginning `AF -` are discovered wherever they occur. Reference instrument rows in the source voice block can carry the same metadata. Only exact compiled source mappings connect a row to an existing native profile. Extra AF/reference rows remain authorable without acquiring an invented audio route. A changed source label requires explicit mapping review. Built-in DYC supplies its frozen source; compiled-only imports expose only declared parts. Literal current-bar sheet cues below the pads describe the arrangement, not detected playback.

The editor distinguishes durable Saved state from native Applied state. Saving a routed voice prepares saved graphs while stopped without requesting the microphone. Start persists current effect drafts before preparing native audio and requesting microphone access. Capture profiles start dry; the default live and rotation live vocal roles retain their approved defaults. C++ still owns all graph execution and retained-take history. JSON library export/import and SQLite backup preserve authoring data; advanced compiled song/packet exports contain timing instructions and do not embed this local library.

A sheet binding also holds an optional cue-row connection, distinct from its AF voice label. The cue cell and label inherit the binding's worksheet identity. Catalog JSON and SQLite schema version 2 migrate version 1 libraries without losing IDs, characters, effect order, notes, revision, or voice-row bindings. An unset cue connection inherits the loaded song's explicit command rows; candidate labels come from rows with written chart content, not inferred hardware names.

`applyCatalogCueRows` resolves saved cue connections into existing pad/rotation mapping rows before the chart panel compiles and inspects source. It rejects changed voice/cue labels and worksheet mismatches. Save does not replace native song instructions. Only the explicit stopped Load staged song action installs the inspected compilation. The editor displays both the saved choice and loaded command row; compiler diagnostics still govern related capture/layer policies. Default-live/unrouted voices do not gain controls from metadata.

## Remote practice instrument

The remote Performance Desk is a persistent control server with one optional native audio child. `PersistentDesk` owns child startup, validated stopped preparation, attempt identity, and termination. Serving the desk acquires no audio device. The native host owns the performance engine and the device audio path after the operator enables audio. The TypeScript gateway serves the desk and translates authenticated controls to its private Unix socket. Attaching, reloading, or disconnecting a browser does not start, stop, or reconfigure the instrument. Native observations publish actual beat crossings, revised beat predictions, compiled cues as they become available, and identified input edges and knob travel. The timestamp domain is the attempt’s audio frames at the reported sample rate. Clients can compare the forecast to the actual crossing in the same clock epoch and revision without using their local wall clocks. Browser audio resources are not used in Hardware mode. The gateway serves Hardware mode at the online-only /ui/live/ route and Browser mode at /ui/browser/. The offline service worker is scoped to Browser practice. Hardware navigation and assets come from the gateway with no HTTP caching. Browser installs ask the serving host for the exact build before they activate. The mode selector uses separate paths on the gateway; changing modes reloads the desk and detaches that controller. Browser audio must be stopped before switching.

Managed ALSA profiles name an expected USB serial, vendor/product, stable control link, ALSA ID, PCM device, and Direct Monitor switch. Native device acquisition resolves the current card and checks both acquired PCM handles against that identity before readiness. It refuses busy, disconnected or mismatched devices and an enabled or unknown monitor switch. The controller separately checks the configured legacy monitor user service before each fresh enable. Neither guard changes another service or mixer. Synthetic tests and Linux compilation verify the software boundary; actual sysfs, hotplug and installed-device acceptance remain target checks.

The native host can trace right-channel PCM at the device write boundary. The audio owner queues beat markers and per-transfer levels after format conversion. A separate thread writes the bounded trace to an opt-in private directory. See the [native host trace guide](../lib/native-host/README.md#trace-right-channel-playback).


The optional CRT camera control uses the Desk gateway independently of native audio. The server owns the OBS credential and restricts cuts to named cameras in one configured scene collection and group. The gateway reads OBS back after each cut. Desktop and mobile render the last confirmed selection and refresh it after local OBS changes. The CRT group feeds a source projector. A cut changes only camera visibility inside that group. A separate Program scene mode allows native OBS apps and the Desk to cut the same output. The gateway selects an allowlisted main-canvas scene by UUID and confirms the Program selection from OBS. See [connect OBS to the EliteDesk](practice-quickstart.md#connect-obs-to-the-elitedesk).

The mobile OBS controls at `/studio/` use the same previews, camera pads, PTZ controls and hardware session key as the Desk. The optional `crtCameras.studioCues` Program-scene list holds ordered display labels and exact OBS scene names. The page requires an explicit confirmation for a show cue. The gateway shares the OBS queue with camera cuts, resolves the selected cue against its allowlist, and verifies the resulting Program scene. With Studio cues configured, the gateway only accepts web camera takes from a confirmed live camera scene. Studio disables camera pads and shortcuts while another scene is on Program. OBS owns playback and end-of-media automation.

CRT camera previews are independent of OBS cuts. The authenticated Desk gateway exchanges WHEP session descriptions with MediaMTX on the Mac and keeps the upstream credentials and session URLs private. The browser receives muted WebRTC video directly from the Mac. Each preview uses an explicit camera-to-stream mapping in the Desk profile. The Mac starts a low-resolution, video-only publisher when a viewer connects. See [OBS camera preview setup](operations/obs-camera-preview.md).

Optional BirdDog framing uses the authenticated Desk and the existing preview. The private profile names the camera, qualified VISCA/IP endpoint, permitted preset slots, and measured trim bounds and framing calibration. The browser sends image displacement or zoom intent. The gateway turns that intent into a bounded absolute move and confirms the resulting position. A single camera owner serializes PTZ commands independently of the OBS Program and recording queue. A command without confirmed completion blocks further PTZ writes until the Desk restarts after a camera check. If completion is confirmed and position readback fails, the next operator request first checks for a stable pose. The gateway sends each command at most once. OBS cuts remain available while BirdDog moves or a camera command is uncertain. The Desk saves operator preset names in a separate SQLite sidecar keyed by camera, preset ID and slot. Renaming is independent of OBS and VISCA.

The authenticated desk snapshot carries the selected song and its installed effect profiles together. The gateway reads those defaults from the same validated package it prepares for the native host. In Standby, the browser renders chart voices and those defaults in read-only controls. With audio ready, native readback supplies the current effect settings and capture state. The native socket sends the complete song manifest when the gateway connects and after successful song preparation. Ordinary snapshots reference its digest. Each connection validates its own manifest before accepting state that refers to it.

Desk lifecycle and native state are separate. Off, starting, stopping, and fault views contain no invented native `PracticeState`. A ready view contains acknowledged native state tied to one attempt and process epoch. The server streams small native patches between lifecycle changes. New clients receive current state, so an existing engine disables Enable and makes Terminate available; an existing performance also disables transport Start. A connection loss preserves the last observed state as stale and disables controls without claiming audio stopped.

Transport Stop retains the engine and captured takes. Terminate audio reaps the native child, releases its device handles, and discards in-memory takes while leaving the web server available. Termination bypasses musical command capacity and wins over an in-progress startup. Child ownership is tracked through not-requested, pending acquisition, and known-handle states. If startup ends without publishing a requested child handle, the controller retains a stopping state because it cannot confirm cleanup. It rejects replacement attempts until managed-service recovery establishes that the owned process group has exited. A failed native child leaves the desk available with a fault and requires explicit enable; it is not automatically restarted. Managed children use a parent PID guard, and the installed web service uses group cleanup to prevent orphan audio after server failure.

The [session CLI](implementation/session-cli.md) manages the web service and the separate audio lifecycle. `session start` starts the server with audio off or preserves an already-running session. `session stop` explicitly stops the service and its audio child. Neither command starts musical transport. The user service has no default session expiry; boot enabling and login lingering remain explicit host setup choices. The CLI reads the installed private profile and uses the same authenticated audio API as the web UI. The [EliteDesk practice quickstart](practice-quickstart.md) covers installed commands, hardware capture, song assignments, and physical acceptance.

Version-two session profiles declare an installed song catalog, a private SQLite authoring database, and the explicit web restart policy. Song selection requires stopped transport. Button assignment saves require audio off. The controller serializes configuration preparation with audio startup, and acknowledges an assignment only after the SQLite compare-and-swap commits. MusicXML remains the song interchange format. The sidecar stores one physical button layout for the desk. The controller uses it with each song’s chart-defined cue rows. The database upgrades an existing Dance Yrself Clean layout into the global record and retains the previous per-song records.

The native owner publishes copied state and events with a process epoch, run identity, and publication revision. Commands report the result applied by the owner. Hardware Desk Start and Stop carry the run identity observed when the operator pressed the control. The native owner rejects a request if a song replacement or another Start has advanced the run. A stale Stop leaves queued controls intact. A lost connection leaves an in-flight outcome unknown; neither gateway nor desk replays it. The gateway validates package metadata and hashes before submitting the compiled packet and initial profiles. The native owner prepares a replacement while stopped and retains the existing instrument if preparation fails.

The [UI host](../lib/ui-host/) is a separate static-only service. A caller-owned Unix socket serializes lifecycle commands through one broker per repository. Its durable registry owns the stable live origin (8084) and permanent worktree/session preview assignments. Immutable snapshots retain verified asset hashes and source receipts. Versioned navigation and scope-specific service-worker caches pin each open page to one build; only the existing browser idle gate can activate a waiting worker. This service owns no musical state, device controls, browser automation, or audio-process lifecycle. See [UI manager operations](ui-manager.md).
The separate [I-PAC device bridge](../lib/peripherals/README.md#persistent-mac-device-host)
runs on the computer carrying USB. Its native helper owns only the qualified
I-PAC interfaces, normalizes input edges, and writes fenced PE-authored light
images. The TypeScript client authenticates to the gateway, bounds ingress and
preserves direction reversals; it chooses no voice, effect deadline or LED phase.
Native `cueButton` resolves all eligible rows at one frame, commits before arms,
and reports independent failures. Release changes held state without performing
cues. Device detach releases held state through the same attempt/host-epoch fence,
leaving musical transport alone.

The Linux release includes the verified helper at `native/peripheral/peripheral-host`
and a standalone `bin/show-tools-peripheral` launcher using the packaged Node runtime.
The release builder and data-only stager check the helper's ELF architecture,
checksums, committed source inputs, and provenance. For independently installed
bridges, the [peripheral preflight](implementation/elitedesk-install.md#check-the-effective-peripheral-bridge)
checks the exact Node bundles and their Desk wire version. Starting the web service does
not start this bridge; `connect --config FILE` attaches it to an enabled, stopped
native engine.

The complete light getter samples continuous native count-beat time. Held
brightness overrides actionable compiled cue warnings and recording's beat pulse,
which override playing's steady level. A timed warning begins two chart counts
before the authored cue and ends at that cue; full-bar warnings last within the
authored bar until accepted. The compiled program derives warning eligibility
from its current timeline and accepted cue state, honoring the practice range
without a separate mutable light state or changing cue execution. Native snapshots and remote SSE carry the complete image unchanged. The
delivery gate owns freshness and successful-write commit, and sends brightness
reports for its explicit mapping. The Linux device helper discovers qualified
evdev and hidraw interfaces under one USB parent and uses the same framed input
and output protocol as the Mac helper. It never advances the musical clock.
Mac Input Monitoring, Linux device permissions, real USB delivery and physical
timing remain separate from fake-host verification.

Compiled take readback includes the actual native playing selection index. The desk uses that index to describe a source-bar view independently of its parent recording. Current DYC's Cowbell has two parent captures and eleven reusable bar identities; its shortened bar-82 admission reuses that same identity. Whole-bar views and shortened views both bound source admission, so the selected view's source span relative to its loop period determines the Trimmed annotation. An absent native selection stays visibly unavailable rather than being inferred from the displayed chart position.

## Host delegation remains separate from the app

When the hardware session profile sets `peripheralProfile`, the gateway and the setup command share the lock next to that profile. A host service operation can take that same lock before checking Standby and hold it through the service readback. While the lock is held, clients can read status or switch audio off. The gateway refuses audio startup and song, chart, and button-assignment changes until the lock clears.

The [host delegation bundle](../lib/remote-performance/delegation/README.md) prepares a conditional retained-consent process for the confirmed EliteDesk host-user app. Installation and activation require host evidence; an inactive repository template is not an activation receipt. The existing messaging gateway remains unchanged. A separately reviewed root-frozen verifier authenticates signed deployment candidates and owns their bounded claim ledger; it runs no app actions. The trusted host steward still verifies actual source and host preconditions. Routine app releases cannot expand or replace the protected grant, signer or verifier.

The [peripheral admission sidecar](../lib/peripherals/delegation/README.md) is a separate fixed-target policy for `show-tools-peripheral.service`, with its own signature namespace, protected signer file and inode-bound ledger. It consumes completed web-stage receipts instead of adding another stager. Its operator-reviewed policy permits only the named peripheral lifecycle/configuration, including an explicit `Restart=on-abnormal` choice; it grants no audio lifecycle, firmware, device-permission, enablement or web-policy changes. Its root initializer publishes only these new protected files and the private peripheral ledger. The existing web checker, grant, signer and audit history remain immutable. Neither source presence nor a signature establishes host admission or hardware acceptance.

### Local physical controls in browser practice

`show-tools peripheral browser` serves a separate, verified practice build on a
private loopback origin and owns one native I-PAC helper. Browser audio remains
the complete WASM C++ engine. An authenticated, single-page connection forwards
physical edges to that engine and its actual `pf_light_output()` image back to
the helper. The transport never derives beat phase or cue windows in JavaScript.
The worklet publishes light images only while this connection is enabled.

The loopback API checks its exact Host, Origin, pairing secret, and connection
lease. Disconnects invalidate the lease and clear the owned output. A heartbeat
watchdog clears stalled output without advancing the musical clock. Physical
USB timing and visible light output remain hardware acceptance checks.

Session CLI and native peripheral bridge share an optional explicit-IP connection route. The configured origin remains the HTTP and TLS identity; routing does not modify host DNS or relax certificate verification. Server TLS certificates and keys configure the listener only. Client trust uses Node default roots or an explicit `caFile` bundle.

The optional Linux peripheral `serve` supervisor owns one qualified helper independently of gateway audio. With no configured input map it waits without opening USB. With a valid map it keeps physical button feedback available while audio is off or the gateway is unavailable. The helper combines observed physical holds with the latest fenced C++ sequenced baseline. A hold sets full brightness; release restores the baseline. Baseline clear does not erase a physical hold. Shutdown clears the owned outputs.

Musical attachment waits for a ready native engine. Offline input edges are discarded rather than replayed on attachment. Each native reconnect uses a fresh fenced attachment while retaining the qualified device helper. USB
ports, event/hidraw node names and PIDs are discovery results, never configuration
pins. Gateway SSE heartbeat deadlines detect lost connections; they do not
advance musical time or schedule lights. Only C++ supplies the musical light
image and native audio continues independently of laptop/phone connectivity.
The supervisor never enables audio or starts/stops transport. Unconfirmed native
source revocation blocks automatic reconnect; helper exit or an ended event
stream alone cannot establish retirement of a source in a running engine. Its
persistent user-unit renderer is source preparation, not an installed host capability.


The rendered web user unit uses the profile's explicit `no` or `on-failure` restart policy. The latter uses a three-second systemd backoff. A new gateway always starts audio-off.
Native faults while the gateway remains available do not trigger that restart
policy. Explicit service Stop stays stopped, and healthy performances are not
restarted. Applying the rendered policy to an installed unit remains a reviewed
deployment operation; no networking or audio lifecycle is changed by rendering.

A fixed-target peripheral operator packet can prepare the first named controller
service. Its installer requires UID/GID1000, verifies the reviewed packet/release
and profile, and only creates/enables/starts that controller. It does not alter
web/native audio, credentials, udev, lingering or any remote authority. Initial
operator activation and later fixed-target remote delegation remain separate.


Peripheral profiles require an explicit jiggle object or `null`. Null disables
only physical musical knob forwarding; validated motion still advances the input
sequence barrier, while buttons and native light delivery stay active. The
bridge neither configures jiggle thresholds nor changes musical timing in this
mode. Operator packets pin peripheral and web release identities independently,
so a controller update does not require redeploying the running web desk.

Chronological measure ordinals are distinct from displayed chart labels. Explicit full-measure prelude metadata lowers pickup columns into native ordinals; MusicXML standard measure numbers and chart labels preserve their authored names. Native capture can prepare an automatic periodic sustain view with bounded source analysis and preallocated rack snapshots while retaining the complete parent take. Tail stop markers use transport completion and do not imply another measure.
