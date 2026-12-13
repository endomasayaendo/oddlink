// Deploys one exact commit to Vercel production through the REST API, then waits for the build:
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
// - POST  /v13/deployments                 create (body: name, project, target, gitSource)
// - GET   /v13/deployments/{idOrUrl}       read readyState / readySubstate while it builds
// - PATCH /v12/deployments/{id}/cancel     stop a build we gave up on, so it can never go live later
// Each takes `?teamId=` for a project owned by a team, and `Authorization: Bearer <token>`.
//
// Output is the deployment's id, state and URL only. The token is never printed; for an API error,
// Vercel's error code and message are, which name no credentials.
import { pathToFileURL } from "node:url";

export const EXIT = { ok: 0, failed: 1, usage: 2 };
export const API_BASE = "https://api.vercel.com";
export const USAGE =
  "usage: VERCEL_TOKEN=… VERCEL_PROJECT_ID=… [VERCEL_TEAM_ID=…] node scripts/vercel-deploy.mjs " +
  "--project-name <name> --repo-id <id> --sha <commit> [--ref main] [--timeout-seconds 900] [--poll-seconds 10]";

const REQUEST_TIMEOUT_MS = 30_000;
/** Consecutive failed status reads tolerated while polling (network errors, 5xx, 429). */
const MAX_POLL_ERRORS = 5;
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

function deploymentLine(deployment) {
  const url = typeof deployment.url === "string" && deployment.url ? ` https://${deployment.url}` : "";
  return `deployment ${deployment.id}: ${deployment.readyState ?? "unknown"}${url}`;
}

export async function main(argv, env, io, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const apiBase = deps.apiBase ?? API_BASE;

  const run = parseArgs(argv, env);
  if (run.kind === "usage_error") {
    io.stderr(`error: ${run.message}`);
    io.stderr(USAGE);
    return EXIT.usage;
  }

  async function api(method, path, body) {
    const url = new URL(path, apiBase);
    if (run.teamId) url.searchParams.set("teamId", run.teamId);
    const response = await fetchFn(url, {
      method,
      headers: { Authorization: `Bearer ${run.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

  async function cancel(id, why) {
    try {
      const cancelled = await api("PATCH", `/v12/deployments/${encodeURIComponent(id)}/cancel`);
      io.stderr(`${why}; cancelled deployment ${id} (now ${cancelled.readyState ?? "unknown"}), so it cannot go live later`);
    } catch (err) {
      io.stderr(
        `${why}; cancelling deployment ${id} failed (${describeError(err)}). Check it in the Vercel dashboard and cancel it there if it is still building`,
      );
    }
  }

  io.stdout(`creating a production deployment of ${run.sha} (ref ${run.ref})`);
  let created;
  try {
    created = await api("POST", "/v13/deployments", deploymentBody(run));
  } catch (err) {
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
  const reportedSha = created.meta?.githubCommitSha;
  if (typeof reportedSha === "string" && reportedSha !== run.sha) {
    await cancel(id, `error: Vercel is building commit ${reportedSha}, not ${run.sha}`);
    return EXIT.failed;
  }

  const deadline = now() + run.timeoutMs;
  let deployment = created;
  let lastState = created.readyState;
  let pollErrors = 0;
  while (!(deployment.readyState === "READY" || FAILED_STATES.has(deployment.readyState))) {
    if (deployment.readyState === "BLOCKED") {
      await cancel(id, `error: deployment ${id} is BLOCKED (on the Hobby plan, check that the commit author is the Vercel account's owner)`);
      return EXIT.failed;
    }
    if (deployment.readyState !== undefined && !BUILDING_STATES.has(deployment.readyState)) {
      io.stderr(`deployment ${id}: unexpected state ${deployment.readyState}; still waiting`);
    }
    if (now() >= deadline) {
      await cancel(id, `error: deployment ${id} was not ready after ${run.timeoutMs / 1000}s (last state ${deployment.readyState ?? "unknown"})`);
      return EXIT.failed;
    }
    await sleep(run.pollMs);
    try {
      deployment = await api("GET", `/v13/deployments/${encodeURIComponent(id)}`);
      pollErrors = 0;
    } catch (err) {
      pollErrors++;
      io.stderr(`reading deployment ${id} failed (${describeError(err)}), ${pollErrors} of ${MAX_POLL_ERRORS} in a row`);
      if (pollErrors >= MAX_POLL_ERRORS) {
        await cancel(id, `error: could not read deployment ${id}`);
        return EXIT.failed;
      }
      continue;
    }
    if (deployment.readyState !== lastState) {
      io.stdout(deploymentLine({ ...deployment, id }));
      lastState = deployment.readyState;
    }
  }

  if (FAILED_STATES.has(deployment.readyState)) {
    const code = typeof deployment.errorCode === "string" ? ` (${deployment.errorCode})` : "";
    io.stderr(`error: deployment ${id} ended ${deployment.readyState}${code}; production still serves the previous deployment`);
    return EXIT.failed;
  }
  const substate = deployment.readySubstate ?? "unknown";
  io.stdout(`deployment ${id} is READY (readySubstate: ${substate})`);
  if (substate === "STAGED") {
    io.stderr(
      `warning: deployment ${id} is built but STAGED: production does not serve it until it is promoted (Vercel → Deployments → Promote)`,
    );
  }
  return EXIT.ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env, {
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
