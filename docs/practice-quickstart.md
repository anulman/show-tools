# Start an EliteDesk practice session

Use this procedure on the EliteDesk as `anulman`. It covers Dance Yrself Clean, Drunk Girls, and Tribulations with two through six physical buttons and the dial.

The web service keeps the desk available. The peripheral service reads the I-PAC and lights held buttons, including when audio is off. The header switch’s **Live** setting opens the Scarlett and lets you hear the selected song’s default microphone voice. **Start** starts the count-in and song. In **Standby**, you can switch songs and inspect their voices and installed effect settings.

## Find the installed commands

Open a terminal on the EliteDesk. Run the following block in that terminal:

```sh
PRACTICE_PROFILE=/home/anulman/.config/show-tools/session.json
PERIPHERAL_PROFILE=/home/anulman/.config/show-tools/peripheral.json
PRACTICE_RELEASE=$(python3 - "$PRACTICE_PROFILE" <<'PY'
import json, pathlib, sys
p = json.loads(pathlib.Path(sys.argv[1]).read_text())
if p.get('schemaVersion') != 2:
    raise SystemExit('This profile needs the reviewed V2 deployment. Stop here.')
node = pathlib.Path(p['server']['nodeExecutable'])
root = node.parent.parent
if node != root / 'runtime/node' or pathlib.Path(p['server']['entrypoint']) != root / 'gateway/server.mjs':
    raise SystemExit('Profile does not identify a packaged release. Stop here.')
for name in ('bin/show-tools-session', 'bin/show-tools-peripheral', 'native/peripheral/peripheral-host'):
    if not (root / name).is_file():
        raise SystemExit('Installed command missing: ' + name)
print(root)
PY
) && export PRACTICE_PROFILE PERIPHERAL_PROFILE PRACTICE_RELEASE

practice() { test -n "$PRACTICE_RELEASE" || return 1; "$PRACTICE_RELEASE/bin/show-tools-session" "$@" --profile "$PRACTICE_PROFILE"; }
hardware() { test -n "$PRACTICE_RELEASE" || return 1; "$PRACTICE_RELEASE/bin/show-tools-peripheral" setup \
    --config "$PERIPHERAL_PROFILE" --session-profile "$PRACTICE_PROFILE" \
    --helper "$PRACTICE_RELEASE/native/peripheral/peripheral-host" \
    --bench-dir "$PRACTICE_RELEASE/bench" \
    --runner "$PRACTICE_RELEASE/bin/show-tools-peripheral" "$@"; }
```

If discovery reports an error, stop here. The commands below require the matched V2 release and its installed user services. An older global `show-tools` command does not identify this release.

## Install the peripheral service once

Skip this step after the peripheral service has been installed. Its initial installation must run locally as `anulman`, without `sudo`. The existing remote web-deployment grant does not enable this separate service.

The deployment supplies a reviewed bootstrap reference for the installed application. The installer can have a different revision. Run this block to verify and execute the selected command:

