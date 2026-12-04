import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { addAbortSignal } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

const framesPerSecond = 8;
const frameWidth = 480;
const requestTimeout = 2_000;
const availabilityInterval = 1_000;
const jpegPrefix = /^data:image\/jpe?g;base64,/;

function object(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Unexpected OBS response");
	}
	return Object.fromEntries(Object.entries(value));
}

function port(value: unknown): number {
	const number = Number(value);
	if (!Number.isInteger(number) || number < 1 || number > 65535) {
		throw new Error("Invalid OBS or RTSP port");
	}
	return number;
}

async function receive(websocket: WebSocket, operation: number, signal: AbortSignal) {
	const [message] = await once(websocket, "message", {
		signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]),
	});
	if (!(message instanceof MessageEvent) || typeof message.data !== "string") {
		throw new Error("Unexpected OBS WebSocket frame");
	}
	const reply = object(JSON.parse(message.data));
	if (reply.op !== operation) throw new Error("Unexpected OBS WebSocket operation");
	return object(reply.d);
}

async function identify(
	websocket: WebSocket,
	password: string,
	signal: AbortSignal,
) {
	const hello = await receive(websocket, 0, signal);
	const { salt, challenge } = object(hello.authentication);
	if (typeof salt !== "string" || typeof challenge !== "string") {
		throw new Error("Invalid OBS authentication challenge");
	}
	const digest = (value: string) => createHash("sha256").update(value).digest("base64");
	const identified = receive(websocket, 2, signal);
	websocket.send(JSON.stringify({
		op: 1,
		d: { rpcVersion: 1, eventSubscriptions: 0, authentication: digest(digest(password + salt) + challenge) },
	}));
	await identified;
}

type SceneCamera = {
	sceneName: string;
	inputName: string;
	sceneItemId: number;
};

async function request(
	websocket: WebSocket,
	requestType: string,
	requestData: Record<string, unknown>,
	signal: AbortSignal,
) {
	const requestId = randomUUID();
	const response = receive(websocket, 7, signal);
	websocket.send(JSON.stringify({ op: 6, d: { requestId, requestType, requestData } }));
	const reply = await response;
	const status = object(reply.requestStatus);
	if (reply.requestId !== requestId || status.result !== true) {
		throw new Error(`OBS ${requestType} failed (status ${String(status.code)})`);
	}
	return object(reply.responseData);
}

async function cameraItem(websocket: WebSocket, sceneName: string, inputName: string, signal: AbortSignal): Promise<SceneCamera> {
	const { sceneItemId } = await request(websocket, "GetSceneItemId", { sceneName, sourceName: inputName }, signal);
	if (typeof sceneItemId !== "number" || !Number.isInteger(sceneItemId)) {
		throw new Error(`OBS did not identify ${inputName} in ${sceneName}`);
	}
	return { sceneName, inputName, sceneItemId };
}

async function checkAvailability(websocket: WebSocket, camera: SceneCamera, signal: AbortSignal) {
	const item = { sceneName: camera.sceneName, sceneItemId: camera.sceneItemId };
	const { sceneItemTransform } = await request(websocket, "GetSceneItemTransform", item, signal);
	const { sourceWidth, sourceHeight } = object(sceneItemTransform);
	if (typeof sourceWidth !== "number" || sourceWidth <= 0 || typeof sourceHeight !== "number" || sourceHeight <= 0) {
		throw new Error(`OBS camera ${camera.inputName} has no video`);
	}
}

async function screenshot(websocket: WebSocket, sceneName: string, signal: AbortSignal): Promise<Buffer> {
	const { imageData } = await request(websocket, "GetSourceScreenshot", {
		sourceName: sceneName, imageFormat: "jpg", imageWidth: frameWidth, imageCompressionQuality: 65,
	}, signal);
	if (typeof imageData !== "string" || !jpegPrefix.test(imageData)) {
		throw new Error("OBS returned an invalid camera frame");
	}
	return Buffer.from(imageData.replace(jpegPrefix, ""), "base64");
}

