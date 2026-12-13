// Tests for the pure helpers in scripts/lib.mjs: `pnpm test:scripts`. No Docker needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { allInterfaceBindings } from "./lib.mjs";

test("allInterfaceBindings: loopback-only output has none", () => {
  assert.deepEqual(allInterfaceBindings("127.0.0.1:5432\n"), []);
  assert.deepEqual(allInterfaceBindings("[::1]:5432\n"), []);
  assert.deepEqual(allInterfaceBindings(""), []);
});

test("allInterfaceBindings: finds IPv4 and IPv6 all-interface bindings", () => {
  assert.deepEqual(allInterfaceBindings("0.0.0.0:5432\n[::]:5432\n"), ["0.0.0.0:5432", "[::]:5432"]);
  assert.deepEqual(allInterfaceBindings("0.0.0.0:5432\r\n"), ["0.0.0.0:5432"]);
});

test("allInterfaceBindings: keeps only the all-interface lines of mixed output", () => {
  assert.deepEqual(allInterfaceBindings("127.0.0.1:5432\n[::]:5432\n"), ["[::]:5432"]);
});

test("allInterfaceBindings: a specific LAN address is not reported", () => {
  assert.deepEqual(allInterfaceBindings("192.168.1.20:5432\n"), []);
});