```sh
python3 - "$PRACTICE_RELEASE/release.json" <<'PY'
import hashlib, json, os, pathlib, re, stat, subprocess, sys

def capture(path, limit):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags), 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or (before.st_uid, before.st_gid) != (1000, 1000) or stat.S_IMODE(before.st_mode) != 0o600 or before.st_size > limit:
            raise SystemExit('Bootstrap file has unexpected ownership, type, mode or size: ' + str(path))
        data = stream.read(limit + 1)
        after = os.fstat(stream.fileno())
    stamp = lambda s: (s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_gid, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
    if len(data) != before.st_size or stamp(before) != stamp(after):
        raise SystemExit('Bootstrap file changed during capture. Stop here.')
    return data

if os.getuid() != 1000 or os.getgid() != 1000:
    raise SystemExit('Run this locally on the EliteDesk as anulman, without sudo.')
p = json.loads(pathlib.Path(sys.argv[1]).read_text())
r = p.get('sourceRevision', '')
if p.get('schemaVersion') != 2 or not re.fullmatch('[0-9a-f]{40}', r):
    raise SystemExit('A reviewed V2 release is required.')
staging = pathlib.Path('/home/anulman/.local/share/show-tools/staging')
reference = json.loads(capture(staging / ('peripheral-bootstrap-' + r[:7] + '.json'), 8192))
if not isinstance(reference, dict) or set(reference) != {'schemaVersion', 'applicationSourceRevision', 'installerSourceRevision', 'manifestSha256', 'command'} or type(reference['schemaVersion']) is not int or reference['schemaVersion'] != 1 or reference['applicationSourceRevision'] != r:
    raise SystemExit('Bootstrap reference does not match this application. Stop here.')
installer = reference['installerSourceRevision']
if not isinstance(installer, str) or not re.fullmatch('[0-9a-f]{40}', installer):
    raise SystemExit('Invalid installer revision. Stop here.')
packet = staging / ('peripheral-service-' + r[:7] + '-' + installer[:7])
command = reference['command']
if not isinstance(command, dict) or set(command) != {'path', 'bytes', 'sha256'} or command['path'] != str(packet / 'OPERATOR-COMMAND.txt') or type(command['bytes']) is not int or not 0 < command['bytes'] <= 32768:
    raise SystemExit('Invalid bootstrap command reference. Stop here.')
manifest = capture(packet / 'manifest.json', 32768)
body = capture(packet / 'OPERATOR-COMMAND.txt', 32768)
if hashlib.sha256(manifest).hexdigest() != reference['manifestSha256'] or len(body) != command['bytes'] or hashlib.sha256(body).hexdigest() != command['sha256']:
    raise SystemExit('Bootstrap hashes differ from the reviewed reference. Stop here.')
selection = json.loads(manifest)
if not isinstance(selection, dict) or type(selection.get('schemaVersion')) is not int or selection['schemaVersion'] != 3 or selection.get('mode') != 'waiting-configuration' or selection.get('sourceRevision') != r or selection.get('installerSourceRevision') != installer:
    raise SystemExit('This is not the waiting-configuration packet for this application. Stop here.')
subprocess.run(['/bin/sh'], input=body, check=True)
PY
```

The command uses captured, hash-checked bytes. It installs, enables, and starts only `show-tools-peripheral.service`. It writes no input map and opens no USB or audio device. The service waits for the capture step below. If the reference or packet is missing, deployment is incomplete. Do not guess an installer revision or use an older packet. If a peripheral profile already exists, preserve it and skip this initial-install path.

## Check the services before touching the controls

```sh
practice start
practice status
systemctl --user start show-tools-peripheral.service
hardware --status
practice songs list
```

Expect the web server to be active and the song list to contain `dance-yrself-clean`, `drunk-girls`, and `tribulations`. On a fresh server, audio is off. `practice start` preserves an existing performance.

An unconfigured peripheral service can be active while it waits for an input map. Its journal says that USB is unopened. Continue with capture below.

`practice status` also reports `Linger`. `Linger=yes` permits the user services to survive the last logout. `Linger=no` requires host provisioning before relying on unattended operation.

## Capture the connected buttons

If a song is running, click **Stop** first. Terminating audio discards all recorded takes. To configure hardware, turn audio off:

```sh
practice audio off
hardware --start --stop-performance
```

Follow the foreground prompts:

1. Press Enter to capture blue, yellow, red, green, pedal, and mushroom in order. If some are disconnected, enter two to six connected names separated by commas.
2. Release every control. Press Enter for the named button.
3. Wait for `ARMED`. Press and fully release that button three times. Leave it released.
4. Repeat for each named button.
5. Enter each arcade button's actual LED output number, or `none` if its lamp is disconnected. The pedal and mushroom are switch inputs only.
6. Confirm the listed wiring only after checking the actual connections and polarity.

