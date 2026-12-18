#!/usr/bin/env node
// The hbox console: this box's herdr workspaces in a browser, behind a
// password, with a real terminal into each of them.
//
//   HBOX_CONSOLE_PASSWORD=<password> node console.mjs
//
// It listens on port 8080 and talks to herdr over its socket, at
// HERDR_SOCKET_PATH or ~/.config/herdr/herdr.sock. It only shows what herdr
// has: typing into a terminal is the one thing it changes. Built-in modules
// only; the browser loads xterm.js and the fonts from their CDNs.

import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const PASSWORD = process.env.HBOX_CONSOLE_PASSWORD;
if (!PASSWORD) {
  console.error("console: HBOX_CONSOLE_PASSWORD is not set");
  process.exit(1);
}
// The herdr processes it starts don't need it.
delete process.env.HBOX_CONSOLE_PASSWORD;

const PORT = 8080;
const BOX = process.env.FLY_APP_NAME || os.hostname();
const HOME = os.homedir();
const SOCKET = process.env.HERDR_SOCKET_PATH || path.join(HOME, ".config/herdr/herdr.sock");
// The cookie signs the password with a secret kept in the box, so it outlives
// a restart, a new password signs everyone out, and a cookie can't be used to
// test guesses at the password away from the box.
const COOKIE = "hbox_console";
const SECRET = path.join(HOME, ".local/state/hbox/console-secret");
if (!fs.existsSync(SECRET)) {
  fs.mkdirSync(path.dirname(SECRET), { recursive: true });
  fs.writeFileSync(SECRET, randomBytes(32).toString("hex"), { mode: 0o600 });
}
const TOKEN = createHmac("sha256", fs.readFileSync(SECRET, "utf8")).update(PASSWORD).digest("base64url");
const XTERM = {
  script: { src: "https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.js", integrity: "sha384-f/1U6Z9wM4D71a5eRXEZnyOTMOvjqxr2XLwh+Go1OvIl3L3tOcvUrzudnhbECwl4" },
  style: { src: "https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css", integrity: "sha384-n2n7twoohnW+d3myBKaUgl7DSiwidw6MkQy9oesGzkPpMjejKRR3XlnD+5yCdtBD" },
  fit: { src: "https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.js", integrity: "sha384-txoiwu4RR2GD3qySbaj+BbzibkLbSJRcfqGYMu6z1EqHil4A2dyBiBW5dlacG6OR" },
};
const FONTS = "https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600&display=swap";

// herdr ----------------------------------------------------------------------

// One request per connection, as herdr's socket takes them.
function herdr(method, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(SOCKET);
    let data = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy(new Error(`herdr ${method} timed out`)));
    socket.on("connect", () => socket.write(JSON.stringify({ id: "1", method, params }) + "\n"));
    socket.on("data", (chunk) => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end < 0) return;
      socket.destroy();
      try {
        const reply = JSON.parse(data.slice(0, end));
        if (reply.error) reject(new Error(reply.error.message));
        else resolve(reply.result);
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", reject);
    // Closed without a reply, such as by a herdr that stops; after a reply
    // this changes nothing.
    socket.on("close", () => reject(new Error(`herdr ${method} closed`)));
  });
}

const STATUS = { working: "working", blocked: "blocked" };
const tilde = (dir) => (dir === HOME || dir?.startsWith(HOME + "/") ? "~" + dir.slice(HOME.length) : dir);

// The branch of the checkout a folder is in, from its HEAD; a short commit
// when detached, and null outside git.
function branchOf(dir) {
  for (let at = dir; at; at = path.dirname(at) === at ? null : path.dirname(at)) {
    try {
      let git = path.join(at, ".git");
      if (fs.statSync(git).isFile()) git = path.resolve(at, fs.readFileSync(git, "utf8").match(/^gitdir: (.+)$/m)[1].trim());
      const head = fs.readFileSync(path.join(git, "HEAD"), "utf8").trim();
      return head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 7);
    } catch {}
  }
  return null;
}

// What runs in a terminal that is no agent and has no label, such as npm.
async function processName(pane) {
  try {
    const { process_info } = await herdr("pane.process_info", { pane_id: pane });
    const { foreground_processes: processes, foreground_process_group_id: group } = process_info;
    return (processes.find((process) => process.pid === group) ?? processes[0])?.name ?? null;
  } catch {
    return null;
  }
}

// Each pane's terminal, as the last snapshot had it, so that opening one
// needn't ask herdr again.
const terminalIds = new Map();

// herdr's workspaces as the console shows them: each with its terminals,
// tabs and panes as one list, in herdr's order.
async function workspaces() {
  const { snapshot } = await herdr("session.snapshot");
  for (const pane of snapshot.panes) terminalIds.set(pane.pane_id, pane.terminal_id);
  const plain = snapshot.panes.filter((pane) => !pane.label && !pane.agent);
  const names = new Map(await Promise.all(plain.map(async (pane) => [pane.pane_id, await processName(pane.pane_id)])));
  const byNumber = (a, b) => a.number - b.number;
  return snapshot.workspaces.toSorted(byNumber).map((workspace) => {
    const tabs = snapshot.tabs.filter((tab) => tab.workspace_id === workspace.workspace_id).toSorted(byNumber);
    const panes = tabs.flatMap((tab) => snapshot.panes.filter((pane) => pane.tab_id === tab.tab_id));
    const dir = workspace.worktree?.checkout_path ?? panes[0]?.cwd;
    return {
      id: workspace.workspace_id,
      name: workspace.label,
      branch: dir ? branchOf(dir) : null,
      path: tilde(dir ?? ""),
      terminals: panes.map((pane) => ({
        id: pane.pane_id,
        name: pane.label || pane.agent || names.get(pane.pane_id) || "shell",
        title: (pane.agent && pane.terminal_title_stripped?.replace(/^[^\p{L}\p{N}]+/u, "")) || null,
        status: STATUS[pane.agent_status] ?? null,
      })),
    };
  });
}

