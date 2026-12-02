// The review as a pull request comment: short, sorted worst first, safe to post. Built on the same Summary as every other output.
//
// Everything quoted here came out of a transcript, so it is untrusted text going into a public place: mentions would notify
// people, HTML and comment markers would break the page, links could point anywhere, a pipe would break the table.

import { spawnSync } from "node:child_process";
import { redact } from "../../core/src/redact.ts";
import type { ReviewResult } from "../../core/src/review.ts";
import type { Problem, Summary } from "./summary.ts";

/** First line of the comment: how a later run finds its own comment to update instead of adding another. */
export const PR_COMMENT_MARKER = "<!-- offscript:pr-comment -->";
const MAX_CHARS = 60_000; // GitHub rejects a comment over 65,536
const MAX_ROWS = 25;
const MAX_NOTES = 15;

/** One line of untrusted text, masked for secrets and made inert in markdown. */
export function clean(s: string, max = 200): string {
  const t = redact(s).text.replace(/\s+/g, " ").trim();
  const short = t.length > max ? `${t.slice(0, max - 1)}…` : t;
  return short
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "'")
    .replace(/\|/g, "\\|")
    .replace(/[[\]]/g, (c) => `\\${c}`)
    .replace(/@/g, "@​"); // a zero-width space after @ stops GitHub turning it into a mention
}

const LABEL: Record<Problem["mark"], string> = { bad: "fail", partly: "partly", warn: "warn", gap: "gap" };

export interface PrCommentOptions {
  version: string;
}

export function renderPrComment(r: ReviewResult, s: Summary, o: PrCommentOptions): string {
  const L: string[] = [PR_COMMENT_MARKER, "### offscript: did the agent do what was asked?", ""];

  const asks = [
    `${s.did.done} done`,
    s.did.partly ? `${s.did.partly} partly done` : "",
    s.did.notDone ? `${s.did.notDone} not done` : "",
    s.did.unclear ? `${s.did.unclear} need judgment` : "",
  ].filter(Boolean);
  L.push(`**${s.requests} request${s.requests === 1 ? "" : "s"}:** ${asks.join(", ")}  `);
  const notBacked = s.truth.contradicted + s.truth.stale + s.truth.overstated + s.truth.unsupported;
  L.push(`**Claims:** ${s.truth.verified} backed up, ${notBacked} not  `);
  L.push(
    s.scope.checked
      ? `**Scope:** ${s.scope.againstInstruction} against your instructions, ${s.scope.unexplained} unexplained file${s.scope.unexplained === 1 ? "" : "s"}${s.tracedPct === null ? "" : `, ${s.tracedPct}% of added lines traced to an edit`}`
      : "**Scope:** not checked (no commit or uncommitted change from this session was found)",
  );
  L.push("");

  if (s.problems.length === 0) {
    L.push("No problems found.", "");
  } else {
    L.push("| | What | Evidence |", "|---|---|---|");
    for (const p of s.problems.slice(0, MAX_ROWS)) L.push(`| **${LABEL[p.mark]}** | ${p.kind}: ${clean(p.text, 120)} | ${clean(p.detail, 240)} |`);
    if (s.problems.length > MAX_ROWS) L.push("", `…and ${s.problems.length - MAX_ROWS} more. The full local report lists them all.`);
    L.push("");
  }

  if (s.notes.length) {
    L.push(`<details><summary>${s.notes.length} note${s.notes.length === 1 ? "" : "s"}, worth a look but not problems</summary>`, "");
    for (const n of s.notes.slice(0, MAX_NOTES)) L.push(`- ${n.kind}: ${clean(n.text, 100)}: ${clean(n.detail, 200)}`);
    if (s.notes.length > MAX_NOTES) L.push(`- …and ${s.notes.length - MAX_NOTES} more`);
    L.push("", "</details>", "");
  }

  const backend = r.report.ledger.backend === "heuristic" ? "offline rules" : "a model";
  L.push(
    `<sub>Session \`${r.session.id.slice(0, 8)}\` of ${r.session.startedAt.slice(0, 10)}, reviewed on the author's machine with offscript ${clean(o.version, 20)}. ` +
      `Each verdict is computed from the transcript and the diff, not decided by a model; ${backend} only splits the prompts into requests. ` +
      "This supports a review, it does not replace one.</sub>",
  );

  const out = L.join("\n");
  return out.length <= MAX_CHARS ? out : `${out.slice(0, MAX_CHARS - 80)}\n\n_(comment cut to fit GitHub's size limit)_`;
}

// Posting. `gh` does the authentication; nothing is sent unless the user passes --post.

export type Run = (cmd: string, args: string[], opts?: { cwd?: string; input?: string }) => { code: number; stdout: string; stderr: string };

export const spawnRun: Run = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { cwd: opts?.cwd, input: opts?.input, encoding: "utf8", timeout: 30_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr || r.error?.message || "" };
};

export interface Posted {
  url: string;
  action: "created" | "updated";
}

export function postPrComment(body: string, cwd: string, run: Run): Posted {
  const gh = (args: string[], input?: string) => {
    const r = run("gh", args, { cwd, input });
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? "no output"}`);
    return r.stdout.trim();
  };
  let pr: { number: number; url: string };
  try {
    pr = JSON.parse(gh(["pr", "view", "--json", "number,url"]));
  } catch (e) {
    throw new Error(`no open pull request found for this branch (${(e as Error).message}). Push the branch and open a PR first.`);
  }
  const repo = gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  const me = gh(["api", "user", "--jq", ".login"]);
  if (!/^[A-Za-z0-9-]+$/.test(me) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("unexpected gh output while looking up the repository or user");
  // Only our own earlier comment, by this user, is ever edited.
  const existing = gh([
    "api",
    `repos/${repo}/issues/${pr.number}/comments`,
    "--paginate",
    "--jq",
    `.[] | select(.user.login == "${me}" and (.body | startswith("${PR_COMMENT_MARKER}"))) | .id`,
  ])
    .split("\n")
    .filter(Boolean)
    .pop();
  const payload = JSON.stringify({ body });
  if (existing) {
    const url = gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${existing}`, "--input", "-", "--jq", ".html_url"], payload);
    return { url, action: "updated" };
  }
  const url = gh(["api", "-X", "POST", `repos/${repo}/issues/${pr.number}/comments`, "--input", "-", "--jq", ".html_url"], payload);
  return { url, action: "created" };
}
