// Tests for apps/web/docker-compose.yml: `pnpm test:scripts`.
// The dev Postgres runs as a superuser with a default password, so its port must be published on
// loopback only. "5432:5432" (no host address) would publish it on every interface, i.e. the LAN.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WEB_DIR } from "./lib.mjs";

// What is enforced: every `ports:` key is followed by a block list (`- item` lines), not an inline
// value or flow list, and every item in it is the short syntax `"127.0.0.1:<host>:<container>"`
// (quotes and trailing comments allowed). Any other item under `ports:`, including the long syntax
// (`- target: ...`), fails.

/** Every item under a `ports:` key, unquoted and without trailing comments. */
function publishedPorts(yaml) {
  const ports = [];
  let indent = null;
  for (const line of yaml.split(/\r?\n/)) {
    const key = line.match(/^(\s*)ports:\s*(#.*)?$/);
    if (key) {
      indent = key[1].length;
      continue;
    }
    if (indent === null || line.trim() === "" || line.trim().startsWith("#")) continue;
    const item = line.match(/^(\s*)-\s*(.*?)\s*$/);
    if (item && item[1].length >= indent) {
      ports.push(item[2].replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2"));
    } else {
      indent = null;
    }
  }
  return ports;
}

const compose = readFileSync(join(WEB_DIR, "docker-compose.yml"), "utf8");

test("docker-compose.yml writes every ports: key as a block list", () => {
  for (const line of compose.split(/\r?\n/)) {
    assert.doesNotMatch(
      line,
      /^\s*ports:\s*[^\s#]/,
      `"${line.trim()}": use a block list (one "- 127.0.0.1:<host>:<container>" item per line)`,
    );
  }
});

test("docker-compose.yml publishes Postgres on 127.0.0.1 only", () => {
  const ports = publishedPorts(compose);
  assert.ok(ports.length > 0, "expected at least one published port");
  for (const port of ports) {
    assert.match(
      port,
      /^127\.0\.0\.1:\d+:\d+$/,
      `"${port}" is not bound to 127.0.0.1; expected "127.0.0.1:<host>:<container>"`,
    );
  }
});
