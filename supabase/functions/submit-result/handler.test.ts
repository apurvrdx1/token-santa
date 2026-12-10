import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { type AttemptRow, branchName, type Deps, type FinishArgs, handle, prBody } from "./handler.ts";
import type { OpenPullRequestOptions } from "../_shared/github.ts";

const DONOR = "11111111-1111-4111-8111-111111111111";
const ATTEMPT = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(40);

function attemptRow(over: Partial<AttemptRow> = {}, ticketOver: Partial<AttemptRow["ticket"]> = {}): AttemptRow {
  return {
    id: ATTEMPT,
    donor_id: DONOR,
    outcome: "running",
    ticket: {
      id: 7,
      kind: "task",
      title: "Fix the search box",
      issue_number: 12,
      attempts: 1,
      test_command: "npm test",
      repo: { full_name: "org/repo", default_branch: "main", installation_id: null },
      ...ticketOver,
    },
    ...over,
  };
}

interface Harness {
  deps: Deps;
  finishes: FinishArgs[];
  prs: OpenPullRequestOptions[];
  downloads: string[];
}

function harness(opts: {
  donor?: string | null;
  attempt?: AttemptRow | null;
  changes?: string | null;
  github?: "none" | "ok" | "fail";
} = {}): Harness {
  const h: Harness = { finishes: [], prs: [], downloads: [], deps: undefined as unknown as Deps };
  h.deps = {
    donorId: () => Promise.resolve(opts.donor === undefined ? DONOR : opts.donor),
    loadAttempt: () => Promise.resolve(opts.attempt === undefined ? attemptRow() : opts.attempt),
    downloadResult: (path) => {
      h.downloads.push(path);
      return Promise.resolve(opts.changes === undefined ? null : opts.changes);
    },
    finishAttempt: (_id, args) => {
      h.finishes.push(args);
      return Promise.resolve({ ticket_id: 7, status: "pr_open", attempts: 1 });
    },
    github: () => {
      if (!opts.github || opts.github === "none") return null;
      return (pr) => {
        h.prs.push(pr);
        return opts.github === "fail"
          ? Promise.reject(new Error("boom"))
          : Promise.resolve({ url: "https://github.com/org/repo/pull/5", number: 5 });
      };
    },
  };
  return h;
}

function post(body: unknown): Request {
  return new Request("http://x/submit-result", { method: "POST", body: JSON.stringify(body) });
}

function changesJson(files: unknown[]): string {
  return JSON.stringify({ base_sha: SHA, files });
}

const ONE_FILE = [{ path: "src/a.js", mode: "100644", content_base64: btoa("hi") }];

Deno.test("405 unless POST", async () => {
  const res = await handle(new Request("http://x", { method: "GET" }), harness().deps);
  assertEquals(res.status, 405);
});

Deno.test("401 without a donor", async () => {
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), harness({ donor: null }).deps);
  assertEquals(res.status, 401);
});

Deno.test("400 on malformed body", async () => {
  const res = await handle(post({ outcome: "passed" }), harness().deps);
  assertEquals(res.status, 400);
});

Deno.test("404 for a non-uuid attempt id", async () => {
  const res = await handle(post({ attempt_id: "fake", outcome: "passed" }), harness().deps);
  assertEquals(res.status, 404);
});

Deno.test("404 for an unknown attempt", async () => {
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), harness({ attempt: null }).deps);
  assertEquals(res.status, 404);
});

Deno.test("404 for another donor's attempt", async () => {
  const other = attemptRow({ donor_id: "33333333-3333-4333-8333-333333333333" });
  const h = harness({ attempt: other });
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "tests_failed" }), h.deps);
  assertEquals(res.status, 404);
  assertEquals(h.finishes.length, 0);
});

Deno.test("409 when the attempt is already finished", async () => {
  const h = harness({ attempt: attemptRow({ outcome: "pr_opened" }) });
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(res.status, 409);
});

Deno.test("failure outcomes pass through; unknown becomes agent_error", async () => {
  for (const [sent, expected] of [
    ["tests_failed", "tests_failed"],
    ["baseline_failed", "baseline_failed"],
    ["no_changes", "no_changes"],
    ["weird", "agent_error"],
  ]) {
    const h = harness();
    const res = await handle(post({ attempt_id: ATTEMPT, outcome: sent, error: "e", summary: "s" }), h.deps);
    assertEquals(res.status, 200);
    assertEquals(h.finishes, [{ outcome: expected as FinishArgs["outcome"], summary: "s", error: "e" }]);
  }
});

