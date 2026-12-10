// submit-result logic (plan 4.7 and the Agent 2 brief), with I/O injected so it can be tested.

import { json } from "../_shared/clients.ts";
import { type Changes, MAX_RAW_BYTES, validateChanges } from "../_shared/changes.ts";
import type { OpenPullRequestOptions } from "../_shared/github.ts";

export type ClientOutcome = "passed" | "tests_failed" | "no_changes" | "agent_error" | "baseline_failed";
export type FinishOutcome = "pr_opened" | Exclude<ClientOutcome, "passed">;

const FAILURE_OUTCOMES: ReadonlySet<string> = new Set([
  "tests_failed",
  "no_changes",
  "agent_error",
  "baseline_failed",
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASELINE_TESTS_TITLE = "Add a baseline test suite";

export interface AttemptRow {
  id: string;
  donor_id: string;
  outcome: string;
  ticket: {
    id: number;
    kind: "task" | "tests";
    title: string;
    issue_number: number | null;
    attempts: number;
    test_command: string;
    repo: { full_name: string; default_branch: string; installation_id: number | null };
  };
}

export interface FinishArgs {
  outcome: FinishOutcome;
  summary: string | null;
  error: string | null;
  pr_url?: string | null;
  pr_number?: number | null;
}

export interface FinishResult {
  ticket_id: number;
  status: string;
  attempts: number;
}

/** Opens a PR; returned by `github()` only when credentials exist (null = dry run). */
export type PrOpener = (opts: OpenPullRequestOptions) => Promise<{ url: string; number: number }>;

export interface Deps {
  /** Donor uid from the request's JWT, or null when unauthenticated. */
  donorId(req: Request): Promise<string | null>;
  loadAttempt(attemptId: string): Promise<AttemptRow | null>;
  /** Raw text of results/<path>, or null if the object does not exist. */
  downloadResult(path: string): Promise<string | null>;
  finishAttempt(attemptId: string, args: FinishArgs): Promise<FinishResult>;
  github(installationId: number | null): PrOpener | null;
}

interface SubmitBody {
  attempt_id: string;
  outcome: string;
  summary: string | null;
  error: string | null;
  pr_url: string | null;
  pr_number: number | null;
}

function optionalString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** Parses the request body; returns an error message instead when it is malformed. */
export function parseBody(input: unknown): SubmitBody | string {
  if (typeof input !== "object" || input === null) return "Body must be a JSON object.";
  const b = input as Record<string, unknown>;
  if (typeof b.attempt_id !== "string") return "attempt_id is required.";
  if (typeof b.outcome !== "string") return "outcome is required.";
  const prNumber = b.pr_number;
  if (prNumber !== undefined && prNumber !== null && !(Number.isInteger(prNumber) && (prNumber as number) > 0)) {
    return "pr_number must be a positive integer.";
  }
  return {
    attempt_id: b.attempt_id,
    outcome: b.outcome,
    summary: optionalString(b.summary),
    error: optionalString(b.error),
    pr_url: optionalString(b.pr_url),
    pr_number: (prNumber as number | null | undefined) ?? null,
  };
}

/** Maps a non-passing client outcome to finish_attempt's; anything unknown becomes agent_error. */
export function failureOutcome(outcome: string): FinishOutcome {
  return FAILURE_OUTCOMES.has(outcome) ? (outcome as FinishOutcome) : "agent_error";
}

/** Plan 4.9: token-santa/ticket-<ticket id>-try-<attempt number>. */
export function branchName(ticketId: number, previousFailedAttempts: number): string {
  return `token-santa/ticket-${ticketId}-try-${previousFailedAttempts + 1}`;
}

export function prTitle(ticket: AttemptRow["ticket"]): string {
  return ticket.kind === "tests" ? BASELINE_TESTS_TITLE : ticket.title;
}

export function prBody(ticket: AttemptRow["ticket"], summary: string | null): string {
  const lines = ["## Summary", "", summary?.trim() || "_No summary provided._", ""];
  if (ticket.issue_number) lines.push(`Closes #${ticket.issue_number}`, "");
  lines.push(
    `**Checks:** \`${ticket.test_command}\` passed in a network-isolated sandbox before this PR was opened.`,
    "",
    "**Made with Claude Code.** Written by Claude using spare capacity donated anonymously through " +
      "tokenSanta. Please review it like any other contribution.",
  );
  return lines.join("\n");
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * HTTP status for an error raised by finish_attempt. Its own refusals (the attempt expired or
 * was abandoned after our checks, say) are the caller's problem, not ours.
 */
export function finishErrorStatus(message: string): number {
  if (/is already finished/.test(message)) return 409;
  if (/unknown attempt/.test(message)) return 404;
  if (/must be a finished outcome/.test(message)) return 400;
  return 500;
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const donorId = await deps.donorId(req);
  if (!donorId) return json({ error: "sign in first" }, 401);

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "Body must be valid JSON." }, 400);
  }
  const body = parseBody(raw);
  if (typeof body === "string") return json({ error: body }, 400);

  // A malformed id can't be anyone's attempt; answer like any unknown id.
  if (!UUID_RE.test(body.attempt_id)) return json({ error: "unknown attempt" }, 404);
  const attempt = await deps.loadAttempt(body.attempt_id);
  if (!attempt || attempt.donor_id !== donorId) return json({ error: "unknown attempt" }, 404);
  if (attempt.outcome !== "running") return json({ error: "attempt already finished" }, 409);

  const finish = async (args: Omit<FinishArgs, "summary" | "error"> & { error?: string | null }) => {
    try {
      const result = await deps.finishAttempt(attempt.id, {
        summary: body.summary,
        error: body.error,
        ...args,
      });
      return json({ ok: true, ...result, ...(args.pr_url ? { pr_url: args.pr_url } : {}) });
    } catch (e) {
      const message = errorMessage(e);
      const status = finishErrorStatus(message);
      if (status === 500) console.error("finish_attempt failed", attempt.id, e);
      return json({ error: `Could not record the result: ${message}` }, status);
    }
  };

  if (body.outcome !== "passed") return finish({ outcome: failureOutcome(body.outcome) });

  // Tier 1: the donor's own gh opened the PR; trust the URL it reports.
  if (body.pr_url) return finish({ outcome: "pr_opened", pr_url: body.pr_url, pr_number: body.pr_number });

  // Tier 2: open the PR as the bot from the change set the donor uploaded.
  const folder = `${donorId}/${attempt.id}`;
  const text = await deps.downloadResult(`${folder}/changes.json`);
  if (text === null) return json({ error: "Upload changes.json first." }, 400);
  if (text.length > MAX_RAW_BYTES) return finish({ outcome: "agent_error", error: "Change set too large." });

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return finish({ outcome: "agent_error", error: "changes.json is not valid JSON." });
  }
  const problem = validateChanges(parsed);
  if (problem) return finish({ outcome: "agent_error", error: problem });
  const changes = parsed as Changes;
  if (changes.files.length === 0) return finish({ outcome: "no_changes" });

  const { ticket } = attempt;
  const openPr = deps.github(ticket.repo.installation_id);
  if (!openPr) return finish({ outcome: "pr_opened", pr_url: `dry-run:${folder}/patch.diff`, pr_number: null });

  let pr: { url: string; number: number };
  try {
    pr = await openPr({
      fullName: ticket.repo.full_name,
      baseBranch: ticket.repo.default_branch,
      branch: branchName(ticket.id, ticket.attempts),
      changes,
      title: prTitle(ticket),
      body: prBody(ticket, body.summary),
      commitMessage: `${prTitle(ticket)}\n\nMade with Claude Code via tokenSanta.`,
    });
  } catch (e) {
    console.error("PR creation failed", attempt.id, e);
    return finish({ outcome: "agent_error", error: `Could not open PR: ${errorMessage(e)}` });
  }
  return finish({ outcome: "pr_opened", pr_url: pr.url, pr_number: pr.number });
}
