# Follow Hardware practice

Open the Runway HTML from inside the Chromium window you already use with the Sheets follower. Press **Command+O** and pick the HTML file. Open it in one tab. Arrange that window beside the Performance Desk.

In a terminal with the same Show Tools environment, run:

```sh
node --experimental-strip-types /absolute/path/to/clock/follow-desk.ts /absolute/path/to/runway.html
```

Use the actual path you opened in Chromium. Requires Node 22 or later. The helper uses `SHOW_TOOLS_DESK_ORIGIN`, `SHOW_TOOLS_CDP_PORT` (default 9222), and the existing owner-only `SHOW_TOOLS_DESK_TOKEN_FILE` (default `~/.config/show-tools/desk-token`). It also recognizes `SHOW_TOOLS_DESK_FALLBACK_ORIGINS`. Set the Desk origin to the same exact HTTPS origin used by Hardware Sheets following.

Select a song in the Performance Desk. Runway opens that chart at the chart’s practice start, including while the Desk is stopped or in Standby. Press Play to follow the native count-in and chart. Scroll to preview and press **Space** in Runway to snap back. Reload the same Runway tab to resume following at the latest position. Press **Ctrl+C** in the terminal to detach the helper.

The helper opens a second read-only subscription to the same Hardware Desk SSE feed as Sheets. It uses local browser debugging to deliver chart positions only to the selected Runway tab. It keeps the Desk token in the terminal process. A stopped or interrupted feed freezes the tape. For browser-only WASM practice, the existing local Sheets helper receives changed columns without a subscribable beat feed. Live tracking here requires Hardware mode.

The engine publishes the number of written counts remaining in count-in, including the current count. Runway uses that number and the Desk chart meter to display each remaining bar. If you attach mid-count-in, Runway shows the bars still remaining. [Performance engine](../../../lib/performance/src/performance_engine.cpp)

The native host can send a snapshot containing later cue events before it sends the beat event for the current position. Runway accepts that beat's timing when it still matches the current position. [Native host publication order](../../../lib/native-host/service.cpp)

When the engine sends the next beat's frame, Runway uses the frame interval and sample rate to animate the current written count. The animation starts when the browser receives the update and waits for the next confirmed position.

Run the offline clock checks with `node --experimental-strip-types --test clock/clock.test.ts`.
