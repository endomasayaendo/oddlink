// Deploys one exact commit to Vercel production through the REST API, then waits until production
// serves it:
//
//   VERCEL_TOKEN=… VERCEL_PROJECT_ID=… [VERCEL_TEAM_ID=…] node scripts/vercel-deploy.mjs \
//     --project-name <name> --repo-id <GitHub repository id> --sha <40-hex commit> [--ref main] \
//     [--timeout-seconds 900] [--poll-seconds 10]
//
// Run by the `deploy` job in .github/workflows/ci.yml after the production database has been
// migrated (README: "Migrations on deploy"; ADR 0005). Unlike a Deploy Hook, which builds whatever
// the branch points to when Vercel reads it, the request names the commit (`gitSource.sha`), so the
// deployment is the commit that was just migrated for.
//
// Endpoints (https://vercel.com/docs/rest-api):
// - POST  /v13/deployments?forceNew=1      create (body: name, project, target, gitSource). forceNew=1
//                                          bypasses Vercel's deduplication, so the answer is a new
//                                          deployment, never an earlier one of the same commit.
// - GET   /v13/deployments/{idOrUrl}       read readyState / readySubstate while it builds and until it
//                                          is promoted; withGitRepoInfo=true adds gitSource (with sha)
// - PATCH /v12/deployments/{id}/cancel     stop a build we gave up on, so it can never go live later
// Each takes `?teamId=` for a project owned by a team, and `Authorization: Bearer <token>`.
//
// Success means production serves the deployment: `readyState` READY *and* `readySubstate` PROMOTED,
// for target production, with no alias error, and for this commit. READY alone only means the build
// is done ("`READY` does not show that production serves the deployment"); after an Instant Rollback
// Vercel turns off auto-assignment of production domains, and later deployments stay STAGED until
// someone promotes one. A deployment that is built but not promoted by the deadline fails the step
// without being cancelled: the build is fine, and cancelling a READY deployment is refused anyway.
//
// SIGINT / SIGTERM (a cancelled workflow run): a build that is not READY yet is cancelled (best
// effort, bounded), so it cannot go live after the run has stopped; then the script exits non-zero.
//
// Output is the deployment's id, state and URL only. The token is never printed; for an API error,
// Vercel's error code and message are, which name no credentials.
import { pathToFileURL } from "node:url";

export const EXIT = { ok: 0, failed: 1, usage: 2, interrupted: 130 };
export const API_BASE = "https://api.vercel.com";
export const USAGE =
  "usage: VERCEL_TOKEN=… VERCEL_PROJECT_ID=… [VERCEL_TEAM_ID=…] node scripts/vercel-deploy.mjs " +
  "--project-name <name> --repo-id <id> --sha <commit> [--ref main] [--timeout-seconds 900] [--poll-seconds 10]";

const REQUEST_TIMEOUT_MS = 30_000;
/** Bound on the cancel request sent after SIGINT/SIGTERM: GitHub kills the step a few seconds later. */
export const SIGNAL_CANCEL_TIMEOUT_MS = 5_000;
/** Consecutive failed status reads tolerated while polling (network errors, 5xx, 429). */
const MAX_POLL_ERRORS = 5;
/**
 * A created deployment whose createdAt is this much older than the script's start is not the one it
 * asked for (Vercel handed back an existing deployment). The margin absorbs clock skew between the
 * runner and Vercel.
 */
export const CREATED_AT_SKEW_MS = 60_000;
const BUILDING_STATES = new Set(["QUEUED", "INITIALIZING", "BUILDING"]);
const FAILED_STATES = new Set(["ERROR", "CANCELED"]);