// The workspaces as JSON, or "null" while herdr doesn't answer. A page is
// served the last look when it is under two seconds old, so that going from
// page to page doesn't wait on herdr.
let last = { json: "null", at: 0 };
const current = () => workspaces().then(JSON.stringify, () => "null").then((json) => (last = { json, at: Date.now() }).json);
const recent = () => (Date.now() - last.at < 2000 ? Promise.resolve(last.json) : current());
// While a page is open, the workspaces are looked at every second, and sent
// to every page when they change from what was sent last.
const sockets = new Set();
let sent = null;
let looking = false;
setInterval(async () => {
  if (!sockets.size || looking) return;
  looking = true;
  const now = await current();
  looking = false;
  if (now === sent) return;
  sent = now;
  for (const socket of sockets) socket.send(`{"type":"workspaces","workspaces":${now}}`);
}, 1000);

// A terminal in a page: herdr's control stream for one terminal at a time,
// which takes it over from any other window.
function terminal(send) {
  let child = null;
  let opening = 0;
  let gone = false;
  const stop = () => {
    child?.kill();
    child = null;
  };
  const write = (message) => child?.stdin.write(JSON.stringify(message) + "\n");
  // The page's size, kept for a terminal that opens after it changed.
  const clamp = (n) => Math.min(1000, Math.max(2, Math.trunc(n)));
  let size = null;
  const resize = ({ cols, rows }) => Number.isFinite(cols) && Number.isFinite(rows) && (size = { cols: clamp(cols), rows: clamp(rows) });
  return {
    async open(message) {
      const mine = ++opening;
      stop();
      if (gone) return;
      if (typeof message.terminal !== "string" || !resize(message)) return;
      const id = terminalIds.get(message.terminal) ?? (await herdr("pane.get", { pane_id: message.terminal }).then((reply) => reply?.pane?.terminal_id, () => null));
      if (mine !== opening) return;
      if (!id) return send({ type: "closed", reason: "exited" });
      const own = (child = spawn("herdr", ["terminal", "session", "control", id, "--takeover", "--cols", String(size.cols), "--rows", String(size.rows)], {
        stdio: ["pipe", "pipe", "ignore"],
      }));
      let closed = false;
      const ended = () => {
        if (own !== child) return;
        child = null;
        if (!closed) send({ type: "closed", reason: "exited" });
      };
      own.on("error", ended);
      own.stdin.on("error", () => {});
      readline.createInterface({ input: own.stdout }).on("line", (line) => {
        if (own !== child) return;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (message.type === "terminal.frame") send({ type: "frame", bytes: message.bytes });
        else if (message.type === "terminal.closed") {
          closed = true;
          send({ type: "closed", reason: /taken over/.test(message.reason) ? "taken" : "exited" });
        }
      });
      // After its output is read, so that its last line is not lost.
      own.on("close", ended);
    },
    input({ data }) {
      if (typeof data === "string") write({ type: "terminal.input", bytes: Buffer.from(data).toString("base64") });
    },
    resize(message) {
      if (resize(message)) write({ type: "terminal.resize", ...size });
    },
    close() {
      gone = true;
      opening++;
      stop();
    },
  };
}

// WebSocket ------------------------------------------------------------------

// The server side of RFC 6455, as much as a page needs: text messages, ping
// and close. A message larger than LIMIT closes the connection.
const LIMIT = 1 << 20;
function frame(opcode, payload) {
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) head = Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

function websocket(req, socket, head, onMessage, onClose) {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  let buffer = Buffer.from(head);
  let parts = [];
  let size = 0;
  let alive = true;
  // A ping every 25 seconds keeps proxies from closing a quiet connection,
  // and a missed pong closes it.
  const ping = setInterval(() => {
    if (!alive) return socket.destroy();
    alive = false;
    socket.write(frame(9, Buffer.alloc(0)));
  }, 25000);
  const read = (chunk) => {
    if (socket.destroyed) return;
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const fin = buffer[0] & 0x80;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        at = 10;
      }
      const control = opcode >= 8;
      if (!(buffer[1] & 0x80) || (control ? !fin || length > 125 : size + length > LIMIT || parts.length > 1000)) return socket.destroy();
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buffer = buffer.subarray(at + 4 + length);
      alive = true;
      if (opcode === 8) {
        socket.off("data", read);
        socket.end(frame(8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0)));
        setTimeout(() => socket.destroy(), 1000).unref();
        return;
      }
      if (opcode === 9) socket.write(frame(10, payload));
      if (opcode > 2) continue;
      parts.push(payload);
      size += length;
      if (!fin) continue;
      const text = Buffer.concat(parts).toString();
      parts = [];
      size = 0;
      try {
        onMessage(JSON.parse(text));
      } catch {}
    }
  };
  socket.on("data", read);
  socket.on("close", () => {
    clearInterval(ping);
    onClose();
  });
  setImmediate(() => read(Buffer.alloc(0)));
  // A page that stops reading, while its terminal keeps writing, is let go
  // rather than buffered for without end.
  return (message) => {
    if (socket.writableLength > 16 * LIMIT) return socket.destroy();
    if (socket.writable) socket.write(frame(1, Buffer.from(typeof message === "string" ? message : JSON.stringify(message))));
  };
}

// HTTP -----------------------------------------------------------------------

// The path of a request, which a malformed target can't make throw.
const pathOf = (req) => req.url.split("?")[0];
const https = (req) => req.headers["x-forwarded-proto"] === "https";
const sha256 = (text) => createHash("sha256").update(text).digest();
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function signedIn(req) {
  const cookie = (req.headers.cookie ?? "").split(/;\s*/).find((pair) => pair.startsWith(COOKIE + "="));
  return !!cookie && timingSafeEqual(sha256(cookie.slice(COOKIE.length + 1)), sha256(TOKEN));
}

function send(res, status, headers, body = "") {
  const hsts = https(res.req) ? { "Strict-Transport-Security": "max-age=31536000" } : {};
  res.writeHead(status, { "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", ...hsts, ...headers });
  res.end(body);
}

