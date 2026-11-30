// A small Chrome DevTools Protocol client for driving Obsidian in a container: evaluate code in the window and take
// screenshots. Node 22+ (global WebSocket, fetch).
export async function connect(port, { timeoutMs = 60_000, page: pick } = {}) {
  const t0 = Date.now();
  // a socket that a starting window drops can leave nothing pending: this keeps the process alive while it retries
  const alive = setInterval(() => {}, 1000);
  try {
    for (;;) {
      try {
        return await Promise.race([attempt(port, 10_000, pick), new Promise((_, rej) => setTimeout(() => rej(new Error("connect attempt hung")), 15_000))]);
      } catch (e) {
        if (Date.now() - t0 > timeoutMs) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  } finally {
    clearInterval(alive);
  }
}

async function attempt(port, timeoutMs, pick = (p) => p.url.startsWith("app://obsidian.md/index.html")) {
  const t0 = Date.now();
  let page;
  while (!page) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      page = list.find((p) => p.type === "page" && pick(p));
    } catch {}
    if (!page) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`no Obsidian window on port ${port}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  let id = 0;
  const waiting = new Map();
  const ws = new WebSocket(page.webSocketDebuggerUrl.replace(/ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`));
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("the DevTools socket did not open")), 5000);
    ws.onopen = () => (clearTimeout(t), res());
    ws.onerror = ws.onclose = () => (clearTimeout(t), rej(new Error("the DevTools socket closed")));
  });
  ws.onclose = () => {
    for (const w of waiting.values()) w.rej(new Error("the DevTools socket closed"));
    waiting.clear();
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(msg.error.message));
    else w.res(msg.result);
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const n = ++id;
      // nothing in a test waits longer than a few minutes: a call that hangs fails instead of stalling the run
      const t = setTimeout(() => waiting.delete(n) && rej(new Error(`no answer to ${method} in 5 min`)), 300_000);
      waiting.set(n, { res: (v) => (clearTimeout(t), res(v)), rej: (e) => (clearTimeout(t), rej(e)) });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  /** Runs `fn` (a function's source, called with `arg`) in the Obsidian window and returns its JSON result. */
  const run = async (fn, arg) => {
    const r = await send("Runtime.evaluate", {
      expression: `(${fn})(${JSON.stringify(arg ?? null)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const shot = async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64");
  return { send, run, shot, close: () => ws.close() };
}
