// github-webhook logic (Tier 3, Agent 2 brief), with I/O injected so it can be tested.
//   ping                                   → ok
//   installation / installation_repositories → register_repo per repo
//   issues labelled|opened|reopened (our label) → register_repo, parse form, create_ticket
//   issues closed | unlabelled (our label)  → cancel_ticket
//   pull_request closed on a token-santa/ branch → pr_closed

import { json } from "../_shared/clients.ts";
import { BRANCH_PREFIX } from "../_shared/github.ts";
import { missingFields, parseIssueForm } from "../_shared/issue-form.ts";

export type RpcName = "register_repo" | "create_ticket" | "cancel_ticket" | "pr_closed";

export interface WebhookDeps {
  verify(rawBody: string, signature: string | null): Promise<boolean>;
  /** Calls a database function with the service role; throws with the database's message on error. */
  rpc(fn: RpcName, args: Record<string, unknown>): Promise<unknown>;
  /** Best-effort issue comment. */
  comment(fullName: string, issueNumber: number, body: string, installationId: number | null): Promise<void>;
  label: string;
  autoApprove: boolean;
}

interface Owner {
  login: string;
}
interface Repository {
  full_name: string;
  default_branch?: string;
  owner: Owner;
}
interface Label {
  name: string;
}
interface Payload {
  action?: string;
  installation?: { id: number; account?: Owner };
  repositories?: { full_name: string }[];
  repositories_added?: { full_name: string }[];
  repository?: Repository;
  label?: Label;
  issue?: { number: number; title: string; body: string | null; labels?: Label[]; pull_request?: unknown };
  pull_request?: { number: number; merged: boolean; head: { ref: string } };
}

const INTAKE_ACTIONS = new Set(["opened", "reopened", "labeled"]);

export function missingFieldsComment(missing: string[], label: string): string {
  return [
    `tokenSanta couldn't queue this issue yet. These fields are missing: **${missing.join(", ")}**.`,
    "",
    `Edit the issue to fill them in, then remove and re-add the \`${label}\` label.`,
  ].join("\n");
}

export function createErrorComment(message: string): string {
  return `tokenSanta couldn't queue this issue: ${message}`;
}

function done(action: string, extra: Record<string, unknown> = {}): Response {
  return json({ ok: true, action, ...extra });
}

async function registerRepos(p: Payload, deps: WebhookDeps, repos: { full_name: string }[]): Promise<Response> {
  const login = p.installation?.account?.login;
  if (!login) return done("ignored", { reason: "no installation account" });
  for (const r of repos) {
    // Installation payloads don't carry the default branch; the first issue event corrects it.
    await deps.rpc("register_repo", {
      org_login: login,
      org_name: login,
      full_name: r.full_name,
      default_branch: "main",
      installation_id: p.installation?.id ?? null,
      auto_approve: deps.autoApprove,
    });
  }
  return done("registered", { repos: repos.map((r) => r.full_name) });
}

async function intake(p: Payload, deps: WebhookDeps): Promise<Response> {
  const repo = p.repository!;
  const issue = p.issue!;
  const installationId = p.installation?.id ?? null;
  await deps.rpc("register_repo", {
    org_login: repo.owner.login,
    org_name: repo.owner.login,
    full_name: repo.full_name,
    default_branch: repo.default_branch ?? "main",
    installation_id: installationId,
    auto_approve: deps.autoApprove,
  });

  const form = parseIssueForm(issue.body);
  const missing = missingFields(form);
  if (missing.length > 0) {
    await deps.comment(repo.full_name, issue.number, missingFieldsComment(missing, deps.label), installationId);
    return done("missing_fields", { missing });
  }

  try {
    const ticketId = await deps.rpc("create_ticket", {
      repo_full_name: repo.full_name,
      issue_number: issue.number,
      size: form.size,
      title: issue.title,
      body: form.description,
      acceptance: form.acceptance,
      install_command: form.installCommand,
      test_command: form.testCommand,
      repo_has_tests: form.hasTests,
    });
    return done("ticket_created", { ticket_id: ticketId });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await deps.comment(repo.full_name, issue.number, createErrorComment(message), installationId);
    return json({ ok: false, action: "create_failed", error: message });
  }
}

async function onIssues(p: Payload, deps: WebhookDeps): Promise<Response> {
  if (!p.issue || !p.repository || p.issue.pull_request) return done("ignored");
  const action = p.action ?? "";
  const hasLabel = (p.issue.labels ?? []).some((l) => l.name === deps.label);
  const isOurLabelEvent = p.label?.name === deps.label;

  if (action === "closed" || (action === "unlabeled" && isOurLabelEvent)) {
    await deps.rpc("cancel_ticket", { repo_full_name: p.repository.full_name, issue_number: p.issue.number });
    return done("cancelled");
  }
  if (!INTAKE_ACTIONS.has(action)) return done("ignored");
  if (action === "labeled" ? !isOurLabelEvent : !hasLabel) return done("ignored");
  return await intake(p, deps);
}

async function onPullRequest(p: Payload, deps: WebhookDeps): Promise<Response> {
  const pr = p.pull_request;
  if (p.action !== "closed" || !pr || !p.repository || !pr.head.ref.startsWith(BRANCH_PREFIX)) {
    return done("ignored");
  }
  await deps.rpc("pr_closed", {
    repo_full_name: p.repository.full_name,
    pr_number: pr.number,
    merged: pr.merged === true,
  });
  return done(pr.merged ? "pr_merged" : "pr_rejected");
}

export async function handle(req: Request, deps: WebhookDeps): Promise<Response> {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const raw = await req.text();
  if (!(await deps.verify(raw, req.headers.get("X-Hub-Signature-256")))) {
    return json({ error: "bad signature" }, 401);
  }
  const event = req.headers.get("X-GitHub-Event");
  if (!event) return json({ error: "missing X-GitHub-Event header" }, 400);

  let payload: Payload;
  try {
    payload = JSON.parse(raw) as Payload;
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }

  switch (event) {
    case "ping":
      return done("pong");
    case "installation":
      if (payload.action !== "created" && payload.action !== "new_permissions_accepted") return done("ignored");
      return await registerRepos(payload, deps, payload.repositories ?? []);
    case "installation_repositories":
      if (payload.action !== "added") return done("ignored");
      return await registerRepos(payload, deps, payload.repositories_added ?? []);
    case "issues":
      return await onIssues(payload, deps);
    case "pull_request":
      return await onPullRequest(payload, deps);
    default:
      return done("ignored");
  }
}
