// .github/scripts/e2e-scope.sh with a fake gh that runs the script's own --jq on GitHub's answer.
import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../.github/scripts/e2e-scope.sh");
const FILTER = 'while [ "$1" != --jq ]; do shift; done; jq -r "$2" "$(dirname "$0")/answer.json"';

type Changed = { filename: string; previous_filename?: string };

async function scope(
  event: "pull_request" | "push",
  files: Changed[],
  gh = FILTER,
  noPull = 'case "$*" in */commits/*/pulls*) exit 1 ;; esac',
  status = "ahead",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bowser-scope-"));
  try {
    await Bun.write(
      join(dir, "gh"),
      `#!/bin/sh
${noPull}
${gh}
`,
    );
    await chmod(join(dir, "gh"), 0o755);
    await Bun.write(join(dir, "answer.json"), JSON.stringify(event === "push" ? { status, files } : files));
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
  ".github/workflows/actions.lock",
  ".github/scripts/e2e-scope.sh",
  "new-file",
])("e2e-scope.sh runs e2e when %s changed too", async (path) => {
  expect(await scope("pull_request", changed("README.md", path))).toBe("");
});

test("e2e-scope.sh runs e2e on a forced push", async () => {
  expect(await scope("push", docs(1), undefined, undefined, "diverged")).toBe("");
});

describe("e2e-scope.sh on a push of a merged PR", () => {
  type Answers = { merged?: string; tested?: string; checks?: { conclusion: string; app?: { slug: string } }[] };
  // The push changes src/cli.ts, so only the PR's own result can skip e2e.
  const push = ({ merged = "tree1", tested = "tree1", checks = [{ conclusion: "success" }] }: Answers, broken = "none") => {
    const answers = {
      pulls: [{ merged_at: "2026-12-26T00:00:00Z", head: { sha: "head1" } }],
      merged: { tree: { sha: merged } },
      tested: { tree: { sha: tested } },
      checks: { check_runs: checks.map((c) => ({ app: { slug: "github-actions" }, ...c })) },
      compare: { status: "ahead", files: changed("src/cli.ts") },
    };
    return scope(
      "push",
      [],
      `case "$*" in
  */commits/bbb/pulls*) key=pulls ;;
  */git/commits/bbb*) key=merged ;;
  */git/commits/head1*) key=tested ;;
  */commits/head1/check-runs*) key=checks ;;
  *) key=compare ;;
esac
[ "$key" != ${broken} ] || exit 1
while [ "$1" != --jq ]; do shift; done
printf '%s' '${JSON.stringify(answers)}' | jq ".$key" | jq -r "$2"`,
      "",
    );
  };

  test("skips e2e when the PR passed it on the same tree", async () => {
    expect(await push({})).toBe("e2e=false\n");
    expect(await push({ checks: [{ conclusion: "skipped" }, { conclusion: "success" }] })).toBe("e2e=false\n");
  });
  test("runs e2e when main's tree is not the one the PR tested", async () => {
    expect(await push({ merged: "tree2" })).toBe("");
  });
  test.each([
    ["failed", [{ conclusion: "success" }, { conclusion: "failure" }]],
    ["only skipped", [{ conclusion: "skipped" }]],
    ["missing", []],
    ["from another app", [{ conclusion: "success", app: { slug: "other" } }]],
  ])("runs e2e when the PR's check is %s", async (_, checks) => {
    expect(await push({ checks })).toBe("");
  });
  test.each(["pulls", "merged", "tested", "checks"])("runs e2e when GitHub does not answer: %s", async (key) => {
    expect(await push({}, key)).toBe("");
  });
});