/** Parses argv and the environment. Returns { kind: "run", … } or { kind: "usage_error", message }. */
export function parseArgs(argv, env) {
  const options = { ref: "main", timeoutSeconds: 900, pollSeconds: 10 };
  const flags = {
    "--project-name": "projectName",
    "--repo-id": "repoId",
    "--sha": "sha",
    "--ref": "ref",
    "--timeout-seconds": "timeoutSeconds",
    "--poll-seconds": "pollSeconds",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = flags[argv[i]];
    if (key === undefined) return { kind: "usage_error", message: `unknown argument: ${argv[i]}` };
    const value = argv[++i];
    if (value === undefined || value === "") return { kind: "usage_error", message: `${argv[i - 1]} needs a value` };
    options[key] = value;
  }
  const problems = [];
  if (!env.VERCEL_TOKEN) problems.push("VERCEL_TOKEN is not set");
  if (!env.VERCEL_PROJECT_ID) problems.push("VERCEL_PROJECT_ID is not set");
  if (!options.projectName) problems.push("--project-name is required");
  if (!/^[1-9][0-9]*$/.test(options.repoId ?? "")) problems.push("--repo-id must be the numeric GitHub repository id");
  if (!/^[0-9a-f]{40}$/.test(options.sha ?? "")) problems.push("--sha must be a full 40-character commit SHA");
  for (const key of ["timeoutSeconds", "pollSeconds"]) {
    if (!/^[1-9][0-9]*$/.test(String(options[key]))) problems.push(`--${key === "timeoutSeconds" ? "timeout" : "poll"}-seconds must be a positive whole number`);
  }
  if (problems.length > 0) return { kind: "usage_error", message: problems.join("; ") };
  return {
    kind: "run",
    token: env.VERCEL_TOKEN,
    projectId: env.VERCEL_PROJECT_ID,
    teamId: env.VERCEL_TEAM_ID || undefined,
    projectName: options.projectName,
    repoId: Number(options.repoId),
    sha: options.sha,
    ref: options.ref,
    timeoutMs: Number(options.timeoutSeconds) * 1000,
    pollMs: Number(options.pollSeconds) * 1000,
  };
}

/** The create-deployment body: the project, production, and the exact GitHub commit. */
export function deploymentBody(run) {
  return {
    name: run.projectName,
    project: run.projectId,
    target: "production",
    gitSource: { type: "github", repoId: run.repoId, ref: run.ref, sha: run.sha },
  };
}

/**
 * The commit SHAs a deployment reports: `gitSource.sha` (documented for GitHub sources, returned on a
 * read with withGitRepoInfo=true) and `meta.githubCommitSha` (set for Git deployments).
 */
function reportedShas(deployment) {
  return [deployment.gitSource?.sha, deployment.meta?.githubCommitSha].filter((sha) => typeof sha === "string" && sha !== "");
}

/** A short, credential-free description of a failed request (network error or non-2xx answer). */
function describeError(err) {
  if (err?.status !== undefined) {
    const code = err.body?.error?.code;
    const message = err.body?.error?.message;
    return `HTTP ${err.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`;
  }
  // fetch errors carry the cause's code (ECONNREFUSED, ENOTFOUND, …) or are a TimeoutError.
  return err?.cause?.code ?? err?.code ?? err?.name ?? "unknown error";
}

function stateOf(deployment) {
  const state = deployment.readyState ?? "unknown";
  return state === "READY" ? `READY (${deployment.readySubstate ?? "no substate"})` : state;
}

function deploymentLine(deployment) {
  const url = typeof deployment.url === "string" && deployment.url ? ` https://${deployment.url}` : "";
  return `deployment ${deployment.id}: ${stateOf(deployment)}${url}`;
}

