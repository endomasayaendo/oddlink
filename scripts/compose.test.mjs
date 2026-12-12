// Tests for apps/web/docker-compose.yml: `pnpm test:scripts`.
// The dev Postgres runs as a superuser with a default password, so its port must be published on
// loopback only. "5432:5432" (no host address) would publish it on every interface, i.e. the LAN.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WEB_DIR } from "./lib.mjs";

/** Every item under a `ports:` key, unquoted. Short syntax only; anything else fails the test below. */
function publishedPorts(yaml) {
  const ports = [];
  let indent = null;
  for (const line of yaml.split(/\r?\n/)) {
    const key = line.match(/^(\s*)ports:\s*$/);
    if (key) {
      indent = key[1].length;
      continue;
    }
    if (indent === null || line.trim() === "" || line.trim().startsWith("#")) continue;
    const item = line.match(/^(\s*)-\s*(.*?)\s*$/);
    if (item && item[1].length >= indent) {
      ports.push(item[2].replace(/^(["'])(.*)\1$/, "$2"));
    } else {
      indent = null;
    }
  }
  return ports;
}

test("docker-compose.yml publishes Postgres on 127.0.0.1 only", () => {
  const ports = publishedPorts(readFileSync(join(WEB_DIR, "docker-compose.yml"), "utf8"));
  assert.ok(ports.length > 0, "expected at least one published port");
  for (const port of ports) {
    assert.match(port, /^127\.0\.0\.1:\d+:\d+$/, `"${port}" is not bound to 127.0.0.1`);
  }
});
