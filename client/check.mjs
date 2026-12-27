#!/usr/bin/env node
// Acceptance check of the MCP extension with the official MCP client.
//
//   node client/check.mjs --host stand|luna --binary <path> [--off <path>, needed for luna] [--requests 1000] [--report out.json]
//
// Starts the host on free loopback ports with a temporary data directory and a
// token made for this run, checks A1-A7 and A9, stops everything it started.
// With `--host luna` run it where no other Luna is running: Luna replaces an
// older instance of itself on the same machine.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request, STATUS_CODES } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { values: options } = parseArgs({
  options: {
    host: { type: "string" }, binary: { type: "string" }, off: { type: "string" },
    requests: { type: "string", default: "1000" }, report: { type: "string" },
  },
});
assert.ok(["stand", "luna"].includes(options.host) && options.binary, "usage: --host stand|luna --binary <path>");
assert.ok(options.host === "stand" || options.off, "--host luna needs --off <Luna built without wasm-plugins>");
if (options.report) rmSync(options.report, { force: true }); // no old result after a failed run
const binary = resolve(options.binary);
const isLuna = options.host === "luna";
const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const root = mkdtempSync(join(tmpdir(), "luna-mcp-check-"));
const token = randomBytes(32).toString("base64url");
// As long as the real one. A host must not log it either: in practice it would be
// an old token or one of another service.
const wrongToken = randomBytes(32).toString("base64url");
const hostile = (name) => readFileSync(join(dist, "hostile", `${name}.wasm`));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const results = {};
const sdk = JSON.parse(readFileSync(new URL("node_modules/@modelcontextprotocol/sdk/package.json", import.meta.url), "utf8")).version;
const measured = { sdk, host: options.host, platform: `${process.platform}-${process.arch}` };
let running;
// One buffer per stream of every host: chunks of two streams may alternate, and
// a token cut in two by the other stream would go unnoticed.
const allLogs = [];
// What a host printed goes to the terminal only through this. In colour, assert mixes
// the characters of both values in one line, and a token there would go unnoticed.
process.env.FORCE_COLOR = "0";
const redact = (value) => String(value).replace(/\x1b\[[0-9;]*m/g, "").replaceAll(token, "<token>").replaceAll(wrongToken, "<wrong token>");

// Leave neither the host nor the token behind, whatever ends this process.
process.on("exit", () => {
  running?.child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.once(signal, () => process.exit(130));
// The reader of the output may go away, for example `| head`.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});

const STATES = [
  { model: "yandexmidi", architecture: "aarch64", features: ["led.ring.rgb"], uptime_s: 120 },
  { model: "yandexmini3", architecture: "aarch64", features: ["led.logo", "network"], uptime_s: 7 },
];

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer().once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

function install(module) {
  if (typeof module === "string") copyFileSync(join(dist, module), join(root, "mcp.wasm"));
  else writeFileSync(join(root, "mcp.wasm"), module);
}

function configure(port, changes = {}) {
  const config = { enabled: true, permissions: '["device.read"]', clientPermissions: '["device.read"]', sha256: sha256(readFileSync(join(root, "mcp.wasm"))), ...changes };
  writeFileSync(join(root, "wasm-extensions.toml"), `[mcp]
enabled = ${config.enabled}
listen = "127.0.0.1:${port}"
module = "mcp.wasm"
sha256 = "${config.sha256}"
id = "mctl.luna-mcp"
permissions = ${config.permissions}
clients = [{ name = "check", token_file = "mcp.token", permissions = ${config.clientPermissions} }]
`, { mode: 0o600 });
}

async function setState(state) {
  if (!isLuna) return writeFileSync(join(root, "station.json"), JSON.stringify(state));
  // The real path of Luna: its own API changes the profile that the module reads.
  const reply = await fetch(`${running.api}/device`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: state.model, architecture: state.architecture, features: state.features, source: "check" }),
  });
  assert.equal(reply.status, 200);
}

