import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ENV_VARIABLE_NAMES, envVariableNames, type EnvMode } from "@/lib/env";

// The schema in lib/env.ts is the one list of variables the app reads. Every other place that has
// to name them is checked against it here, so a new variable cannot be half added and a removed one
// cannot linger.
//
// scripts/verify.mjs is not checked here because it holds no list of its own: its build stage blanks
// every name in turbo.json's tasks.build.env (to build with no app env, like CI), and that list is
// checked below to match the schema exactly.
//
// scripts/ci-smoke.mjs is not checked: its serverEnv is meant to hold only what production
// requires for that run (DATABASE_CA_CERT is left out on purpose, since ALLOW_LOCAL_PRODUCTION=1
// with a local database lifts it), and which variables are required is decided by the schema.
// The smoke run itself starts `next start` with that env, so a missing required variable already
// fails it in CI with the variable's name.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** A repository file as text, with CRLF line endings read as LF. */
function readText(path: string): string {
  return readFileSync(`${repoRoot}${path}`, "utf8").replace(/\r\n/g, "\n");
}

/**
 * Variables that documentation (.env.example, the README) may name although the app does not read
 * them, each with the reason. The lists that configure the app's tasks (turbo.json build/dev and
 * the test.env of vitest.config.mts) may not name them.
 */
const NOT_READ_BY_THE_APP: Record<string, string> = {
  TEST_DATABASE_URL: "tests only; vitest.config.mts hands it to the app as DATABASE_URL",
  TEST_CLOCK_START: "tests only; read by tests/setup/clock-start.ts",
  DB_NAME: "read by apps/web/docker-compose.yml for the local Postgres container",
  DB_USERNAME: "read by apps/web/docker-compose.yml for the local Postgres container",
  DB_PASSWORD: "read by apps/web/docker-compose.yml for the local Postgres container",
};

const NONE: Record<string, string> = {};

/** Schema variables missing from `listed`, and listed names that are neither read nor `excused`. */
function compare(listed: readonly string[], excused: Record<string, string>) {
  return {
    missing: ENV_VARIABLE_NAMES.filter((name) => !listed.includes(name)),
    unknown: [...new Set(listed)].filter(
      (name) => !ENV_VARIABLE_NAMES.includes(name) && !Object.hasOwn(excused, name),
    ),
  };
}

const ok = { missing: [], unknown: [] };

describe("the environment variable list", () => {
  it("comes from the schema and does not overlap the exclusions", () => {
    expect(ENV_VARIABLE_NAMES).toContain("BASE_URL");
    expect(ENV_VARIABLE_NAMES).toContain("ALLOW_LOCAL_PRODUCTION");
    expect(ENV_VARIABLE_NAMES.filter((name) => Object.hasOwn(NOT_READ_BY_THE_APP, name))).toEqual(
      [],
    );
  });

  // ENV_VARIABLE_NAMES is taken from one schema; parseEnv reads the keys of whichever schema the
  // mode and context select, so they all have to agree.
  const modes: EnvMode[] = ["build", "runtime", "lenient"];
  const flags = [false, true];
  const combinations = modes.flatMap((mode) =>
    flags.flatMap((onVercel) =>
      flags.flatMap((allowLocal) =>
        flags.map((caOptional) => ({ mode, context: { onVercel, allowLocal, caOptional } })),
      ),
    ),
  );
  it.each(combinations)("is the same for $mode with $context", ({ mode, context }) => {
    expect(envVariableNames(mode, context)).toEqual(ENV_VARIABLE_NAMES);
  });
});

describe("turbo.json", () => {
  const tasks = JSON.parse(readText("turbo.json")).tasks;

  // Turborepo drops variables that a task does not list, so a missing one would never reach
  // `pnpm build` / `pnpm dev` from the shell (values in apps/web/.env still would, via Next).
  // scripts/verify.mjs also blanks every name in build.env for its build stage.
  it.each([
    ["build", "env"],
    ["dev", "passThroughEnv"],
  ])("tasks.%s.%s lists exactly the schema's variables", (task, field) => {
    const listed: unknown = tasks[task]?.[field];
    expect(Array.isArray(listed), `turbo.json tasks.${task}.${field} is not an array`).toBe(true);
    expect(compare(listed as string[], NONE)).toEqual(ok);
  });
});

describe("apps/web/.env.example", () => {
  it("declares every variable (commented-out counts)", () => {
    // Only assignment lines count, `NAME=value` or `# NAME=value` with a value without spaces, so
    // a variable named in a prose comment does not count as declared.
    const declared = [
      ...readText("apps/web/.env.example").matchAll(/^(?:#[ \t]*)?([A-Z][A-Z0-9_]*)=\S*$/gm),
    ].map((match) => match[1]);
    expect(compare(declared, NOT_READ_BY_THE_APP)).toEqual(ok);
  });
});

describe("README", () => {
  it("has exactly one row per variable in the Environment Variables table", () => {
    const readme = readText("README.md");
    const section = /^## Environment Variables\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readme)?.[1];
    expect(section, "README has no ## Environment Variables section").toBeDefined();
    const rows = section!.split("\n").filter((line) => /^\|\s*`/.test(line));
    expect(rows.length, "the Environment Variables table has no rows").toBeGreaterThan(0);
    // A row's first cell may name several variables (`DB_NAME` / `DB_USERNAME` / …).
    const named = rows.flatMap((row) =>
      [...row.split("|")[1].matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1]),
    );
    expect({
      ...compare(named, NOT_READ_BY_THE_APP),
      duplicated: [...new Set(named.filter((name, i) => named.indexOf(name) !== i))],
    }).toEqual({ ...ok, duplicated: [] });
  });
});

describe("apps/web/vitest.config.mts", () => {
  // The config loads apps/web/.env, so a variable it does not pin takes the developer's value in
  // tests (a DATABASE_CA_CERT there would turn on TLS to the local test database). Empty pins it
  // to unset.
  it("pins every variable in test.env, and nothing else", async () => {
    // Importing the config runs its top level, which loads apps/web/.env into process.env; keep
    // that from touching this worker's environment.
    const loadEnvFile = vi.spyOn(process, "loadEnvFile").mockImplementation(() => {});
    try {
      // `.mjs` is how TypeScript names the `.mts` file in an import.
      const { default: config } = await import("../vitest.config.mjs");
      const env = config.test?.env;
      expect(env, "vitest.config.mts has no test.env").toBeDefined();
      expect(compare(Object.keys(env!), NONE)).toEqual(ok);
    } finally {
      loadEnvFile.mockRestore();
    }
  });
});
