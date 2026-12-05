# Project conventions

Read `docs/architecture.md` for current ownership and audio flow. Use `docs/development.md` for parallel workstreams and verification. Update these guides when changing those boundaries. Historical POC plans do not describe the current implementation.

Use TypeScript for new JavaScript scripting. Keep browser UIs under `ui/` and low-level audio modules and hardware services under `lib/`. The Performance Desk is the supported browser UI. Do not restore the retired demo pages.

The complete musical engine runs in shared C++ under `lib/performance/`, `lib/sequencer/`, `lib/sampler/`, and `lib/beat-tracker/`. It owns clock advancement, transport, sequencing, chart actions, capture, playback, mixing, and click generation. Browser worklets pass blocks and controls to `pf_process()` through TypeScript bridges. Keep musical decisions and DSP in C++; do not restore JavaScript beat handlers or scheduling fallbacks. Song scripts supply declarative instructions. Native device hosting and compiled-song loading use the same engine through the persistent hardware desk. Physical hardware input integration remains separate from browser and network control.

Commit each verified milestone during implementation.

Push verified changes to GitHub and merge them to main. Deploy the merged revision as soon as local validation, artifact availability, and the target's operating state permit. CI may finish after deployment. Fix any CI failure and ship the correction.

Use GPT-6.2-Sol (`gpt-6.2-sol`) for Show Tools agents, including workers and reviewers delegated through poteto mode. Use medium reasoning for routine implementation, coordination, and verification. Use high reasoning for architecture, concurrency, formal verification, or difficult debugging. When a full-history fork inherits a different model, use a fresh worker with the target model and provide the task context in its brief. Follow any model or reasoning override the operator gives for a specific task.

Follow `docs/data-retention.md` for canonical stores and cleanup. Figma owns promoted animation, Git owns canonical effect code and concise lessons, and operator authoring data belongs in a database sidecar with independent backup. Extract useful lessons before expiring prototypes and process evidence. Preserve active inputs until the canonical handoff is verified; recordings and current work do not require archival backup.

Follow `docs/implementation/deterministic-pipelines.md` for deterministic commands. Product validation fails closed. When an agent drives an unexpected blocked product operation, present its cause and suggested next steps to the operator, and hold only dependent work. Harness failures return control to Chief for recovery instead of repeatedly interrupting the operator. Chief cannot waive product invariants. Expected negative tests do not trigger operator questions. Use temporary forks and isolated worktrees for delegated improvements without interrupting ongoing sessions.

At kickoff and when scope expands, check active handoffs and open PRs. Name the operator-visible outcome, owner, and branch. Give duplicate outcomes one owner.

Treat the shared CAD viewer as operator-owned during interaction or recording. If operator activity interrupts automation, stop both native UI actions and background scene or camera API writes. Continue with saved captures and headless checks; resume live viewer changes only on an explicit operator request.

The operator manages the Chrome CDP lifecycle. Start or restart it only when explicitly requested. Use `npm run start:cdp` for standalone browser management. The Bash launcher supplies defaults and discovers an installed browser. Keep `.envrc` ignored. `.envrc.example` documents optional overrides.

Use Rhythm Runway at `/runway/` on the Hardware Desk to follow the chart during performance. Practice audio runs independently.

When a design or implementation depends on missing operator-specific facts, block that dependent work and ask concise operator questions. Do not invent hardware configuration, control purposes, protocols, timings, or workflow choices. Distinguish observed current code from intended behavior, and proposed capabilities from verified ones. Continue independent work that uses confirmed facts. For peripherals, start with `docs/hardware-inventory.md`; musical bindings belong to songs and the Performance Engine, not assumptions about button names or knob uses.

Use Effect where it improves asynchronous workflows, resource cleanup, error handling, and external input validation. Keep audio-thread DSP and beat dispatch synchronous and free of Effect runtime work.

# Learning more about Effect

This repository uses the Effect TypeScript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md` completely, and follow the links in the file when required.

If you need to learn more about particular Effect APIs and concepts that the guide does not cover, search through the source code in `node_modules/effect/src`.

Use `./show-tools ui preview [--session NAME]` (or `npm start`) for local practice previews, and `./show-tools ui live --publish origin/main` for a verified merged live build. Never start ad hoc static servers or invent another port after a collision. Use `ui status`, `ui stop`, and `ui shutdown` for manager-owned listeners. Preserve legacy listeners until the operator confirms practice is idle and their ownership is verified. See `docs/ui-manager.md`.
