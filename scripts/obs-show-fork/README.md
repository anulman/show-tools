# Stage the Weekends Never Ended Program collection

Run from the repository root.

```sh
obs_dir="$HOME/Library/Application Support/obs-studio"
node --import tsx scripts/obs-show-fork/generate.ts \
  --collection "$obs_dir/basic/scenes/Untitled.json" \
  --profile "$obs_dir/basic/profiles/Basic/basic.ini" \
  --lua "$obs_dir/scripts/weekends-program.lua" \
  --batman "$HOME/Movies/Weekends Never Ended/Batman.The.Movie.1966.1080p.BluRay.x265-RBG.mp4" \
  --output /private/tmp/weekends-obs-program
```

Supply the saved scene collection and profile as inputs. Use the absolute installation path of the Program Lua script for `--lua` and a new staging directory for `--output`. The script checks the saved camera and break source shape and checks that the current account can read the four media files. It records the Lua path for installation alongside the generated OBS files.

The staging directory contains `Weekends Never Ended - Program.json` and `Weekends Never Ended - Program/basic.ini`. The generated profile uses the original recording and audio settings and sets both the canvas and output to 1080×810. The generated collection keeps both camera inputs present in all scenes for ISO recording. Each camera scene frames its selected camera using the saved CRT transform. The saved Program Projector uses the same display index as the legacy fullscreen CRT projector.

Use `npm run typecheck` to check the generator. Generate into a fresh staging directory to validate the current inputs before installing. In OBS, confirm the camera framing on the CRT, both Source Record files during a single recording, and the break sequence and Batman playback through Program.

## Run the fork

With OBS idle, install the generated scene collection into `basic/scenes`, the generated profile folder into `basic/profiles`, and [weekends-program.lua](weekends-program.lua) at the path given to `--lua`. In OBS, select **Weekends Never Ended - Program** in both **Profile** and **Scene Collection**. Use a full-screen **Program projector** on the CRT and use the single Program mode. Select **Basic** and **Untitled** to return to the original layout.

| Action in OBS | Shortcut | End behavior |
| --- | --- | --- |
| Camera - Phone | Ctrl+Shift+1 | Cuts to the phone |
| Camera - Facecam | Ctrl+Shift+2 | Cuts to Facecam |
| Break - Travoltathon Pt1 | Ctrl+Shift+3 | Fades to the last selected camera |
| Break - Travoltathon Pt2 + Vampire | Ctrl+Shift+4 | Fades into Vampire, then returns to the last selected camera |
| Return to camera | Ctrl+Shift+5 | Ends the cue and returns to the last selected camera |
| Doors - Batman | Choose scene | Plays once with its audio excluded from monitoring and recording tracks |

For the band, use [CTD Live Mobile](https://cinetech.digital/live-mobile/) on iPhone or iPad. Join the show network, connect to the OBS Mac with the OBS WebSocket connection info, and use the direct cut on **Camera - Phone** or **Camera - Facecam**. The previews are refreshed stills. Ordinary OBS WebSocket clients with the show password can issue other OBS commands, including recording controls. Give the connection info to the people trusted with those controls.

Use [Program scene mode](../../docs/practice-quickstart.md#use-obs-program-scenes-for-the-crt) on the Performance Desk. For a third camera, add one native Program scene and put its input, with its own Source Record filter, into all Program scenes. Keep its off-air copies outside the canvas. Add its exact Program scene name to the Desk profile.

Before the show, record a short test from a break scene while all cameras send video. Cut through each camera, then stop. Open each `ISO … .mkv` and verify moving video throughout, including when that camera was off screen. The normal Program file is a separate mix. Leave all camera monitoring off. When the sound card is patched to the PA, select it as the OBS monitoring device and turn on monitoring for the Travoltathon and Vampire sources only. Keep macOS output on the laptop speakers.
