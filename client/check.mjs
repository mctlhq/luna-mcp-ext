#!/usr/bin/env node
// Acceptance check of the MCP extension with the official MCP client.
//
//   node client/check.mjs --host stand|luna --binary <path> [--off <path>] [--requests 1000] [--report out.json]
//
// Starts the host on free loopback ports with a temporary data directory and a
// token made for this run, checks A1-A7 and A9, stops everything it started.
// With `--host luna` run it where no other Luna is running: Luna replaces an
// older instance of itself on the same machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const binary = resolve(options.binary);
const isLuna = options.host === "luna";
const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const root = mkdtempSync(join(tmpdir(), "luna-mcp-check-"));
const token = randomBytes(32).toString("base64url");
const hostile = (name) => readFileSync(join(dist, "hostile", `${name}.wasm`));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const results = {};
const measured = { host: options.host, platform: `${process.platform}-${process.arch}` };
let running;
let allLogs = "";

// Leave neither the host nor the token behind when the check is interrupted.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => {
  running?.child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
  process.exit(130);
});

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
  const config = { enabled: true, permissions: '["device.read"]', sha256: sha256(readFileSync(join(root, "mcp.wasm"))), ...changes };
  writeFileSync(join(root, "wasm-extensions.toml"), `[mcp]
enabled = ${config.enabled}
listen = "127.0.0.1:${port}"
module = "mcp.wasm"
sha256 = "${config.sha256}"
id = "mctl.luna-mcp"
permissions = ${config.permissions}
clients = [{ name = "check", token_file = "mcp.token", permissions = ["device.read"] }]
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
  const started = running = { child, log: "", api: `http://127.0.0.1:${lunaPort}/api` };
  let exited = false;
  child.once("exit", () => { exited = true; });
  // Unlike "exit", "close" comes after the last output has been read.
  started.closed = new Promise((done) => child.once("close", done));
  // Without a listener a program that cannot start ends this process at once,
  // and the token stays on the disk.
  child.once("error", (error) => { exited = true; started.log += `cannot start ${program}: ${error.message}`; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { started.log += chunk; allLogs += chunk; });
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

async function stop() {
  if (!running) return;
  const { child, closed } = running;
  running = undefined;
  if (child.pid === undefined) return;
  child.kill("SIGTERM"); // does nothing when the host has already gone
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await closed;
  clearTimeout(timer);
}

const url = (port) => new URL(`http://127.0.0.1:${port}/extensions/mcp`);

async function connect(port) {
  const client = new Client({ name: "luna-mcp-check", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url(port), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

const CALL = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "station_status", arguments: {} } };

function post(port, body = CALL, headers = {}) {
  const all = {
    authorization: `Bearer ${token}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...headers,
  };
  for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
  return fetch(url(port), { method: "POST", headers: all, body: typeof body === "string" ? body : JSON.stringify(body) });
}

// The extension starts in the background, after Luna is ready, and a host that
// has nothing to start does not say so. So watch the port far longer than a
// start takes (A2 measures that: tens of milliseconds).
async function staysClosed(port) {
  for (const end = performance.now() + 1000; performance.now() < end; await sleep(50)) {
    await assert.rejects(post(port), (error) => error.cause?.code === "ECONNREFUSED");
  }
}

// A correct answer with the station's data: 200 alone could be a tool error.
async function serves(reply) {
  assert.equal(reply.status, 200);
  const { result } = await reply.json();
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.architecture, "aarch64");
}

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
  // The main listener, which may face the LAN, never gets the new route.
  const probe = await fetch(running.api.replace("/api", "/extensions/mcp"), { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal(probe.status, 404);
}

function rssKb() {
  if (process.platform !== "linux") return null;
  const status = readFileSync(`/proc/${running.child.pid}/status`, "utf8");
  return Object.fromEntries(["VmRSS", "VmHWM"].map((key) => [key, Number(status.match(new RegExp(`${key}:\\s+(\\d+)`))[1])]));
}

async function step(id, title, run) {
  try {
    await run();
    results[id] = "PASS";
  } catch (error) {
    results[id] = "FAIL";
    console.error(error);
  } finally {
    await stop();
  }
  console.log(`${id} ${results[id]} ${title}`);
}

function requireStatus(result, state) {
  assert.equal(result.isError, false);
  const { uptime_s, ...rest } = result.structuredContent;
  const { uptime_s: expected, ...profile } = state;
  assert.deepEqual(rest, profile);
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
    if (options.off) {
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
    assert.deepEqual([broken.status, (await broken.json()).error.code], [400, -32700]);
    const typeless = await post(port, { jsonrpc: "2.0", id: 1, method: 5 });
    assert.deepEqual([typeless.status, (await typeless.json()).error.code], [400, -32600]);
    const repeated = await post(port, '{"jsonrpc":"2.0","id":1,"method":"nope","method":"ping"}');
    assert.deepEqual([repeated.status, await repeated.json()], [200, { jsonrpc: "2.0", id: 1, result: {} }]);
    const note = await post(port, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.deepEqual([note.status, await note.text()], [202, ""]);
    assert.equal((await fetch(url(port), { headers: { authorization: `Bearer ${token}` } })).status, 405);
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
    // The position of memory growth inside a fuel slice must not matter.
    for (let length = 1; length < 60_000; length += 211) {
      const reply = await post(port, { ...CALL, params: { ...CALL.params, _meta: { x: "x".repeat(length) } } });
      assert.equal(reply.status, 200, `text of ${length} characters`);
      assert.equal((await reply.json()).result.isError, false);
    }
    // The longest answer with the longest id fits; a longer id is refused.
    for (const [length, status] of [[1024, 200], [1025, 400], [65_400, 400]]) {
      const reply = await post(port, { jsonrpc: "2.0", id: "x".repeat(length), method: "tools/list" });
      assert.equal(reply.status, status, `id of ${length} characters`);
      if (status === 200) assert.equal((await reply.json()).id.length, length);
      else assert.equal((await reply.json()).error.code, -32600);
    }
    if (!isLuna) {
      rmSync(join(root, "station.json"));
      const failed = await client.callTool({ name: "station_status", arguments: {} });
      assert.equal(failed.isError, true);
      assert.equal(failed.structuredContent, undefined);
      await setState(STATES[0]);
    }
    requireStatus(await client.callTool({ name: "station_status", arguments: {} }), STATES[0]);
    await client.close();
    await lunaStillWorks();
  });

  await step("A3", "an incompatible or missing module is an error, Luna goes on", async () => {
    const bytes = readFileSync(join(dist, "mcp.wasm"));
    for (const [module, changes] of [[hostile("abi9"), {}], [bytes, { sha256: "0".repeat(64) }], [null, {}]]) {
      if (module) { install(module); configure(port, changes); } else rmSync(join(root, "mcp.wasm"));
      const { log } = await launch();
      assert.match(log, /WASM extension is unavailable/);
      const reply = await post(port);
      assert.equal(reply.status, 503);
      assert.ok(!("result" in await reply.json()));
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
      const client = await connect(port);
      assert.equal(client.getServerVersion().version, version);
      assert.equal((await client.callTool({ name: "station_status", arguments: {} })).isError, false);
      await client.close();
      await stop();
      assert.equal(sha256(readFileSync(binary)), measured.hostSha256);
    }
  });

  await step("A5", "strangers and forbidden access are refused", async () => {
    await launch();
    for (const [headers, status] of [
      [{ authorization: undefined }, 401], [{ authorization: "Bearer " + "x".repeat(43) }, 401],
      [{ origin: "https://evil.example" }, 403], [{ origin: "null" }, 403],
    ]) assert.equal((await post(port, CALL, headers)).status, status);
    await stop();
    configure(port, { permissions: "[]" });
    await launch();
    const client = await connect(port);
    const denied = await client.callTool({ name: "station_status", arguments: {} });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /device\.read/);
    assert.ok(!JSON.stringify(denied).includes("yandexmidi"));
    await client.close();
    await stop();
    install(hostile("escape"));
    configure(port);
    const { log } = await launch();
    assert.match(log, /import that ABI v1 does not define/);
    assert.equal((await post(port)).status, 503);
  });

  if (isLuna) await step("port", "a port that Luna itself uses costs only the extension", async () => {
    install("mcp.wasm");
    const lunaPort = await freePort();
    configure(lunaPort);
    await launch({ expect: "refused", lunaPort });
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
        assert.ok(reply.status === status || (name === "loop" && reply.status === 504), `${name}: ${reply.status}`);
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
    const burst = await Promise.all(Array.from({ length: 200 }, async () => {
      const reply = await post(port);
      assert.equal(reply.headers.get("retry-after"), reply.status === 503 ? "1" : null);
      if (reply.status === 503) await reply.arrayBuffer();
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
    await lunaStillWorks();
  });

  await step("A9", "switching off and going back to the previous module", async () => {
    copyFileSync(join(root, "mcp.wasm"), join(root, "mcp.wasm.previous"));
    for (let round = 0; round < 2; round++) {
      install("mcp-test-version.wasm");
      configure(port);
      await launch();
      await stop();
      configure(port, { enabled: false });
      await launch({ expect: isLuna ? "luna" : "disabled" });
      await staysClosed(port);
      await lunaStillWorks();
      await stop();
      copyFileSync(join(root, "mcp.wasm.previous"), join(root, "mcp.wasm"));
      configure(port);
      await launch();
      const client = await connect(port);
      assert.equal(client.getServerVersion().version, "0.1.0");
      await client.close();
      await stop();
    }
  });

  await step("A5-log", "no token in any log line of any host started above", async () => {
    assert.ok(allLogs.length > 1000, `only ${allLogs.length} characters were logged, too few to judge`);
    // A plain boolean: a failure must not print the log.
    assert.equal(allLogs.includes(token), false, "the token is in the log");
  });
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}
const report = { results, measured };
if (options.report) writeFileSync(options.report, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(measured, null, 2));
process.exitCode = Object.values(results).every((r) => r === "PASS") && Object.keys(results).length === (isLuna ? 10 : 9) ? 0 : 1;
