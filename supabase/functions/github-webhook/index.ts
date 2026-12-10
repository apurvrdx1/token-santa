// POST /functions/v1/github-webhook — GitHub issue/PR/installation events (Tier 3).
// Deploy with --no-verify-jwt: GitHub authenticates with X-Hub-Signature-256, not a Supabase JWT.

import { adminClient } from "../_shared/clients.ts";
import { commentOnIssue, githubFor, verifySignature } from "../_shared/github.ts";
import { handle, type WebhookDeps } from "./handler.ts";

function realDeps(): WebhookDeps {
  const db = adminClient();
  return {
    verify: verifySignature,
    async rpc(fn, args) {
      const { data, error } = await db.rpc(fn, args);
      if (error) throw new Error(error.message);
      return data;
    },
    comment: (fullName, issueNumber, body, installationId) =>
      commentOnIssue(githubFor(installationId), fullName, issueNumber, body),
    label: Deno.env.get("TICKET_LABEL") || "token-santa",
    autoApprove: Deno.env.get("AUTO_APPROVE_ORGS") === "true",
  };
}

Deno.serve(async (req) => {
  try {
    return await handle(req, realDeps());
  } catch (e) {
    // A 5xx makes GitHub mark the delivery failed so it can be redelivered.
    console.error("github-webhook failed", e);
    return new Response(JSON.stringify({ error: "Internal error." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
