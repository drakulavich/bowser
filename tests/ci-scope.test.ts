// .github/scripts/e2e-scope.sh with a fake gh that answers a PR's file list.
import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../.github/scripts/e2e-scope.sh");

async function scope(gh: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bowser-scope-"));
  try {
    await Bun.write(join(dir, "gh"), `#!/bin/sh\n${gh}\n`);
    await chmod(join(dir, "gh"), 0o755);
    await Bun.write(join(dir, "event.json"), '{"number": 7}');
    await Bun.write(join(dir, "out"), "");
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: join(dir, "event.json"),
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SHA: "abc",
      GITHUB_OUTPUT: join(dir, "out"),
    };
    expect(await Bun.spawn([SCRIPT], { env, stdout: "ignore" }).exited).toBe(0);
    return await readFile(join(dir, "out"), "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const files = (...paths: string[]) => scope(`printf '%s\\n' ${paths.join(" ")}`);

describe("e2e-scope.sh", () => {
  test("skips e2e when no changed file can affect it", async () => {
    expect(await files("README.md", "docs/a.png", ".github/workflows/release.yml", "tests/mcp.test.ts")).toBe("e2e=false\n");
  });
  test.each([
    "src/cli.ts",
    "package.json",
    "bun.lock",
    ".bun-version",
    "tests/e2e-mcp.test.ts",
    "tests/fixtures/a.md",
    ".github/workflows/test.yml",
    "new-file",
  ])("runs e2e when %s changed too", async (path) => {
    expect(await files("README.md", path)).toBe("");
  });
  test("runs e2e when the file list cannot be read", async () => {
    expect(await scope("echo README.md; exit 1")).toBe("");
    expect(await scope("exit 0")).toBe("");
  });
});
