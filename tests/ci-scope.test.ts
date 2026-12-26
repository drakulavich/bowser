// .github/scripts/e2e-scope.sh with a fake gh that runs the script's own --jq on GitHub's answer.
import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../.github/scripts/e2e-scope.sh");
const FILTER = 'while [ "$1" != --jq ]; do shift; done; jq -r "$2" "$(dirname "$0")/answer.json"';

type Changed = { filename: string; previous_filename?: string };

async function scope(event: "pull_request" | "push", files: Changed[], gh = FILTER): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bowser-scope-"));
  try {
    await Bun.write(
      join(dir, "gh"),
      `#!/bin/sh
case "$*" in */commits/*/pulls*) exit 1 ;; esac
${gh}
`,
    );
    await chmod(join(dir, "gh"), 0o755);
    await Bun.write(join(dir, "answer.json"), JSON.stringify(event === "push" ? { files } : files));
    await Bun.write(join(dir, "event.json"), '{"number": 7, "before": "aaa"}');
    await Bun.write(join(dir, "out"), "");
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: event,
      GITHUB_EVENT_PATH: join(dir, "event.json"),
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SHA: "bbb",
      GITHUB_OUTPUT: join(dir, "out"),
    };
    expect(await Bun.spawn([SCRIPT], { env, stdout: "ignore" }).exited).toBe(0);
    return await readFile(join(dir, "out"), "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const changed = (...paths: string[]): Changed[] => paths.map((filename) => ({ filename }));
const docs = (n: number) => changed(...Array.from({ length: n }, (_, i) => `docs/${i}.md`));

describe.each(["pull_request", "push"] as const)("e2e-scope.sh on %s", (event) => {
  test("skips e2e when no changed file can affect it", async () => {
    expect(await scope(event, changed("README.md", "docs/a.png", ".github/workflows/release.yml", "tests/mcp.test.ts"))).toBe("e2e=false\n");
    expect(await scope(event, docs(299))).toBe("e2e=false\n");
  });
  test("runs e2e when the list may be cut", async () => {
    expect(await scope(event, docs(300))).toBe("");
  });
  test("runs e2e when a file was renamed out of src", async () => {
    expect(await scope(event, [{ filename: "docs/old.md", previous_filename: "src/old.ts" }])).toBe("");
  });
  test("runs e2e when the file list cannot be read, or is empty", async () => {
    expect(await scope(event, docs(1), `${FILTER}; exit 1`)).toBe("");
    expect(await scope(event, [])).toBe("");
  });
});

test.each([
  "src/cli.ts",
  "src/notes.md",
  "package.json",
  "bun.lock",
  ".bun-version",
  "tests/e2e-mcp.test.ts",
  "tests/fixtures/a.md",
  ".github/workflows/test.yml",
  ".github/scripts/e2e-scope.sh",
  "new-file",
])("e2e-scope.sh runs e2e when %s changed too", async (path) => {
  expect(await scope("pull_request", changed("README.md", path))).toBe("");
});