Deno.test("Tier 1: trusts the client's pr_url and never touches Storage", async () => {
  const h = harness({ github: "ok" });
  const url = "https://github.com/org/repo/pull/9";
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed", pr_url: url, pr_number: 9 }), h.deps);
  assertEquals(await res.json(), { ok: true, ticket_id: 7, status: "pr_open", attempts: 1, pr_url: url });
  assertEquals(h.finishes[0], { outcome: "pr_opened", summary: null, error: null, pr_url: url, pr_number: 9 });
  assertEquals(h.downloads.length, 0);
  assertEquals(h.prs.length, 0);
});

Deno.test("Tier 2: 400 when changes.json was never uploaded", async () => {
  const h = harness({ changes: null });
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(res.status, 400);
  assertEquals(h.downloads, [`${DONOR}/${ATTEMPT}/changes.json`]);
  assertEquals(h.finishes.length, 0);
});

Deno.test("Tier 2: invalid change set finishes as agent_error", async () => {
  const h = harness({ changes: changesJson([{ path: "../x", mode: "100644", content_base64: "" }]) });
  await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(h.finishes[0].outcome, "agent_error");
  assertEquals(h.prs.length, 0);
});

Deno.test("Tier 2: unparseable changes.json finishes as agent_error", async () => {
  const h = harness({ changes: "{not json" });
  await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(h.finishes[0].outcome, "agent_error");
});

Deno.test("Tier 2: zero files finishes as no_changes", async () => {
  const h = harness({ changes: changesJson([]), github: "ok" });
  await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(h.finishes[0].outcome, "no_changes");
  assertEquals(h.prs.length, 0);
});

Deno.test("Tier 2: dry run without GitHub credentials", async () => {
  const h = harness({ changes: changesJson(ONE_FILE) });
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  const pr_url = `dry-run:${DONOR}/${ATTEMPT}/patch.diff`;
  assertEquals((await res.json()).pr_url, pr_url);
  assertEquals(h.finishes[0], { outcome: "pr_opened", summary: null, error: null, pr_url, pr_number: null });
});

Deno.test("Tier 2: opens the PR as the bot", async () => {
  const h = harness({ changes: changesJson(ONE_FILE), github: "ok" });
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "passed", summary: "Did it" }), h.deps);
  assertEquals((await res.json()).pr_url, "https://github.com/org/repo/pull/5");
  assertEquals(h.prs.length, 1);
  assertEquals(h.prs[0].branch, "token-santa/ticket-7-try-2");
  assertEquals(h.prs[0].baseBranch, "main");
  assertEquals(h.prs[0].title, "Fix the search box");
  assertStringIncludes(h.prs[0].body, "Did it");
  assertEquals(h.finishes[0].pr_number, 5);
});

Deno.test("Tier 2: tests tickets get the baseline title", async () => {
  const h = harness({ attempt: attemptRow({}, { kind: "tests", issue_number: null }), changes: changesJson(ONE_FILE), github: "ok" });
  await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(h.prs[0].title, "Add a baseline test suite");
});

Deno.test("Tier 2: PR failure finishes as agent_error", async () => {
  const h = harness({ changes: changesJson(ONE_FILE), github: "fail" });
  await handle(post({ attempt_id: ATTEMPT, outcome: "passed" }), h.deps);
  assertEquals(h.finishes[0].outcome, "agent_error");
  assertEquals(h.finishes[0].error, "Could not open PR: boom");
});

Deno.test("500 when finish_attempt fails", async () => {
  const h = harness();
  h.deps.finishAttempt = () => Promise.reject(new Error("db down"));
  const res = await handle(post({ attempt_id: ATTEMPT, outcome: "tests_failed" }), h.deps);
  assertEquals(res.status, 500);
});

Deno.test("finish_attempt's own refusals become 4xx (race with expiry/abandon)", async () => {
  for (
    const [message, status] of [
      [`attempt ${ATTEMPT} is already finished (timed_out)`, 409],
      [`unknown attempt ${ATTEMPT}`, 404],
      ["outcome must be a finished outcome, not running", 400],
    ] as const
  ) {
    const h = harness();
    h.deps.finishAttempt = () => Promise.reject(new Error(message));
    const res = await handle(post({ attempt_id: ATTEMPT, outcome: "tests_failed" }), h.deps);
    assertEquals(res.status, status, message);
  }
});

Deno.test("branchName follows plan 4.9", () => {
  assertEquals(branchName(42, 0), "token-santa/ticket-42-try-1");
});

Deno.test("prBody has summary, Closes, checks and disclosure", () => {
  const body = prBody(attemptRow().ticket, "Changed things");
  assertStringIncludes(body, "## Summary\n\nChanged things");
  assertStringIncludes(body, "Closes #12");
  assertStringIncludes(body, "**Checks:** `npm test` passed in a network-isolated sandbox");
  assertStringIncludes(body, "**Made with Claude Code.**");
  assertEquals(prBody(attemptRow({}, { issue_number: null }).ticket, null).includes("Closes"), false);
});
