// Tests for scripts/vercel-deploy.mjs: `pnpm test:scripts`. A local HTTP server stands in for
// api.vercel.com, so the real fetch, URLs, headers and JSON are exercised; nothing leaves this machine.
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EXIT, deploymentBody, main, parseArgs } from "./vercel-deploy.mjs";

const TOKEN = "vercel-token-that-must-never-be-printed";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const ENV = { VERCEL_TOKEN: TOKEN, VERCEL_PROJECT_ID: "prj_abc" };
const ARGS = ["--project-name", "oddlink", "--repo-id", "123456789", "--sha", SHA, "--poll-seconds", "1", "--timeout-seconds", "60"];

let server;
let apiBase;
let requests;
/** Answers in order for each "METHOD path"; the last answer repeats. */
let routes;

before(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://localhost");
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: req.headers.authorization,
      body: body ? JSON.parse(body) : undefined,
    });
    const key = `${req.method} ${url.pathname}`;
    const queue = routes[key];
    if (!queue) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: `no route ${key}` } }));
      return;
    }
    const [status, json] = queue.length > 1 ? queue.shift() : queue[0];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof json === "string" ? json : JSON.stringify(json));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  apiBase = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  requests = [];
  routes = {};
});

function io() {
  const out = [];
  const err = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line) }, out, err, all: () => [...out, ...err].join("\n") };
}