The setup tool captures actual input codes. It does not derive codes from header labels such as `2SW7`. `--stop-performance` explicitly authorizes stopping the web service and discarding any remaining takes. The tool verifies that its owned processes have exited before capture. This also prevents a browser from enabling audio during the save.

Setup stops the named peripheral service, saves the complete validated map, and starts it after a successful save. It restores a previously active web service after cleanup. On cancellation or failure, read the diagnostic before restarting services. Wait for the terminal to report completion before starting another command.

To preview the default capture plan, run `hardware --dry-run`. To add buttons later, rerun `hardware --start --stop-performance` and include every connected identity you want to retain. Setup replaces the saved button and LED map.

Releases with `bin/show-tools-config` also support `"$PRACTICE_RELEASE/bin/show-tools-config"` for the standard installed profile. With no arguments it captures the buttons and dial together, then saves the complete map and starts the peripheral service. Follow the clockwise and counterclockwise prompts. Each direction gets a five-second capture after `ARMED`. Setup saves only an axis verified in both directions. Setup starts musical jiggle at 4 travel and 2 reversal counts unless the profile already has thresholds. The command stops the web service and discards remaining takes. For a combined setup with explicit settings, pass `--with-dial --stop-performance --start` and your dial options.

## Check the LEDs with audio off

```sh
hardware --test
```

Hold each named button, then release it. Confirm `yes` only if the corresponding LED reaches full brightness while held and returns to its prior level on release. With audio off, the prior level is off.

The test asks you to observe real LEDs. A successful capture or active service does not prove that an LED is electrically connected.

## Capture and test the dial

If you captured only the buttons, you can add the dial without recapturing them. Before mapping the dial, run `hardware --check-knob`. Turn the dial briefly in each prompted direction after `ARMED`, then let it settle. The read-only check keeps motion outside the capture window in the evidence without counting it. It reports axes that moved in opposite directions on the same USB attachment and prints the evidence paths.

Keep audio off. Run:

```sh
hardware --dial --stop-performance --direction clockwise --capture-seconds 5 \
    --jiggle-travel 4 --jiggle-reversal 2
```

Wait for `ARMED`, then turn the dial clockwise during the capture window. Leave the buttons released. If more than one axis moves, choose the listed axis that belongs to the dial. The tool saves the observed relative-Y source and keeps the button and LED map.

The `4` travel and `2` reversal thresholds are initial trial values in raw counts. They are not a calibration result. Repeat this command with different explicit values if small accidental movements activate the effect or deliberate jiggles fail to activate it. Use `--disable-jiggle` instead of both threshold flags to capture the dial with musical jiggle forwarding disabled.

```sh
systemctl --user start show-tools-peripheral.service
hardware --status
```

Expect `Dial: configured`. Direction here labels your capture motion. The tool does not infer degrees, counts per revolution, or an effect assignment.

## Assign buttons for all songs