async function launch({ program = binary, expect = "listening", lunaPort } = {}) {
  if (isLuna) lunaPort ??= await freePort();
  const args = isLuna ? ["--listen", `127.0.0.1:${lunaPort}`, "--data-dir", root, "--model", "yandexmidi"] : [root];
  const begin = performance.now();
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: root, NO_COLOR: "1" } });
  const started = running = { child, log: "", lunaPort, api: `http://127.0.0.1:${lunaPort}/api` };
  let exited = false;
  child.once("exit", () => { exited = true; });
  // Unlike "exit", "close" comes after the last output has been read.
  started.closed = new Promise((done) => child.once("close", done));
  started.exited = new Promise((done) => child.once("exit", done));
  // Without a listener a program that cannot start ends this process at once,
  // and the token stays on the disk.
  child.once("error", (error) => { exited = true; started.log += `cannot start ${program}: ${error.message}`; });
  for (const stream of [child.stdout, child.stderr]) {
    const buffer = { text: "" };
    allLogs.push(buffer);
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { started.log += chunk; buffer.text += chunk; });
  }
  const plain = () => started.log.replace(/\x1b\[[0-9;]*m/g, "");
  const ready = {
    listening: () => /MCP extension listening/.test(plain()),
    disabled: () => /not enabled/.test(plain()),
    refused: () => /MCP extension is not started/.test(plain()),
    luna: () => /web UI: http/.test(plain()),
  };
  const conditions = [ready[expect]];
  if (isLuna) conditions.push(ready.luna);
  while (!conditions.every((check) => check())) {
    assert.ok(!exited, `host exited early:\n${plain()}`);
    assert.ok(performance.now() - begin < 20_000, `host is not ready (${expect}):\n${plain()}`);
    await sleep(5);
  }
  started.startMs = performance.now() - begin;
  return started;
}

async function within(ms, promise) {
  let timer;
  const late = new Promise((done) => { timer = setTimeout(() => done(false), ms); });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function stop() {
  if (!running) return;
  // `running` stays set until the end, so that a signal can still kill the host.
  const { child, exited, closed } = running;
  let clean = true;
  if (child.pid !== undefined) {
    child.kill("SIGTERM"); // does nothing when the host has already gone
    if (!await within(5000, exited)) {
      child.kill("SIGKILL");
      await exited;
    }
    clean = await within(2000, closed);
    child.stdout.destroy();
    child.stderr.destroy();
  }
  running = undefined;
  assert.ok(clean, "the host left a process behind that holds its output");
}

// Every TCP address the host process listens on, as "address:port".
function listeners() {
  const { pid } = running.child;
  if (process.platform !== "linux") {
    // No -d: a range of descriptors would hide a listener above it.
    const { error, status, stdout: out, stderr } = spawnSync("lsof", ["-nP", "-p", String(pid), "-FftPTn"], { encoding: "utf8" });
    // An incomplete list must not pass. lsof reports what it could not read as a
    // warning, or as a record named "... info error: ..." while it still exits with 0.
    // The working directory always exists, so a list without it is not complete.
    // A mounted volume that cannot be read has nothing to do with the host's ports.
    const warnings = stderr?.replace(/^lsof: WARNING: can't stat\(\) .*\n +Output information may be incomplete\.\n +assuming "dev=.*" from mount table\n/gm, "");
    assert.deepEqual([error, status, warnings], [undefined, 0, ""], "lsof cannot inspect the host");
    assert.match(out, /^fcwd$/m, "lsof cannot inspect the host");
    assert.doesNotMatch(out, /^n.* info error: /m, "lsof cannot inspect the host");
    // One record per descriptor; `n` holds the address and TST the state.
    return out.split(/^f/m).filter((record) => /^TST=LISTEN$/m.test(record)).map((record) => record.match(/^n(.*)$/m)[1]).sort();
  }
  const sockets = new Set(readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
    try {
      return [readlinkSync(`/proc/${pid}/fd/${fd}`)];
    } catch (error) {
      if (error.code === "ENOENT") return []; // closed meanwhile
      throw error; // a socket that cannot be seen must not pass unnoticed
    }
  }));
  return ["tcp", "tcp6"].flatMap((table) => readFileSync(`/proc/net/${table}`, "utf8").trim().split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[3] === "0A" && sockets.has(`socket:[${fields[9]}]`))
    .map((fields) => {
      const [address, port] = fields[1].split(":");
      const ip = table === "tcp" ? address.match(/../g).reverse().map((byte) => parseInt(byte, 16)).join(".") : `[${address}]`;
      return `${ip}:${parseInt(port, 16)}`;
    })).sort();
}

