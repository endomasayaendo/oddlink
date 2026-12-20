// Tests for scripts/vercel-deploy.mjs: `pnpm test:scripts`. A local HTTP server stands in for
// api.vercel.com, so the real fetch, URLs, headers and JSON are exercised; nothing leaves this machine.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { CREATED_AT_SKEW_MS, EXIT, deploymentBody, main, parseArgs } from "./vercel-deploy.mjs";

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

/** When the fake clock starts: a realistic epoch time, so createdAt can be compared with it. */
const START = 1_800_000_000_000;

/** A fake clock: sleeping advances it, so timeouts are reached without waiting. */
function clock() {
  let t = START;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

const deployment = (readyState, extra = {}) => ({
  id: "dpl_1",
  url: "oddlink-abc.vercel.app",
  readyState,
  target: "production",
  createdAt: START + 1_000,
  ...extra,
});
/** What a read with withGitRepoInfo=true returns once production serves the deployment. */
const promoted = (extra = {}) =>
  deployment("READY", { readySubstate: "PROMOTED", gitSource: { type: "github", repoId: 123456789, sha: SHA }, ...extra });
const GET = "GET /v13/deployments/dpl_1";
const CREATE = "POST /v13/deployments";
const CANCEL = "PATCH /v12/deployments/dpl_1/cancel";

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
  test("creates a new production deployment of the exact commit and waits until production serves it", async () => {
    routes[CREATE] = [[200, deployment("QUEUED", { meta: { githubCommitSha: SHA } })]];
    routes[GET] = [
      [200, deployment("BUILDING")],
      [200, deployment("BUILDING")],
      [200, promoted()],
    ];
    const r = await deploy();
    assert.equal(r.code, EXIT.ok, r.all());
    assert.deepEqual(r.out, [
      `creating a production deployment of ${SHA} (ref main)`,
      "deployment dpl_1: QUEUED https://oddlink-abc.vercel.app",
      "deployment dpl_1: BUILDING https://oddlink-abc.vercel.app",
      "deployment dpl_1: READY (PROMOTED) https://oddlink-abc.vercel.app",
      `deployment dpl_1 is READY and PROMOTED: production serves ${SHA}`,
    ]);
    assert.deepEqual(r.err, []);
    const [create, ...polls] = requests;
    assert.deepEqual(create, {
      method: "POST",
      path: "/v13/deployments",
      query: { forceNew: "1" },
      authorization: `Bearer ${TOKEN}`,
      body: {
        name: "oddlink",
        project: "prj_abc",
        target: "production",
        gitSource: { type: "github", repoId: 123456789, ref: "main", sha: SHA },
      },
    });
    assert.equal(polls.length, 3);
    for (const poll of polls) {
      assert.deepEqual([poll.method, poll.path, poll.query], ["GET", "/v13/deployments/dpl_1", { withGitRepoInfo: "true" }]);
    }
    assert.ok(!r.all().includes(TOKEN));
  });

  test("adds teamId to every request only when VERCEL_TEAM_ID is set", async () => {
    routes[CREATE] = [[200, deployment("BUILDING")]];
    routes[GET] = [[200, promoted()]];
    const r = await deploy({ ...ENV, VERCEL_TEAM_ID: "team_x" });
    assert.equal(r.code, EXIT.ok, r.all());
    assert.deepEqual(
      requests.map((q) => q.query),
      [
        { forceNew: "1", teamId: "team_x" },
        { withGitRepoInfo: "true", teamId: "team_x" },
      ],
    );
  });

  test("fails when the build ends in ERROR, naming Vercel's error code", async () => {
    routes[CREATE] = [[200, deployment("BUILDING")]];
    routes[GET] = [[200, deployment("ERROR", { errorCode: "BUILD_FAILED" })]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, [
      "error: deployment dpl_1 ended ERROR (BUILD_FAILED); production still serves the previous deployment",
    ]);
  });

  test("fails when the build is CANCELED", async () => {
    routes[CREATE] = [[200, deployment("QUEUED")]];
    routes[GET] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err.at(-1), /^error: deployment dpl_1 ended CANCELED;/);
  });

  test("fails when the answer to the create request has no deployment id", async () => {
    routes[CREATE] = [[200, { job: { state: "PENDING" } }]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err[0], /has no deployment id/);
    assert.equal(requests.length, 1);
  });

  test("fails on an API error, printing Vercel's code and message but never the token", async () => {
    routes[CREATE] = [[403, { error: { code: "forbidden", message: "Not authorized" } }]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, ["error: creating the deployment failed: HTTP 403 forbidden: Not authorized"]);
    assert.ok(!r.all().includes(TOKEN));
  });

  test("fails on an answer that is not JSON", async () => {
    routes[CREATE] = [[200, "<html>gateway</html>"]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, ["error: creating the deployment failed: HTTP 200 invalid_json"]);
  });

  test("fails with only an error code when the connection to Vercel breaks", async () => {
    // A server that accepts every connection and closes it at once: a network failure on demand,
    // with no port that might be taken by something else in the meantime.
    const dropping = createServer();
    dropping.on("connection", (socket) => socket.destroy());
    dropping.listen(0, "127.0.0.1");
    await once(dropping, "listening");
    try {
      const t = io();
      const code = await main(ARGS, ENV, t.io, { apiBase: `http://127.0.0.1:${dropping.address().port}`, ...clock() });
      assert.equal(code, EXIT.failed);
      assert.equal(t.err.length, 1, t.err.join("\n"));
      assert.match(t.err[0], /^error: creating the deployment failed: [A-Z][A-Z_]+$/);
    } finally {
      await new Promise((resolve) => dropping.close(resolve));
    }
  });

  test("cancels a deployment that is not ready in time", async () => {
    routes[CREATE] = [[200, deployment("QUEUED")]];
    routes[GET] = [[200, deployment("BUILDING")]];
    routes[CANCEL] = [[200, deployment("CANCELED")]];
    const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "5" : a)));
    assert.equal(r.code, EXIT.failed);
    assert.deepEqual(r.err, [
      "error: deployment dpl_1 was not ready after 5s (last state BUILDING); cancelled deployment dpl_1 (now CANCELED), so it cannot go live later",
    ]);
    assert.equal(requests.filter((q) => q.method === "GET").length, 5);
    assert.equal(requests.at(-1).method, "PATCH");
  });

  test("says so when the cancel itself fails", async () => {
    routes[CREATE] = [[200, deployment("BUILDING")]];
    routes[GET] = [[200, deployment("BUILDING")]];
    routes[CANCEL] = [[400, { error: { code: "not_cancelable" } }]];
    const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "2" : a)));
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err.at(-1), /cancelling deployment dpl_1 failed \(HTTP 400 not_cancelable\)\. Check it in the Vercel dashboard/);
  });

  test("cancels a BLOCKED deployment and points at the Hobby commit-author rule", async () => {
    routes[CREATE] = [[200, deployment("BLOCKED")]];
    routes[CANCEL] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err[0], /^error: deployment dpl_1 is BLOCKED \(on the Hobby plan, check that the commit author/);
  });

  test("tolerates a few failed status reads, but cancels after five in a row", async () => {
    routes[CREATE] = [[200, deployment("BUILDING")]];
    routes[GET] = [
      [503, { error: { code: "unavailable" } }],
      [200, deployment("BUILDING")],
      [503, { error: { code: "unavailable" } }],
    ];
    routes[CANCEL] = [[200, deployment("CANCELED")]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.equal(r.err.filter((line) => line.startsWith("reading deployment dpl_1 failed (HTTP 503 unavailable)")).length, 6);
    assert.match(r.err.at(-1), /^error: could not read deployment dpl_1; cancelled deployment dpl_1/);
  });

  test("does not cancel a built deployment it can no longer read", async () => {
    routes[CREATE] = [[200, deployment("READY", { readySubstate: "STAGED" })]];
    routes[GET] = [[503, { error: { code: "unavailable" } }]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err.at(-1), /^error: could not read deployment dpl_1; it is built and is not cancelled/);
    assert.ok(!requests.some((q) => q.method === "PATCH"));
  });

  test("cancels a deployment that Vercel reports for another commit when creating it", async () => {
    for (const reported of [{ meta: { githubCommitSha: "f".repeat(40) } }, { gitSource: { type: "github", sha: "f".repeat(40) } }]) {
      requests = [];
      routes[CREATE] = [[200, deployment("QUEUED", reported)]];
      routes[CANCEL] = [[200, deployment("CANCELED")]];
      const r = await deploy();
      assert.equal(r.code, EXIT.failed);
      assert.match(r.err[0], new RegExp(`^error: Vercel is building commit f{40}, not ${SHA}; cancelled deployment dpl_1`));
    }
  });

  test("refuses, without cancelling, a deployment created before the script started", async () => {
    routes[CREATE] = [[200, deployment("READY", { readySubstate: "PROMOTED", createdAt: START - CREATED_AT_SKEW_MS - 1 })]];
    const r = await deploy();
    assert.equal(r.code, EXIT.failed);
    assert.match(r.err[0], /^error: Vercel answered with deployment dpl_1, created at .*, before this run started: an existing deployment/);
    assert.equal(requests.length, 1);
  });

  test("accepts a createdAt within the clock-skew margin", async () => {
    routes[CREATE] = [[200, deployment("BUILDING", { createdAt: START - CREATED_AT_SKEW_MS + 1 })]];
    routes[GET] = [[200, promoted()]];
    const r = await deploy();
    assert.equal(r.code, EXIT.ok, r.all());
  });

  describe("after the build is READY", () => {
    test("keeps polling a STAGED deployment until it is PROMOTED", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [
        [200, deployment("READY", { readySubstate: "STAGED" })],
        [200, deployment("READY", { readySubstate: "STAGED" })],
        [200, deployment("READY", { readySubstate: "STAGED" })],
        [200, promoted()],
      ];
      const r = await deploy();
      assert.equal(r.code, EXIT.ok, r.all());
      assert.deepEqual(r.out.slice(-3), [
        "deployment dpl_1: READY (STAGED) https://oddlink-abc.vercel.app",
        "deployment dpl_1: READY (PROMOTED) https://oddlink-abc.vercel.app",
        `deployment dpl_1 is READY and PROMOTED: production serves ${SHA}`,
      ]);
      assert.equal(requests.filter((q) => q.method === "GET").length, 4);
      assert.deepEqual(r.err, []);
    });

    test("fails, without cancelling, when it is still STAGED at the deadline, pointing at Instant Rollback", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [[200, deployment("READY", { readySubstate: "STAGED" })]];
      const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "5" : a)));
      assert.equal(r.code, EXIT.failed);
      assert.equal(r.err.length, 1);
      assert.match(r.err[0], /^error: after 5s, deployment dpl_1 is built but STAGED: production does not serve it\..*Instant Rollback/);
      assert.equal(requests.filter((q) => q.method === "GET").length, 5);
      assert.ok(!requests.some((q) => q.method === "PATCH"));
    });

    test("fails, without cancelling, when a rolling release is still under way at the deadline", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [[200, deployment("READY", { readySubstate: "ROLLING" })]];
      const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "3" : a)));
      assert.equal(r.code, EXIT.failed);
      assert.match(r.err[0], /^error: after 3s, deployment dpl_1 is built but a rolling release still sends only part/);
      assert.ok(!requests.some((q) => q.method === "PATCH"));
    });

    test("fails, without cancelling, when Vercel never reports a readySubstate", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [[200, deployment("READY")]];
      const r = await deploy(ENV, ARGS.map((a) => (a === "60" ? "3" : a)));
      assert.equal(r.code, EXIT.failed);
      assert.match(r.err[0], /^error: after 3s, deployment dpl_1 is built, but Vercel reports no readySubstate/);
      assert.ok(!requests.some((q) => q.method === "PATCH"));
    });

    test("fails, without cancelling, when the deployment's target is not production", async () => {
      for (const target of [null, "preview", "staging"]) {
        requests = [];
        routes[CREATE] = [[200, deployment("BUILDING")]];
        routes[GET] = [[200, promoted({ target })]];
        const r = await deploy();
        assert.equal(r.code, EXIT.failed);
        assert.match(r.err[0], /^error: deployment dpl_1 is READY with target .*, not production/);
        assert.ok(!requests.some((q) => q.method === "PATCH"));
      }
    });

    test("fails, without cancelling, when Vercel reports an alias error", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [[200, promoted({ aliasError: { code: "alias_failed", message: "x" } })]];
      const r = await deploy();
      assert.equal(r.code, EXIT.failed);
      assert.deepEqual(r.err, [
        "error: deployment dpl_1 is READY but assigning its domains failed (alias_failed); check its domains in Vercel",
      ]);
      assert.ok(!requests.some((q) => q.method === "PATCH"));
    });

    test("confirms the commit from gitSource.sha or from meta.githubCommitSha", async () => {
      for (const commit of [{ gitSource: { type: "github", sha: SHA } }, { gitSource: undefined, meta: { githubCommitSha: SHA } }]) {
        routes[CREATE] = [[200, deployment("BUILDING")]];
        routes[GET] = [[200, promoted(commit)]];
        const r = await deploy();
        assert.equal(r.code, EXIT.ok, r.all());
      }
    });

    test("fails when the promoted deployment reports no commit at all", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [[200, promoted({ gitSource: undefined })]];
      const r = await deploy();
      assert.equal(r.code, EXIT.failed);
      assert.match(r.err[0], /^error: deployment dpl_1 serves production, but Vercel reports no commit for it/);
    });

    test("fails when the promoted deployment reports another commit", async () => {
      routes[CREATE] = [[200, deployment("BUILDING")]];
      routes[GET] = [[200, promoted({ meta: { githubCommitSha: "e".repeat(40) } })]];
      const r = await deploy();
      assert.equal(r.code, EXIT.failed);
      assert.match(r.err[0], /^error: deployment dpl_1 serves production, but Vercel reports it as commit e{40}/);
    });
  });

  describe("on SIGINT or SIGTERM", () => {
    test("cancels a deployment that is still building, then exits non-zero", async () => {
      routes[CREATE] = [[200, deployment("QUEUED")]];
      routes[GET] = [[200, deployment("BUILDING")]];
      routes[CANCEL] = [[200, deployment("CANCELED")]];
      const controller = new AbortController();
      const c = clock();
      let sleeps = 0;
      const sleep = async (ms) => {
        await c.sleep(ms);
        if (++sleeps === 2) controller.abort("SIGTERM");
      };
      const t = io();
      const code = await main(ARGS, ENV, t.io, { apiBase, now: c.now, sleep, signal: controller.signal });
      assert.equal(code, EXIT.interrupted);
      assert.deepEqual(t.err, [
        "interrupted by SIGTERM while deployment dpl_1 was building; cancelled deployment dpl_1 (now CANCELED), so it cannot go live later",
      ]);
      assert.deepEqual(
        requests.map((q) => q.method),
        ["POST", "GET", "PATCH"],
      );
    });

    test("leaves a built deployment alone", async () => {
      routes[CREATE] = [[200, deployment("READY", { readySubstate: "STAGED" })]];
      const controller = new AbortController();
      const c = clock();
      const sleep = async (ms) => {
        await c.sleep(ms);
        controller.abort("SIGINT");
      };
      const t = io();
      const code = await main(ARGS, ENV, t.io, { apiBase, now: c.now, sleep, signal: controller.signal });
      assert.equal(code, EXIT.interrupted);
      assert.match(t.err[0], /^interrupted by SIGINT; deployment dpl_1 is already built and is not cancelled/);
      assert.ok(!requests.some((q) => q.method === "PATCH"));
    });

    test("the command itself cancels the build when it receives SIGTERM", async () => {
      routes[CREATE] = [[200, deployment("QUEUED")]];
      routes[GET] = [[200, deployment("BUILDING")]];
      routes[CANCEL] = [[200, deployment("CANCELED")]];
      // runCli as the script's entry point calls it, with the API pointed at the stand-in server.
      const program = `
        import { runCli } from ${JSON.stringify(new URL("./vercel-deploy.mjs", import.meta.url).href)};
        const io = { stdout: (line) => console.log(line), stderr: (line) => console.error(line) };
        process.exitCode = await runCli(JSON.parse(process.argv[1]), process.env, io, { apiBase: ${JSON.stringify(apiBase)} });
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", program, JSON.stringify(ARGS)], {
        env: { ...process.env, ...ENV },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const exited = once(child, "exit");
      // Signal once it is polling a building deployment.
      await new Promise((resolve, reject) => {
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          if (stdout.includes("deployment dpl_1: QUEUED")) resolve();
        });
        child.on("exit", () => reject(new Error(`exited early:\n${stdout}${stderr}`)));
      });
      child.kill("SIGTERM");
      const [code] = await exited;
      assert.equal(code, EXIT.interrupted, `${stdout}${stderr}`);
      assert.match(stderr, /interrupted by SIGTERM while deployment dpl_1 was building; cancelled deployment dpl_1/);
      assert.equal(requests.at(-1).method, "PATCH");
      assert.ok(!`${stdout}${stderr}`.includes(TOKEN));
    });
  });

  test("is a usage error without credentials, and names no value", async () => {
    const r = await deploy({ VERCEL_PROJECT_ID: "prj_abc" });
    assert.equal(r.code, EXIT.usage);
    assert.match(r.err[0], /^error: VERCEL_TOKEN is not set$/);
    assert.equal(requests.length, 0);
  });
});