Open [the EliteDesk Performance Desk](https://proxmox.tail54fc55.ts.net:8443/ui/live/) on your laptop or phone. Keep **Hardware mode (EliteDesk)** selected. If requested, use **Enter key** with the existing private session key. The browser can remember the key on that origin. The live URL loads directly from the EliteDesk. Use it if an older bookmark opens a cached copy. Do not paste the key into a URL or this document.

The default layout is L1 yellow, R1 green, L2 blue, and R2 red. To change the layout:

1. Keep audio off.
2. Open **Button assignments**.
3. Choose **Cue rows** for each connected button you want to use.
4. Check the required `R1`, `R2`, `L1`, or `L2` rows for that button.
5. Leave unused identities **Unassigned**. Use **Tempo tap** or **Panic** only when you want that function on an arcade button. The pedal always taps tempo during practice. The mushroom cancels an armed or recording take, keeps committed loops, and queues one restart after the selected end bar. Press it again while a restart is queued, or press it without an armed capture, to terminate audio.
6. Click **Apply button assignments**. Wait for **Assignments saved.**

A button can perform several cue rows on one press. Each row can belong to only one physical button. Group rows only when you intend to perform their eligible cues together. With two buttons, choose your grouping explicitly. With more buttons, assign the rows separately as desired.

Assignments persist in SQLite and apply to every song. Each song supplies the cues performed by those rows. Stop practice to switch songs. Turn audio off to change assignments.

To replace the whole layout with a JSON array of assignments, run `practice bindings apply --bindings /path/to/buttons.json` with audio off. Each entry pairs a physical identity such as `"blue"` in `controlId` with a `target` such as `{"kind":"cue-rows","rows":["L2"]}`.

## Switch the CRT camera from the Desk

Use **CRT cameras** in Hardware mode. The camera pads are at the top on a phone and below the main controls on desktop. Press **8**, **9**, or **0** to cut to the camera with that number on its pad. Shortcuts work while the Hardware Desk has focus and no dialog or text field is active. The selected pad follows OBS. If a cut cannot be confirmed, check the connection message before pressing again.

When the OBS Mac is serving previews, both pads show muted video. A tap on a preview cuts to that camera. **LIVE** marks the camera OBS is sending to the CRT. A missing preview can mean the camera is disconnected or the browser cannot reach the Mac on the show network.

### Connect OBS to the EliteDesk

1. In OBS, open **Tools → WebSocket Server Settings**. Enable the server with password authentication. Use a private network path that the EliteDesk can reach. Use an encrypted private path or a TLS proxy if the connection crosses a network you do not trust.
2. Open a fullscreen **source projector** for the `HDMI 4x3 Output` group on the CRT. Keep the desired recording scene selected for the OBS program.
3. Put the OBS password in a file readable only by the EliteDesk web service user. Keep that file outside the Desk's static web directory.
4. Add the following `crtCameras` entry to the installed private session profile at `/home/anulman/.config/show-tools/session.json`. Replace the URL and password path with the real values. Use the exact OBS scene collection, group, and source names. List the bottom camera in the OBS group first. It stays visible under the selected camera so the existing OBS hide shortcut returns to that view.

```json
{
	"crtCameras": {
		"url": "ws://obs-mac.example:4455",
		"passwordFile": "/home/anulman/.config/show-tools/obs-password",
		"sceneCollection": "Untitled",
		"group": "HDMI 4x3 Output",
		"cameras": [
			{ "id": "phone", "label": "Phone", "sourceName": "iPWN" },
			{ "id": "facecam", "label": "Facecam", "sourceName": "Elgato Facecam MK.2" }
		]
	}
}
```

5. Apply the profile during the next Desk service restart. Open the Desk on the phone and desktop. Select each camera and check that the physical CRT and both selected pads follow the cut.
6. To add a camera, add it to the OBS group and add a profile entry with a distinct ID. Configure its Source Record filter in OBS if you need a separate file.

### Use OBS Program scenes for the CRT

In the Program setup, the fullscreen **Program projector** sends the selected scene to the CRT. The camera pads cut to named Program scenes. A noncamera scene clears the pad selection. A camera cut during a cue puts that camera on Program immediately. Phone remotes and the Desk read the same Program selection.

In the EliteDesk session profile, retain the existing OBS URL and password file. Set `mode` to `program-scenes`, remove the `group` field, and replace each camera's `sourceName` with its exact Program `sceneName`.

```json
{
  "crtCameras": {
    "url": "ws://obs-mac.example:4455",
    "passwordFile": "/home/anulman/.config/show-tools/obs-password",
    "sceneCollection": "Weekends Never Ended - Program",
    "mode": "program-scenes",
    "cameras": [
      { "id": "phone", "label": "Phone", "sceneName": "Camera - Phone" },
      { "id": "facecam", "label": "Facecam", "sceneName": "Camera - Facecam" }
    ]
  }
}
```

Use the paired Program profile and collection in OBS. See the [show setup and operator handoff](../scripts/obs-show-fork/README.md).

## Test one capture before playing the whole song

Start with Dance Yrself Clean:

1. Select the song with audio off. Check the song’s practice range and the desk’s global button assignments.
2. Set the Scarlett monitor level before enabling audio.
3. Switch from **Standby** to **Live** in the header. Wait for audio to come on and check that you hear the processed microphone while transport is stopped.
4. Click **Start**. During the count-in, check the click and processed microphone sound. Perform the first written recording cue with its assigned physical button. If routing or levels are wrong, use **Panic** or switch to **Standby** to silence the output before continuing.
5. Check that the recording button pulses with the beat. Hold it briefly to check that full brightness overrides the pulse.
6. Release it. Check that the recording pulse resumes. After commit, check playback. The LED becomes steady when its assigned rows are playing and none are recording; a continuing recording keeps the pulse.
7. Click **Stop**. Check that the takes remain available.

If the short test passes, start the full practice range. Then repeat the short test and full practice for Drunk Girls and Tribulations. To change songs, click **Stop**, then select the next song with audio still enabled. Changing songs clears the previous song’s in-memory takes. The arcade controls reconnect with the same global assignments. Use the desk’s **Panic** control if you need to silence the mic while they reconnect.

For Drunk Girls, check the eight-bar pickup loop before the later sustained-sample passages. For Tribulations, check replacement guitar layers and the prepared tambourine sample. Musical cues come from the canonical chart. A missed play or stop remains missed. Only authored commit operations auto-complete.

During a song, any configured button with an LED still reaches full brightness while held, including an unassigned musical button. Release restores the sequenced level. Recording pulses take priority over the playing level, which is at most 70%.

## Play phone percussion

1. On the phone, open `/shake` on the same HTTPS address as the Hardware Desk. You can also open **Phone Shake** from Hardware settings. Enter the Desk key if prompted.
2. On the main Desk, select **Tribulations** for tambourine or **Christmas Will Break Your Heart** for sleigh bells. Enable Hardware audio.
3. On the phone, tap **Enable shake**, grant motion permission, and follow the calibration prompts. Use **Resume shake** if you switch away from the page and return.
4. Start the song on the main Desk. Test the written shake cues on the phone before performing.

Tambourine and sleigh bells respond throughout their songs. The chart’s Phone row shows the written part. On **Phone Shake**, use **Recalibrate** to fit a fresh shake for the selected instrument. **Copy last run log** copies the recent motion readings, detected strokes, and Desk replies from the current or most recent run in the phone tab.

## Download a practice demo

**Start** records a stereo demo after count-in. Press **Stop** to finish both practice and the demo. Press **Finish take** to save the demo and keep playing. When **WAV ready** appears, **Download take** still saves the latest completed take.

To save takes automatically, use the Hardware desk in a Chromium browser on the Mac. Open **Settings → Recording → Choose recording folder…** and choose a writable folder on the external drive. Keep the desk open. After a take finishes, look for **Saved to** beside the recording controls. If access expires, use **Allow folder access**. If the drive disappears, reconnect it so the desk can retry. **Turn off automatic saving** clears this browser's chosen destination.

The host profile needs a configured recording archive for automatic saving. Without it, download each demo before stopping the web service or finishing another demo. With the archive enabled, the EliteDesk keeps its WAVs and copies each pending take into a distinct file on the Mac. The selected Mac folder is specific to this browser and desk address. If you see **Archive full**, playback can continue. Reconnect the archive drive to save pending takes or free space on the EliteDesk, then start a new take.

Use **Voice samples** after stopping transport to download individual committed chart takes.

## Stop and start without an agent

These commands act on the existing installed services. Use the same terminal definitions from the first step.

```sh
# Inspect without changing audio or transport.
practice status
practice audio status
hardware --status

# Enable stopped audio, or terminate it and discard takes.
practice audio on
practice audio off

# Stop or start the web server. Stopping also discards native takes.
practice stop
practice start

# Stop or start hardware capture and physical LED feedback.
systemctl --user stop show-tools-peripheral.service
systemctl --user start show-tools-peripheral.service

# Read recent diagnostics.
journalctl --user -u show-tools-web.service -n 80 --no-pager
journalctl --user -u show-tools-peripheral.service -n 80 --no-pager
```

Use the desk's **Stop** button to stop transport while retaining takes. The CLI's `stop` command stops the web service and discards takes. Stopping the peripheral service also stops idle button feedback.

To stop both services for the night:

```sh
systemctl --user stop show-tools-peripheral.service
practice stop
```

## Back up button assignments

Choose a new backup filename:

```sh
practice bindings backup --output /home/anulman/practice-bindings-backup.sqlite
"$PRACTICE_RELEASE/bin/show-tools-session" bindings verify \
    --input /home/anulman/practice-bindings-backup.sqlite
```

This backup contains global button assignments and any archived per-song records. It excludes MusicXML charts, effects, character assignments, and recordings. Restore creates a new database file and does not change the running profile:

```sh
"$PRACTICE_RELEASE/bin/show-tools-session" bindings restore \
    --input /home/anulman/practice-bindings-backup.sqlite \
    --output /home/anulman/practice-bindings-restored.sqlite
```

## Resolve a failed check

| What you see | What to do |
| --- | --- |
| V2 profile or installed command is missing | Complete the matched release deployment. Do not substitute the old global CLI. |
| `songs list` lacks a practice song | Check the deployed catalog. Do not substitute an unapproved effects file to make a package load. |
| Setup rejects the service unit | Install the reviewed unit for this release and profile. Do not run a second USB reader. |
| Setup was cancelled and the web service is stopped | Run `practice start`, then inspect `hardware --status`. Rerun capture if no configuration was saved. |
| Capture reports no complete pairs | Release every button. Rerun capture and wait for `ARMED` before pressing the named button three times. |
| Two buttons produce the same identity | Capture and configure distinct board key assignments before mapping them to different song actions. |
| Capture works, but an LED stays dark | Check the saved output association, LED supply, wiring, and peripheral journal. Do not infer an enable-mask or firmware change. |
| A held LED works, but no cue runs | Check audio readiness, the desk’s global row assignments, and the current chart cell. Idle presses are not replayed when audio starts. |
| A button stays at full brightness after release | Stop the peripheral service. Check for a missing release or device error before restarting it. |
| Song selection or assignments are disabled | Click **Stop** before selecting a song. Switch to **Standby** before changing button assignments. |
| Audio fails to enable | Read the web journal. Check the configured interface and its direct-monitor setting. Do not choose a floating default device. |
| The browser disconnects | Click **Reconnect** in the header. A disconnected browser does not stop native audio. Check status before starting or restarting anything. |

Physical readiness requires observed button pairs, visible held and released LEDs, dial capture, microphone capture, and audible playback on the EliteDesk. Synthetic tests alone do not establish those results.

## How a press reaches the instrument

The peripheral service reads the physical button:

```mermaid
flowchart LR
    button[Button] --> peripheral[Peripheral service]
```

That service also owns held-button lighting. This path works with audio off:

```mermaid
flowchart LR
    button[Button] --> peripheral[Peripheral service]
    peripheral --> led[LED]
```

When audio is enabled, the service also forwards the press to the C++ engine. The engine decides which chart cues are eligible and supplies the recording or playback light level:

```mermaid
flowchart LR
    button[Button] --> peripheral[Peripheral service]
    peripheral --> led[LED]
    peripheral -->|Audio enabled| engine[C++ engine]
    engine -->|Sequenced light level| peripheral
```

The held press overrides that level at full brightness. Release reveals the engine's current level again. The web page sends controls and displays state; closing the page does not stop the native performance.
