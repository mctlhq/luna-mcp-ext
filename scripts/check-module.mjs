// Fails when a guest module does not fit ABI v1: size, imports, exports with their
// signatures, start function, memory and manifest. The host checks more, such as
// the WebAssembly features in use; scripts/check.sh runs the module in it.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const [path] = process.argv.slice(2);
const bytes = readFileSync(path);
assert.ok(bytes.length <= 1024 * 1024, "the file is larger than 1 MiB");
const module = new WebAssembly.Module(bytes);

// A start function would run before any request. JavaScript does not show it, so
// walk over the sections: id, length in LEB128, content.
for (let at = 8; at < bytes.length;) {
  assert.notEqual(bytes[at], 8, "the module has a start function");
  let length = 0, shift = 0, byte;
  do { byte = bytes[++at]; length += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80);
  at += 1 + length;
}
assert.deepEqual(WebAssembly.Module.imports(module), [
  { module: "luna_v1", name: "device_info", kind: "function" },
]);

// JavaScript cannot read signatures, but linking compares them. So the types
// are written into two tiny modules, one on each side of the guest.
const I32 = 0x7f, I64 = 0x7e;
const text = (value) => [value.length, ...Buffer.from(value)];
const section = (id, items) => {
  const body = [items.length, ...items.flat()];
  assert.ok(body.length < 128); // one-byte lengths are enough here
  return [id, body.length, ...body];
};
const link = (sections, imports) => new WebAssembly.Instance(
  new WebAssembly.Module(Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()])), imports,
);
const type = (params, results) => [0x60, params.length, ...params, results.length, ...results];

const host = link([
  section(1, [type([I32, I32], [I32])]),
  section(3, [[0]]),
  section(7, [[...text("device_info"), 0, 0]]),
  // `unreachable`: ABI v1 forbids device access while a module is loading, so a
  // manifest() that calls it must fail here, as it does in the host.
  section(10, [[3, 0, 0x00, 0x0b]]),
]);
const guest = new WebAssembly.Instance(module, { luna_v1: host.exports });
assert.ok(guest.exports.memory instanceof WebAssembly.Memory, "export memory");
const fits = () => assert.ok(guest.exports.memory.buffer.byteLength <= 8 * 1024 * 1024, "the module needs more than 8 MiB of memory");
fits();
for (const [name, params, results] of [
  ["alloc", [I32], [I32]], ["manifest", [], [I64]], ["handle", [I32, I32], [I64]],
]) {
  assert.equal(typeof guest.exports[name], "function", `export ${name}`);
  link([section(1, [type(params, results)]), section(2, [[...text("guest"), ...text(name), 0, 0]])], { guest: guest.exports });
}

const packed = BigInt.asUintN(64, guest.exports.manifest());
fits(); // the host counts the growth as well
const length = Number(packed & 0xffffffffn);
assert.ok(length > 0 && length <= 8 * 1024, "the manifest is empty or larger than 8 KiB");
const start = Number(packed >> 32n), memory = guest.exports.memory.buffer;
// The host refuses both a range outside memory and text that is not UTF-8.
assert.ok(start + length <= memory.byteLength, "the manifest reaches past the end of memory");
const manifestText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(memory, start, length));
const parsed = JSON.parse(manifestText);
const { version, ...manifest } = parsed;
// The host refuses a repeated key and 1.0 for 1; JSON.parse accepts both. The
// guest writes compact JSON, so writing it again must give the same text.
assert.equal(JSON.stringify(parsed), manifestText, "the manifest repeats a key or is not compact JSON");
assert.equal(typeof version, "string", "the version is not a string");
assert.match(version, /^[A-Za-z0-9._-]{1,32}$/);
assert.deepEqual(manifest, { id: "mctl.luna-mcp", abi: 1, permissions: ["device.read"] });
assert.ok(!/\/Users\/|\/home\//.test(bytes.toString("latin1")), "module contains a home directory path");
console.log(`${path}: ${bytes.length} bytes, fits ABI v1, imports luna_v1.device_info only`);
