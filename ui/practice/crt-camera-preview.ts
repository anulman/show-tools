import type { CrtCameraId } from '../../lib/remote-performance/crt-camera-schema.js';
import type { RemoteDesk } from './remote-session.js';

const CONNECTION_TIMEOUT_MS = 15000;
const RETRY_INTERVAL_MS = 5000;

function waitForIce(peer: RTCPeerConnection, signal: AbortSignal) {
  signal.throwIfAborted();
  if (peer.iceGatheringState === 'complete') return;
  return new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    signal.addEventListener('abort', () => {
      listeners.abort();
      reject(signal.reason);
    }, { signal: listeners.signal });
    peer.addEventListener('icegatheringstatechange', () => {
      if (peer.iceGatheringState === 'complete') {
        listeners.abort();
        resolve();
      }
    }, { signal: listeners.signal });
  });
}

export function mountCameraPreview(
  desk: Pick<RemoteDesk, 'openCameraPreview'>,
  cameraId: CrtCameraId,
  lifetime: AbortSignal,
  onPlayingChange?: (playing: boolean) => void,
) {
  const frame = document.createElement('span');
  frame.className = 'crt-camera-preview';
  const video = document.createElement('video');
  video.autoplay = true;
  video.defaultMuted = true;
  video.muted = true;
  video.playsInline = true;
  video.disablePictureInPicture = true;
  video.disableRemotePlayback = true;
  video.setAttribute('aria-hidden', 'true');
  const status = document.createElement('span');
  status.className = 'crt-camera-preview-status';
  status.id = `crt-camera-preview-${cameraId}`;
  status.textContent = 'Connecting preview…';
  frame.append(video, status);

  let nextAttempt = 0;
  function unavailable() {
    status.textContent = 'Preview unavailable';
    status.hidden = false;
  }
  lifetime.addEventListener('abort', () => {
    window.clearTimeout(nextAttempt);
    unavailable();
  }, { once: true });

  async function connect() {
    const attempt = new AbortController();
    const signal = attempt.signal;
    let peer: RTCPeerConnection | undefined;
    let session: Awaited<ReturnType<RemoteDesk['openCameraPreview']>> | undefined;
    const startup = window.setTimeout(retry, CONNECTION_TIMEOUT_MS);
    let disconnected = 0;
    function close() {
      onPlayingChange?.(false);
      attempt.abort();
      window.clearTimeout(startup);
      window.clearTimeout(disconnected);
      peer?.close();
      video.srcObject = null;
      session?.close();
    }
    function retry() {
      close();
      unavailable();
      nextAttempt = window.setTimeout(() => void connect(), RETRY_INTERVAL_MS);
    }
    lifetime.addEventListener('abort', close, { once: true, signal });

    try {
      const connection = new RTCPeerConnection();
      peer = connection;
      video.addEventListener('playing', () => {
        window.clearTimeout(startup);
        status.textContent = '';
        status.hidden = true;
        onPlayingChange?.(connection.connectionState === 'connected');
      }, { signal });
      for (const event of ['waiting', 'pause', 'emptied', 'error']) {
        video.addEventListener(event, () => onPlayingChange?.(false), { signal });
      }
      connection.addEventListener('track', ({ track }) => {
        track.addEventListener('ended', retry, { signal, once: true });
        track.addEventListener('mute', () => onPlayingChange?.(false), { signal });
        track.addEventListener('unmute', () => {
          onPlayingChange?.(connection.connectionState === 'connected' && !video.paused
            && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA);
        }, { signal });
        video.srcObject = new MediaStream([track]);
      }, { signal });
      connection.addEventListener('connectionstatechange', () => {
        window.clearTimeout(disconnected);
        onPlayingChange?.(connection.connectionState === 'connected' && !video.paused
          && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA);
        if (connection.connectionState === 'failed') retry();
        if (connection.connectionState === 'disconnected') {
          disconnected = window.setTimeout(retry, RETRY_INTERVAL_MS);
        }
      }, { signal });
      connection.addTransceiver('video', { direction: 'recvonly' });
      await connection.setLocalDescription(await connection.createOffer());
      await waitForIce(connection, signal);
      const offer = connection.localDescription?.sdp;
      if (!offer) throw new Error('Camera preview offer is missing.');
      const opened = await desk.openCameraPreview(cameraId, offer, signal);
      if (signal.aborted) {
        opened.close();
        return;
      }
      session = opened;
      await connection.setRemoteDescription({ type: 'answer', sdp: session.answer });
    } catch {
      if (!signal.aborted) retry();
    }
  }

  if (typeof RTCPeerConnection === 'undefined') unavailable();
  else if (!lifetime.aborted) void connect();
  else unavailable();
  return { frame, video, description: status.id };
}
