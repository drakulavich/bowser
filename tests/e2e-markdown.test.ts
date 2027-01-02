// End-to-end: `markdown` prints the page as Markdown, from the page's own
// Markdown when it offers some, else converted from the DOM. Spec:
// docs/superpowers/specs/2026-10-05-markdown-command-design.md.
//
// Skipped by default. Run with: BOWSER_E2E=1 bun test tests/e2e-markdown.test.ts
// The claude.ai artifact case also needs BOWSER_E2E_NET=1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CommandContext } from "../src/commands/context.ts";
import { cmdClick, cmdPress } from "../src/commands/interaction.ts";
import { cmdClose, cmdGoto, cmdOpen } from "../src/commands/navigation.ts";
import { cmdEval } from "../src/commands/scripting.ts";
import { cmdMarkdown, cmdSnapshot } from "../src/commands/snapshot.ts";
import { loadState } from "../src/state.ts";
import { waitFor } from "./helpers/daemons.ts";

const E2E = process.env.BOWSER_E2E === "1";
/** Ways a page hides a button, `$`. */
const HIDINGS: Record<string, string> = {
  display: '<span style="display: none">$</span>',
  visibility: '<span style="visibility: hidden">$</span>',
  "aria-hidden": '<span aria-hidden="true">$</span>',
  details: "<details><summary></summary>$</details>",
  size: '<style>.s button { all: unset; display: inline-block; width: 0; height: 0; overflow: hidden }</style><span class="s">$</span>',
};

const runOrSkip = E2E ? describe : describe.skip;
const runOrSkipNet = E2E && process.env.BOWSER_E2E_NET === "1" ? describe : describe.skip;
const FIXTURES = join(import.meta.dir, "fixtures");

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

const TALL = `<!doctype html><title>tall</title><div style="height: 3000px">Top</div><article><p>Far below</p></article>`;
const HIDDEN = `<!doctype html><title>hidden</title><p><code>shown<span hidden>secret</span></code></p><pre>a<span style="display: none">secret</span>b</pre><table><tr hidden><td>secret</td></tr></table><p>after</p>`;
const EDGES =
  "<!doctype html><title>edges</title><main><h2>Heading ref</h2><p><strong>bold </strong>text and <em> it</em>alic</p><table><tr><th>A</th><th>B</th></tr><tr><td>a<br>b</td><td>c</td></tr></table><p><code>a`b</code></p><pre>before\n```\nafter</pre></main>";
const FIDELITY = `<!doctype html><title>Fidelity</title><main>
<p><del>$99</del> <s>old</s> <strike>gone</strike> $49</p>
<table><caption>Prices</caption><tr><th>A</th></tr><tr><td>1</td></tr></table>
<div style="visibility: hidden">hidden parent <span style="visibility: visible">shown child</span></div>
<details><summary>More</summary><p>closed body</p></details>
<details open><summary>Open</summary><p>open body</p></details>
<p># not a heading</p>
<p>1. not a list</p>
<p>- dash and &lt;b&gt;tag</p>
<p>H<sub>2</sub>O x<sup>2</sup></p>
<div class="highlight-python3"><pre>print(1)</pre></div>
<pre><code class="language-js">let a</code></pre>
<p><img src="/a.png" alt="A [b]"> <img src="data:image/png;base64,AAAA" alt="D"></p>
<table><tr><td></td></tr></table>
<div style="white-space: pre">line one
line two</div>
<table><tr><th>Developer</th><td><div>Apple</div></td></tr><tr><th>Engine</th><td><div>WebKit</div></td></tr></table>
</main>`;
const REVIEW = `<!doctype html><title>review</title><main><table><tr><th>Key <details><summary>more</summary>secret</details></th><td><p>v</p></td></tr></table><div style="visibility: hidden"><img alt="hidden" src="h.png"><hr></div><table><tr><th>List</th><td><ul><li>A</li><li>B</li></ul></td></tr><tr><th>Lines</th><td><p>one<br>two</p></td></tr></table><p><img alt="pic" src="image)a.png"> <a href="x)y(z.html">link</a></p></main>`;
// #154: the page structures the 2026-10-14 campaign found misreported (ET-45 to ET-62).
const SPANS = `<!doctype html><title>spans</title><main>
<table><tr><th>Rank</th><th>Building</th><th>Country</th><th colspan="2">Height</th></tr>
<tr><td>1</td><td>Shanghai Tower</td><td rowspan="2">China</td><td>632 m</td><td>2,073 ft</td></tr>
<tr><td>2</td><td>Ping An</td><td>599 m</td><td>1,965 ft</td></tr></table>
<table><tr><td rowspan="2">a</td><td>b</td><td rowspan="2">c</td></tr><tr><td colspan="2">d</td><td>e</td></tr></table>
<table><tr><td rowspan="0">f</td><td>g</td></tr><tr><td>h</td></tr></table>
<table><thead><tr><th rowspan="2">K</th><th>V</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
<table><tr><td rowspan="2">p</td><td>q</td></tr><tr style="display: none"><td>r</td></tr><tr><td>s</td><td>t</td></tr></table>
</main>`;
const DATA = `<!doctype html><title>data</title><main>
<table><tr><th>Name</th><th>Image</th></tr><tr><td>Burj</td><td><div class="center"><img alt="pic" src="/b.png"></div></td></tr></table>
<table><tr><td>a <button style="display: block">toggle</button></td><td>b</td></tr></table>
</main>`;
const GLUED = `<!doctype html><title>glued</title><main>
<div><a href="/g"><span style="display: block">Bloodlines</span><span>What is it?</span></a></div>
<emu-alg><ol><li>If x, then<ol><li>Let y.</li></ol></li><li>Return y.</li></ol></emu-alg>
<div><a href="/issues" style="display: flex"><span>Issues</span><span>(3.6k)</span></a></div>
<p><strong><span style="display: block">Warning</span></strong></p>
</main>`;
const LANGS = `<!doctype html><title>langs</title><main>
<div class="highlight highlight-source-shell"><pre>bun add x</pre></div>
<div class="mw-highlight mw-highlight-lang-python"><pre>print(2)</pre></div>
</main>`;
const LISTS = `<!doctype html><title>lists</title><main>
<ol start="5"><li>five</li><li>six</li></ol>
<ol reversed><li>a</li><li hidden>gone</li><li>b</li></ol>
<ol><li value="10">ten</li><li>eleven</li></ol>
</main>`;
// #154 ET-50: the page's own Markdown, served from another directory than the page.
const GUIDE = "# Guide\n\nSee [the server](/x) and [the spec](https://e.com/q).";
// #154 ET-55 and ET-51.
const TASKS = `<!doctype html><title>tasks</title><main><ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> open</li><li><input type="checkbox" checked hidden> hid</li><li><input type="checkbox" style="display: none"> styled</li><li style="visibility: hidden"><input type="checkbox" checked> gone</li></ul><p><input type="checkbox" checked> outside</p></main>`;
// #134: links with nested marks, an image inside a link, a block link and an in-page jump.
const LINK_TEXT = `<!doctype html><title>links</title><main><p>See <a href="/a">plain</a>, <a href="/b"><strong>bold</strong> and <code>code</code></a> and <a href="#top">top</a>.</p><p><a href="/c"><img src="/i.png" alt="Pic"></a></p><div><a href="/d" style="display: block">Block link</a></div></main>`;
const EMPTY_REGION = `<!doctype html><title>region</title><main><p>Text</p><button aria-label="Empty"></button></main>`;
const ALT = (href: string) => `<!doctype html><title>alt</title><link rel="alternate" type="text/markdown" href="${href}"><main><p>Rendered</p></main>`;

