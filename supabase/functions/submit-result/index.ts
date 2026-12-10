// POST /functions/v1/submit-result — the donor CLI reports how a run ended (plan 4.7).
// Tier 1: the body carries pr_url/pr_number from the donor's own gh.
// Tier 2: we read results/<uid>/<attempt>/changes.json and open the PR as the bot.

import { adminClient, callerClient } from "../_shared/clients.ts";
import { githubFor, openPullRequest } from "../_shared/github.ts";
import { type AttemptRow, type Deps, type FinishResult, handle } from "./handler.ts";

/** RPC argument names of public.finish_attempt (plan 4.2). */
const FINISH_ARGS = {
  attemptId: "attempt_id",
  outcome: "outcome",
  summary: "summary",
  error: "error",
  prUrl: "pr_url",
  prNumber: "pr_number",
} as const;

const ATTEMPT_SELECT =
  "id, donor_id, outcome, ticket:tickets!inner(id, kind, title, issue_number, attempts, test_command, " +
  "repo:repos!inner(full_name, default_branch, installation_id))";

function realDeps(): Deps {
  const db = adminClient();
  return {
    async donorId(req) {
      if (!req.headers.get("Authorization")) return null;
      const { data, error } = await callerClient(req).auth.getUser();
      if (error) return null;
      return data.user?.id ?? null;
    },
    async loadAttempt(attemptId) {
      const { data, error } = await db.from("attempts").select(ATTEMPT_SELECT).eq("id", attemptId)
        .maybeSingle();
      if (error) throw new Error(`Could not load attempt: ${error.message}`);
      return data as unknown as AttemptRow | null;
    },
    async downloadResult(path) {
      const { data, error } = await db.storage.from("results").download(path);
      if (error || !data) return null;
      return await data.text();
    },
    async finishAttempt(attemptId, args) {
      const { data, error } = await db.rpc("finish_attempt", {
        [FINISH_ARGS.attemptId]: attemptId,
        [FINISH_ARGS.outcome]: args.outcome,
        [FINISH_ARGS.summary]: args.summary,
        [FINISH_ARGS.error]: args.error,
        [FINISH_ARGS.prUrl]: args.pr_url ?? null,
        [FINISH_ARGS.prNumber]: args.pr_number ?? null,
      });
      if (error) throw new Error(error.message);
      return data as FinishResult;
    },
    github(installationId) {
      const gh = githubFor(installationId);
      return gh ? (opts) => openPullRequest(gh, opts) : null;
    },
  };
}

Deno.serve(async (req) => {
  try {
    return await handle(req, realDeps());
  } catch (e) {
    console.error("submit-result failed", e);
    return new Response(JSON.stringify({ error: "Internal error." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
