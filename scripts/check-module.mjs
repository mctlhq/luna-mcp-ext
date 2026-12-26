// Fails when a guest module needs anything that ABI v1 does not define.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const [path] = process.argv.slice(2);
const bytes = readFileSync(path);
const module = new WebAssembly.Module(bytes);
assert.deepEqual(WebAssembly.Module.imports(module), [
  { module: "luna_v1", name: "device_info", kind: "function" },
]);
const exports = Object.fromEntries(
  WebAssembly.Module.exports(module).map((e) => [e.name, e.kind]),
);
for (const [name, kind] of Object.entries({
  memory: "memory", alloc: "function", manifest: "function", handle: "function",
})) assert.equal(exports[name], kind, `export ${name}`);
assert.ok(!/\/Users\/|\/home\//.test(bytes.toString("latin1")), "module contains a home directory path");
console.log(`${path}: ${bytes.length} bytes, imports luna_v1.device_info only`);