runOrSkip("e2e: markdown", () => {
  const ctx: CommandContext = { session: "markdown", json: false };
  const json: CommandContext = { ...ctx, json: true };
  let tmp: string;
  let origHome: string | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let base: string;
  const hung = Promise.withResolvers<void>();

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-markdown-"));
    process.env.HOME = tmp;
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/fixture.html") return html(await readFile(join(FIXTURES, "markdown.html"), "utf8"));
        if (path === "/watch") return html(await readFile(join(FIXTURES, "youtube-watch.html"), "utf8"));
        if (path === "/no-main.html") {
          const page = await readFile(join(FIXTURES, "markdown.html"), "utf8");
          return html(page.replace("<main>", "<div>").replace("</main>", "</div>"));
        }
        if (path === "/tall.html") return html(TALL);
        if (path === "/hidden.html") return html(HIDDEN);
        if (path === "/edges.html") return html(EDGES);
        if (path === "/alt.html") return html(ALT("/page.md"));
        if (path === "/alt-missing.html") return html(ALT("/missing.md"));
        if (path === "/fidelity.html") return html(FIDELITY);
        if (path === "/review.html") return html(REVIEW);
        const fidelity = {
          "/spans.html": SPANS,
          "/data.html": DATA,
          "/glued.html": GLUED,
          "/langs.html": LANGS,
          "/lists.html": LISTS,
        }[path];
        if (fidelity) return html(fidelity);
        if (path === "/blank.html") return html("<!doctype html><title>Just a moment...</title><main></main>");
        if (path === "/alt-slow.html") return html(ALT("/slow.md"));
        if (path === "/slow.md") {
          await Bun.sleep(20_000);
          return new Response("# Late");
        }
        if (path === "/alt-signin.html") return html(ALT("/private.md"));
        if (path === "/private.md") return Response.redirect("/signin.html", 302);
        if (path === "/signin.html") return html("<!doctype html><title>Sign in</title><form>Sign in</form>");
        if (path === "/alt-shell.html") return html(ALT("/shell.md"));
        if (path === "/shell.md") return html("<!doctype html><div id=root>Loading</div>");
        if (path === "/alert.html")
          return html("<!doctype html><title>alert</title><main><p>Alert page</p></main><script>setTimeout(() => alert('hello'), 300)</script>");
        if (path === "/docs/page.html") return html(ALT("/md/guide.md"));
        if (path === "/md/guide.md") return new Response(GUIDE, { headers: { "content-type": "text/markdown" } });
        if (path === "/tasks.html") return html(TASKS);
        if (path === "/hang.html") {
          hung.resolve();
          await Bun.sleep(60_000);
        }
        if (path === "/late.html")
          return html(
            "<!doctype html><title>late</title><main></main><script>setTimeout(() => (document.querySelector('main').innerHTML = '<p>Rendered late</p>'), 700)</script>",
          );
        if (path.startsWith("/citations/")) {
          const page = await readFile(join(FIXTURES, "chatgpt-citations.html"), "utf8");
          const cites = /<button[^>]*aria-label[^]*?<\/button>/g;
          if (path === "/citations/none") return html(page.replace(cites, ""));
          if (path === "/citations/no-list") return html(page.replace(">Sources</button>", ">Share</button>"));
          if (path === "/citations/disabled-list") return html(page.replace(/<button ([^>]*>Sources<)/, "<button disabled $1"));
          const hidden = HIDINGS[path.replace(/^\/citations\/(list|one)-/, "")];
          if (hidden) {
            const button = path.startsWith("/citations/list-") ? /<button [^>]*>Sources<\/button>/ : /<button[^>]*aria-label[^]*?<\/button>/;
            return html(page.replace(button, (b) => hidden.replace("$", () => b)));
          }
          return html(page);
        }
        if (path === "/links.html") return html(LINK_TEXT);
        if (path === "/empty-region.html") return html(EMPTY_REGION);
        if (path === "/page.md") return new Response("# From source\n\nText.\n", { headers: { "content-type": "text/markdown" } });
        return new Response("not found", { status: 404 });
      },
    });
    base = server.url.toString().replace(/\/$/, "");
  });

  afterAll(async () => {
    try {
      await cmdClose(ctx);
    } catch {}
    void server?.stop(true);
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  describe("citations that are buttons (#345)", () => {
    const TEXT = "Spring caches the context.\n\nReuse helps too.";
    const offer = /\n\n2 citations have no address here: run 'bowser -s=markdown click (e\d+)', then 'bowser -s=markdown markdown' again$/;

    test("the line's click opens the list, and the next read prints every address", async () => {
      await cmdOpen(ctx, `${base}/citations/page`);
      const first = await cmdMarkdown(ctx);
      expect(first.replace(offer, "")).toBe(TEXT);
      await cmdClick(ctx, offer.exec(first)![1]!);
      expect(await cmdMarkdown(ctx)).toBe(
        `${TEXT}\n\n## Sources\n\n- [Auto1 Tech Blog](https://auto1.tech/speedup/?utm_source=chatgpt.com)\n- [docs.spring.io](https://docs.spring.io/caching?utm_source=chatgpt.com)\n- [docs.spring.io](https://docs.spring.io/testing?utm_source=chatgpt.com)\n\n2 citations have no address in the text; the open panel's 3 links are at its end. 'bowser -s=markdown press Escape' closes the panel`,
      );
    });

    test("one citation's panel offers no click, and Escape, which leaves the closed panel in the document, brings the list's ref back", async () => {
      await cmdOpen(ctx, `${base}/citations/page`);
      await cmdSnapshot(ctx);
      const one = (await loadState(ctx.session))!.refs.find((r) => r.name === "Auto1 Tech Blog")!;
      await cmdClick(ctx, one.id);
      expect((await cmdMarkdown(ctx)).split("\n").slice(-3)).toEqual([
        "- [Auto1 Tech Blog](https://auto1.tech/speedup/?utm_source=chatgpt.com)",
        "",
        "2 citations have no address in the text; the open panel's 1 link is at its end. 'bowser -s=markdown press Escape' closes the panel",
      ]);
      await cmdPress(ctx, "Escape");
      const closed = await cmdMarkdown(ctx);
      expect(closed).toMatch(offer);
      expect(closed.replace(offer, "")).toBe(TEXT);
    });

    test.each(["none", "no-list", "disabled-list", ...Object.keys(HIDINGS).map((how) => `list-${how}`)])(
      "no line with %s, in a session and for a URL",
      async (page) => {
        const url = `${base}/citations/${page}`;
        await cmdOpen(ctx, url);
        expect(await cmdMarkdown(ctx)).toBe(TEXT);
        expect(await cmdMarkdown({ session: "default", json: false }, url)).toBe(TEXT);
      },
    );

    test.each(Object.keys(HIDINGS))("a citation hidden by %s is not counted", async (how) => {
      await cmdOpen(ctx, `${base}/citations/one-${how}`);
      expect(await cmdMarkdown(ctx)).toContain("\n\n1 citation has no address here: run ");
    });

    test("a URL read without a session names the page to open", async () => {
      const own: CommandContext = { session: "default", json: false };
      const url = `${base}/citations/page`;
      expect(await cmdMarkdown(own, url)).toBe(`${TEXT}\n\n2 citations have no address here: open the page with 'bowser open', then run 'bowser markdown'`);
    });

    test("no line for a ref's paragraph", async () => {
      await cmdOpen(ctx, `${base}/citations/page`);
      await cmdSnapshot(ctx);
      expect(await cmdMarkdown(ctx, await refOfRole("paragraph"))).toBe("Spring caches the context.");
    });
  });

  const refOfRole = async (role: string): Promise<string> => {
    const r = (await loadState(ctx.session))!.refs.find((x) => x.role === role);
    if (!r) throw new Error(`no ${role} ref in the last snapshot`);
    return r.id;
  };

  describe("markdown <url>, run as its own process", () => {
    const cli = (env: Record<string, string>, url: string) =>
      Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "markdown", url], {
        env: { ...process.env, FORCE_COLOR: "0", ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
    const home = () => mkdtemp(join(tmp, "own-"));
    /** The processes `pid` started. */
    const children = async (pid: number) => {
      const out = await new Response(Bun.spawn(["pgrep", "-P", String(pid)], { stdout: "pipe" }).stdout).text();
      return out.split("\n").filter(Boolean).map(Number);
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    test("prints the page, exits and leaves no session", async () => {
      const dir = await home();
      const p = cli({ HOME: dir }, `${base}/late.html`);
      expect([await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited]).toEqual(["Rendered late\n", "", 0]);
      expect(existsSync(join(dir, ".bowser"))).toBe(false);
    }, 60_000);

    test("killed while the page loads, it takes its browser with it", async () => {
      const p = cli({ HOME: await home() }, `${base}/hang.html`);
      await hung.promise;
      const [holder] = await children(p.pid);
      const host = await children(holder!);
      expect(host).toHaveLength(1);
      p.kill("SIGKILL");
      expect(await waitFor(() => ![holder!, ...host].some(alive))).toBe(true);
    }, 60_000);

    test("a page stuck in a loop fails at the budget and exits 2", async () => {
      const p = cli({ HOME: await home(), BOWSER_OP_TIMEOUT_MS: "1000" }, "data:text/html,<script>for(;;);</script>");
      expect([await new Response(p.stderr).text(), await p.exited]).toEqual(["bowser: 'markdown' timed out after 1000ms (in its 'navigate' step)\n", 2]);
    }, 60_000);
  });

  test("converts <main>: blocks, inline marks, tables, and nothing hidden, interactive or outside <main>", async () => {
    await cmdOpen(ctx, `${base}/fixture.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      [
        "# Title",
        `Plain **bold** and *it* with \`x = 1\`, a [link](${base}/docs) and a jump.`,
        "- One\n- Two\n  - Inner",
        "1. First\n2. Second",
        "| Name | Qty |\n| --- | --- |\n| Apple | 2 |",
        "Layout cell",
        "```\nline 1\n  line 2\n```",
        "> Quoted",
        "---",
        `![Logo](${base}/a.png)`,
        "Email",
        "## Article",
        "Body text.",
      ].join("\n\n"),
    );
  }, 60_000);

  test("hidden text inside code, pre and a table stays out, and an all-hidden table converts to nothing", async () => {
    await cmdGoto(ctx, `${base}/hidden.html`);
    expect(await cmdMarkdown(ctx)).toBe("`shown`\n\n```\nab\n```\n\nafter");
  }, 60_000);

  test("emphasis keeps the spaces at its edges, a <br> in a cell keeps the row, and code fences outgrow the backticks inside", async () => {
    await cmdGoto(ctx, `${base}/edges.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      ["## Heading ref", "**bold** text and *it*alic", "| A | B |\n| --- | --- |\n| a b | c |", "``a`b``", "````\nbefore\n```\nafter\n````"].join("\n\n"),
    );
  }, 60_000);

  test("a ref to a heading keeps the heading's own Markdown", async () => {
    await cmdGoto(ctx, `${base}/edges.html`);
    await cmdSnapshot(ctx);
    expect(await cmdMarkdown(ctx, await refOfRole("heading"))).toBe("## Heading ref");
  }, 60_000);

  test("strikethrough, captions, visibility, details, escaping, sub/sup, code language, images, empty tables, pre-wrapped text, key-value rows", async () => {
    await cmdGoto(ctx, `${base}/fidelity.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      [
        "~~$99~~ ~~old~~ ~~gone~~ $49",
        "Prices",
        "| A |\n| --- |\n| 1 |",
        "shown child",
        "More",
        "Open",
        "open body",
        "\\# not a heading",
        "1\\. not a list",
        "\\- dash and \\<b>tag",
        "H<sub>2</sub>O x<sup>2</sup>",
        "```python3\nprint(1)\n```",
        "```js\nlet a\n```",
        `![A \\[b\\]](${base}/a.png) ![D]()`,
        "line one\nline two",
        "Developer: Apple",
        "Engine: WebKit",
      ].join("\n\n"),
    );
  }, 60_000);

  test("a closed details in a key cell, hidden images and rules, a list as a row's value, and parentheses in URLs", async () => {
    await cmdGoto(ctx, `${base}/review.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      ["Key more: v", "List:", "- A\n- B", "Lines: one two", `![pic](${base}/image%29a.png) [link](${base}/x%29y%28z.html)`].join("\n\n"),
    );
  }, 60_000);

  test("ET-45: a rowspan or colspan cell covers every row and column it spans", async () => {
    await cmdGoto(ctx, `${base}/spans.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      [
        "| Rank | Building | Country | Height | Height |",
        "| --- | --- | --- | --- | --- |",
        "| 1 | Shanghai Tower | China | 632 m | 2,073 ft |",
        "| 2 | Ping An | China | 599 m | 1,965 ft |",
        "",
        // Overlapping spans, an HTML table model error: the earlier cell keeps its slot.
        "| a | b | c |  |",
        "| --- | --- | --- | --- |",
        "| a | d | c | e |",
        "",
        "| f | g |",
        "| --- | --- |",
        "| f | h |",
        "",
        // A rowspan stops at the end of its row group, and a hidden row counts toward it.
        "| K | V |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "| p | q |",
        "| --- | --- |",
        "| s | t |",
      ].join("\n"),
    );
  }, 60_000);

  test("ET-46: a header row of th cells keeps a table with a block in a cell a table, and a block that is not printed does not count", async () => {
    await cmdGoto(ctx, `${base}/data.html`);
    expect(await cmdMarkdown(ctx)).toBe([`| Name | Image |\n| --- | --- |\n| Burj | ![pic](${base}/b.png) |`, "| a | b |\n| --- | --- |"].join("\n\n"));
  }, 60_000);

  test("ET-47, ET-48: block content inside an inline wrapper is separated, and a block link keeps its URL", async () => {
    await cmdGoto(ctx, `${base}/glued.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      [`[Bloodlines What is it?](${base}/g)`, "1. If x, then\n   1. Let y.\n2. Return y.", `[Issues (3.6k)](${base}/issues)`, "**Warning**"].join("\n\n"),
    );
  }, 60_000);

  test("ET-49: GitHub's highlight-source- and MediaWiki's mw-highlight-lang- classes name the fence's language", async () => {
    await cmdGoto(ctx, `${base}/langs.html`);
    expect(await cmdMarkdown(ctx)).toBe("```shell\nbun add x\n```\n\n```python\nprint(2)\n```");
  }, 60_000);

  test("ET-62: an ordered list keeps its start, reversed order and li values", async () => {
    await cmdGoto(ctx, `${base}/lists.html`);
    expect(await cmdMarkdown(ctx)).toBe("5. five\n6. six\n\n2. a\n1. b\n\n10. ten\n11. eleven");
  }, 60_000);

  test("--json carries the page's URL and title", async () => {
    await cmdGoto(ctx, `${base}/fixture.html`);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({
      url: `${base}/fixture.html`,
      title: "Markdown fixture",
    });
  }, 60_000);

  test("an empty result says so, with the page's title and URL", async () => {
    await cmdGoto(ctx, `${base}/blank.html`);
    expect(await cmdMarkdown(ctx)).toBe(`markdown: the page has no text ("Just a moment...", ${base}/blank.html)`);
    expect(JSON.parse(await cmdMarkdown(json))).toEqual({
      markdown: "",
      source: "converted",
      url: `${base}/blank.html`,
      title: "Just a moment...",
    });
  }, 60_000);

  test("without <main>, the whole body is converted", async () => {
    await cmdGoto(ctx, `${base}/no-main.html`);
    const md = await cmdMarkdown(ctx);
    expect(md.startsWith(`[Home](${base}/home) [About](${base}/about)\n\n# Title`)).toBe(true);
    expect(md.endsWith("Body text.\n\nFooter")).toBe(true);
  }, 60_000);

  test("--json names the source", async () => {
    await cmdGoto(ctx, `${base}/fixture.html`);
    const out = JSON.parse(await cmdMarkdown(json));
    expect(out.source).toBe("converted");
    expect(out.markdown.startsWith("# Title\n\n")).toBe(true);
  }, 60_000);

  test("--filename writes the Markdown and answers with the absolute path", async () => {
    await cmdGoto(ctx, `${base}/fixture.html`);
    const file = join(tmp, "page.md");
    expect(await cmdMarkdown(ctx, undefined, { filename: file })).toBe(`wrote ${file}`);
    expect(await readFile(file, "utf8")).toBe(`${await cmdMarkdown(ctx)}\n`);
    expect(JSON.parse(await cmdMarkdown(json, undefined, { filename: file }))).toEqual({
      ok: true,
      filename: file,
      source: "converted",
      url: `${base}/fixture.html`,
      title: "Markdown fixture",
    });
  }, 60_000);

  test("--filename on a page with no text says so, and the file holds only a newline (#154)", async () => {
    await cmdGoto(ctx, "about:blank");
    const file = join(tmp, "empty.md");
    expect(await cmdMarkdown(ctx, undefined, { filename: file })).toBe(`markdown: the page has no text ("", about:blank)\nwrote ${file}`);
    expect(await readFile(file, "utf8")).toBe("\n");
    expect(JSON.parse(await cmdMarkdown(json, undefined, { filename: file }))).toEqual({
      ok: true,
      filename: file,
      source: "converted",
      url: "about:blank",
      title: "",
    });
  }, 60_000);

  test("--filename on a ref with no text names the ref (#154)", async () => {
    await cmdGoto(ctx, `${base}/empty-region.html`);
    await cmdSnapshot(ctx);
    const ref = await refOfRole("button");
    const out = await cmdMarkdown(ctx, ref, { filename: join(tmp, "region.md") });
    expect(out.startsWith(`markdown: ref '${ref}' has no text (`)).toBe(true);
  }, 60_000);

  test("the page's own Markdown with a relative link gives way to the DOM conversion (#154)", async () => {
    await cmdGoto(ctx, `${base}/docs/page.html`);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "Rendered", source: "converted" });
  }, 60_000);

  test("a checkbox in a list item prints its state (#154)", async () => {
    await cmdGoto(ctx, `${base}/tasks.html`);
    expect(await cmdMarkdown(ctx)).toBe("- [x] done\n- [ ] open\n- [x] hid\n- [ ] styled\n\noutside");
  }, 60_000);

  test("--link-text keeps each link's text and marks, drops its URL, and leaves images alone (#134)", async () => {
    await cmdGoto(ctx, `${base}/links.html`);
    expect(await cmdMarkdown(ctx)).toBe(
      [`See [plain](${base}/a), [**bold** and \`code\`](${base}/b) and top.`, `[![Pic](${base}/i.png)](${base}/c)`, `[Block link](${base}/d)`].join("\n\n"),
    );
    expect(await cmdMarkdown(ctx, undefined, { linkText: true })).toBe(
      ["See plain, **bold** and `code` and top.", `![Pic](${base}/i.png)`, "Block link"].join("\n\n"),
    );
  }, 60_000);

  test("a rel=alternate Markdown link is used as is", async () => {
    await cmdGoto(ctx, `${base}/alt.html`);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "# From source\n\nText.", source: "page" });
  }, 60_000);

  test("a rel=alternate link that answers 404 falls back to conversion", async () => {
    await cmdGoto(ctx, `${base}/alt-missing.html`);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "Rendered", source: "converted" });
  }, 60_000);

  test("a rel=alternate link that has not answered by half the budget falls back to conversion", async () => {
    const orig = process.env.BOWSER_OP_TIMEOUT_MS;
    process.env.BOWSER_OP_TIMEOUT_MS = "4000";
    try {
      await cmdGoto(ctx, `${base}/alt-slow.html`);
      const t0 = performance.now();
      expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "Rendered", source: "converted" });
      expect(performance.now() - t0).toBeLessThan(4000);
    } finally {
      if (orig === undefined) delete process.env.BOWSER_OP_TIMEOUT_MS;
      else process.env.BOWSER_OP_TIMEOUT_MS = orig;
    }
  }, 60_000);

  test("with no budget, a rel=alternate link gets 5 s before conversion (ET-61)", async () => {
    const orig = process.env.BOWSER_OP_TIMEOUT_MS;
    process.env.BOWSER_OP_TIMEOUT_MS = "0";
    try {
      await cmdGoto(ctx, `${base}/alt-slow.html`);
      const t0 = performance.now();
      expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "Rendered", source: "converted" });
      expect(performance.now() - t0).toBeLessThan(8000);
    } finally {
      if (orig === undefined) delete process.env.BOWSER_OP_TIMEOUT_MS;
      else process.env.BOWSER_OP_TIMEOUT_MS = orig;
    }
  }, 60_000);

  test("a rel=alternate link that lands on an HTML page falls back to conversion", async () => {
    await cmdGoto(ctx, `${base}/alt-signin.html`);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "Rendered", source: "converted" });
    await cmdGoto(ctx, `${base}/alt-shell.html`);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ markdown: "Rendered", source: "converted" });
  }, 60_000);

  test("a dialog the page opened is reported, under --json and in the text form", async () => {
    await cmdGoto(ctx, `${base}/alert.html`);
    await Bun.sleep(600);
    expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({
      markdown: "Alert page",
      source: "converted",
      dialogs: [{ type: "alert", message: "hello", state: "dismissed" }],
    });
    await cmdGoto(ctx, `${base}/alert.html`);
    await Bun.sleep(600);
    expect(await cmdMarkdown(ctx)).toBe('Alert page\n### Modal state\n- ["alert" dialog with message "hello"]: dismissed');
  }, 60_000);

  test("a ref converts only its element", async () => {
    await cmdGoto(ctx, `${base}/fixture.html`);
    await cmdSnapshot(ctx);
    expect(await cmdMarkdown(ctx, await refOfRole("article"))).toBe("## Article\n\nBody text.");
  }, 60_000);

  test("a ref below the fold is read without scrolling the page", async () => {
    await cmdGoto(ctx, `${base}/tall.html`);
    await cmdSnapshot(ctx);
    expect(await cmdMarkdown(ctx, await refOfRole("article"))).toBe("Far below");
    expect(await cmdEval(ctx, "String(window.scrollY)")).toBe("0");
  }, 60_000);

  test("a ref from before a goto is refused", async () => {
    await cmdGoto(ctx, `${base}/fixture.html`);
    await cmdSnapshot(ctx);
    const ref = await refOfRole("article");
    await cmdGoto(ctx, `${base}/fixture.html`);
    await expect(cmdMarkdown(ctx, ref)).rejects.toThrow(`ref '${ref}' is from a page that is no longer loaded; take a new snapshot`);
  }, 60_000);
  describe("a YouTube video gives its transcript (#223)", () => {
    const watch = (kase?: string) => `${base}/watch?v=abc123def45${kase ? `&case=${kase}` : ""}`;
    const withBudget = async <T>(ms: string, run: () => Promise<T>): Promise<T> => {
      const orig = process.env.BOWSER_OP_TIMEOUT_MS;
      process.env.BOWSER_OP_TIMEOUT_MS = ms;
      try {
        return await run();
      } finally {
        if (orig === undefined) delete process.env.BOWSER_OP_TIMEOUT_MS;
        else process.env.BOWSER_OP_TIMEOUT_MS = orig;
      }
    };

    // As in `bowser mcp`, whose process goes on: closing the view alone left a looping page at 100% CPU.
    test("markdown <url> in a process that lives on ends its browser, after a read and after a timeout", async () => {
      const started = async () =>
        (await new Response(Bun.spawn(["pgrep", "-P", String(process.pid), "-f", "own-browser-main"], { stdout: "pipe" }).stdout).text()).trim();
      const own: CommandContext = { session: "default", json: false, command: "markdown" };
      expect(await cmdMarkdown(own, `${base}/late.html`)).toBe("Rendered late");
      expect(await waitFor(async () => (await started()) === "")).toBe(true);
      await withBudget("1000", async () => {
        const read = cmdMarkdown(own, "data:text/html,<script>for(;;);</script>");
        expect(await waitFor(async () => (await started()) !== "")).toBe(true);
        await expect(read).rejects.toThrow("'markdown' timed out after 1000ms");
      });
      expect(await waitFor(async () => (await started()) === "")).toBe(true);
    }, 60_000);
    const clicks = async () => JSON.parse(await cmdEval(ctx, "JSON.stringify(window.clicks)"));

    test("the transcript, in 30-second paragraphs with one-line segments", async () => {
      await cmdGoto(ctx, watch());
      expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({
        source: "transcript",
        markdown: "# Fixture video\nhttps://youtu.be/abc123def45 · English (auto-generated)\n\n[0:01] Hello there # boom\n\n[0:31] a - b",
      });
      expect(await clicks()).toEqual({ expand: 1, transcript: 1 });
    }, 60_000);

    test("no caption tracks: the page converted, at once", async () => {
      await cmdGoto(ctx, watch("notracks"));
      const t0 = performance.now();
      expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({ source: "converted" });
      expect(performance.now() - t0).toBeLessThan(1000);
    }, 60_000);

    test("captions that never load: exit 2 within the budget's half", async () => {
      await cmdGoto(ctx, watch("never"));
      await withBudget("2000", async () => {
        await expect(cmdMarkdown(json)).rejects.toThrow(`markdown: the transcript of ${watch("never")} did not load within 1000ms`);
      });
    }, 60_000);

    test("budget 0: the wait still ends, at 5000ms", async () => {
      await cmdGoto(ctx, watch("never"));
      const t0 = performance.now();
      await withBudget("0", async () => {
        await expect(cmdMarkdown(json)).rejects.toThrow("did not load within 5000ms");
      });
      expect(performance.now() - t0).toBeLessThan(6000);
    }, 60_000);

    test("the previous video's segments under a hidden panel are not read", async () => {
      await cmdGoto(ctx, watch("stale"));
      const out = JSON.parse(await cmdMarkdown(json));
      expect(out.source).toBe("transcript");
      expect(out.markdown).toContain("[0:01] Hello there");
      expect(out.markdown).not.toContain("PREVIOUS VIDEO");
    }, 60_000);

    test("old segments that never leave: exit 2, and their text is nowhere", async () => {
      await cmdGoto(ctx, watch("stale-forever"));
      const err = await withBudget("2000", () => cmdMarkdown(json).catch((e: Error) => e));
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(`markdown: the transcript of ${watch("stale-forever")} did not load within 1000ms`);
    }, 60_000);

    test("an expanded panel is read as is, without clicking", async () => {
      await cmdGoto(ctx, watch("expanded"));
      expect(JSON.parse(await cmdMarkdown(json)).markdown).toBe(
        "# Fixture video\nhttps://youtu.be/abc123def45 · English (auto-generated)\n\n[0:05] Already open",
      );
      expect(await clicks()).toEqual({ expand: 0, transcript: 0 });
    }, 60_000);

    test("a description already open is not clicked again", async () => {
      await cmdGoto(ctx, watch("desc-open"));
      expect(JSON.parse(await cmdMarkdown(json)).source).toBe("transcript");
      expect(await clicks()).toEqual({ expand: 0, transcript: 1 });
    }, 60_000);

    test("a timestamp lower than the paragraph start opens a new paragraph", async () => {
      await cmdGoto(ctx, watch("rewind"));
      expect(JSON.parse(await cmdMarkdown(json)).markdown).toBe(
        "# Fixture video\nhttps://youtu.be/abc123def45 · English (auto-generated)\n\n[0:01] one\n\n[0:40] two\n\n[0:10] three",
      );
    }, 60_000);

    test("a player that boots after load is waited for", async () => {
      await cmdGoto(ctx, watch("late-player"));
      expect(JSON.parse(await cmdMarkdown(json)).source).toBe("transcript");
    }, 60_000);

    test('the "In this video" panel gives the transcript, without its chapters (#318)', async () => {
      await cmdGoto(ctx, watch("modern"));
      expect(JSON.parse(await cmdMarkdown(json))).toMatchObject({
        source: "transcript",
        markdown: "# Fixture video\nhttps://youtu.be/abc123def45\n\n[0:13] Hey, what's up? my name is Scott\n\n[1:02:03] bye",
      });
      expect(await clicks()).toEqual({ expand: 1, transcript: 1 });
    }, 60_000);

    test("right after an in-page navigation, the previous video's open panel is not read (#320)", async () => {
      await cmdGoto(ctx, watch("modern-nav"));
      expect(JSON.parse(await cmdMarkdown(json)).markdown).toBe(
        "# Fixture video\nhttps://youtu.be/abc123def45\n\n[0:13] Hey, what's up? my name is Scott\n\n[1:02:03] bye",
      );
    }, 60_000);

    test("a page that never names the new video: exit 2 within the budget's half, not a converted page (#320)", async () => {
      await cmdGoto(ctx, watch("modern-nav-stuck"));
      await withBudget("2000", async () => {
        await expect(cmdMarkdown(json)).rejects.toThrow(`markdown: the transcript of ${watch("modern-nav-stuck")} did not load within 1000ms`);
      });
    }, 60_000);

    test('a closed "In this video" panel is opened again, not waited out (#318)', async () => {
      await cmdGoto(ctx, watch("modern-closed"));
      expect(JSON.parse(await cmdMarkdown(json)).markdown).toBe(
        "# Fixture video\nhttps://youtu.be/abc123def45\n\n[0:13] Hey, what's up? my name is Scott\n\n[1:02:03] bye",
      );
      expect(await clicks()).toEqual({ expand: 1, transcript: 1 });
    }, 60_000);
  });
});

