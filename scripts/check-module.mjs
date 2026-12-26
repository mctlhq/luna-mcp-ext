// Fails when a guest module does not fit ABI v1: another import, a missing
// export, or a wrong signature.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const [path] = process.argv.slice(2);
const bytes = readFileSync(path);
const module = new WebAssembly.Module(bytes);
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
  section(10, [[4, 0, 0x41, 0x7d, 0x0b]]), // returns -3: the device is unavailable
]);
const guest = new WebAssembly.Instance(module, { luna_v1: host.exports });
assert.ok(guest.exports.memory instanceof WebAssembly.Memory, "export memory");
for (const [name, params, results] of [
  ["alloc", [I32], [I32]], ["manifest", [], [I64]], ["handle", [I32, I32], [I64]],
]) {
  assert.equal(typeof guest.exports[name], "function", `export ${name}`);
  link([section(1, [type(params, results)]), section(2, [[...text("guest"), ...text(name), 0, 0]])], { guest: guest.exports });
}

const packed = BigInt.asUintN(64, guest.exports.manifest());
const manifest = Buffer.from(guest.exports.memory.buffer, Number(packed >> 32n), Number(packed & 0xffffffffn));
assert.equal(JSON.parse(manifest).abi, 1);
assert.ok(!/\/Users\/|\/home\//.test(bytes.toString("latin1")), "module contains a home directory path");
console.log(`${path}: ${bytes.length} bytes, fits ABI v1, imports luna_v1.device_info only`);