function encoderArgs(rtspUrl: string): string[] {
	return [
		"-hide_banner", "-loglevel", "warning", "-nostats",
		"-f", "image2pipe", "-vcodec", "mjpeg", "-framerate", String(framesPerSecond),
		"-analyzeduration", "0", "-probesize", "32", "-i", "pipe:0",
		"-an", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
		"-c:v", "h264_videotoolbox", "-profile:v", "baseline",
		"-realtime", "1", "-allow_sw", "0", "-bf", "0", "-g", String(framesPerSecond),
		"-b:v", "350k", "-maxrate", "500k", "-bufsize", "500k",
		"-f", "rtsp", "-rtsp_transport", "tcp", rtspUrl,
	];
}

async function encodeCamera({
	websocket, firstFrame, camera, rtspUrl, shutdown,
}: {
	websocket: WebSocket;
	firstFrame: Buffer;
	camera: SceneCamera;
	rtspUrl: string;
	shutdown: AbortController;
}) {
	const encoder = spawn("ffmpeg", encoderArgs(rtspUrl), { stdio: ["pipe", "ignore", "inherit"] });
	const closed = new Promise<void>(resolve => encoder.once("close", () => resolve()));
	const signal = shutdown.signal;
	encoder.once("error", error => shutdown.abort(error));
	encoder.stdin.once("error", error => shutdown.abort(error));
	encoder.once("exit", (code, reason) => {
		if (!encoder.killed) shutdown.abort(new Error(`Camera encoder ended (${code ?? reason})`));
	});

	addAbortSignal(signal, encoder.stdin);

	try {
		let frame = firstFrame;
		let nextAvailabilityCheck = performance.now() + availabilityInterval;
		for (;;) {
			signal.throwIfAborted();
			const nextFrameAt = performance.now() + 1_000 / framesPerSecond;
			await new Promise<void>((resolve, reject) => {
				encoder.stdin.write(frame, error => error ? reject(error) : resolve());
			});
			await delay(Math.max(0, nextFrameAt - performance.now()), undefined, { signal });
			if (performance.now() >= nextAvailabilityCheck) {
				await checkAvailability(websocket, camera, signal);
				nextAvailabilityCheck = performance.now() + availabilityInterval;
			}
			frame = await screenshot(websocket, camera.sceneName, signal);
		}
	} finally {
		encoder.stdin.destroy();
		encoder.kill("SIGTERM");
		const kill = setTimeout(() => encoder.kill("SIGKILL"), 1_000);
		await closed;
		clearTimeout(kill);
	}
}

async function publishCamera(shutdown: AbortController) {
	const [, , sceneName, inputName] = process.argv;
	const path = process.env.MTX_PATH;
	if (!sceneName || !inputName || process.argv.length !== 4 || !path || !/^[a-z][a-z0-9-]*$/.test(path)) {
		throw new Error("Usage: node publish-obs-camera.ts OBS_SCENE CAMERA_INPUT, invoked by MediaMTX runOnDemand");
	}
	const rtspUrl = `rtsp://127.0.0.1:${port(process.env.RTSP_PORT)}/${path}`;
	const configPath = join(homedir(), "Library", "Application Support", "obs-studio", "plugin_config", "obs-websocket", "config.json");
	const config = object(JSON.parse(await readFile(configPath, "utf8")));
	if (config.auth_required !== true || typeof config.server_password !== "string" || !config.server_password) {
		throw new Error("Enable password authentication in OBS WebSocket settings");
	}
	const signal = shutdown.signal;
	const websocket = new WebSocket(`ws://127.0.0.1:${port(config.server_port)}`);
	try {
		await identify(websocket, config.server_password, signal);
		const camera = await cameraItem(websocket, sceneName, inputName, signal);
		await checkAvailability(websocket, camera, signal);
		const firstFrame = await screenshot(websocket, sceneName, signal);
		await encodeCamera({ websocket, firstFrame, camera, rtspUrl, shutdown });
	} finally {
		websocket.close();
	}
}

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());
try {
	await publishCamera(shutdown);
} catch (error) {
	const reason = shutdown.signal.aborted ? shutdown.signal.reason : error;
	if (!(reason instanceof Error && reason.name === "AbortError")) {
		console.error(reason instanceof Error ? reason.message : String(reason));
		process.exitCode = 1;
	}
}
