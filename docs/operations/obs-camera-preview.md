# Run camera previews on the OBS Mac

The Performance Desk exchanges WebRTC signaling through its authenticated gateway. MediaMTX on the OBS Mac sends the video directly to the browser over the show LAN. The preview worker reads each composed OBS camera scene at 480 pixels wide and eight frames per second. It encodes video with VideoToolbox and publishes to a loopback RTSP listener. MediaMTX starts the worker on the first reader and stops it two seconds after the last reader leaves.

## Install the preview service

1. Use Node 22.18 or later and FFmpeg with `h264_videotoolbox`. Enable password authentication on the OBS WebSocket server. Download [MediaMTX v1.22.0 for macOS arm64](https://github.com/bluenviron/mediamtx/releases/tag/v1.22.0) and check the archive against the SHA-256 digest from the release.
2. Create the private install directory at `~/Library/Application Support/Show Tools/Camera Preview` with mode `0700`. Copy the MediaMTX binary and [camera publisher](../../scripts/camera-preview/publish-obs-camera.ts) into it. Generate the reader password with `openssl rand -hex 32` and store it in `reader-password` with mode `0600`. Preserve the existing password on upgrades.
3. Copy the [MediaMTX configuration](../../scripts/camera-preview/mediamtx.example.yml) to `mediamtx.yml` in the install directory with mode `0600`. Replace `INSTALL_DIRECTORY` with its absolute path. Replace `MAC_LAN_IP` and `DESK_LAN_IP` with the assigned show LAN addresses, and put the reader password in `DESK_PREVIEW_PASSWORD`. The Weekends Never Ended installation uses `192.168.0.76` for the Mac and `192.168.0.9` for the Desk.
4. Save the [LaunchAgent](../../scripts/camera-preview/com.show-tools.camera-preview.example.plist) as `~/Library/LaunchAgents/com.show-tools.camera-preview.plist`. Replace `INSTALL_DIRECTORY` with the same absolute path. Set the agent's `PATH` to include Node and FFmpeg.
5. Run `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.show-tools.camera-preview.plist"`. Check `camera-preview.log` for HTTP on the Mac's TCP port 8889 and ICE on its UDP port 8189.
6. Copy `reader-password` to an app-private file on the Desk host. Point its preview profile at `http://MAC_LAN_IP:8889`, authenticate as `desk-preview`, and map each camera ID to its MediaMTX path. Use `facecam` for `Camera - Facecam` and `phone` for `Camera - Phone`. Signaling goes over the private show LAN.

Use the existing OBS scene collection for these paths. The worker checks the named camera input in each scene before publishing, and once per second while running. When the input reports zero dimensions, its preview is unavailable. The camera scenes supply their own crop and rotation.

## Check the installed service

Open both previews in the Desk and check each camera with the corresponding device active. Confirm the Facecam view shows the 4:3 scene. Check that a connected phone has the same orientation and framing as its OBS scene. For an offline phone, the Desk reports an unavailable preview and MediaMTX logs a source timeout.

Close the previews and look for `runOnDemand command stopped: not needed by anyone` in `camera-preview.log`. For a network check, inspect the browser's selected WebRTC candidate pair. The remote candidate should be the Mac LAN address on UDP port 8189. The Mac and the viewing browser must be able to reach each other on that network.

To stop the preview service, run `launchctl bootout "gui/$(id -u)/com.show-tools.camera-preview"`. Use the same command before replacing the installed worker or binary. The preview service sends read requests to OBS and keeps its own process and configuration.

## Frame a BirdDog from the Desk

Click any of the three camera pictures or press its displayed shortcut to cut to it on the CRT. Drag a point in the Close-Up picture toward where you want it framed. Scroll or pinch inside that picture to zoom. The view moves as you aim, and the camera applies the move when you finish the gesture. You can frame Close-Up while it is live. Select a preset below the camera row to recall a shot. To save the current framing, select **Save framing…**, then click the preset you want to overwrite. Select **Cancel** to exit without saving.

Right-click a preset to edit its name. Click away or press Enter to save the name, or press Escape to cancel. With a preset focused, F2 opens the same editor. The Desk keeps names in a private SQLite file alongside its authoring database (`.ptz-presets.sqlite` appended to the database filename). Each name belongs to a camera, preset ID and slot. Keep that file with the Desk’s operator data when moving installations.

Open **OBS controls** in the Desk’s hardware settings or visit `/studio/` from a phone. It uses the same hardware session key. Tap a camera to take it immediately. To play an intermission cue, select it and tap **Confirm take**. The order follows the installed `crtCameras.studioCues` list. Each entry has an `id`, a visible `label`, and the exact OBS `sceneName`. In the Weekends Never Ended collection, Travoltathon Pt 2 runs into Vampire automatically. The standalone Vampire scene starts that clip directly.

Qualify the physical camera before adding `crtCameras.birdDog` to the installed Program-scene profile. Record the model and firmware. Verify preset recall and save, absolute pan and tilt, optical zoom, and fresh position inquiries. Set `protocol` to `visca-x-series` for framed UDP port 52381 or `visca-ptzoptics-tcp` for raw TCP port 5678. The raw mode opens a fresh connection for each exchange and requires a matching command completion after acknowledgment.

Set `cameraId` to the camera with a working WHEP preview. Configure its private IPv4 address in `host`, its named slots in `presets`, and its verified motion bounds and steps in `trim`. Use `framing` to enter measured pan and tilt units per displayed picture width and height at each optical zoom position. Set `speed` and `zoomTolerance` from the hardware check. Test motion first with another camera on Program.

After a command completes, the Desk can retry TCP position inquiries within the operation deadline if an inquiry times out or the connection ends before any reply. It sends the camera command once. If the Desk reports that it could not verify the position, check the preview before trying another action. The next action waits for three matching fresh position readings before sending a command.

If the Desk reports that command completion is unknown, cut to another camera and verify BirdDog locally before restarting the Desk. Coordinate with anyone using an external OBS or camera controller. The Desk service logs `BirdDog PTZ unconfirmed` with the action, failure stage, and reason once per failed command attempt.
