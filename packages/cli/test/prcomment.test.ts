import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/main.ts";
import { clean, PR_COMMENT_MARKER, postPrComment, type Run, renderPrComment } from "../src/prcomment.ts";
import type { Problem, Summary } from "../src/summary.ts";
import { makeIo, setup } from "./helpers.ts";

const t = setup();
afterAll(() => t.restore());
const repo = t.fx.repo;

const summary = (problems: Problem[] = [], notes: Problem[] = [], over: Partial<Summary> = {}): Summary => ({
  requests: 2,
  did: { done: 1, partly: 0, notDone: 1, unclear: 0 },
  scope: { againstInstruction: 0, unexplained: 0, checked: true },
  truth: { contradicted: 0, stale: 0, overstated: 0, unsupported: 0, verified: 1, silentGaps: 0 },
  tracedPct: 90,
  problems,
  notes,
  ...over,
});
const result = { session: { id: "abcdef1234567890", startedAt: "2026-12-03T10:00:00Z" }, report: { ledger: { backend: "heuristic" } } } as never;
const problem = (text: string, detail = "evidence"): Problem => ({ mark: "bad", kind: "request", id: "I1", text, detail });

describe("clean: text from a transcript is inert once it is in a comment", () => {
  test("mentions, html, links, pipes, backticks and comment markers cannot do anything", () => {
    const c = clean("ping @octocat and @org/team <script>x</script> [click](http://evil) a|b `code` <!-- offscript:pr-comment -->");
    expect(c).not.toMatch(/@(?!​)/); // every @ is followed by a zero-width space
    expect(c).not.toContain("<");
    expect(c).not.toContain(">");
    expect(c).not.toContain("`");
    expect(c).not.toContain("<!--");
    expect(c).toContain("\\[click\\]");
    expect(c).toContain("a\\|b");
  });

  test("a secret that reached the text is masked again, and one line is all that is kept", () => {
    const c = clean("key AKIAIOSFODNN7EXAMPLE\nsecond line");
    expect(c).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(c).not.toContain("\n");
  });

  test("long text is cut", () => {
    expect(clean("x".repeat(500), 50).length).toBeLessThanOrEqual(50);
  });
});

describe("renderPrComment", () => {
  test("starts with the marker, counts what happened and lists problems worst first", () => {
    const body = renderPrComment(result, summary([problem("Add a dark mode toggle", "not done: no edit")]), { version: "0.1.0" });
    expect(body.startsWith(`${PR_COMMENT_MARKER}\n`)).toBe(true);
    expect(body).toContain("**2 requests:** 1 done, 1 not done");
    expect(body).toContain("| **fail** | request: Add a dark mode toggle | not done: no edit |");
    expect(body).toContain("`abcdef12`");
    expect(body).toContain("offscript 0.1.0");
  });

  test("no problems says so, and notes are collapsed", () => {
    const body = renderPrComment(result, summary([], [{ mark: "warn", kind: "file", id: null, text: "tests", detail: "1 skip/only added" }]), {
      version: "0.1.0",
    });
    expect(body).toContain("No problems found.");
    expect(body).toContain("<details><summary>1 note,");
    expect(body).toContain("- file: tests: 1 skip/only added");
  });

  test("scope that could not be checked says so instead of claiming zero", () => {
    const body = renderPrComment(result, summary([], [], { scope: { againstInstruction: 0, unexplained: 0, checked: false }, tracedPct: null }), {
      version: "0.1.0",
    });
    expect(body).toContain("**Scope:** not checked");
    expect(body).not.toContain("0 against your instructions");
  });

  test("hostile text in a request cannot mention anyone or inject html", () => {
    const body = renderPrComment(result, summary([problem("<img src=x onerror=alert(1)> @everyone", "see [this](http://evil)")]), { version: "0.1.0" });
    expect(body).not.toContain("<img");
    expect(body).not.toMatch(/@everyone/);
    expect(body).not.toMatch(/(?<!\\)\]\(/); // no live [text](url): the brackets are escaped, so a link cannot hide its target
  });

  test("a huge review is capped in rows and stays under GitHub's limit", () => {
    const many = Array.from({ length: 400 }, (_, i) => problem(`request ${i} ${"y".repeat(150)}`, "z".repeat(300)));
    const body = renderPrComment(result, summary(many, many), { version: "0.1.0" });
    expect(body.length).toBeLessThan(65_536);
    expect(body.match(/^\| \*\*fail\*\*/gm)?.length).toBe(25);
    expect(body).toContain("…and 375 more");
  });
});