function page(res, { status = 200, title, body, scripts = "", terminal = false }) {
  const nonce = randomBytes(16).toString("base64");
  const xterm = terminal
    ? `<link rel="stylesheet" href="${XTERM.style.src}" integrity="${XTERM.style.integrity}" crossorigin="anonymous">`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="data:,">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
${terminal ? '<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin>' : ""}
<script nonce="${nonce}">(${head})(${JSON.stringify(FONTS)})</script>
${xterm}<style>
${CSS}</style>
</head>
<body>
${body}
${scripts.replaceAll("<script", `<script nonce="${nonce}"`)}
</body>
</html>
`;
  send(res, status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  }, html);
}

function loginPage(res, wrong = false) {
  page(res, {
    status: wrong ? 401 : 200,
    title: BOX,
    body: `<main class="login">
<form class="login-card" method="post" action="/login">
<h1>${escapeHtml(BOX)}</h1>
<p>Enter the console's password.</p>
<div class="input-group"><input type="password" name="password" placeholder="Password" aria-label="Password" autocomplete="current-password" required autofocus></div>
${wrong ? '<p class="error" role="alert">That password is wrong.</p>' : ""}
<button class="btn btn-primary" type="submit">Sign in</button>
</form>
</main>`,
  });
}

// Tries at the password take turns, a second apart however many come at
// once, and each is checked only on its turn, so that guessing takes a second
// a guess. A wrong one is answered a second after that. More than a minute of
// tries waiting are turned away unchecked.
let turn = 0;
function login(req, res) {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 4096) req.destroy();
  });
  req.on("end", () => {
    const now = Date.now();
    const at = Math.max(now, turn);
    if (at - now > 60000) return send(res, 429, { "Content-Type": "text/plain", "Retry-After": "60" }, "Too many tries");
    turn = at + 1000;
    setTimeout(() => {
      if (res.destroyed) return;
      const password = new URLSearchParams(body).get("password") ?? "";
      if (!timingSafeEqual(sha256(password), sha256(PASSWORD))) return setTimeout(() => !res.destroyed && loginPage(res, true), 1000);
      const secure = https(req) ? "; Secure" : "";
      send(res, 303, { Location: "/", "Set-Cookie": `${COOKIE}=${TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` });
    }, at - now);
  });
}

const server = http.createServer(async (req, res) => {
  const pathname = pathOf(req);
  if (pathname === "/login") {
    if (signedIn(req)) return send(res, 303, { Location: "/" });
    if (req.method === "POST") return login(req, res);
    return loginPage(res);
  }
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { Allow: "GET, HEAD" });
  if (!signedIn(req)) return send(res, 303, { Location: "/login" });
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length > 2) return send(res, 404, { "Content-Type": "text/plain" }, "Not found");
  // A link from another site opens a terminal only once it is asked to.
  const ask = req.headers["sec-fetch-site"] === "cross-site";
  const data = `{"box":${JSON.stringify(BOX)},"ask":${ask},"workspaces":${await recent()}}`.replaceAll("<", "\\u003c");
  const terminal = parts.length > 0;
  page(res, {
    title: BOX,
    terminal,
    body: SHELL,
    scripts: `<script type="application/json" id="data">${data}</script>
${terminal ? `<script src="${XTERM.script.src}" integrity="${XTERM.script.integrity}" crossorigin="anonymous"></script><script src="${XTERM.fit.src}" integrity="${XTERM.fit.integrity}" crossorigin="anonymous"></script>` : ""}
<script>(${app})()</script>`,
  });
});

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => {});
  const origin = (https(req) ? "https://" : "http://") + req.headers.host;
  if (pathOf(req) !== "/socket" || !signedIn(req) || req.headers.origin !== origin || !req.headers["sec-websocket-key"]) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    setTimeout(() => socket.destroy(), 1000).unref();
    return;
  }
  const client = { send: null };
  const session = terminal((message) => client.send(message));
  client.send = websocket(
    req,
    socket,
    head,
    (message) => {
      if (message.type === "open") session.open(message).catch(() => {});
      else if (message.type === "input") session.input(message);
      else if (message.type === "resize") session.resize(message);
    },
    () => {
      sockets.delete(client);
      session.close();
    },
  );
  sockets.add(client);
  // A page that comes back after a drop gets what it missed on the next look.
  sent = null;
});

server.listen(PORT, () => console.log(`console: listening on :${PORT}`));

// Pages ----------------------------------------------------------------------

// Runs before the page paints: the saved theme, and the fonts, added by a
// script so that the page does not wait for them.
function head(fonts) {
  try {
    const theme = localStorage.getItem("console-theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch {}
  document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: fonts }));
}

const CHECK = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const SEARCH = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/></svg>';
const SHELL = `<header class="bar" id="bar"></header>
<div id="theme" class="menu" role="menu" aria-label="Theme" popover>${["Auto", "Light", "Dark"].map((label) => `<button type="button" role="menuitemradio" name="theme" value="${label.toLowerCase()}">${label}${CHECK}</button>`).join("")}</div>
<div id="group" class="combo" aria-label="Workspaces" popover><div class="input-group">${SEARCH}<input placeholder="Search" aria-label="Search workspaces" autocomplete="off" spellcheck="false"></div><div class="combo-list"></div><p class="combo-empty" hidden>No workspaces match.</p></div>
<div id="terms" class="combo" aria-label="Terminals" popover><div class="combo-list"></div></div>
<main id="main"></main>`;

// The page itself, the homepage or a workspace by its address. It is sent
// as this function's source, and runs in the browser.
function app() {
  const data = JSON.parse(document.getElementById("data").textContent);
  const root = document.documentElement;
  const [workspaceId, paneId] = location.pathname.split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  let model = data.workspaces;

  const ICON = {
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
    moon: '<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    search: '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    branch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    terminal: '<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>',
    unplug: '<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>',
  };
  const icon = (name, size = 16, cls = "") => `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;
  const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const LOUD = { blocked: "Needs you", working: "Working" };
  const RANK = { blocked: 2, working: 1 };
  const rank = (terminal) => RANK[terminal.status] ?? 0;
  // The terminal that most needs you, else the first.
  const lead = (workspace) => workspace.terminals.reduce((best, terminal) => (rank(terminal) > rank(best) ? terminal : best), workspace.terminals[0]);
  const dot = (status) => (LOUD[status] ? `<span class="dot" data-s="${status}" role="img" aria-label="${LOUD[status]}" title="${LOUD[status]}"></span>` : "");
  const suffix = (terminal) => terminal.id.slice(terminal.id.indexOf(":") + 1);
  const href = (workspace, terminal = lead(workspace)) => "/" + encodeURIComponent(workspace.id) + (terminal ? "/" + encodeURIComponent(suffix(terminal)) : "");
  const matcher = (text) => {
    const terms = text.trim().toLowerCase().split(/\s+/);
    return (name) => terms.every((term) => name.toLowerCase().includes(term));
  };
  const typing = (event) => event.target.closest("input, textarea, select, [contenteditable]");
  const finds = (event) => event.key === "/" || (event.key === "k" && (event.ctrlKey || event.metaKey));
  const empty = (name, title, text, actions = "") => `<div class="empty"><div>${icon(name, 20)}</div><h1>${title}</h1><p>${text}</p>${actions}</div>`;
  const GONE = () =>
    model === null
      ? empty("unplug", "herdr isn't answering", "The console shows this box's workspaces once herdr's server is running.")
      : empty("terminal", "No workspaces yet", "Workspaces you open in herdr show up here.");
  const bar = $("#bar");
  const main = $("#main");
  function $(selector) {
    return document.querySelector(selector);
  }

  // The bar: the box, which leads home, then what the page adds; at its
  // right the page's own controls and the theme.
  function renderBar(crumbs = [], tools = "") {
    const box = crumbs.length ? `<a class="directory" href="/"><bdi>${esc(data.box)}</bdi></a>` : `<span class="directory"><bdi>${esc(data.box)}</bdi></span>`;
    const rest = crumbs.map((crumb) => `<li aria-hidden="true">${icon("chevronRight", 14)}</li><li>${crumb}</li>`).join("");
    const theme = `<button class="btn btn-ghost btn-icon mode" type="button" popovertarget="theme" aria-label="Theme" data-tip="Theme">${icon("sun", 16, "sun")}${icon("moon", 16, "moon")}</button>`;
    bar.innerHTML = `<ol class="crumbs" aria-label="Breadcrumb"><li>${box}</li>${rest}</ol><div class="bar-end">${tools}${theme}</div>`;
  }

  // Theme: saved in this browser, auto saved as nothing.
  const dark = () => root.dataset.theme === "dark" || (!root.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const themed = new Set();
  function checkTheme() {
    for (const choice of document.querySelectorAll("button[name=theme]")) choice.setAttribute("aria-checked", String(choice.value === (root.dataset.theme || "auto")));
    for (const listener of themed) listener();
  }
  for (const choice of document.querySelectorAll("button[name=theme]")) {
    choice.addEventListener("click", () => {
      if (choice.value === "auto") delete root.dataset.theme;
      else root.dataset.theme = choice.value;
      try {
        if (choice.value === "auto") localStorage.removeItem("console-theme");
        else localStorage.setItem("console-theme", choice.value);
      } catch {}
      $("#theme").hidePopover();
      checkTheme();
    });
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", checkTheme);

  // A menu opens 6px below the button that opens it, lined up with it, and is
  // no taller than the room under it.
  for (const menu of document.querySelectorAll("[popover]")) {
    menu.addEventListener("beforetoggle", (event) => {
      const opener = document.querySelector('[popovertarget="' + menu.id + '"]');
      if (event.newState !== "open" || !opener) return;
      const box = opener.getBoundingClientRect();
      const right = box.left + box.width / 2 > innerWidth / 2;
      menu.style.top = box.bottom + 6 + "px";
      menu.style.setProperty("--room", innerHeight - box.bottom - 14 + "px");
      menu.style.left = right ? "auto" : Math.max(8, box.left) + "px";
      menu.style.right = right ? Math.max(8, innerWidth - box.right) + "px" : "auto";
    });
  }
  addEventListener("blur", () => {
    for (const menu of document.querySelectorAll("[popover]")) menu.hidePopover();
  });

  // The socket: the workspaces as they change, and the open terminal. It
  // comes back after a drop, and a page signed out goes to sign in.
  let socket;
  let onOpen = () => {};
  let onMessage = () => {};
  const tell = (message) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
  function connect() {
    socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/socket");
    socket.onopen = () => onOpen();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "workspaces") {
        model = message.workspaces;
        update();
      } else onMessage(message);
    };
    socket.onclose = () => {
      setTimeout(async () => {
        try {
          const reply = await fetch(location.href, { redirect: "manual" });
          if (reply.type === "opaqueredirect") return location.assign("/login");
        } catch {}
        connect();
      }, 1500);
    };
  }

  let update;
  if (workspaceId === undefined) home();
  else workspace();
  checkTheme();
  connect();

  // Home: the workspaces as cards, under a search.
  function home() {
    renderBar([], `<div class="input-group filter">${icon("search")}<input placeholder="Search" aria-label="Search workspaces" autocomplete="off" spellcheck="false"><button class="btn btn-ghost btn-icon btn-xs" type="button" aria-label="Clear" hidden>${icon("x", 14)}</button></div>`);
    const input = bar.querySelector("input");
    const clear = bar.querySelector(".filter button");
    const card = (workspace) => `<a class="card" href="${href(workspace)}" data-name="${esc([workspace.name, workspace.branch, workspace.path].join(" "))}">
<span class="tile">${icon("folder")}</span>
<span class="names"><b>${esc(workspace.name)}</b><span>${workspace.branch ? icon("branch") + esc(workspace.branch) : esc(workspace.path)}</span></span>
${dot(lead(workspace)?.status)}</a>`;
    // The list scrolls in a page that stays, and a card in focus keeps it.
    main.innerHTML = `<div class="wrap"></div>`;
    const wrap = main.firstChild;
    update = () => {
      const focused = document.activeElement?.closest?.(".card")?.getAttribute("href");
      if (!model?.length) return (wrap.innerHTML = GONE());
      wrap.innerHTML = `<div class="col">
<h2 class="sec">Workspaces<span class="n">${model.length}</span></h2>
<div class="cards">${model.map(card).join("")}</div>
${empty("search", "No workspaces match", `Nothing is called <span class="query"></span>.`, `<button class="btn btn-outline" type="button">Clear search</button>`)}
</div>`;
      wrap.querySelector(".empty button").addEventListener("click", reset);
      apply();
      if (focused) [...wrap.querySelectorAll(".card")].find((card) => card.getAttribute("href") === focused)?.focus();
    };
    const apply = () => {
      const cards = [...main.querySelectorAll(".card")];
      const match = matcher(input.value);
      for (const card of cards) card.hidden = !match(card.dataset.name);
      const any = cards.some((card) => !card.hidden);
      clear.hidden = !input.value;
      const none = main.querySelector(".empty");
      if (!none || !cards.length) return;
      none.hidden = any;
      main.querySelector(".cards").hidden = !any;
      none.querySelector(".query").textContent = input.value.trim();
    };
    const reset = () => {
      input.value = "";
      apply();
      input.focus();
    };
    input.addEventListener("input", apply);
    addEventListener("pageshow", apply);
    clear.addEventListener("click", reset);
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && input.value) reset();
      const first = [...main.querySelectorAll(".card")].find((card) => !card.hidden);
      if (event.key === "Enter" && first) location.href = first.href;
    });
    addEventListener("keydown", (event) => {
      if (typing(event) || !finds(event)) return;
      event.preventDefault();
      input.focus();
    });
    document.title = data.box;
    update();
  }

  // A workspace: one of its terminals on the whole page, the others a
  // switch away in the bar.
  function workspace() {
    // A workspace's own address opens the terminal that most needs you, and
    // the page stays on it.
    let opened = `${workspaceId}:${paneId}`;
    const found = () => {
      const space = model?.find((candidate) => candidate.id === workspaceId);
      const terminal = space?.terminals.find((candidate) => candidate.id === opened);
      return { space, terminal };
    };
    if (paneId === undefined) {
      const space = model?.find((candidate) => candidate.id === workspaceId);
      const first = space && lead(space);
      if (first) {
        opened = first.id;
        history.replaceState(null, "", href(space, first));
      }
    }
    let { space, terminal } = found();

    // An open switcher is left as it is, and catches up once it closes.
    const switchers = () => {
      if (document.querySelector(".combo:popover-open")) return;
      ({ space, terminal } = found());
      if (!space || !terminal) return renderBar(space ? [`<span class="crumb">${esc(space.name)}</span>`] : []);
      const options = (items, current, link, status, extra = () => "") =>
        items.map((item) => `<a class="option" href="${link(item)}" data-name="${esc(item.name)}"${item === current ? ' aria-current="true"' : ""}><span class="label">${dot(status(item)) || '<span class="dot-space"></span>'}<span class="name">${esc(item.name)}</span>${extra(item)}</span>${icon("check")}</a>`).join("");
      $("#group .combo-list").innerHTML = options(model, space, (item) => href(item), (item) => lead(item)?.status);
      $("#terms .combo-list").innerHTML = options(space.terminals, terminal, (item) => href(space, item), (item) => item.status, (item) => (item.title ? `<span class="title">${esc(item.title)}</span>` : ""));
      const switcher = (id, label, name) => `<button class="switcher" type="button" popovertarget="${id}" aria-label="${esc(name)}, switch ${label}"><span>${esc(name)}</span>${icon("chevronDown")}</button>`;
      const crumb = space.terminals.length > 1 ? switcher("terms", "terminal", terminal.name) : `<span class="crumb">${esc(terminal.name)}</span>`;
      const focused = document.activeElement?.getAttribute("popovertarget");
      renderBar([switcher("group", "workspace", space.name), crumb]);
      if (focused) bar.querySelector(`[popovertarget="${focused}"]`)?.focus();
      document.title = `${terminal.name} · ${space.name}`;
    };
    switchers();
    for (const combo of document.querySelectorAll(".combo")) combo.addEventListener("toggle", (event) => event.newState === "closed" && switchers());

    // Nothing to open: the page says why, and loads again once herdr answers
    // or the terminal turns up.
    if (!space || !terminal) {
      const silent = model === null;
      main.innerHTML = `<div class="wrap">${silent ? GONE() : empty("terminal", space ? "This terminal is gone" : "This workspace is gone", "It was closed in herdr.", `<a class="btn btn-outline" href="/">All workspaces</a>`)}</div>`;
      update = () => {
        const space = model?.find((candidate) => candidate.id === workspaceId);
        const there = paneId === undefined ? space?.terminals.length : space?.terminals.some((candidate) => candidate.id === opened);
        if (there || (silent && model !== null)) location.reload();
      };
      return;
    }

    main.innerHTML = `<div class="surface"><div class="term" id="term"></div><div class="notice" hidden></div></div>`;
    const notice = main.querySelector(".notice");
    const palette = {
      light: { background: "#ffffff", foreground: "#0a0a0a", cursor: "#0a0a0a", cursorAccent: "#ffffff", selectionBackground: "#0a0a0a26",
        black: "#24292f", red: "#cf222e", green: "#116329", yellow: "#9a6700", blue: "#0969da", magenta: "#8250df", cyan: "#1b7c83", white: "#6e7781",
        brightBlack: "#57606a", brightRed: "#a40e26", brightGreen: "#1a7f37", brightYellow: "#633c01", brightBlue: "#218bff", brightMagenta: "#a475f9", brightCyan: "#3192aa", brightWhite: "#8c959f" },
      dark: { background: "#171717", foreground: "#fafafa", cursor: "#fafafa", cursorAccent: "#171717", selectionBackground: "#fafafa33",
        black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922", blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
        brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364", brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff", brightCyan: "#56d4dd", brightWhite: "#ffffff" },
    };
    const FALLBACK = 'ui-monospace, "SF Mono", Menlo, monospace';
    const GEIST = '"Geist Mono", ' + FALLBACK;
    const term = new Terminal({
      fontFamily: GEIST,
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 0,
      minimumContrastRatio: 4.5,
      theme: palette[dark() ? "dark" : "light"],
    });
    themed.add(() => (term.options.theme = palette[dark() ? "dark" : "light"]));
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const element = $("#term");
    // The page wants the terminal until another window takes it or it
    // closes; then only Open here asks for it again.
    let started = false;
    let wanted = !data.ask;
    const ask = (title, text, label) => {
      notice.innerHTML = empty("terminal", title, text, `<button class="btn btn-outline" type="button">${label}</button>`);
      notice.querySelector("button").addEventListener("click", () => {
        wanted = true;
        open();
      });
      notice.hidden = false;
    };
    const open = () => {
      if (!started || !wanted) return;
      notice.hidden = true;
      term.reset();
      tell({ type: "open", terminal: opened, cols: term.cols, rows: term.rows });
      term.focus();
    };
    onOpen = open;
    onMessage = (message) => {
      if (message.type === "frame") term.write(Uint8Array.from(atob(message.bytes), (c) => c.charCodeAt(0)));
      else if (message.type === "closed") {
        wanted = false;
        if (message.reason === "taken") return ask("Open in another window", "This terminal moved to another browser window.", "Open here");
        notice.innerHTML = empty("terminal", "This terminal has closed", "Its program ended, or it was closed in herdr.", `<a class="btn btn-outline" href="/">All workspaces</a>`);
        notice.hidden = false;
      }
    };
    term.onData((text) => tell({ type: "input", data: text }));
    term.onResize(({ cols, rows }) => tell({ type: "resize", cols, rows }));
    // The fonts are measured once they are in, so the cells fit them.
    const start = () => {
      started = true;
      term.open(element);
      fit.fit();
      new ResizeObserver(() => fit.fit()).observe(element);
      term.focus();
      if (!wanted) ask(terminal.name, "A link from another site led here. Opening it takes it over from any other window.", "Open");
      if (socket.readyState === WebSocket.OPEN) open();
    };
    // The fonts' stylesheet comes first, so that the font it names can load.
    // The terminal waits for them only briefly: one that starts in the
    // fallback font changes to Geist Mono once it is in.
    const sheet = document.querySelector('link[rel=stylesheet][href^="https://fonts.googleapis.com"]');
    const fonts = (sheet.sheet ? Promise.resolve() : new Promise((done) => (sheet.onload = sheet.onerror = done))).then(() => document.fonts.load('13px "Geist Mono"'));
    const geist = () => document.fonts.check('13px "Geist Mono"');
    Promise.race([fonts, new Promise((done) => setTimeout(done, 300))]).then(() => {
      if (!geist()) {
        term.options.fontFamily = FALLBACK;
        fonts.then(() => geist() && ((term.options.fontFamily = GEIST), fit.fit()));
      }
      start();
    });
    update = switchers;
  }

  // The switchers: the workspaces' under a search. Up and Down move, Enter
  // opens the one marked, and Tab marks the one it moves to.
  const group = $("#group");
  const input = group.querySelector("input");
  const none = group.querySelector(".combo-empty");
  let marked = null;
  const mark = (option, scroll = true) => {
    marked?.removeAttribute("data-marked");
    marked = option ?? null;
    marked?.setAttribute("data-marked", "");
    if (scroll) marked?.scrollIntoView({ block: "nearest" });
  };
  const shown = () => [...group.querySelectorAll(".option")].filter((option) => !option.hidden);
  const filter = () => {
    const match = matcher(input.value);
    for (const option of group.querySelectorAll(".option")) option.hidden = !match(option.dataset.name);
    none.hidden = shown().length > 0;
    mark((!input.value && shown().find((option) => option.hasAttribute("aria-current"))) || shown()[0]);
  };
  group.addEventListener("toggle", (event) => {
    if (event.newState !== "open") return;
    input.value = "";
    filter();
    input.focus();
  });
  input.addEventListener("input", filter);
  for (const combo of [group, $("#terms")]) {
    combo.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      const list = combo === group ? shown() : [...combo.querySelectorAll(".option")];
      const at = list.indexOf(marked);
      if (event.key === "ArrowDown") mark(list[Math.min(at + 1, list.length - 1)]);
      else if (event.key === "ArrowUp") mark(list[Math.max(at - 1, 0)]);
      else if (event.key === "Enter" && marked) location.href = marked.href;
      else return;
      event.preventDefault();
    });
    combo.addEventListener("focusin", (event) => {
      const option = event.target.closest(".option");
      if (option) mark(option, false);
    });
    combo.addEventListener("pointermove", (event) => {
      const option = event.target.closest(".option");
      if (option && option !== marked) mark(option, false);
    });
  }
  $("#terms").addEventListener("toggle", (event) => {
    if (event.newState !== "open") return;
    const current = $("#terms [aria-current]");
    mark(current);
    current?.focus();
  });
}