function listensOnlyOn(...ports) {
  if (isLuna) ports.push(running.lunaPort);
  assert.deepEqual(listeners(), ports.map((port) => `127.0.0.1:${port}`).sort());
}

const url = (port) => new URL(`http://127.0.0.1:${port}/extensions/mcp`);

async function connect(port) {
  const client = new Client({ name: "luna-mcp-check", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url(port), { fetch: ask, requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

const CALL = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "station_status", arguments: {} } };

// Every answer of the extension goes through this. A module chooses neither the status
// nor any header, so none of its data may be there.
const ONLY_WITH = { 401: { "www-authenticate": "Bearer" }, 405: { allow: "POST" }, 503: { "retry-after": "1" } };
const received = new Map(); // for every connection, the size of its answers so far
async function checked(message) {
  const { httpVersion, socket, statusCode: status, statusMessage: statusText, rawHeaders } = message;
  const headers = new Headers(); // message.headers would drop a repeated one
  for (let i = 0; i < rawHeaders.length; i += 2) headers.append(rawHeaders[i], rawHeaders[i + 1]);
  const { date, "content-length": length, ...rest } = Object.fromEntries(headers);
  assert.deepEqual([httpVersion, statusText], ["1.1", STATUS_CODES[status]]);
  assert.equal(date, new Date(date).toUTCString());
  assert.ok(Math.abs(Date.now() - Date.parse(date)) < 60_000, `the answer is dated ${date}`);
  const json = { "content-type": "application/json", "cache-control": "no-store", ...ONLY_WITH[status] };
  assert.deepEqual(rest, status === 202 ? {} : json);
  assert.ok(Number(length) <= 1 << 20, `the answer has ${length} bytes`);
  const bytes = Buffer.concat(await message.toArray());
  assert.equal(length, String(bytes.length));
  // The parsed answer shows neither a byte order mark nor a repeated key.
  let plain = "";
  if (status !== 202) {
    // The parser's own message would quote the body.
    try { plain = JSON.stringify(JSON.parse(bytes.toString())); } catch { assert.fail("the body is not JSON"); }
  }
  assert.ok(bytes.equals(Buffer.from(plain)), "the body is not plain JSON");
  // node:http says nothing about bytes that follow an answer, so count them.
  const lines = [`HTTP/${httpVersion} ${status} ${statusText}`];
  for (let i = 0; i < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  const end = (received.get(socket) ?? 0) + Buffer.byteLength(lines.join("\r\n") + "\r\n\r\n", "latin1") + bytes.length;
  assert.equal(socket.bytesRead, end, "more came than the answers");
  received.set(socket, end);
  return new Response(bytes, { status, statusText, headers });
}

// Stands in for fetch(), which hides a part of what a host sends: it follows
// redirects and drops 1xx answers. The client asks through this as well. It ignores
// what happens to its GET, so step() looks at `faults`, and leave() waits for `open`.
const agent = new Agent({ keepAlive: true });
const faults = [], open = new Set();
function ask(target, { method = "GET", headers, body } = {}) {
  const reply = new Promise((done, fail) => {
    const sent = request(target, { agent, method, headers: Object.fromEntries(new Headers(headers)), signal: AbortSignal.timeout(10_000) });
    const early = ({ statusCode }) => { fail(new Error(`${statusCode} came before the answer`)); sent.destroy(); };
    sent.on("error", fail).on("information", early).on("upgrade", (message, socket) => { early(message); socket.destroy(); });
    sent.on("response", (message) => checked(message).then(done, (error) => { fail(error); sent.destroy(); }));
    sent.end(body);
  }).then(async (answer) => {
    // Nothing but POST is served, whoever asks.
    if (method !== "POST") await refuses(answer.clone(), 405, "only POST is supported");
    return answer;
  });
  open.add(reply);
  reply.catch((error) => { if (error.code !== "ECONNREFUSED") faults.push(error); }).finally(() => open.delete(reply));
  return reply;
}

async function leave(client) {
  await Promise.allSettled(open);
  await client.close();
}

function post(port, body = CALL, headers = {}, send = ask) {
  const all = {
    authorization: `Bearer ${token}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...headers,
  };
  for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
  return send(url(port), { method: "POST", headers: all, body: typeof body === "string" ? body : JSON.stringify(body) });
}

// The extension starts in the background, after Luna is ready, and a host that
// has nothing to start does not say so. So watch the port far longer than a
// start takes (A2 measures that: tens of milliseconds).
async function staysClosed(port) {
  for (const end = performance.now() + 1000; performance.now() < end; await sleep(50)) {
    await assert.rejects(post(port), (error) => error.code === "ECONNREFUSED");
  }
  // A host that has exited refuses connections as well.
  assert.deepEqual([running.child.exitCode, running.child.signalCode], [null, null], "the host has exited");
  // Nor may it listen on a port that nobody asked about.
  listensOnlyOn();
}

// The client sees this module version, and its tool works.
async function reports(port, version) {
  const client = await connect(port);
  assert.equal(client.getServerVersion().version, version);
  assert.equal((await client.callTool({ name: "station_status", arguments: {} })).isError, false);
  await leave(client);
}

// A correct answer with the station's data: 200 alone could be a tool error.
async function serves(reply) {
  assert.equal(reply.status, 200);
  const { result } = await reply.json();
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.architecture, "aarch64");
}

// A refusal is compared as a whole, so that no data can hide in it.
const REFUSED = -32000, INTERNAL_ERROR = -32603;
async function refuses(reply, status, message, { code = REFUSED, id } = {}) {
  const body = { jsonrpc: "2.0", error: { code, message }, ...(id === undefined ? {} : { id }) };
  assert.deepEqual([reply.status, await reply.json()], [status, body]);
}
const UNAVAILABLE = [503, "the extension module is not available"];

// The host logs before it answers, but the pipe may deliver the line later.
async function logged(pattern, name) {
  for (const end = performance.now() + 2000; !pattern.test(running.log); await sleep(10)) {
    assert.ok(performance.now() < end, `${name}: the log has no ${pattern}`);
  }
}

async function lunaStillWorks() {
  if (!isLuna) return;
  for (const path of ["/device", "/plugins", "/settings"]) {
    assert.equal((await fetch(running.api + path)).status, 200, path);
  }
  // The main listener, which may face the LAN, never gets the new route. This is
  // the same complete request that the extension's own listener answers.
  assert.equal((await post(running.lunaPort, CALL, {}, fetch)).status, 404);
}

function rssKb() {
  if (process.platform !== "linux") return null;
  const status = readFileSync(`/proc/${running.child.pid}/status`, "utf8");
  return Object.fromEntries(["VmRSS", "VmHWM"].map((key) => [key, Number(status.match(new RegExp(`${key}:\\s+(\\d+)`))[1])]));
}

async function step(id, title, run) {
  try {
    await run();
    await stop();
    if (faults.length) throw faults[0];
    // More may have come after the last answer. The host has gone, so every
    // connection ends, and then its count is final.
    for (const [socket, end] of received) {
      for (const limit = performance.now() + 2000; !socket.destroyed && performance.now() < limit; await sleep(5));
      assert.equal(socket.bytesRead, end, "more came than the answers");
    }
    results[id] = "PASS";
  } catch (error) {
    results[id] = "FAIL";
    console.error(redact(error?.stack ?? error));
    // fetch() says only "fetch failed" and keeps the reason here.
    if (error?.cause) console.error(redact(`cause: ${error.cause.stack ?? error.cause}`));
    await stop().catch((problem) => console.error(redact(problem.message)));
  }
  faults.length = 0;
  received.clear();
  console.log(`${id} ${results[id]} ${title}`);
}

function requireStatus(result, state) {
  assert.equal(result.isError, false);
  const { uptime_s, ...rest } = result.structuredContent;
  const { uptime_s: expected, ...profile } = state;
  assert.deepEqual(rest, profile);
  // null and "7" would pass the comparisons alone.
  assert.ok(Number.isInteger(uptime_s), "the uptime is not an integer");
  if (isLuna) assert.ok(uptime_s >= 0 && uptime_s < 120);
  else assert.equal(uptime_s, expected);
  assert.match(result.content[0].text, new RegExp(`^${state.model}, ${state.architecture}\\. Luna работает ${uptime_s} секунд[уы]?\\.$`));
}

try {
  chmodSync(root, 0o700);
  writeFileSync(join(root, "mcp.token"), token + "\n", { mode: 0o600 });
  // Keep the check quiet: no beacons on the LAN and no update requests.
  writeFileSync(join(root, "mesh.toml"), "enabled = false\n");
  writeFileSync(join(root, "settings.toml"), "[updates]\nenabled = false\n");
  writeFileSync(join(root, "station.json"), JSON.stringify(STATES[0]));
  const port = await freePort();
  measured.hostSha256 = sha256(readFileSync(binary));
  measured.hostBytes = readFileSync(binary).length;
  for (const name of ["mcp.wasm", "mcp-test-version.wasm"]) {
    const module = readFileSync(join(dist, name));
    measured[name] = { bytes: module.length, sha256: sha256(module) };
  }

  await step("A1", "no endpoint without the build feature or without the setting", async () => {
    install("mcp.wasm");
    rmSync(join(root, "wasm-extensions.toml"), { force: true });
    for (const enabled of [undefined, false]) {
      if (enabled === false) configure(port, { enabled });
      await launch({ expect: isLuna ? "luna" : "disabled" });
      await staysClosed(port);
      await lunaStillWorks();
      measured.rssDisabledKb ??= rssKb();
      measured.startDisabledMs ??= Math.round(running.startMs);
      await stop();
    }
    if (!options.off) measured.featureCheck = "NOT RUN: the stand has no build without the feature";
    else {
      configure(port);
      await launch({ program: resolve(options.off), expect: "luna" });
      await staysClosed(port);
      await lunaStillWorks();
      measured.rssWithoutFeatureKb = rssKb();
      measured.startWithoutFeatureMs = Math.round(running.startMs);
    }
  });

  await step("A2", "full exchange of the official client with the real module", async () => {
    configure(port);
    await launch();
    measured.startMs = Math.round(running.startMs);
    listensOnlyOn(port);
    const client = await connect(port);
    assert.deepEqual(client.getServerVersion(), { name: "luna-mcp", title: "Luna", version: "0.1.0" });
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
    await client.ping();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["station_status"]);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    for (const state of [...STATES, STATES[0]]) {
      await setState(state);
      requireStatus(await client.callTool({ name: "station_status", arguments: {} }), state);
    }
    const code = (expected) => (error) => error.code === expected;
    await assert.rejects(client.callTool({ name: "reboot" }), code(-32602));
    await assert.rejects(client.callTool({ name: "station_status", arguments: { room: "x" } }), code(-32602));
    const unknown = await (await post(port, { jsonrpc: "2.0", id: "u", method: "resources/list" })).json();
    assert.deepEqual([unknown.id, unknown.error.code], ["u", -32601]);
    const broken = await post(port, "{");
    await refuses(broken, 400, "the body is not valid JSON", { code: -32700 });
    const typeless = await post(port, { jsonrpc: "2.0", id: 1, method: 5 });
    await refuses(typeless, 400, "not a valid JSON-RPC message", { code: -32600 });
    const repeated = await post(port, '{"jsonrpc":"2.0","id":1,"method":"nope","method":"ping"}');
    assert.deepEqual([repeated.status, await repeated.json()], [200, { jsonrpc: "2.0", id: 1, result: {} }]);
    const note = await post(port, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.deepEqual([note.status, await note.text()], [202, ""]);
    await ask(url(port), { headers: { authorization: `Bearer ${token}` } }); // refused with 405, see ask()
    // Valid messages close to the size and depth limits are served, too.
    const many = (unit) => Array.from({ length: Math.floor(64_000 / (JSON.stringify(unit).length + 1)) }, () => unit);
    const nested = (depth) => JSON.parse("[".repeat(depth) + "]".repeat(depth));
    const keys = Object.fromEntries(Array.from({ length: 5800 }, (_, i) => [`k${i}`, 1]));
    for (const [name, x] of Object.entries({
      zeros: many(0), strings: many(""), objects: many({ a: {} }), keys, text: "x".repeat(64_000), newlines: "\n".repeat(32_000), deep: nested(123), deeper: nested(124),
    })) {
      const reply = await post(port, { ...CALL, params: { ...CALL.params, _meta: { x } } });
      assert.equal(reply.status, 200, name);
      assert.equal((await reply.json()).result.isError, false, name);
    }
    const manyKeys = (entry) => Object.fromEntries(Array.from({ length: 5200 }, (_, i) => [`k${i}`, entry]));
    for (const [name, params] of Object.entries({
      capabilities: { capabilities: manyKeys("x") }, clientInfo: { clientInfo: { name: "t", version: "1", ...manyKeys("x") } },
    })) {
      const body = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" }, ...params } };
      assert.ok(JSON.stringify(body).length > 60_000);
      const reply = await post(port, body, { "mcp-protocol-version": undefined });
      assert.equal(reply.status, 200, `dense ${name}`);
      assert.equal((await reply.json()).result.protocolVersion, "2025-11-25");
    }
    // The position of memory growth inside a fuel slice must not matter.
    for (let length = 1; length < 60_000; length += 211) {
      const reply = await post(port, { ...CALL, params: { ...CALL.params, _meta: { x: "x".repeat(length) } } });
      assert.equal(reply.status, 200, `text of ${length} characters`);
      assert.equal((await reply.json()).result.isError, false);
    }
    // The longest answer with the longest id fits; a longer id is refused.
    for (const [length, status] of [[1024, 200], [1025, 400], [65_400, 400]]) {
      const reply = await post(port, { jsonrpc: "2.0", id: "x".repeat(length), method: "tools/list" });
      if (status !== 200) await refuses(reply, status, "id is longer than 1024 bytes", { code: -32600 });
      else {
        assert.equal(reply.status, status, `id of ${length} characters`);
        assert.equal((await reply.json()).id.length, length);
      }
    }
    if (!isLuna) {
      rmSync(join(root, "station.json"));
      const failed = await client.callTool({ name: "station_status", arguments: {} });
      assert.equal(failed.isError, true);
      assert.equal(failed.structuredContent, undefined);
      await setState(STATES[0]);
    }
    const last = await client.callTool({ name: "station_status", arguments: {} });
    requireStatus(last, STATES[0]);
    if (isLuna) {
      await sleep(1100);
      const later = await client.callTool({ name: "station_status", arguments: {} });
      requireStatus(later, STATES[0]);
      assert.ok(later.structuredContent.uptime_s > last.structuredContent.uptime_s, "the uptime stands still");
    }
    await leave(client);
    listensOnlyOn(port); // nor does it open a port later
    await lunaStillWorks();
  });

  await step("A3", "an incompatible or missing module is an error, Luna goes on", async () => {
    const bytes = readFileSync(join(dist, "mcp.wasm"));
    for (const [module, changes, reason] of [
      [hostile("abi9"), {}, /module ABI 9 is not supported/],
      [bytes, { sha256: "0".repeat(64) }, /checksum does not match/],
      [null, {}, /open mcp\.module/],
    ]) {
      if (module) { install(module); configure(port, changes); } else rmSync(join(root, "mcp.wasm"));
      await launch();
      await logged(/WASM extension is unavailable/, "A3");
      await logged(reason, "A3");
      await refuses(await post(port), ...UNAVAILABLE);
      await assert.rejects(connect(port), (error) => error.code === 503);
      await lunaStillWorks();
      await stop();
    }
  });

  await step("A4", "a second module replaces the first after a restart, same host binary", async () => {
    for (const [module, version] of [["mcp-test-version.wasm", "0.1.1-test"], ["mcp.wasm", "0.1.0"]]) {
      install(module);
      configure(port);
      await launch();
      await reports(port, version);
      await stop();
      assert.equal(sha256(readFileSync(binary)), measured.hostSha256);
    }
  });

  await step("A5", "strangers and forbidden access are refused", async () => {
    await launch();
    const bearer = (value) => ({ authorization: `Bearer ${value}` });
    const stranger = [401, "a valid bearer token is required"];
    for (const [headers, ...refusal] of [
      [{ authorization: undefined }, ...stranger], [bearer(wrongToken), ...stranger],
      [bearer(token[0]), ...stranger], [bearer(token.slice(0, -1)), ...stranger], [bearer(`${token}x`), ...stranger],
      [{ origin: "https://evil.example" }, 403, "Origin is not allowed"], [{ origin: "null" }, 403, "Origin is not allowed"],
      [{ "mcp-protocol-version": "2024-11-05" }, 400, "unsupported MCP-Protocol-Version"],
      [{ accept: "application/json" }, 406, "Accept must list application/json and text/event-stream"],
      [{ "content-type": "text/plain" }, 415, "Content-Type must be application/json"],
    ]) await refuses(await post(port, CALL, headers), ...refusal);
    // DNS rebinding.
    for (const host of [`127.0.0.1:${port}`, `evil.example:${port}`]) {
      const reply = await post(port, CALL, { host });
      if (host.startsWith("evil")) await refuses(reply, 403, "Host is not allowed");
      else await serves(reply);
    }
    await stop();
    // Either missing permission is enough to refuse.
    for (const changes of [{ permissions: "[]" }, { clientPermissions: "[]" }]) {
      configure(port, changes);
      await launch();
      const client = await connect(port);
      const denied = await client.callTool({ name: "station_status", arguments: {} });
      // The whole answer, so that no data can hide in another field.
      assert.deepEqual(denied, { content: [{ type: "text", text: "Нет разрешения device.read на чтение состояния Станции." }], isError: true });
      await leave(client);
      await stop();
    }
    install(hostile("escape"));
    configure(port);
    await launch();
    await logged(/import that ABI v1 does not define/, "A5");
    await refuses(await post(port), ...UNAVAILABLE);
  });

  if (isLuna) await step("port", "a port that Luna itself uses costs only the extension", async () => {
    install("mcp.wasm");
    const lunaPort = await freePort();
    configure(lunaPort);
    await launch({ expect: "refused", lunaPort });
    await logged(new RegExp(`bind 127\\.0\\.0\\.1:${lunaPort}`), "port");
    await lunaStillWorks();
  });

  await step("A6", "broken and hostile modules are contained", async () => {
    for (const [name, module, status, reason] of [
      ["damaged file", readFileSync(join(dist, "mcp.wasm")).subarray(0, 5000), 503, /invalid module/],
      ["trap", hostile("trap"), 500, /guest trapped/],
      // A slow machine may meet the deadline before the instruction limit.
      ["loop", hostile("loop"), 500, /instruction limit reached|deadline reached/],
      ["memory growth", hostile("grow"), 500, /memory or table limit reached/],
      ["bad output pointer", hostile("pointer"), 500, /ABI violation: output is too large/],
    ]) {
      install(module);
      configure(port);
      await launch();
      for (let round = 0; round < 3; round++) {
        const begin = performance.now();
        const reply = await post(port);
        const took = performance.now() - begin;
        if (status === 503) await refuses(reply, ...UNAVAILABLE);
        else await refuses(reply, name === "loop" && reply.status === 504 ? 504 : status, "the extension module failed", { code: INTERNAL_ERROR, id: CALL.id });
        assert.ok(took < 3000, `${name} took ${took} ms`);
        if (name === "loop") measured.loopMs = Math.round(took);
      }
      await logged(reason, name);
      await lunaStillWorks();
      await stop();
    }
    install("mcp.wasm");
    configure(port);
    await launch();
    await serves(await post(port));
  });

  await step("A7", `overload and a series of ${options.requests} requests`, async () => {
    await launch();
    await setState(STATES[0]);
    for (let i = 0; i < 100; i++) assert.equal((await (await post(port)).json()).result.isError, false);
    const before = rssKb();
    const times = [];
    for (let i = 0; i < Number(options.requests); i++) {
      const begin = performance.now();
      const reply = await post(port, { ...CALL, id: i });
      const body = await reply.json();
      times.push(performance.now() - begin);
      assert.deepEqual([body.id, body.result.isError], [i, false]);
    }
    const after = rssKb();
    times.sort((a, b) => a - b);
    const at = (q) => Number(times[Math.floor(q * (times.length - 1))].toFixed(2));
    Object.assign(measured, { requests: times.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1), rssBeforeKb: before, rssAfterKb: after });
    if (before) assert.ok(after.VmRSS - before.VmRSS < 8192, `memory grew by ${after.VmRSS - before.VmRSS} KiB`);
    // Below 128: macOS queues no more new connections and resets the rest.
    const burst = await Promise.all(Array.from({ length: 100 }, async () => {
      const reply = await post(port);
      if (reply.status === 503) await refuses(reply, 503, "too many requests are waiting");
      else await serves(reply);
      return reply.status;
    }));
    const served = burst.filter((status) => status === 200).length;
    assert.ok(burst.every((status) => status === 200 || status === 503) && served > 0 && served < burst.length, `${served} served`);
    measured.burst = { sent: burst.length, served, refused: burst.length - served };
    measured.rssAfterBurstKb = rssKb();
    if (before) assert.ok(measured.rssAfterBurstKb.VmRSS - before.VmRSS < 16384);
    else measured.memoryCheck = "NOT RUN: resident memory is read from /proc";
    await serves(await post(port));
    listensOnlyOn(port);
    await lunaStillWorks();
  });

  await step("A9", "switching off and going back to the previous module", async () => {
    copyFileSync(join(root, "mcp.wasm"), join(root, "mcp.wasm.previous"));
    for (let round = 0; round < 2; round++) {
      install("mcp-test-version.wasm");
      configure(port);
      await launch();
      await reports(port, "0.1.1-test");
      await stop();
      configure(port, { enabled: false });
      await launch({ expect: isLuna ? "luna" : "disabled" });
      await staysClosed(port);
      await lunaStillWorks();
      await stop();
      copyFileSync(join(root, "mcp.wasm.previous"), join(root, "mcp.wasm"));
      configure(port);
      await launch();
      await reports(port, "0.1.0");
      await stop();
    }
  });

  await step("A5-log", "no token in any log line of any host started above", async () => {
    const size = allLogs.reduce((sum, { text }) => sum + text.length, 0);
    assert.ok(size > 1000, `only ${size} characters were logged, too few to judge`);
    // A plain boolean: a failure must not print the log.
    assert.equal(allLogs.some(({ text }) => text.includes(token) || text.includes(wrongToken)), false, "a token is in the log");
  });
} finally {
  await stop();
}
const report = { results, measured };
if (options.report) writeFileSync(options.report, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(measured, null, 2));
process.exitCode = Object.values(results).every((r) => r === "PASS") && Object.keys(results).length === (isLuna ? 10 : 9) ? 0 : 1;
