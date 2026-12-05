# Audition shared patches reproducibly

Run the audition command from a checkout with Node, the project's installed dependencies, and a C++17 compiler available as `c++`.

```sh
node --import tsx scripts/audition-patches.ts \
  --source synthetic --rate 48000 --patch tribulations-guitar \
  --input-gain 1 --output-gain 1 --out /tmp/guitar-audition
```

Use `--input RAW_TAKE.wav` for a take from the operator. For a follow-up after a patch was rejected, keep the original take and pass its recorded SHA-256 with `--input-sha256`. Pinning the take also detects substitutions made outside this tool.

Use `--from-processed B.wav` only when the operator selects a previous audition as the baseline. The processed WAV carries its source and effect chain, so renaming it does not make it eligible as a raw take. An exported clip from another tool may lack this metadata. The command cannot infer the origin of an unmarked WAV.

The selected file keeps its sample rate. Supported input is a nonempty standard RIFF WAV with one or two channels, PCM16 or float32 samples, and a rate of 44,100 or 48,000 Hz. Input is limited to 30 seconds and 16 MiB. The reader opens a nonblocking descriptor, requires a regular file, and bounds reads to its admitted size plus one byte. Growth, mutation, or replacement during the read rejects the input. Compressed audio, extended WAV encodings, and other rates fail with a conversion next step. No decoder, resampler, or substitute source runs automatically.

The native adapter calls the shared C++ factory named by `--patch`. Each factory uses its canonical defaults. The adapter averages stereo source channels, including a selected processed baseline. It applies the input gain, processes the effect, then applies the output gain. Both gains are required linear values from zero through sixteen. The dry control receives the same gains. Rendering supplies zero source through the effect's full declared release bound.

The command creates one fresh output directory containing:

- `source.wav`, the original mono arithmetic mean before gains.
- `A.wav`, the dry control with gains and a zero suffix matching the processed duration.
- `B.wav`, the selected patch output.
- `C.wav`, an exact byte duplicate of B.
- `manifest.json`, the input and original source, ordered effect chain with gains, renderer and PCM hashes, frame counts, sample peaks, and RMS values.
- `provenance.json`, compiler, Node, platform, architecture, and the optional input filename.

Output uses stereo float32 WAV. The source copy is mono float32. The labels reveal each clip's identity, so this is not a blinded comparison. No loudness matching, automatic gain, limiter, playback, microphone access, or external upload occurs. Peak and RMS describe digital samples, not perceived loudness or true peaks. Overloaded or nonfinite output blocks publication and asks for revised gains. Existing output directories and source files are never overwritten.

A successful pack appears only after rendering and validation finish. Source frames must match the decoded file or the fixed two-second synthetic generator. Both rendered outputs must include exactly the selected shared C++ descriptor's release bound. Missing, oversized, or truncated renderer files require Chief repair. Build scratch is removed on both success and failure. The semantic manifest has no timestamps or temporary paths. Compiler and machine details are separate because they can change between environments. Byte-for-byte reproducibility is checked for repeated runs in the same toolchain; numerical identity across arbitrary compilers and hosts is not claimed.

Run the tests with:

```sh
node --import tsx --test scripts/tests/audition-patches.test.ts
```

The tests render actual C++ effects, compare repeated packs at both supported rates, check exact duplicate controls, and independently verify a stereo impulse's arithmetic mean, gains, and Slapback repeat. Negative cases cover corrupt audio, missing tools, invalid arguments, full-scale overload, existing outputs, nonregular files, source growth or replacement, truncated renderer replies, and cleanup. Product blocks exit 2 with a cause and next step. Missing tools and unexpected renderer failures exit 3 for Chief repair. `--json` emits one structured failure object to stdout; human diagnostics go to stderr. Test audio is synthetic. Packs are temporary working data under the project's retention policy.