// shadcn/ui's Luma style, as the artifact viewer has it: neutral, Inter,
// Lucide, round controls on calm surfaces. Light and dark are the two values
// of each colour.
const CSS = `:root { color-scheme: light dark;
  --background: light-dark(oklch(1 0 0), oklch(0.145 0 0)); --foreground: light-dark(oklch(0.145 0 0), oklch(0.985 0 0));
  --card: light-dark(oklch(1 0 0), oklch(0.205 0 0)); --muted: light-dark(oklch(0.97 0 0), oklch(0.269 0 0));
  --muted-foreground: light-dark(oklch(0.556 0 0), oklch(0.708 0 0)); --border: light-dark(oklch(0.922 0 0), oklch(1 0 0 / 10%));
  --input: light-dark(oklch(0.922 0 0), oklch(1 0 0 / 15%)); --ring: light-dark(oklch(0.708 0 0), oklch(0.556 0 0));
  --input-fill: color-mix(in oklab, var(--input) 50%, transparent); --ring-soft: color-mix(in oklab, var(--ring) 30%, transparent);
  --ghost-hover: light-dark(var(--muted), color-mix(in oklab, var(--muted) 50%, transparent));
  --outline-fill: light-dark(var(--background), transparent);
  --outline-hover: light-dark(var(--muted), color-mix(in oklab, var(--input) 30%, transparent));
  --hairline: light-dark(color-mix(in oklab, var(--foreground) 5%, transparent), color-mix(in oklab, var(--foreground) 10%, transparent));
  --working: light-dark(oklch(0.55 0.2 260), oklch(0.68 0.16 260)); --blocked: light-dark(oklch(0.7 0.17 65), oklch(0.8 0.15 75));
  --sans: "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, monospace;
  --round: 26px; --surface: 16px; }
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { margin: 0; height: 100%; }
body { display: flex; flex-direction: column; background: var(--background); color: var(--foreground); font: 400 14px/20px var(--sans);
  font-feature-settings: "calt" 0; -webkit-font-smoothing: antialiased; -webkit-tap-highlight-color: transparent; }
h1, h2, p, ol, ul { margin: 0; }
ol, ul { padding: 0; list-style: none; }
button, input { font: inherit; color: inherit; }
a { color: inherit; text-decoration: none; }
svg { flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
* { scrollbar-width: thin; scrollbar-color: color-mix(in oklab, var(--foreground) 18%, transparent) transparent; }
a[href], button { cursor: pointer; }

.btn { all: unset; box-sizing: border-box; display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 6px; height: 36px; padding: 0 12px;
  border: 1px solid transparent; border-radius: var(--round); font-weight: 500; white-space: nowrap; -webkit-user-select: none; user-select: none; cursor: pointer;
  transition: background-color .15s, border-color .15s, box-shadow .15s; }
.btn:focus-visible, .switcher:focus-visible { border-color: var(--ring); box-shadow: 0 0 0 3px var(--ring-soft); }
.btn:active { translate: 0 1px; }
.btn-outline { border-color: var(--border); background: var(--outline-fill); }
.btn-outline:hover { background: var(--outline-hover); }
.btn-ghost:hover, body:has(#theme:popover-open) [popovertarget="theme"] { background: var(--ghost-hover); }
.btn-primary { background: var(--foreground); color: var(--background); }
.btn-primary:hover { background: color-mix(in oklab, var(--foreground) 88%, var(--background)); }
.btn-icon { width: 36px; padding: 0; }
.btn-xs { height: 24px; border-radius: 14px; }
.btn-xs.btn-icon { width: 24px; }

.input-group { display: flex; align-items: center; height: 36px; min-width: 0; border: 1px solid transparent; border-radius: var(--round);
  background: var(--input-fill); transition: border-color .15s, box-shadow .15s; }
.input-group:has(input:focus-visible) { border-color: var(--ring); box-shadow: 0 0 0 3px var(--ring-soft); }
.input-group > svg { margin-left: 12px; color: var(--muted-foreground); }
.input-group input { flex: 1; min-width: 0; height: 100%; margin: 0; padding: 0 8px; border: 0; outline: 0; background: transparent; appearance: none; }
.input-group input::placeholder { color: var(--muted-foreground); opacity: 1; }
.input-group .btn { margin-right: 6px; color: var(--muted-foreground); }

/* What floats: the theme's menu and the switchers. */
.menu, .combo { position: fixed; inset: auto; margin: 0; padding: 0; border: 0; max-width: calc(100vw - 16px); border-radius: 22px; background: var(--card);
  color: var(--foreground); box-shadow: 0 0 0 1px var(--border); }
.menu:popover-open, .combo:popover-open { animation: pop .1s ease-out; }
@keyframes pop { from { opacity: 0; scale: .95; } }
.menu { min-width: 160px; padding: 6px; }
.menu button { all: unset; box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 36px;
  padding: 8px 12px; border-radius: 18px; font-weight: 500; cursor: pointer; }
.menu button:hover, .menu button:focus-visible { background: var(--muted); }
.menu button:not([aria-checked="true"]) svg { visibility: hidden; }
.combo { width: 360px; max-height: min(456px, var(--room, 100vh)); overflow: hidden; }
.combo:popover-open { display: flex; flex-direction: column; }
.combo .input-group { flex: none; height: 32px; margin: 6px 6px 0; }
.combo-list { flex: 1; min-height: 0; overflow: hidden auto; padding: 6px; scroll-padding: 6px; scrollbar-width: none; }
.combo-empty { padding: 24px 12px; color: var(--muted-foreground); text-align: center; }
.option { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 36px; padding: 8px 12px; border-radius: 18px;
  font-weight: 500; white-space: nowrap; scroll-margin: 6px; outline: none; }
.option .label { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; }
.option .name { flex: 0 1 auto; min-width: 0; max-width: 70%; overflow: hidden; text-overflow: ellipsis; }
.option .title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--muted-foreground); font-weight: 400; }
.option[data-marked], .option:focus-visible { background: var(--muted); }
.option:not([aria-current]) svg { visibility: hidden; }
.dot-space { width: 8px; flex: none; }

/* A control that is only an icon says its name on hover and focus. */
@media (hover: hover) {
  [data-tip]:is(:hover, :focus-visible)::after { content: attr(data-tip); position: absolute; top: calc(100% + 8px); left: 50%; translate: -50% 0; z-index: 5;
    padding: 6px 12px; border-radius: 14px; background: var(--foreground); color: var(--background); font: 400 12px/16px var(--sans); white-space: nowrap;
    pointer-events: none; animation: pop .1s .4s ease-out backwards; }
  .bar-end > :last-child[data-tip]::after { left: auto; right: 0; translate: none; }
}
[data-tip] { position: relative; }

.empty { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 16px; min-width: 0; padding: 48px;
  border: 1px dashed var(--border); border-radius: 18px; text-align: center; text-wrap: balance; }
.empty div { display: flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: 14px; background: var(--muted); }
.empty h1 { font-size: 18px; font-weight: 500; letter-spacing: -.025em; line-height: 28px; }
.empty p { max-width: 384px; margin-top: -8px; color: var(--muted-foreground); line-height: 1.625; }
.empty .query { color: var(--foreground); }

/* The one bar, on every page: the box at its left, then the workspace and its terminal, the search and the theme at its right. */
.bar { display: flex; flex: none; align-items: center; gap: 16px; height: 56px; padding: 0 16px; }
.crumbs { display: flex; flex: 1; align-items: center; gap: 8px; min-width: 0; color: var(--muted-foreground); white-space: nowrap; }
.crumbs li { display: flex; align-items: center; min-width: 0; }
.crumbs li[aria-hidden] { flex: none; }
/* The box, the workspace and the terminal are the same pill. */
.directory, .crumb { display: block; min-width: 0; height: 32px; margin: 0 -4px; padding: 0 10px; border: 1px solid transparent; border-radius: var(--round);
  line-height: 30px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; outline: none; color: var(--foreground); font-weight: 500; }
a.directory { transition: background-color .15s, border-color .15s, box-shadow .15s; }
a.directory:hover { background: var(--ghost-hover); }
a.directory:focus-visible { border-color: var(--ring); box-shadow: 0 0 0 3px var(--ring-soft); }
.switcher { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; min-width: 0; height: 32px; margin: 0 -4px; padding: 0 10px;
  border: 1px solid transparent; border-radius: var(--round); color: var(--foreground); font-weight: 500; cursor: pointer;
  transition: background-color .15s, border-color .15s, box-shadow .15s; }
.switcher span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.switcher svg { color: var(--muted-foreground); }
.switcher:hover, body:has(#group:popover-open) [popovertarget="group"], body:has(#terms:popover-open) [popovertarget="terms"] { background: var(--ghost-hover); }
.bar-end { display: flex; flex: none; align-items: center; gap: 8px; }
.bar .filter { width: 256px; }
.mode .moon { display: none; }
:root[data-theme="dark"] .mode .sun { display: none; }
:root[data-theme="dark"] .mode .moon { display: block; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .mode .sun { display: none; }
  :root:not([data-theme="light"]) .mode .moon { display: block; }
}

main { display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; }

/* Home: the workspaces as cards in a column. */
.wrap { display: flex; flex: 1; flex-direction: column; overflow-y: auto; padding: 8px 24px 72px; }
.wrap > .empty { margin: 0 auto; width: 100%; max-width: 1000px; max-height: 480px; }
.col { width: 100%; max-width: 1000px; margin: 0 auto; }
.sec { display: flex; align-items: baseline; gap: 8px; margin: 8px 4px 12px; font-size: 14px; font-weight: 500; }
.sec .n { color: var(--muted-foreground); font-weight: 400; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 12px; }
.card { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 14px 16px; border-radius: var(--surface); background: var(--card); outline: none;
  box-shadow: 0 0 0 1px var(--border); transition: box-shadow .15s; }
.card:hover { box-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 20%, transparent); }
.card:focus-visible { box-shadow: 0 0 0 1px var(--ring), 0 0 0 4px var(--ring-soft); }
.card .dot { margin: 0 4px 0 auto; }
.tile { display: grid; place-items: center; flex: none; width: 36px; height: 36px; border-radius: 12px; background: var(--muted); }
.tile svg { width: 18px; height: 18px; }
.names { display: flex; flex-direction: column; min-width: 0; }
.names b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.names span { display: flex; align-items: center; gap: 5px; overflow: hidden; color: var(--muted-foreground); font-size: 13px; line-height: 18px; white-space: nowrap; text-overflow: ellipsis; }
.names span svg { width: 13px; height: 13px; }
.col > .empty { margin-top: 8px; }

/* What asks for attention: a terminal that needs you, or one at work. Quiet ones show nothing. */
.dot { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 50%; }
.dot[data-s="working"] { background: var(--working); animation: pulse 1.6s ease-in-out infinite; }
.dot[data-s="blocked"] { background: var(--blocked); }
@keyframes pulse { 50% { opacity: .35; } }

/* A workspace: its terminal on a card that fills the page. */
/* Its padding is the surface's: xterm's fit measures the terminal's own box. */
.surface { position: relative; display: flex; flex: 1; min-height: 0; margin: 0 12px 12px; padding: 12px 4px 12px 16px; overflow: hidden; border-radius: var(--surface); background: var(--card);
  box-shadow: 0 0 0 1px var(--border); }
.surface:focus-within { box-shadow: 0 0 0 1px var(--ring), 0 0 0 4px var(--ring-soft); }
.term { flex: 1; min-width: 0; min-height: 0; }
.term .xterm-viewport { background: transparent !important; scrollbar-width: none; }
.notice { position: absolute; inset: 0; display: flex; padding: 16px; background: var(--card); }

/* Signing in: one field on a card. */
.login { align-items: center; justify-content: center; padding: 24px; }
.login-card { display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 360px; margin-bottom: 10vh; padding: 28px; border-radius: 22px; background: var(--card);
  box-shadow: 0 0 0 1px var(--border); }
.login-card h1 { font-size: 18px; font-weight: 500; letter-spacing: -.025em; line-height: 28px; }
.login-card p { margin-top: -12px; color: var(--muted-foreground); }
.login-card .input-group input { padding: 0 14px; }
.login-card .error { margin-top: -6px; color: light-dark(oklch(0.55 0.2 25), oklch(0.7 0.17 25)); }

@media (max-width: 767px) {
  .input-group input { font-size: 16px; }
  /* One row: the box, the workspace and the terminal, then the theme. The homepage's search goes under them. */
  .bar { flex-wrap: wrap; gap: 8px; height: auto; min-height: 56px; padding: 10px 12px; }
  .crumbs { gap: 8px; }
  .crumbs li[aria-hidden] { display: none; }
  .crumbs li { flex: 0 1 auto; }
  /* The box gives way first, so that the workspace and the terminal stay readable. */
  .crumbs li:first-child:not(:last-child) { min-width: 64px; }
  .crumbs li:not(:first-child) { flex-shrink: 0; max-width: 40%; }
  .directory, .crumb, .switcher { margin: 0; }
  .bar-end { display: contents; }
  .bar .filter { order: 2; flex: 1 0 100%; width: auto; }
  .wrap { padding: 8px 12px 72px; }
  .surface { margin: 0 8px 8px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .001s !important; transition-duration: .001s !important; }
}
`;
