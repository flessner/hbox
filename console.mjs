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

import { execFile, spawn } from "node:child_process";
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
// Renders a markdown file on its page, as the artifact viewer does.
const MARKED = { src: "https://cdn.jsdelivr.net/npm/marked@18.4.0/lib/marked.umd.js", integrity: "sha384-q0Ed2cIgG59L08dbSZaVh5GSCi24H034ZHkNOQP6BLSNbmwkJR1wgtdzhmCWOcQy" };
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
// Each workspace's folder, as the last snapshot had it.
const folders = new Map();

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
    if (dir) folders.set(workspace.workspace_id, dir);
    return {
      id: workspace.workspace_id,
      name: workspace.label,
      branch: dir ? branchOf(dir) : null,
      path: tilde(dir ?? ""),
      terminals: panes.map((pane) => ({
        id: pane.pane_id,
        name: pane.label || pane.agent || names.get(pane.pane_id) || "shell",
        agent: pane.agent ?? null,
        tab: tabs.find((tab) => tab.tab_id === pane.tab_id).label,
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

// Files ----------------------------------------------------------------------

// A workspace's folder, to read: its files, and one of them. In a git
// checkout the files are git's, with what changed marked; elsewhere they are
// the folder's own, without dot folders and node_modules.
const FILE_LIMIT = 5000;
const TEXT_LIMIT = 2 << 20;
const IMAGES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon" };
const MARKDOWN = new Set(["md", "markdown"]);
const extension = (file) => path.extname(file).slice(1).toLowerCase();
const git = (dir, args) =>
  new Promise((resolve) => execFile("git", ["-C", dir, ...args], { maxBuffer: 64 << 20 }, (error, stdout) => resolve(error ? null : stdout)));

async function listing(dir) {
  const tracked = await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (tracked === null) return { files: walk(dir).map((file) => [file, null]), changed: null };
  const [prefix, status] = await Promise.all([git(dir, ["rev-parse", "--show-prefix"]), git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."])]);
  // Status names paths from the top of the checkout, and a rename by both its names.
  const marks = new Map();
  const entries = (status ?? "").split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    if (code.includes("R") || code.includes("C")) i++;
    const mark = code === "??" || code.includes("A") ? "A" : code.includes("D") ? "D" : "M";
    const file = entry.slice(3);
    if (file.startsWith(prefix.trim())) marks.set(file.slice(prefix.trim().length), mark);
  }
  const files = [...new Set(tracked.split("\0").filter(Boolean))].sort().slice(0, FILE_LIMIT);
  return { files: files.map((file) => [file, marks.get(file) ?? null]), changed: marks.size };
}

function walk(dir) {
  const files = [];
  const into = (sub) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= FILE_LIMIT || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const file = sub ? sub + "/" + entry.name : entry.name;
      if (entry.isDirectory()) into(file);
      else if (entry.isFile()) files.push(file);
    }
  };
  into("");
  return files.sort();
}

// A file in a workspace's folder, never one outside it.
function inside(dir, file) {
  const full = path.resolve(dir, file);
  return full.startsWith(dir.replace(/\/$/, "") + path.sep) ? full : null;
}

// What a file's page shows: its text, a picture, or why it shows neither.
async function reading(dir, file) {
  const full = inside(dir, file);
  const stat = full && (await fs.promises.stat(full).catch(() => null));
  if (!stat?.isFile()) return { path: file, kind: "missing" };
  const shown = { path: file, size: stat.size };
  if (IMAGES[extension(file)]) return { ...shown, kind: "image" };
  if (stat.size > TEXT_LIMIT) return { ...shown, kind: "large" };
  const bytes = await fs.promises.readFile(full);
  if (bytes.subarray(0, 8000).includes(0)) return { ...shown, kind: "binary" };
  return { ...shown, kind: MARKDOWN.has(extension(file)) ? "markdown" : "text", text: bytes.toString() };
}

// A file's bytes: a picture shown as it is, anything else as a download. No
// script in it runs at the console's address.
async function sendRaw(res, dir, file) {
  const full = dir && inside(dir, file);
  const stat = full && (await fs.promises.stat(full).catch(() => null));
  if (!stat?.isFile()) return send(res, 404, { "Content-Type": "text/plain" }, "Not found");
  const type = IMAGES[extension(file)];
  res.writeHead(200, {
    "Content-Type": type ?? "application/octet-stream",
    "Content-Length": stat.size,
    "Content-Disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(full).on("error", () => res.destroy()).pipe(res);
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

function page(res, { status = 200, title, body, scripts = "", terminal = false, cdn = terminal }) {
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
${cdn ? '<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin>' : ""}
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
  let parts;
  try {
    parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return send(res, 404, { "Content-Type": "text/plain" }, "Not found");
  }
  const files = parts[1] === "files" || parts[1] === "raw";
  if (parts.length > 2 && !files) return send(res, 404, { "Content-Type": "text/plain" }, "Not found");
  const workspaces = await recent();
  const file = parts.slice(2).join("/");
  if (parts[1] === "raw") return sendRaw(res, folders.get(parts[0]), file);
  // A workspace's folder: its files, and the one asked for, else its README.
  let folder = null;
  if (parts[1] === "files") {
    const dir = folders.get(parts[0]);
    if (dir) {
      const { files: list, changed } = await listing(dir);
      const readme = list.find(([name]) => /^readme(\.md)?$/i.test(name))?.[0];
      const shown = file || readme;
      folder = { path: tilde(dir), branch: branchOf(dir), changed, files: list, file: shown ? await reading(dir, shown) : null };
    }
  }
  // A link from another site opens a terminal only once it is asked to.
  const ask = req.headers["sec-fetch-site"] === "cross-site";
  const data = `{"box":${JSON.stringify(BOX)},"ask":${ask},"workspaces":${workspaces},"folder":${JSON.stringify(folder)}}`.replaceAll("<", "\\u003c");
  const terminal = parts.length > 0 && !files;
  const markdown = folder?.file?.kind === "markdown";
  const script = ({ src, integrity }) => `<script src="${src}" integrity="${integrity}" crossorigin="anonymous"></script>`;
  page(res, {
    title: BOX,
    terminal,
    cdn: terminal || markdown,
    body: SHELL,
    scripts: `<script type="application/json" id="data">${data}</script>
${terminal ? script(XTERM.script) + script(XTERM.fit) : ""}${markdown ? script(MARKED) : ""}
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
    file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
    download: '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    unplug: '<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>',
  };
  const icon = (name, size = 16, cls = "") => `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;
  // The marks of the agents a box comes with, from Lobe Icons (MIT), by
  // herdr's names for them. Any other agent goes by its initial.
  const MARK = {
    claude: "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
    codex: "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
    agy: "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z",
  };
  const logo = (agent) => (MARK[agent] ? `<svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><path d="${MARK[agent]}"/></svg>` : esc(agent[0].toUpperCase()));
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
      // The widest menu is 360px, and stays 8px clear of either edge.
      const edge = "max(8px, min(" + (right ? innerWidth - box.right : box.left) + "px, 100vw - 368px))";
      menu.style.left = right ? "auto" : edge;
      menu.style.right = right ? edge : "auto";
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

  // The bar's pieces on a workspace's pages: its switchers, and the toggle
  // between its terminal and its folder.
  const options = (items, current, link, status, extra = () => "") =>
    items.map((item) => `<a class="option" href="${link(item)}" data-name="${esc(item.name)}"${item === current ? ' aria-current="true"' : ""}><span class="label">${dot(status(item)) || '<span class="dot-space"></span>'}<span class="name">${esc(item.name)}</span>${extra(item)}</span>${icon("check")}</a>`).join("");
  const switcher = (id, label, name) => `<button class="switcher" type="button" popovertarget="${id}" aria-label="${esc(name)}, switch ${label}"><span>${esc(name)}</span>${icon("chevronDown")}</button>`;
  const toggle = (space, shows) => {
    const at = "/" + encodeURIComponent(space.id);
    const current = (which) => (which === shows ? ' aria-current="page"' : "");
    return `<div class="toggle-group" role="group" aria-label="Show"><a class="toggle" href="${at}"${current("terminal")} aria-label="Terminal" data-tip="Terminal">${icon("terminal")}</a><a class="toggle" href="${at}/files"${current("files")} aria-label="Files" data-tip="Files">${icon("folder")}</a></div>`;
  };

  let update = () => {};
  if (workspaceId === undefined) home();
  else if (paneId === "files") files();
  else workspace();
  // An open switcher is left as it is, and catches up once it closes.
  for (const combo of document.querySelectorAll(".combo")) combo.addEventListener("toggle", (event) => event.newState === "closed" && update());
  checkTheme();
  connect();

  // Home: the workspaces as cards, under a search.
  function home() {
    renderBar([], `<div class="input-group filter">${icon("search")}<input placeholder="Search" aria-label="Search workspaces and agents" autocomplete="off" spellcheck="false"><button class="btn btn-ghost btn-icon btn-xs" type="button" aria-label="Clear" hidden>${icon("x", 14)}</button></div>`);
    const input = bar.querySelector("input");
    const clear = bar.querySelector(".filter button");
    const card = (workspace) => `<a class="card" href="${href(workspace)}" data-name="${esc([workspace.name, workspace.branch, workspace.path].join(" "))}">
<span class="tile">${icon("folder")}</span>
<span class="names"><b>${esc(workspace.name)}</b><span>${workspace.branch ? icon("branch") + esc(workspace.branch) : esc(workspace.path)}</span></span>
${dot(lead(workspace)?.status)}</a>`;
    // An agent's card: its mark and its workspace, with its tab where the
    // workspace has more than one agent. A tab without a name has a number.
    const agentCard = ({ space, terminal, tab }) => `<a class="card" href="${href(space, terminal)}" data-name="${esc([space.name, terminal.agent, tab].join(" "))}">
<span class="tile" role="img" aria-label="${esc(terminal.agent)}" title="${esc(terminal.agent)}">${logo(terminal.agent)}</span>
<span class="names"><b>${esc(space.name)}</b>${tab ? `<span>${esc(tab)}</span>` : ""}</span>
${dot(terminal.status)}</a>`;
    // Every agent, workspace by workspace.
    const agents = () =>
      model.flatMap((space) => {
        const own = space.terminals.filter((terminal) => terminal.agent);
        return own.map((terminal) => ({ space, terminal, tab: own.length > 1 ? terminal.tab.replace(/^\d+$/, "Tab $&") : "" }));
      });
    const section = (title, items, render) =>
      items.length ? `<section><h2 class="sec">${title}<span class="n">${items.length}</span></h2><div class="cards">${items.map(render).join("")}</div></section>` : "";
    // The list scrolls in a page that stays, and a card in focus keeps it.
    main.innerHTML = `<div class="wrap"></div>`;
    const wrap = main.firstChild;
    update = () => {
      const focused = document.activeElement?.closest?.(".card")?.getAttribute("href");
      if (!model?.length) return (wrap.innerHTML = GONE());
      wrap.innerHTML = `<div class="col">
${section("Workspaces", model, card)}
${section("Agents", agents(), agentCard)}
${empty("search", "Nothing matches", `Nothing is called <span class="query"></span>.`, `<button class="btn btn-outline" type="button">Clear search</button>`)}
</div>`;
      wrap.querySelector(".empty button").addEventListener("click", reset);
      apply();
      if (focused) [...wrap.querySelectorAll(".card")].find((card) => card.getAttribute("href") === focused)?.focus();
    };
    const apply = () => {
      const cards = [...main.querySelectorAll(".card")];
      const match = matcher(input.value);
      for (const card of cards) card.hidden = !match(card.dataset.name);
      // A section with nothing left in it goes, and so does its heading.
      for (const part of main.querySelectorAll(".col > section")) part.hidden = ![...part.querySelectorAll(".card")].some((card) => !card.hidden);
      const any = cards.some((card) => !card.hidden);
      clear.hidden = !input.value;
      const none = main.querySelector(".empty");
      if (!none || !cards.length) return;
      none.hidden = any;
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

  // A workspace's folder: its files at the left, the one chosen at the
  // right, as the artifact viewer's Files. On a phone each is a page.
  function files() {
    const { folder } = data;
    const shown = folder?.file;
    const at = "/" + encodeURIComponent(workspaceId);
    const encode = (file) => file.split("/").map(encodeURIComponent).join("/");
    const fileHref = (file) => `${at}/files/${encode(file)}`;
    const rawHref = (file) => `${at}/raw/${encode(file)}`;
    const switchers = () => {
      if (document.querySelector(".combo:popover-open")) return;
      const space = model?.find((candidate) => candidate.id === workspaceId);
      if (!space) return renderBar([]);
      $("#group .combo-list").innerHTML = options(model, space, (item) => `/${encodeURIComponent(item.id)}/files`, (item) => lead(item)?.status);
      renderBar([switcher("group", "workspace", space.name)], toggle(space, "files"));
      document.title = `${shown ? shown.path.split("/").pop() : "Files"} · ${space.name}`;
    };
    switchers();
    update = switchers;
    if (!folder) return (main.innerHTML = `<div class="wrap">${model === null ? GONE() : empty("folder", "No folder", "This workspace has no folder to show.", `<a class="btn btn-outline" href="/">All workspaces</a>`)}</div>`);

    const name = (file) => {
      const cut = file.lastIndexOf("/") + 1;
      return `<span class="dir">${esc(file.slice(0, cut))}</span>${esc(file.slice(cut))}`;
    };
    const MARKS = { A: "Added", M: "Changed", D: "Deleted" };
    const mark = (change) => (change ? `<span class="change" data-c="${change}" title="${MARKS[change]}">${change}</span>` : "");
    const size = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1 << 20 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1 << 20)).toFixed(1)} MB`);
    const list = folder.files.map(([file, change]) => `<li><a href="${fileHref(file)}"${file === shown?.path ? ' aria-current="page"' : ""}><span class="p">${name(file)}</span>${mark(change)}</a></li>`).join("");
    const where = folder.branch ? icon("branch") + esc(folder.branch) + (folder.changed ? ` · ${folder.changed} changed` : "") : esc(folder.path);
    const download = (label) => `<a class="btn btn-outline" href="${rawHref(shown.path)}" download>${icon("download")}${label}</a>`;
    let body = "";
    if (!shown) body = empty("file", folder.files.length ? "Pick a file" : "No files", folder.files.length ? "Its text, or its picture, shows here." : "This folder is empty.");
    else if (shown.kind === "missing") body = empty("file", "This file is gone", "It was moved or deleted since the list was made.");
    else if (shown.kind === "large") body = empty("file", "Too large to show", `It is ${size(shown.size)}.`, download("Download"));
    else if (shown.kind === "binary") body = empty("file", "Not text", "This file is shown only as a download.", download("Download"));
    else if (shown.kind === "image") body = `<div class="picture"><img src="${rawHref(shown.path)}" alt="${esc(shown.path)}"></div>`;
    else if (shown.kind === "markdown" && window.marked) body = `<div class="prose"></div>`;
    else {
      const lines = shown.text.split(/\r\n|\r|\n/);
      if (lines.length > 1 && lines.at(-1) === "") lines.pop();
      body = `<pre class="src">${lines.map((line) => `<span class="line">${esc(line)}</span>`).join("")}</pre>`;
    }
    const head = shown
      ? `<div class="file-head"><a class="btn btn-ghost btn-icon btn-sm back" href="${at}/files/" aria-label="All files">${icon("chevronLeft")}</a><span class="path">${name(shown.path)}</span><span class="size">${shown.size === undefined ? "" : size(shown.size)}</span>${shown.kind === "missing" ? "" : `<a class="btn btn-ghost btn-icon btn-sm" href="${rawHref(shown.path)}" download aria-label="Download" data-tip="Download">${icon("download")}</a>`}</div>`
      : "";
    // On a phone, the address says which of the two is the page.
    const shows = location.pathname.split("/").filter(Boolean).length > 2 ? "file" : "paths";
    main.innerHTML = `<div class="folder" data-shows="${shows}">
<div class="paths"><h2><span>${esc(folder.path)}</span><span class="n">${folder.files.length}</span></h2><ul>${list}</ul><p class="foot">${where}</p></div>
<div class="file">${head}<div class="file-body">${body}</div></div>
</div>`;
    // A markdown file's pictures and links lead to the files beside it.
    const prose = main.querySelector(".prose");
    if (prose) {
      prose.innerHTML = window.marked.parse(shown.text);
      const base = new URL("/" + shown.path, "http://folder");
      const local = (url) => {
        try {
          const target = new URL(url, base);
          return target.host === "folder" && !url.startsWith("#") ? target.pathname.slice(1) : null;
        } catch {
          return null;
        }
      };
      for (const image of prose.querySelectorAll("img[src]")) {
        const file = local(image.getAttribute("src"));
        if (file) image.src = rawHref(decodeURIComponent(file));
      }
      for (const link of prose.querySelectorAll("a[href]")) {
        const file = local(link.getAttribute("href"));
        if (file) link.href = fileHref(decodeURIComponent(file));
        else if (!link.getAttribute("href").startsWith("#")) link.target = "_blank";
      }
    }
    main.querySelector(".paths [aria-current]")?.scrollIntoView({ block: "nearest" });
  }

  // A workspace: one of its terminals on the whole page, the others a
  // switch away in the bar.
  function workspace() {
    // A workspace's own address opens the terminal last open in it in this
    // tab, else the one that most needs you, and the page stays on it.
    const remembered = "console-terminal:" + workspaceId;
    let opened = `${workspaceId}:${paneId}`;
    const found = () => {
      const space = model?.find((candidate) => candidate.id === workspaceId);
      const terminal = space?.terminals.find((candidate) => candidate.id === opened);
      return { space, terminal };
    };
    if (paneId === undefined) {
      const space = model?.find((candidate) => candidate.id === workspaceId);
      let first = space && lead(space);
      try {
        first = space?.terminals.find((candidate) => candidate.id === sessionStorage.getItem(remembered)) ?? first;
      } catch {}
      if (first) {
        opened = first.id;
        history.replaceState(null, "", href(space, first));
      }
    }
    let { space, terminal } = found();
    try {
      if (terminal) sessionStorage.setItem(remembered, terminal.id);
    } catch {}

    const switchers = () => {
      if (document.querySelector(".combo:popover-open")) return;
      ({ space, terminal } = found());
      if (!space || !terminal) return renderBar(space ? [`<span class="crumb">${esc(space.name)}</span>`] : []);
      $("#group .combo-list").innerHTML = options(model, space, (item) => href(item), (item) => lead(item)?.status);
      $("#terms .combo-list").innerHTML = options(space.terminals, terminal, (item) => href(space, item), (item) => item.status, (item) => (item.title ? `<span class="title">${esc(item.title)}</span>` : ""));
      const crumb = space.terminals.length > 1 ? switcher("terms", "terminal", terminal.name) : `<span class="crumb">${esc(terminal.name)}</span>`;
      const focused = document.activeElement?.getAttribute("popovertarget");
      renderBar([switcher("group", "workspace", space.name), crumb], toggle(space, "terminal"));
      if (focused) bar.querySelector(`[popovertarget="${focused}"]`)?.focus();
      document.title = `${terminal.name} · ${space.name}`;
    };
    switchers();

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
.col > section:not([hidden]) ~ section .sec { margin-top: 32px; }
.sec .n { color: var(--muted-foreground); font-weight: 400; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 12px; }
.card { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 14px 16px; border-radius: var(--surface); background: var(--card); outline: none;
  box-shadow: 0 0 0 1px var(--border); transition: box-shadow .15s; }
.card:hover { box-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 20%, transparent); }
.card:focus-visible { box-shadow: 0 0 0 1px var(--ring), 0 0 0 4px var(--ring-soft); }
.card .dot { margin: 0 4px 0 auto; }
.tile { display: grid; place-items: center; flex: none; width: 36px; height: 36px; border-radius: 12px; background: var(--muted); }
.tile svg { width: 18px; height: 18px; }
.tile .mark { fill: currentColor; fill-rule: evenodd; stroke: none; }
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

/* The toggle between a workspace's terminal and its folder. */
.toggle-group { display: inline-flex; flex: none; }
.toggle { all: unset; box-sizing: border-box; position: relative; display: inline-flex; align-items: center; justify-content: center; height: 36px; min-width: 42px;
  padding: 0 12px; border: 1px solid var(--input); cursor: pointer; transition: background-color .15s, box-shadow .15s; }
.toggle + .toggle { border-left-width: 0; }
.toggle:first-child { border-radius: 22px 0 0 22px; }
.toggle:last-child { border-radius: 0 22px 22px 0; }
.toggle:hover, .toggle[aria-current="page"] { background: var(--muted); }
.toggle:not([aria-current="page"]) svg { color: var(--muted-foreground); }
.toggle:focus-visible { z-index: 1; border-color: var(--ring); box-shadow: 0 0 0 3px var(--ring-soft); }
.btn-sm { height: 32px; }
.btn-sm.btn-icon { width: 32px; }

/* A workspace's folder: the paths at its left, the file chosen from them at its right, on one card. */
.folder { display: flex; flex: 1; min-height: 0; margin: 0 12px 12px; overflow: hidden; border-radius: var(--surface); background: var(--card); box-shadow: 0 0 0 1px var(--border); }
.paths { display: flex; flex: none; flex-direction: column; width: 304px; min-height: 0; border-right: 1px solid var(--border); }
.paths h2 { display: flex; align-items: baseline; gap: 8px; flex: none; padding: 16px 20px 10px; font-size: 14px; font-weight: 500; }
.paths h2 span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.paths h2 .n { flex: none; color: var(--muted-foreground); font-weight: 400; }
.paths ul { flex: 1; min-height: 0; overflow-y: auto; padding: 0 8px 8px; }
.paths li a { display: flex; align-items: center; gap: 8px; height: 32px; margin-bottom: 2px; padding: 0 12px; border-radius: 14px; white-space: nowrap; outline: none; }
.paths li a:hover, .paths li a[aria-current] { background: var(--muted); }
.paths li a:focus-visible { box-shadow: 0 0 0 2px var(--ring-soft), inset 0 0 0 1px var(--ring); }
.paths .p { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dir { color: var(--muted-foreground); }
.paths .foot { display: flex; flex: none; align-items: center; gap: 6px; padding: 14px 20px; border-top: 1px solid var(--border); color: var(--muted-foreground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.paths .foot svg { width: 14px; height: 14px; }
.change { flex: none; width: 16px; font: 500 12px/1 var(--mono); text-align: center; }
.change[data-c="M"] { color: light-dark(oklch(0.55 0.13 65), var(--blocked)); }
.change[data-c="A"] { color: light-dark(oklch(0.52 0.14 150), oklch(0.72 0.15 150)); }
.change[data-c="D"] { color: light-dark(oklch(0.55 0.2 25), oklch(0.7 0.17 25)); }
.file { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; }
.file-head { display: flex; flex: none; align-items: center; gap: 10px; height: 52px; padding: 0 12px 0 20px; border-bottom: 1px solid var(--border); }
.file-head .path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.file-head .dir { font-weight: 400; }
.file-head .size { flex: 1; color: var(--muted-foreground); white-space: nowrap; }
.file-head .back { display: none; }
.file-body { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: auto; }
.file-body > .empty { margin: 16px; }
.src { flex: none; min-width: max-content; margin: 0; padding: 14px 0 28px; counter-reset: line; font: 13px/1.65 var(--mono); tab-size: 2; }
.src .line { display: block; padding-right: 24px; white-space: pre; }
/* The numbers' column is a whole number of tab stops wide, so a line's first tab is as wide as the rest. */
.src .line::before { counter-increment: line; content: counter(line); position: sticky; left: 0; display: inline-block; width: 6ch; margin-right: 2ch;
  padding-right: 1ch; background: var(--card); color: var(--muted-foreground); text-align: right; user-select: none; font-variant-numeric: tabular-nums; }
.prose { max-width: 760px; padding: 28px 36px 48px; line-height: 1.65; overflow-wrap: anywhere; }
.prose > :first-child { margin-top: 0; }
.prose h1, .prose h2, .prose h3 { margin: 28px 0 10px; font-weight: 600; letter-spacing: -.02em; line-height: 1.3; }
.prose h1 { font-size: 24px; } .prose h2 { font-size: 18px; } .prose h3 { font-size: 15px; }
.prose p, .prose ul, .prose ol, .prose pre, .prose table, .prose blockquote { margin: 0 0 14px; }
.prose ul, .prose ol { padding-left: 22px; } .prose ul { list-style: disc; } .prose ol { list-style: decimal; }
.prose a { text-decoration: underline; text-underline-offset: 3px; }
.prose code { padding: 2px 6px; border-radius: 6px; background: var(--muted); font: 12.5px var(--mono); }
.prose pre { overflow-x: auto; padding: 14px 16px; border-radius: 12px; background: var(--muted); }
.prose pre code { padding: 0; background: none; }
.prose blockquote { padding-left: 14px; border-left: 3px solid var(--border); color: var(--muted-foreground); }
.prose img { max-width: 100%; border-radius: 10px; }
.prose table { border-collapse: collapse; } .prose th, .prose td { padding: 6px 12px; border: 1px solid var(--border); text-align: left; }
.prose hr { border: 0; border-top: 1px solid var(--border); margin: 24px 0; }
/* A chequered ground, so a mark drawn for a dark ground shows as well as one drawn for a light one. */
.picture { display: flex; flex: 1; align-items: center; justify-content: center; min-height: 0; padding: 24px; background: light-dark(var(--muted), color-mix(in oklab, var(--muted) 45%, var(--background))); }
.picture img { flex: none; max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 10px; box-shadow: 0 0 0 1px var(--border);
  background: repeating-conic-gradient(color-mix(in oklab, var(--foreground) 8%, var(--background)) 0% 25%, var(--background) 0% 50%) 0 0 / 16px 16px; }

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
  /* A folder: the paths are the page, and a file is a page of its own, with the way back. */
  .folder { margin: 0 8px 8px; }
  .folder[data-shows="paths"] .file, .folder[data-shows="file"] .paths { display: none; }
  .paths { flex: 1; width: auto; border-right: 0; }
  .paths li a { height: 40px; }
  .file-head { gap: 4px; padding: 0 8px; }
  .file-head .back { display: inline-flex; }
  .file-head .path { flex: 1; }
  .file-head .size { display: none; }
  .src .line::before { width: 4ch; }
  .prose { padding: 20px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .001s !important; transition-duration: .001s !important; }
}
`;