runOrSkipNet("e2e: markdown on a claude.ai artifact", () => {
  const ctx: CommandContext = { session: "markdown-net", json: true };
  let tmp: string;
  let origHome: string | undefined;

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-markdown-net-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    try {
      await cmdClose(ctx);
    } catch {}
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  test("the artifact's own Markdown comes back, not a conversion", async () => {
    await cmdOpen(ctx, "https://claude.ai/public/artifacts/d151f8dc-115f-4017-92f9-658407643389");
    const out = JSON.parse(await cmdMarkdown(ctx));
    expect(out.source).toBe("page");
    expect(out.markdown.startsWith("# Aqara W400")).toBe(true);
  }, 60_000);

  test("bun.com's relative links give way to the DOM conversion, with the site's real addresses (#154)", async () => {
    await cmdOpen(ctx, "https://bun.com/docs/runtime/http/server");
    const out = JSON.parse(await cmdMarkdown(ctx));
    expect(out.source).toBe("converted");
    expect(out.markdown.match(/\]\((?![a-z][a-z0-9+.-]*:|#)/gi)).toBeNull();
    expect(out.markdown).toContain("(https://bun.com/docs/bundler)");
  }, 60_000);

  test("a GitHub task list keeps its state (#154)", async () => {
    await cmdOpen(ctx, "https://github.com/drakulavich/bowser/issues/140");
    // GitHub serves two task-list markups; in one the task text is a block after the checkbox.
    expect(JSON.parse(await cmdMarkdown(ctx)).markdown).toMatch(/\[ \]\s+S2-2/);
  }, 60_000);

  test("a YouTube video gives its transcript (#223)", async () => {
    await cmdOpen(ctx, "https://www.youtube.com/watch?v=4UtrRVtUN_g");
    const out = JSON.parse(await cmdMarkdown(ctx));
    expect(out.source).toBe("transcript");
    const lines = out.markdown.split("\n");
    expect(lines.slice(0, 2)).toEqual(["# How to Build an AI Code Review Agent - Daksh Gupta, Greptile", "https://youtu.be/4UtrRVtUN_g"]);
    const paras = lines.filter((l: string) => /^\[\d+:\d\d\] /.test(l));
    expect(paras.length).toBeGreaterThanOrEqual(30);
    const starts = paras.map((l: string) =>
      l
        .slice(1, l.indexOf("]"))
        .split(":")
        .reduce((a: number, v: string) => a * 60 + Number(v), 0),
    );
    expect(starts).toEqual([...starts].sort((a: number, b: number) => a - b));
    expect(new Set(starts).size).toBe(starts.length);
    expect(Math.max(...paras.map((l: string) => l.length))).toBeLessThan(3000);
  }, 60_000);
});
