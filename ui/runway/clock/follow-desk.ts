import { realpath } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deskOrigin, followDesk, readToken, type RunwayUpdate } from './desk.ts';

type Target = { type?: unknown; url?: unknown; webSocketDebuggerUrl?: unknown };

export function selectTarget(address: URL, page: string, targets: unknown) {
  if (!Array.isArray(targets)) throw new Error('Chrome did not return a target list');
  const matches = targets.filter((target: Target) => target?.type === 'page' && target.url === page);
  if (matches.length !== 1) throw new Error('Open the Runway HTML exactly once in the existing CDP browser');
  const socket = new URL(matches[0].webSocketDebuggerUrl);
  if (socket.protocol !== 'ws:' || socket.host !== address.host || socket.username || socket.password ||
      !/^\/devtools\/page\/[\da-z]+$/i.test(socket.pathname) || socket.search || socket.hash)
    throw new Error('Chrome returned a socket outside the selected local page');
  return socket;
}

export function deliveryExpression(page: string, update: RunwayUpdate) {
  return `(() => {
    if (location.href !== ${JSON.stringify(page)} || typeof window.runwayUpdate !== 'function') return 'unavailable';
    return window.runwayUpdate(${JSON.stringify(update)}) === true ? 'accepted' : 'unmapped';
  })()`;
}

async function connectPage(page: string, port: string, signal: AbortSignal) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('SHOW_TOOLS_CDP_PORT must be a valid port');
  const address = new URL(`http://127.0.0.1:${port}/`);
  const response = await fetch(new URL('/json/list', address), { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
    .catch(() => { throw new Error(`No CDP browser is available on 127.0.0.1:${port}`); });
  if (!response.ok) throw new Error(`Chrome CDP returned HTTP ${response.status}`);
  const socket = new WebSocket(selectTarget(address, page, await response.json()));
  let serial = 0;
  function evaluate(expression: string) {
    return new Promise<string>((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Chrome closed the Runway connection')); return; }
      const id = ++serial;
      const onMessage = (event: MessageEvent) => {
        if (typeof event.data !== 'string') return;
        let reply;
        try { reply = JSON.parse(event.data); } catch { return; }
        if (reply.id !== id) return;
        clean();
        if (reply.error?.code === -32000 &&
            /context.*(?:not found|destroyed)|no frame with given id|cannot find default execution context/i.test(reply.error.message ?? '')) {
          resolve('unavailable');
        } else if (reply.error || reply.result?.exceptionDetails) {
          reject(new Error('Chrome could not run the Runway clock callback'));
        } else resolve(reply.result?.result?.value);
      };
      const onClose = () => { clean(); reject(new Error('Chrome closed the Runway connection')); };
      const clean = () => {
        clearTimeout(timeout);
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('close', onClose);
        socket.removeEventListener('error', onClose);
      };
      const timeout = setTimeout(() => { clean(); reject(new Error('Runway did not respond to the clock update')); }, 1500);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose, { once: true });
      socket.addEventListener('error', onClose, { once: true });
      try { socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); }
      catch (error) { clean(); reject(error); }
    });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => { clean(); resolve(); };
      const onError = () => { clean(); reject(new Error('Could not attach to the Runway tab')); };
      const clean = () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onError);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onError);
      };
      const timeout = setTimeout(onError, 3000);
      signal.addEventListener('abort', onError, { once: true });
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onError, { once: true });
      socket.addEventListener('close', onError, { once: true });
      if (signal.aborted) onError();
    });
    const available = await evaluate(`location.href === ${JSON.stringify(page)} && typeof window.runwayUpdate === 'function' ? 'ready' : 'unavailable'`);
    if (available !== 'ready') throw new Error('This tab does not expose the Runway callback. Open the current Runway HTML');
    return {
      evaluate,
      watchReload(onReload: () => void) {
        socket.addEventListener('message', event => {
          if (typeof event.data !== 'string') return;
          let message;
          try { message = JSON.parse(event.data); } catch { return; }
          if (message.method === 'Page.loadEventFired') onReload();
        });
        socket.send(JSON.stringify({ id: ++serial, method: 'Page.enable' }));
      },
      close: () => socket.close(),
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}

export function latestOnly(send: (update: RunwayUpdate) => Promise<void>, fail: (error: unknown) => void) {
  let pending: RunwayUpdate | undefined;
  let selection: RunwayUpdate | undefined;
  let sending: Promise<void> | undefined;
  async function flush() {
    try {
      for (;;) {
        const update = selection ?? pending;
        if (!update) break;
        if (selection) selection = undefined;
        else pending = undefined;
        await send(update);
      }
    } catch (error) { pending = undefined; selection = undefined; fail(error); }
    finally { sending = undefined; }
  }
  return {
    update(update: RunwayUpdate) {
      if (update.select) {
        selection = update;
        pending = undefined;
      } else pending = update;
      sending ??= Promise.resolve().then(flush);
    },
    drain() { return sending; },
  };
}

export async function main(args = process.argv.slice(2), env = process.env) {
  if (args.length !== 1 || args[0] === '--help') {
    console.log('Usage: node --experimental-strip-types clock/follow-desk.ts /absolute/path/to/runway.html');
    console.log('Set SHOW_TOOLS_DESK_ORIGIN and optionally SHOW_TOOLS_CDP_PORT / SHOW_TOOLS_DESK_TOKEN_FILE.');
    return args[0] === '--help' ? 0 : 1;
  }
  const origin = deskOrigin(env.SHOW_TOOLS_DESK_ORIGIN);
  const origins = [origin, ...(env.SHOW_TOOLS_DESK_FALLBACK_ORIGINS?.split(',').map(value => deskOrigin(value.trim())) ?? [])];
  const path = await realpath(args[0]);
  if (!path.endsWith('.html')) throw new Error('Runway must be a local .html file');
  const page = pathToFileURL(path).href;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const tab = await connectPage(page, env.SHOW_TOOLS_CDP_PORT ?? '9222', controller.signal);
    try {
      const token = await readToken(env);
      let deliveryError: unknown;
      let lastUnmapped = '';
      let selected: RunwayUpdate | undefined;
      let lastTransport: RunwayUpdate | undefined;
      const queue = latestOnly(async update => {
        const result = await tab.evaluate(deliveryExpression(page, update));
        if (result === 'unavailable') return;
        if (result === 'unmapped' && update.column !== undefined) {
          const key = `${update.sheetId}:${update.column}`;
          if (key !== lastUnmapped) console.error(`Runway did not accept worksheet ${update.sheetId} column ${update.column}`);
          lastUnmapped = key;
        } else lastUnmapped = '';
      }, error => { deliveryError = error; controller.abort(); });
      tab.watchReload(() => {
        if (controller.signal.aborted) return;
        if (selected) queue.update(selected);
        if (lastTransport?.playing) {
          const { sheetId, column, beat, countIn } = lastTransport;
          queue.update({ sheetId, column, beat, countIn, playing: true });
        } else if (lastTransport) queue.update(lastTransport);
      });
      await followDesk({ origins, token, signal: controller.signal, emit(update) {
        if (update.select) {
          selected = update;
          lastTransport = undefined;
        } else lastTransport = update;
        queue.update(update);
      }, log: console.log });
      await queue.drain();
      if (deliveryError) throw deliveryError;
    } finally { tab.close(); }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
  return 0;
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Runway clock stopped'); process.exitCode = 1; }
}
