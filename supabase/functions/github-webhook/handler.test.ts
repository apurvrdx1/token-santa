import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { handle, type RpcName, type WebhookDeps } from "./handler.ts";

const LABEL = "token-santa";
const FORM = `### Size

Small

### Do you already have tests?

Yes

### Install command

\`\`\`shell
npm ci
\`\`\`

### Test command

\`\`\`shell
npm test
\`\`\`

### What needs doing?

Add findByCity.

### Acceptance criteria

Returns banks in that city.`;

interface Call {
  fn: RpcName;
  args: Record<string, unknown>;
}

function harness(opts: { verified?: boolean; failCreate?: string; autoApprove?: boolean } = {}) {
  const calls: Call[] = [];
  const comments: { fullName: string; issue: number; body: string; installationId: number | null }[] = [];
  const deps: WebhookDeps = {
    verify: () => Promise.resolve(opts.verified ?? true),
    rpc: (fn, args) => {
      calls.push({ fn, args });
      if (fn === "create_ticket" && opts.failCreate) return Promise.reject(new Error(opts.failCreate));
      return Promise.resolve(fn === "create_ticket" ? 42 : null);
    },
    comment: (fullName, issue, body, installationId) => {
      comments.push({ fullName, issue, body, installationId });
      return Promise.resolve();
    },
    label: LABEL,
    autoApprove: opts.autoApprove ?? true,
  };
  return { deps, calls, comments };
}

function event(name: string, payload: unknown): Request {
  return new Request("http://x/github-webhook", {
    method: "POST",
    headers: { "X-GitHub-Event": name, "X-Hub-Signature-256": "sha256=x" },
    body: JSON.stringify(payload),
  });
}

const repository = { full_name: "acme/blood-bank", default_branch: "trunk", owner: { login: "acme" } };
const issue = (over: Record<string, unknown> = {}) => ({
  number: 3,
  title: "Add findByCity",
  body: FORM,
  labels: [{ name: LABEL }],
  ...over,
});

Deno.test("405 unless POST", async () => {
  const res = await handle(new Request("http://x", { method: "GET" }), harness().deps);
  assertEquals(res.status, 405);
});

Deno.test("401 on a bad signature, before anything else happens", async () => {
  const h = harness({ verified: false });
  const res = await handle(event("issues", { action: "opened", repository, issue: issue() }), h.deps);
  assertEquals(res.status, 401);
  assertEquals(h.calls.length, 0);
});

Deno.test("400 without an event header or with a non-JSON body", async () => {
  const noHeader = new Request("http://x", { method: "POST", body: "{}" });
  assertEquals((await handle(noHeader, harness().deps)).status, 400);
  const notJson = new Request("http://x", { method: "POST", headers: { "X-GitHub-Event": "ping" }, body: "nope" });
  assertEquals((await handle(notJson, harness().deps)).status, 400);
});

Deno.test("ping answers ok", async () => {
  const res = await handle(event("ping", { zen: "hi" }), harness().deps);
  assertEquals(await res.json(), { ok: true, action: "pong" });
});

Deno.test("installation created registers every repo with the installation id", async () => {
  const h = harness({ autoApprove: false });
  await handle(
    event("installation", {
      action: "created",
      installation: { id: 99, account: { login: "acme" } },
      repositories: [{ full_name: "acme/a" }, { full_name: "acme/b" }],
    }),
    h.deps,
  );
  assertEquals(h.calls.map((c) => c.args.full_name), ["acme/a", "acme/b"]);
  assertEquals(h.calls[0], {
    fn: "register_repo",
    args: {
      org_login: "acme",
      org_name: "acme",
      full_name: "acme/a",
      default_branch: "main",
      installation_id: 99,
      auto_approve: false,
    },
  });
});

Deno.test("installation_repositories added registers the added repos; removed is ignored", async () => {
  const h = harness();
  const base = { installation: { id: 99, account: { login: "acme" } } };
  await handle(event("installation_repositories", { ...base, action: "added", repositories_added: [{ full_name: "acme/c" }] }), h.deps);
  await handle(event("installation_repositories", { ...base, action: "removed", repositories_removed: [{ full_name: "acme/c" }] }), h.deps);
  assertEquals(h.calls.map((c) => [c.fn, c.args.full_name]), [["register_repo", "acme/c"]]);
});

