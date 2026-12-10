import { Octokit } from "npm:@octokit/rest@22";
import { createAppAuth } from "npm:@octokit/auth-app@8";
import type { Changes } from "./changes.ts";

export const PR_LABEL = "token-santa-pr";
export const BRANCH_PREFIX = "token-santa/";

/**
 * Octokit acting as the tokenSanta bot, or null for dry-run mode.
 * 1. GitHub App: GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY + the repo's installation id.
 * 2. Bot token: GITHUB_BOT_TOKEN.
 * 3. Neither: null (dry run, no PR is opened).
 */
export function githubFor(installationId: number | null | undefined): Octokit | null {
  const appId = Deno.env.get("GITHUB_APP_ID");
  const privateKey = Deno.env.get("GITHUB_APP_PRIVATE_KEY")?.replace(/\\n/g, "\n");
  if (appId && privateKey && installationId) {
    return new Octokit({ authStrategy: createAppAuth, auth: { appId, privateKey, installationId } });
  }
  const token = Deno.env.get("GITHUB_BOT_TOKEN");
  if (token) return new Octokit({ auth: token });
  return null;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Checks GitHub's X-Hub-Signature-256 header against GITHUB_WEBHOOK_SECRET. */
export async function verifySignature(rawBody: string, header: string | null): Promise<boolean> {
  const secret = Deno.env.get("GITHUB_WEBHOOK_SECRET");
  if (!secret) {
    console.warn("GITHUB_WEBHOOK_SECRET is not set: accepting unsigned webhooks (dev only).");
    return true;
  }
  if (!header?.startsWith("sha256=")) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(rawBody)));
  return constantTimeEqual(`sha256=${toHex(mac)}`, header);
}

function splitFullName(fullName: string): { owner: string; repo: string } {
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo) throw new Error(`Bad repo name: ${fullName}`);
  return { owner, repo };
}

export interface OpenPullRequestOptions {
  fullName: string;
  baseBranch: string;
  branch: string;
  changes: Changes;
  title: string;
  body: string;
  commitMessage: string;
}

/**
 * Commits the change set on top of base_sha with the Git Data API (Edge Functions have
 * no git binary), points `branch` at it and opens a PR.
 */
export async function openPullRequest(
  gh: Octokit,
  opts: OpenPullRequestOptions,
): Promise<{ url: string; number: number }> {
  const { owner, repo } = splitFullName(opts.fullName);
  const baseSha = opts.changes.base_sha;
  const baseCommit = await gh.git.getCommit({ owner, repo, commit_sha: baseSha });

  const tree = [];
  for (const f of opts.changes.files) {
    if (f.content_base64 === null) {
      tree.push({ path: f.path, mode: f.mode, type: "blob" as const, sha: null });
      continue;
    }
    const blob = await gh.git.createBlob({ owner, repo, content: f.content_base64, encoding: "base64" });
    tree.push({ path: f.path, mode: f.mode, type: "blob" as const, sha: blob.data.sha });
  }

  const newTree = await gh.git.createTree({ owner, repo, base_tree: baseCommit.data.tree.sha, tree });
  const commit = await gh.git.createCommit({
    owner,
    repo,
    message: opts.commitMessage,
    tree: newTree.data.sha,
    parents: [baseSha],
  });

  try {
    await gh.git.createRef({ owner, repo, ref: `refs/heads/${opts.branch}`, sha: commit.data.sha });
  } catch (e) {
    if ((e as { status?: number }).status !== 422) throw e; // 422: branch already exists
    await gh.git.updateRef({ owner, repo, ref: `heads/${opts.branch}`, sha: commit.data.sha, force: true });
  }

  const pr = await gh.pulls.create({
    owner,
    repo,
    title: opts.title,
    head: opts.branch,
    base: opts.baseBranch,
    body: opts.body,
    maintainer_can_modify: true,
  });

  try {
    await gh.issues.addLabels({ owner, repo, issue_number: pr.data.number, labels: [PR_LABEL] });
  } catch (e) {
    console.warn("Could not label PR (cosmetic)", e);
  }

  return { url: pr.data.html_url, number: pr.data.number };
}

/** Best-effort issue comment; never throws. */
export async function commentOnIssue(
  gh: Octokit | null,
  fullName: string,
  issueNumber: number,
  body: string,
): Promise<void> {
  if (!gh) {
    console.log(`[dry run] comment on ${fullName}#${issueNumber}: ${body}`);
    return;
  }
  try {
    const { owner, repo } = splitFullName(fullName);
    await gh.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  } catch (e) {
    console.error("Could not comment on issue", fullName, issueNumber, e);
  }
}