/** A fake clock: sleeping advances it, so timeouts are reached without waiting. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

const deployment = (readyState, extra = {}) => ({ id: "dpl_1", url: "oddlink-abc.vercel.app", readyState, ...extra });

async function deploy(env = ENV, args = ARGS) {
  const t = io();
  const code = await main(args, env, t.io, { apiBase, ...clock() });
  return { code, ...t };
}

describe("parseArgs", () => {
  test("builds the request settings from flags and the environment", () => {
    const run = parseArgs(ARGS, { ...ENV, VERCEL_TEAM_ID: "team_x" });
    assert.equal(run.kind, "run");
    assert.deepEqual(deploymentBody(run), {
      name: "oddlink",
      project: "prj_abc",
      target: "production",
      gitSource: { type: "github", repoId: 123456789, ref: "main", sha: SHA },
    });
    assert.equal(run.teamId, "team_x");
    assert.equal(run.timeoutMs, 60_000);
  });

  test("refuses missing credentials, a short SHA, a non-numeric repo id and unknown flags", () => {
    for (const [env, args] of [
      [{}, ARGS],
      [{ VERCEL_TOKEN: TOKEN }, ARGS],
      [ENV, ARGS.map((a) => (a === SHA ? SHA.slice(0, 7) : a))],
      [ENV, ARGS.map((a) => (a === "123456789" ? "owner/repo" : a))],
      [ENV, [...ARGS, "--force"]],
      [ENV, [...ARGS, "--ref"]],
      [ENV, ARGS.map((a) => (a === "60" ? "0" : a))],
    ]) {
      assert.equal(parseArgs(args, env).kind, "usage_error");
    }
  });
});

describe("vercel-deploy", () => {
  test("creates a production deployment of the exact commit and waits until it is READY", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("QUEUED", { meta: { githubCommitSha: SHA } })]];
    routes["GET /v13/deployments/dpl_1"] = [
      [200, deployment("BUILDING")],
      [200, deployment("BUILDING")],
      [200, deployment("READY", { readySubstate: "PROMOTED" })],
    ];
    const r = await deploy();
    assert.equal(r.code, EXIT.ok, r.all());
    assert.deepEqual(r.out, [
      `creating a production deployment of ${SHA} (ref main)`,
      "deployment dpl_1: QUEUED https://oddlink-abc.vercel.app",
      "deployment dpl_1: BUILDING https://oddlink-abc.vercel.app",
      "deployment dpl_1: READY https://oddlink-abc.vercel.app",
      "deployment dpl_1 is READY (readySubstate: PROMOTED)",
    ]);
    assert.deepEqual(r.err, []);
    const [create, ...polls] = requests;
    assert.deepEqual(create, {
      method: "POST",
      path: "/v13/deployments",
      query: {},
      authorization: `Bearer ${TOKEN}`,
      body: {
        name: "oddlink",
        project: "prj_abc",
        target: "production",
        gitSource: { type: "github", repoId: 123456789, ref: "main", sha: SHA },
      },
    });
    assert.equal(polls.length, 3);
    for (const poll of polls) assert.deepEqual([poll.method, poll.path, poll.query], ["GET", "/v13/deployments/dpl_1", {}]);
    assert.ok(!r.all().includes(TOKEN));
  });

  test("adds teamId to every request only when VERCEL_TEAM_ID is set", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("READY", { readySubstate: "PROMOTED" })]];
    const r = await deploy({ ...ENV, VERCEL_TEAM_ID: "team_x" });
    assert.equal(r.code, EXIT.ok, r.all());
    assert.deepEqual(requests.map((q) => q.query), [{ teamId: "team_x" }]);
  });

  test("fails when the build ends in ERROR, naming Vercel's error code", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("BUILDING")]];
    routes["GET /v13/deployments/dpl_1"] = [[200, deployment("ERROR", { errorCode: "BUILD_FAILED" })]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, [
      "error: deployment dpl_1 ended ERROR (BUILD_FAILED); production still serves the previous deployment",
    ]);
  });

  test("fails when the build is CANCELED", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("QUEUED")]];
    routes["GET /v13/deployments/dpl_1"] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err.at(-1), /^error: deployment dpl_1 ended CANCELED;/);
  });

  test("fails when the answer to the create request has no deployment id", async () => {
    routes["POST /v13/deployments"] = [[200, { job: { state: "PENDING" } }]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err[0], /has no deployment id/);
    assert.equal(requests.length, 1);
  });

  test("fails on an API error, printing Vercel's code and message but never the token", async () => {
    routes["POST /v13/deployments"] = [[403, { error: { code: "forbidden", message: "Not authorized" } }]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, ["error: creating the deployment failed: HTTP 403 forbidden: Not authorized"]);
    assert.ok(!r.all().includes(TOKEN));
  });

  test("fails on an answer that is not JSON", async () => {
    routes["POST /v13/deployments"] = [[200, "<html>gateway</html>"]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, ["error: creating the deployment failed: HTTP 200 invalid_json"]);
  });

  test("fails with only an error code when Vercel cannot be reached", async () => {
    // A port that was just free (port 1 and the like are refused by fetch itself).
    const closed = createServer().listen(0, "127.0.0.1");
    await once(closed, "listening");
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));
    const t = io();
    const code = await main(ARGS, ENV, t.io, { apiBase: `http://127.0.0.1:${port}`, ...clock() });
    assert.equal(code, EXIT.failed);
    assert.deepEqual(t.err, ["error: creating the deployment failed: ECONNREFUSED"]);
  });

  test("cancels a deployment that is not ready in time", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("QUEUED")]];
    routes["GET /v13/deployments/dpl_1"] = [[200, deployment("BUILDING")]];
    routes["PATCH /v12/deployments/dpl_1/cancel"] = [[200, deployment("CANCELED")]];
    const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "5" : a)));
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, [
      "error: deployment dpl_1 was not ready after 5s (last state BUILDING); cancelled deployment dpl_1 (now CANCELED), so it cannot go live later",
    ]);
    assert.equal(requests.filter((q) => q.method === "GET").length, 5);
    assert.equal(requests.at(-1).method, "PATCH");
  });

  test("says so when the cancel itself fails", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("BUILDING")]];
    routes["GET /v13/deployments/dpl_1"] = [[200, deployment("BUILDING")]];
    routes["PATCH /v12/deployments/dpl_1/cancel"] = [[400, { error: { code: "not_cancelable" } }]];
    const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "2" : a)));
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err.at(-1), /cancelling deployment dpl_1 failed \(HTTP 400 not_cancelable\)\. Check it in the Vercel dashboard/);
  });

  test("cancels a BLOCKED deployment and points at the Hobby commit-author rule", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("BLOCKED")]];
    routes["PATCH /v12/deployments/dpl_1/cancel"] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err[0], /^error: deployment dpl_1 is BLOCKED \(on the Hobby plan, check that the commit author/);
  });

  test("tolerates a few failed status reads, but cancels after five in a row", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("BUILDING")]];
    routes["GET /v13/deployments/dpl_1"] = [
      [503, { error: { code: "unavailable" } }],
      [200, deployment("BUILDING")],
      [503, { error: { code: "unavailable" } }],
    ];
    routes["PATCH /v12/deployments/dpl_1/cancel"] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.equal(r.err.filter((line) => line.startsWith("reading deployment dpl_1 failed (HTTP 503 unavailable)")).length, 6);
    assert.match(r.err.at(-1), /^error: could not read deployment dpl_1; cancelled deployment dpl_1/);
  });

  test("cancels a deployment that Vercel reports for another commit", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("QUEUED", { meta: { githubCommitSha: "f".repeat(40) } })]];
    routes["PATCH /v12/deployments/dpl_1/cancel"] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err[0], new RegExp(`^error: Vercel is building commit f{40}, not ${SHA}; cancelled deployment dpl_1`));
  });

  test("warns when the READY deployment is only STAGED", async () => {
    routes["POST /v13/deployments"] = [[200, deployment("READY", { readySubstate: "STAGED" })]];
    const r = await deploy();
    assert.equal(r.code, EXIT.ok);
    assert.match(r.err[0], /^warning: deployment dpl_1 is built but STAGED/);
  });

  test("is a usage error without credentials, and names no value", async () => {
    const r = await deploy({ VERCEL_PROJECT_ID: "prj_abc" });
    assert.equal(r.code, EXIT.usage);
    assert.match(r.err[0], /^error: VERCEL_TOKEN is not set$/);
    assert.equal(requests.length, 0);
  });
});