Deno.test("labelled issue with a full form: register_repo then create_ticket with parsed fields", async () => {
  const h = harness();
  const res = await handle(
    event("issues", { action: "labeled", label: { name: LABEL }, repository, issue: issue(), installation: { id: 5 } }),
    h.deps,
  );
  assertEquals(await res.json(), { ok: true, action: "ticket_created", ticket_id: 42 });
  assertEquals(h.calls[0].fn, "register_repo");
  assertEquals(h.calls[0].args.default_branch, "trunk");
  assertEquals(h.calls[0].args.installation_id, 5);
  assertEquals(h.calls[1], {
    fn: "create_ticket",
    args: {
      repo_full_name: "acme/blood-bank",
      issue_number: 3,
      size: "small",
      title: "Add findByCity",
      body: "Add findByCity.",
      acceptance: "Returns banks in that city.",
      install_command: "npm ci",
      test_command: "npm test",
      repo_has_tests: true,
    },
  });
  assertEquals(h.comments.length, 0);
});

Deno.test("opened/reopened only count when the issue carries our label", async () => {
  for (const action of ["opened", "reopened"]) {
    const h = harness();
    await handle(event("issues", { action, repository, issue: issue() }), h.deps);
    assertEquals(h.calls.map((c) => c.fn), ["register_repo", "create_ticket"], action);

    const other = harness();
    await handle(event("issues", { action, repository, issue: issue({ labels: [{ name: "bug" }] }) }), other.deps);
    assertEquals(other.calls.length, 0, `${action} without label`);
  }
});

Deno.test("someone else's label being added is ignored", async () => {
  const h = harness();
  await handle(event("issues", { action: "labeled", label: { name: "bug" }, repository, issue: issue() }), h.deps);
  assertEquals(h.calls.length, 0);
});

Deno.test("missing form fields: comment and stop before create_ticket", async () => {
  const h = harness();
  const body = FORM.replace("```shell\nnpm test\n```", "_No response_");
  const res = await handle(
    event("issues", { action: "labeled", label: { name: LABEL }, repository, issue: issue({ body }) }),
    h.deps,
  );
  assertEquals((await res.json()).missing, ["test command"]);
  assertEquals(h.calls.map((c) => c.fn), ["register_repo"]);
  assertEquals(h.comments.length, 1);
  assertStringIncludes(h.comments[0].body, "test command");
  assertStringIncludes(h.comments[0].body, `\`${LABEL}\``);
});

Deno.test("create_ticket error is commented on the issue, not a 5xx", async () => {
  const h = harness({ failCreate: "org for repo acme/blood-bank is not approved" });
  const res = await handle(event("issues", { action: "labeled", label: { name: LABEL }, repository, issue: issue() }), h.deps);
  assertEquals(res.status, 200);
  assertEquals((await res.json()).ok, false);
  assertStringIncludes(h.comments[0].body, "is not approved");
  assertEquals(h.comments[0].issue, 3);
});

Deno.test("closed issue, or our label removed, cancels the ticket", async () => {
  for (const p of [{ action: "closed" }, { action: "unlabeled", label: { name: LABEL } }]) {
    const h = harness();
    await handle(event("issues", { ...p, repository, issue: issue() }), h.deps);
    assertEquals(h.calls, [{ fn: "cancel_ticket", args: { repo_full_name: "acme/blood-bank", issue_number: 3 } }]);
  }
});

Deno.test("removing someone else's label does not cancel", async () => {
  const h = harness();
  await handle(event("issues", { action: "unlabeled", label: { name: "bug" }, repository, issue: issue() }), h.deps);
  assertEquals(h.calls.length, 0);
});

Deno.test("closed PR on a token-santa/ branch calls pr_closed with merged flag", async () => {
  for (const merged of [true, false]) {
    const h = harness();
    const res = await handle(
      event("pull_request", {
        action: "closed",
        repository,
        pull_request: { number: 8, merged, head: { ref: "token-santa/ticket-7-try-1" } },
      }),
      h.deps,
    );
    assertEquals((await res.json()).action, merged ? "pr_merged" : "pr_rejected");
    assertEquals(h.calls, [{ fn: "pr_closed", args: { repo_full_name: "acme/blood-bank", pr_number: 8, merged } }]);
  }
});

Deno.test("other PRs and non-close PR actions are ignored", async () => {
  const h = harness();
  await handle(event("pull_request", { action: "closed", repository, pull_request: { number: 8, merged: true, head: { ref: "feature/x" } } }), h.deps);
  await handle(event("pull_request", { action: "opened", repository, pull_request: { number: 8, merged: false, head: { ref: "token-santa/ticket-7-try-1" } } }), h.deps);
  assertEquals(h.calls.length, 0);
});

Deno.test("unknown events are acknowledged and ignored", async () => {
  const h = harness();
  const res = await handle(event("star", { action: "created" }), h.deps);
  assertEquals(res.status, 200);
  assertEquals(h.calls.length, 0);
});
