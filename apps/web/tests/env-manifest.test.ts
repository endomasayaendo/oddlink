import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENV_VARIABLE_NAMES } from "@/lib/env";

// The schema in lib/env.ts is the one list of variables the app reads. Every other place that has
// to name them is checked against it here, so a new variable cannot be half added and a removed one
// cannot linger.
//
// scripts/ci-smoke.mjs is not checked: its serverEnv is meant to hold only what production
// requires for that run (DATABASE_CA_CERT is left out on purpose, since ALLOW_LOCAL_PRODUCTION=1
// with a local database lifts it), and which variables are required is decided by the schema.
// The smoke run itself starts `next start` with that env, so a missing required variable already
// fails it in CI with the variable's name.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function readText(path: string): string {
  return readFileSync(`${repoRoot}${path}`, "utf8");
}

/** Variables these files may name although the app does not read them, each with the reason. */
const NOT_READ_BY_THE_APP: Record<string, string> = {
  TEST_DATABASE_URL: "tests only; vitest.config.mts hands it to the app as DATABASE_URL",
  TEST_CLOCK_START: "tests only; read by tests/setup/clock-start.ts",
  DB_NAME: "read by apps/web/docker-compose.yml for the local Postgres container",
  DB_USERNAME: "read by apps/web/docker-compose.yml for the local Postgres container",
  DB_PASSWORD: "read by apps/web/docker-compose.yml for the local Postgres container",
};

/** Schema variables missing from `listed`, and listed names that are neither read nor excused. */
function compare(listed: readonly string[]) {
  return {
    missing: ENV_VARIABLE_NAMES.filter((name) => !listed.includes(name)),
    unknown: [...new Set(listed)].filter(
      (name) => !ENV_VARIABLE_NAMES.includes(name) && !Object.hasOwn(NOT_READ_BY_THE_APP, name),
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
});

describe("turbo.json", () => {
  const tasks = JSON.parse(readText("turbo.json")).tasks;

  // Turborepo drops variables that a task does not list, so a missing one would never reach
  // `pnpm build` / `pnpm dev` from the shell (values in apps/web/.env still would, via Next).
  it.each([
    ["build", "env"],
    ["dev", "passThroughEnv"],
  ])("tasks.%s.%s lists every variable", (task, field) => {
    const listed: unknown = tasks[task]?.[field];
    expect(Array.isArray(listed), `turbo.json tasks.${task}.${field} is not an array`).toBe(true);
    expect(compare(listed as string[])).toEqual(ok);
  });
});

describe("apps/web/.env.example", () => {
  it("declares every variable (commented-out counts)", () => {
    const declared = [
      ...readText("apps/web/.env.example").matchAll(/^#?[ \t]*([A-Z][A-Z0-9_]*)=/gm),
    ].map((match) => match[1]);
    expect(compare(declared)).toEqual(ok);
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
      ...compare(named),
      duplicated: [...new Set(named.filter((name, i) => named.indexOf(name) !== i))],
    }).toEqual({ ...ok, duplicated: [] });
  });
});

describe("apps/web/vitest.config.mts", () => {
  // The config loads apps/web/.env, so a variable it does not pin takes the developer's value in
  // tests (a DATABASE_CA_CERT there would turn on TLS to the local test database). Empty pins it
  // to unset.
  it("pins every variable in test.env", () => {
    const config = readText("apps/web/vitest.config.mts");
    const block = /^ {4}env: \{\n([\s\S]*?)^ {4}\},/m.exec(config)?.[1];
    expect(block, "vitest.config.mts has no test.env block").toBeDefined();
    const pinned = [...block!.matchAll(/^\s*([A-Z][A-Z0-9_]*):/gm)].map((match) => match[1]);
    expect(compare(pinned)).toEqual(ok);
  });
});