/** Why a READY deployment is not serving production yet, for the error at the deadline. */
function notPromotedReason(id, substate) {
  switch (substate) {
    case "STAGED":
      return (
        `deployment ${id} is built but STAGED: production does not serve it. Vercel stages production ` +
        "deployments when auto-assignment of production domains is off, as it is after an Instant Rollback " +
        "(undo the rollback, or promote this deployment in Vercel → Deployments)"
      );
    case "ROLLING":
      return `deployment ${id} is built but a rolling release still sends only part of the production traffic to it`;
    case undefined:
    case null:
      return `deployment ${id} is built, but Vercel reports no readySubstate, so it is not known to serve production`;
    default:
      return `deployment ${id} is built, with unexpected readySubstate ${substate}`;
  }
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * deps (tests): fetch, sleep(ms, signal), now, apiBase, and signal, an AbortSignal that stands for
 * SIGINT/SIGTERM (`runCli` wires it to the process).
 */
export async function main(argv, env, io, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const apiBase = deps.apiBase ?? API_BASE;
  const signal = deps.signal;

  const run = parseArgs(argv, env);
  if (run.kind === "usage_error") {
    io.stderr(`error: ${run.message}`);
    io.stderr(USAGE);
    return EXIT.usage;
  }
  const startedAt = now();

  /** `abortable: false` for the cancel after a signal, which must still be sent. */
  async function api(method, path, { body, query = {}, timeoutMs = REQUEST_TIMEOUT_MS, abortable = true } = {}) {
    const url = new URL(path, apiBase);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    if (run.teamId) url.searchParams.set("teamId", run.teamId);
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchFn(url, {
      method,
      headers: { Authorization: `Bearer ${run.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abortable && signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!response.ok) throw Object.assign(new Error("Vercel API error"), { status: response.status, body: json });
    if (typeof json !== "object" || json === null) {
      throw Object.assign(new Error("Vercel API error"), { status: response.status, body: { error: { code: "invalid_json" } } });
    }
    return json;
  }

  async function cancel(id, why, timeoutMs = REQUEST_TIMEOUT_MS) {
    try {
      const cancelled = await api("PATCH", `/v12/deployments/${encodeURIComponent(id)}/cancel`, { timeoutMs, abortable: false });
      io.stderr(`${why}; cancelled deployment ${id} (now ${cancelled.readyState ?? "unknown"}), so it cannot go live later`);
    } catch (err) {
      io.stderr(
        `${why}; cancelling deployment ${id} failed (${describeError(err)}). Check it in the Vercel dashboard and cancel it there if it is still building`,
      );
    }
  }

  const interruption = () => `interrupted${typeof signal?.reason === "string" ? ` by ${signal.reason}` : ""}`;

  /** After SIGINT/SIGTERM: cancel a build that is not READY yet (bounded), then stop. */
  async function interrupted(id, built) {
    if (built) {
      io.stderr(`${interruption()}; deployment ${id} is already built and is not cancelled: check in Vercel whether production serves it`);
    } else {
      await cancel(id, `${interruption()} while deployment ${id} was building`, SIGNAL_CANCEL_TIMEOUT_MS);
    }
    return EXIT.interrupted;
  }

  io.stdout(`creating a production deployment of ${run.sha} (ref ${run.ref})`);
  let created;
  try {
    created = await api("POST", "/v13/deployments", { body: deploymentBody(run), query: { forceNew: "1" } });
  } catch (err) {
    if (signal?.aborted) {
      io.stderr(`${interruption()} while creating the deployment: a deployment may exist anyway; check Vercel for ${run.sha}`);
      return EXIT.interrupted;
    }
    io.stderr(`error: creating the deployment failed: ${describeError(err)}`);
    if (err?.name === "TimeoutError") {
      io.stderr(`the request timed out, so a deployment may exist anyway: check Vercel for ${run.sha} before re-running`);
    }
    return EXIT.failed;
  }
  if (typeof created.id !== "string" || created.id === "") {
    io.stderr("error: Vercel's answer has no deployment id; check the Vercel dashboard for what was created");
    return EXIT.failed;
  }
  const id = created.id;
  io.stdout(deploymentLine(created));
  // Not ours: forceNew=1 should rule it out, and cancelling someone else's deployment is not ours to do.
  if (typeof created.createdAt === "number" && created.createdAt < startedAt - CREATED_AT_SKEW_MS) {
    io.stderr(
      `error: Vercel answered with deployment ${id}, created at ${new Date(created.createdAt).toISOString()}, before this run started: ` +
        "an existing deployment, not a new one. It is not cancelled, since this run did not create it",
    );
    return EXIT.failed;
  }
  const otherSha = reportedShas(created).find((sha) => sha !== run.sha);
  if (otherSha !== undefined) {
    await cancel(id, `error: Vercel is building commit ${otherSha}, not ${run.sha}`);
    return EXIT.failed;
  }

  const deadline = now() + run.timeoutMs;
  let deployment = created;
  let lastState = stateOf(created);
  let built = false;
  let pollErrors = 0;
  for (;;) {
    const state = deployment.readyState;
    if (FAILED_STATES.has(state)) {
      const code = typeof deployment.errorCode === "string" ? ` (${deployment.errorCode})` : "";
      io.stderr(`error: deployment ${id} ended ${state}${code}; production still serves the previous deployment`);
      return EXIT.failed;
    }
    if (state === "BLOCKED") {
      await cancel(id, `error: deployment ${id} is BLOCKED (on the Hobby plan, check that the commit author is the Vercel account's owner)`);
      return EXIT.failed;
    }
    if (state === "READY") {
      built = true;
      // From here on nothing is cancelled: the build is fine, and Vercel refuses to cancel a READY one.
      if (deployment.target !== "production") {
        io.stderr(`error: deployment ${id} is READY with target ${deployment.target ?? "null (preview)"}, not production; production does not serve it`);
        return EXIT.failed;
      }
      if (deployment.aliasError !== undefined && deployment.aliasError !== null) {
        const code = deployment.aliasError?.code;
        io.stderr(`error: deployment ${id} is READY but assigning its domains failed${typeof code === "string" ? ` (${code})` : ""}; check its domains in Vercel`);
        return EXIT.failed;
      }
      if (deployment.readySubstate === "PROMOTED") {
        const shas = reportedShas(deployment);
        if (shas.length === 0) {
          io.stderr(`error: deployment ${id} serves production, but Vercel reports no commit for it (gitSource.sha or meta.githubCommitSha), so it is not confirmed to be ${run.sha}`);
          return EXIT.failed;
        }
        const wrong = shas.find((sha) => sha !== run.sha);
        if (wrong !== undefined) {
          io.stderr(`error: deployment ${id} serves production, but Vercel reports it as commit ${wrong}, not ${run.sha}`);
          return EXIT.failed;
        }
        io.stdout(`deployment ${id} is READY and PROMOTED: production serves ${run.sha}`);
        return EXIT.ok;
      }
    } else if (state !== undefined && !BUILDING_STATES.has(state)) {
      io.stderr(`deployment ${id}: unexpected state ${state}; still waiting`);
    }
    if (now() >= deadline) {
      if (built) {
        io.stderr(`error: after ${run.timeoutMs / 1000}s, ${notPromotedReason(id, deployment.readySubstate)}`);
        return EXIT.failed;
      }
      await cancel(id, `error: deployment ${id} was not ready after ${run.timeoutMs / 1000}s (last state ${state ?? "unknown"})`);
      return EXIT.failed;
    }
    if (signal?.aborted) return interrupted(id, built);
    await sleep(run.pollMs, signal);
    if (signal?.aborted) return interrupted(id, built);
    try {
      deployment = await api("GET", `/v13/deployments/${encodeURIComponent(id)}`, { query: { withGitRepoInfo: "true" } });
      pollErrors = 0;
    } catch (err) {
      if (signal?.aborted) return interrupted(id, built);
      pollErrors++;
      io.stderr(`reading deployment ${id} failed (${describeError(err)}), ${pollErrors} of ${MAX_POLL_ERRORS} in a row`);
      if (pollErrors >= MAX_POLL_ERRORS) {
        if (built) {
          io.stderr(`error: could not read deployment ${id}; it is built and is not cancelled: check in Vercel whether production serves it`);
          return EXIT.failed;
        }
        await cancel(id, `error: could not read deployment ${id}`);
        return EXIT.failed;
      }
      continue;
    }
    if (stateOf(deployment) !== lastState) {
      io.stdout(deploymentLine({ ...deployment, id }));
      lastState = stateOf(deployment);
    }
  }
}

/**
 * `main` with SIGINT and SIGTERM turned into its abort signal. A second signal gets the default
 * behaviour (the process ends at once), since the handlers are registered with `once`.
 */
export async function runCli(argv, env, io, deps = {}) {
  const controller = new AbortController();
  const onSignal = (name) => controller.abort(name);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await main(argv, env, io, { ...deps, signal: controller.signal });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2), process.env, {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      // Never print the error itself: it may carry request details.
      console.error("error: unexpected failure");
      process.exitCode = EXIT.failed;
    },
  );
}
