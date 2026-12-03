# Tuner in the shared audio session

The tuner borrows the Performance Desk's microphone, audio device, and native performance engine. It has no standalone microphone, AudioContext, WASM loader, or JavaScript pitch detector. The same C++ utility runs inside browser WASM and the native host.

`lib/tuner/` owns monophonic pitch detection, note spelling, scale planning, manual progression, and reference synthesis. `pf_process_stems()` supplies raw microphone input before voice effects and capture. Reference tones enter the sample/click output bus and never enter the digital microphone capture path. Acoustic speaker leakage remains possible.

The initial exercise is one ascending octave including the upper tonic. Major is the default. Natural minor and chromatic have explicit native interval tables. Selections apply immediately. Confirming advances one note without starting or changing reference playback. Whole-scale preview has its own native cursor and never confirms the exercise. Detection never confirms a note. C3 uses MIDI 48, with MIDI 60 as C4.

A reference note lasts 1.5 seconds with a native envelope. Whole-scale playback uses the same notes with 150-millisecond gaps and finishes automatically. Stop sound cancels playback without switching off listening. Manual tuner analysis pauses during playback and for 150 milliseconds afterward. These are initial software defaults rather than measured hardware calibration. Pitch analysis covers 50 to 1500 Hz and reports uncertainty instead of inferring polyphonic notes or notation.

PF owns the utility independently of song transport. Separate tuner readback leaves historical song-event snapshots unchanged. Every tuner mutation checks its observed control revision. Pitch telemetry does not change that revision. Start, Stop, Panic, and microphone loss close tuning and invalidate earlier controls. Activating the tuner requires stopped transport. The browser also prevents tuning during demo output recording because that recording includes the reference bus.

A chart with `requiredBeforeStart` opens the tuner from Start. The engine plays one reference at a time and listens while it sounds. During the tone and its decay, the pitch detector requires vocal overtones to distinguish singing from the reference sine. Once the engine has captured a steady sung note, it holds that sample through a breath or brief pitch drop until you lock it. You can lock it while the reference is still playing. A clockwise turn followed by a counterclockwise turn locks each stable note and cues the next reference. The last note completes the scale and leaves the tuner visible with transport stopped. Press the mushroom to close the tuner and start the count-in. Stop or Close cancels an incomplete bank. Restarting later in the same audio session reuses a completed bank. Starting again at the first bar records a fresh bank.

A mounted view borrows an injected session capability. Opening the view is inert. Closing it stops tuning without terminating the shared audio session. Hardware mode uses the existing native owner and its PCM handles while the song remains Prepared. Utility activity is an additional reason to process audio, not a song Start.

## Scale dial

`ui/tuner/scene.ts` paints the pixel dial from an explicit native `TunerState`, presentation time, aspect, and approved ball image. It owns no microphone, session, timer, or subscription. Its notches use the exact ordered native targets, including the separate upper tonic, clockwise from 7:30 to 4:30 over 270 degrees. Three muted one-pixel dots separate adjacent notches, with one more beyond each endpoint. These decorative dots are not musical targets or progress steps. Only an in-scale pitched observation lights a live notch and its dimmer lower trail. Unvoiced, reference, off, out-of-scale, and out-of-range observations clear the live hit without advancing confirmed progress.

`ui/tuner/dial.ts` connects that painter to the panel. It loads the promoted image, observes available space, and coalesces state/resize updates into one animation frame. Idle views have no perpetual animation loop. Disposal cancels a pending frame, disconnects resize observation, releases the image, and fences late completion. Both aspect canvases use native dimensions with integer CSS scaling and nearest sampling. The sung-note and cents text remain accessible independently of the decorative canvas.

The Figma-approved image and source receipt live in `assets/video/tuner/`. The UI builder validates the hash, native dimensions, nonempty pixels, and transparent corners, then includes the exact image and receipt in the practice offline cache. The deterministic renderer review fixture is separate from the product and opens no audio session.

Run the focused renderer and browser-adapter checks with:

```sh
node --import tsx --test ui/tuner/tests/*.test.ts ui/practice/tests/tuner-dial.test.ts ui/practice/tests/remote-session.test.ts
```

The shared-audio browser fixture also checks native C3 reaching the first dial notch, immediate chromatic target changes, and unchanged manual confirmation. Add `review` to its query string to pause on synthetic C3 for visual review, then use **Continue shared tuner checks** to finish and dispose its audio. This is synthetic input through the existing engine, not installed microphone acceptance.

## Verify the native utility

```sh
cmake -S lib/performance -B /tmp/show-tools-tuner-native -DCMAKE_BUILD_TYPE=Debug
cmake --build /tmp/show-tools-tuner-native -j4
ctest --test-dir /tmp/show-tools-tuner-native --output-on-failure
bash lib/beat-tracker/scripts/build-manual-wasm.sh
```

Native fixtures check scales and spelling, repeated confirmations, finite tone PCM, pitch at 44.1 and 48 kHz, harmonics, silence, noise, input loss, block partitions, and allocation-free processing. The PF integration test checks stopped reference playback on the existing stems, sung pitch readback, and Start/Stop/Panic fencing. Synthetic fixtures establish algorithm and lifecycle behavior, not accuracy on an installed microphone.