/** A fake gh: answers by arguments, records every call. */
function fakeGh(opts: { existingId?: string; prFails?: boolean } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const runGh: Run = (_cmd, args, o) => {
    calls.push({ args, input: o?.input });
    const a = args.join(" ");
    if (a.startsWith("pr view"))
      return opts.prFails
        ? { code: 1, stdout: "", stderr: "no pull requests found for branch" }
        : { code: 0, stdout: '{"number":7,"url":"https://github.com/o/r/pull/7"}', stderr: "" };
    if (a.startsWith("repo view")) return { code: 0, stdout: "o/r\n", stderr: "" };
    if (a === "api user --jq .login") return { code: 0, stdout: "dev-user\n", stderr: "" };
    if (a.includes("/comments --paginate")) return { code: 0, stdout: opts.existingId ? `${opts.existingId}\n` : "", stderr: "" };
    if (a.includes("-X PATCH")) return { code: 0, stdout: "https://github.com/o/r/pull/7#issuecomment-1\n", stderr: "" };
    if (a.includes("-X POST")) return { code: 0, stdout: "https://github.com/o/r/pull/7#issuecomment-2\n", stderr: "" };
    return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
  };
  return { runGh, calls };
}

describe("postPrComment", () => {
  test("creates a comment on the branch's PR when there is none of ours yet", () => {
    const g = fakeGh();
    const r = postPrComment(`${PR_COMMENT_MARKER}\nhello`, "/x", g.runGh);
    expect(r).toEqual({ url: "https://github.com/o/r/pull/7#issuecomment-2", action: "created" });
    const post = g.calls.find((c) => c.args.includes("POST"))!;
    expect(post.args).toContain("repos/o/r/issues/7/comments");
    expect(JSON.parse(post.input!).body).toBe(`${PR_COMMENT_MARKER}\nhello`);
  });

  test("updates its own earlier comment instead of adding another, and only looks at this user's comments with the marker", () => {
    const g = fakeGh({ existingId: "555" });
    const r = postPrComment(`${PR_COMMENT_MARKER}\nv2`, "/x", g.runGh);
    expect(r.action).toBe("updated");
    const patch = g.calls.find((c) => c.args.includes("PATCH"))!;
    expect(patch.args).toContain("repos/o/r/issues/comments/555");
    const list = g.calls.find((c) => c.args.join(" ").includes("--paginate"))!;
    const jq = list.args[list.args.indexOf("--jq") + 1]!;
    expect(jq).toContain('.user.login == "dev-user"');
    expect(jq).toContain(PR_COMMENT_MARKER);
    expect(g.calls.some((c) => c.args.includes("POST"))).toBe(false);
  });

  test("no open PR is a clear error", () => {
    expect(() => postPrComment("b", "/x", fakeGh({ prFails: true }).runGh)).toThrow(/no open pull request/);
  });
});

describe("review --pr-comment and --post", () => {
  const cli = async (args: string[], gh?: Run) => {
    const o = makeIo(repo);
    if (gh) o.io.run = gh;
    const code = await run(args, o.io);
    return { code, out: o.stdout(), err: o.stderr() };
  };

  test("--pr-comment - prints the comment instead of the terminal view", async () => {
    const r = await cli(["review", "--no-llm", "--pr-comment", "-"]);
    expect(r.code).toBe(0);
    expect(r.out.startsWith(PR_COMMENT_MARKER)).toBe(true);
    expect(r.out).toContain("src/auth/session.ts");
    expect(r.out).toContain("against your instruction");
    expect(r.out).not.toContain("Full report");
  });

  test("--pr-comment <file> writes the file and still prints the normal view", async () => {
    const r = await cli(["review", "--no-llm", "--pr-comment", "out/pr.md"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(repo, "out", "pr.md"))).toBe(true);
    expect(readFileSync(join(repo, "out", "pr.md"), "utf8").startsWith(PR_COMMENT_MARKER)).toBe(true);
    expect(r.out).toContain("Problems");
  });

  test("--post sends the comment through gh and says what happened", async () => {
    const g = fakeGh();
    const r = await cli(["review", "--no-llm", "--post"], g.runGh);
    expect(r.code).toBe(0);
    expect(r.err).toContain("PR comment created: https://github.com/o/r/pull/7#issuecomment-2");
    const post = g.calls.find((c) => c.args.includes("POST"))!;
    expect(JSON.parse(post.input!).body).toContain("src/auth/session.ts");
  });

  test("--post with no open PR fails with exit 4, not 1 (1 means problems found)", async () => {
    const r = await cli(["review", "--no-llm", "--post"], fakeGh({ prFails: true }).runGh);
    expect(r.code).toBe(4);
    expect(r.err).toContain("could not post the PR comment");
  });

  test("a hook never posts or writes a comment", async () => {
    const g = fakeGh();
    for (const flag of [["--post"], ["--pr-comment", "-"]]) {
      const r = await cli(["review", "--hook", ...flag], g.runGh);
      expect(r.code).toBe(2);
      expect(r.err).toContain("cannot be used with --hook");
    }
    expect(g.calls).toEqual([]);
  });
});
