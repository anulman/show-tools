# Rhythm Runway stage study

Runway displays a frozen Show Desk chart snapshot beside the Performance Desk. Use [the Hardware clock adapter](clock/README.md) to follow the Desk in an existing local Chromium tab. The renderer owns presentation and browsing. The Desk owns musical time.

## Build a local copy

Run from this directory using Node 22 and Python 3. Supply the captured worksheet snapshot and the score JSON produced from that same snapshot by the chart visualization importer.

```sh
runway_dir="$(mktemp -d)"
python3 projection/read-bindings.py ../.. "$runway_dir/bindings.json"
node --experimental-strip-types projection/project.mts \
  /path/to/score.json /path/to/snapshot.json "$runway_dir/bindings.json" \
  "$runway_dir/projected.json" "$runway_dir/evidence.json"
node shell/build.mjs . "$runway_dir/projected.json" "$runway_dir/runway.html"
node shell/build.mjs . "$runway_dir/projected.json" "$runway_dir/runway-study.html" --study
```

Open the generated HTML as a local file. Shift-scroll or swipe horizontally to browse. Press Space to return to the clock. The study file adds striped cue windows and relative pitch.

For offline clock verification run `node --experimental-strip-types --test clock/clock.test.ts`. With Playwright installed, `shell/check.mjs` verifies the supplied 12-chart fixture. Pass the directory containing its `index.html` and `study.html`. Set `RUNWAY_CHROME` to use locally installed Chrome. The chart snapshot stays with the local study output.

## Open Runway on the Hardware Desk

Open `/runway` on the same HTTPS address as the Hardware Desk. The page uses the saved Hardware Desk key for that browser profile. If the key is missing, select **Connect** and enter it. The chart and event stream require the key. Runway switches to the selected song even while the Desk is stopped. It follows tempo, count-in, and position from the native clock.

The release builds a Runway score from the exact MusicXML in its packaged song catalog and a trimmed, browse-only source for Someone Great. The browser checks the loaded Desk chart version, song identity, worksheet, meter, and ordered column mapping before following. A mismatched map leaves Runway in browse mode. Use the matching catalog release or regenerate Runway after that chart revision is adopted.

The release serves responsive Runway assets from its existing static root and keeps the score outside it. The native audio service continues to own playback. Runway makes only authenticated read requests.
