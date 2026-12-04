import { randomUUID } from 'node:crypto';
import type { CrtCameraProfile } from './crt-camera-schema.js';

export const CAMERA_PREVIEW_PATH = '/api/crt-cameras/preview/';
export const CAMERA_SDP_TYPE = 'application/sdp';
export const MAX_CAMERA_SDP_BYTES = 64 * 1024;
export const CAMERA_SDP_TIMEOUT_MS = 5000;
const MAX_PREVIEW_SESSIONS = 64;
const MAX_PENDING_OFFERS = 8;
const PREVIEW_SESSION_RETENTION_MS = 8 * 60 * 60 * 1000;
const sessionIdPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const sessionId = new RegExp(`^${sessionIdPattern}$`, 'i');
export const cameraPreviewRoute = new RegExp(`^${CAMERA_PREVIEW_PATH}([a-z0-9][a-z0-9-]{0,47})(?:/(${sessionIdPattern}))?$`);

type PreviewReply =
  | { status: 201; answer: string; id: string }
  | { status: 404 | 502 | 503; error: string };

type PreviewSession = {
  cameraId: string;
  upstream: URL;
  expiresAt: number;
  deleting?: Promise<boolean>;
};

export function isCameraSdpType(header: string | null | undefined) {
  return header?.split(';', 1)[0]?.trim().toLowerCase() === CAMERA_SDP_TYPE;
}

export function decodeCameraSdp(bytes: Uint8Array) {
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!/^v=0\r?\n/.test(value) || value.includes('\0')) throw new Error('Invalid camera SDP');
  return value;
}

async function readAnswer(response: Response) {
  if (!isCameraSdpType(response.headers.get('content-type')) || !response.body
    || Number(response.headers.get('content-length')) > MAX_CAMERA_SDP_BYTES) throw new Error('Invalid WHEP answer');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) return decodeCameraSdp(Buffer.concat(chunks));
      bytes += result.value.byteLength;
      if (bytes > MAX_CAMERA_SDP_BYTES) throw new Error('WHEP answer is too large');
      chunks.push(result.value);
    }
  } finally { reader.releaseLock(); }
}

function upstreamSession(endpoint: URL, location: string | null) {
  const path = location?.startsWith(endpoint.origin) ? location.slice(endpoint.origin.length) : location;
  const prefix = endpoint.pathname + '/';
  if (!path?.startsWith(prefix) || !sessionId.test(path.slice(prefix.length)))
    throw new Error('Invalid WHEP session path');
  return new URL(path, endpoint.origin);
}

export class CrtCameraPreviews {
  private readonly endpoints = new Map<string, URL>();
  private readonly sessions = new Map<string, PreviewSession>();
  private readonly authorization: string;
  private pending = 0;
  private closed = false;

  constructor(profile: CrtCameraProfile, password: string) {
    const preview = profile.preview;
    if (!preview) throw new Error('CRT camera previews are not configured');
    this.authorization = 'Basic ' + Buffer.from(`${preview.credentials.username}:${password}`).toString('base64');
    for (const camera of profile.cameras) {
      if (camera.previewPath) this.endpoints.set(camera.id, new URL(`/${camera.previewPath}/whep`, preview.baseUrl));
    }
  }

  enabled(cameraId: string) { return this.endpoints.has(cameraId); }

  async offer(cameraId: string, sdp: string): Promise<PreviewReply> {
    const endpoint = this.endpoints.get(cameraId);
    if (!endpoint || this.closed) return { status: 404, error: 'Camera preview is disabled' };
    const now = Date.now();
    for (const [id, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(id);
    if (this.pending >= MAX_PENDING_OFFERS || this.sessions.size + this.pending >= MAX_PREVIEW_SESSIONS)
      return { status: 503, error: 'Camera preview capacity reached' };
    this.pending++;
    let response: Response | undefined;
    let resource: URL | undefined;
    try {
      response = await fetch(endpoint, {
        method: 'POST', body: sdp, redirect: 'error', signal: AbortSignal.timeout(CAMERA_SDP_TIMEOUT_MS),
        headers: { authorization: this.authorization, 'content-type': CAMERA_SDP_TYPE },
      });
      if (response.status !== 201) return { status: 503, error: 'Camera feed is unavailable' };
      resource = upstreamSession(endpoint, response.headers.get('location'));
      const answer = await readAnswer(response);
      if (this.closed) throw new Error('Camera previews closed');
      const id = randomUUID();
      this.sessions.set(id, { cameraId, upstream: resource, expiresAt: Date.now() + PREVIEW_SESSION_RETENTION_MS });
      return { status: 201, answer, id };
    } catch {
      if (resource) void this.deleteUpstream(resource);
      return { status: 502, error: 'Camera preview signaling failed' };
    } finally {
      void response?.body?.cancel().catch(() => {});
      this.pending--;
    }
  }

  async release(cameraId: string, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.cameraId !== cameraId) return true;
    const removed = await (session.deleting ??= this.deleteUpstream(session.upstream));
    if (removed) this.sessions.delete(id);
    else session.deleting = undefined;
    return removed;
  }

  close() {
    this.closed = true;
    for (const [id, session] of this.sessions) void this.release(session.cameraId, id);
  }

  private async deleteUpstream(resource: URL) {
    try {
      const response = await fetch(resource, {
        method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(CAMERA_SDP_TIMEOUT_MS),
        headers: { authorization: this.authorization },
      });
      void response.body?.cancel().catch(() => {});
      return response.ok || response.status === 404;
    } catch { return false; }
  }
}
