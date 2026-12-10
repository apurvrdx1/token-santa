// Tier 1: open the pull request with the donor's own `gh` login.
//
// Security: the host never runs git inside the run's src/ folder, because Claude
// had write access to it (it could plant .git/hooks or core.fsmonitor). Instead
// we make a fresh clone, apply changes.json with the same ts-apply used in the
// sandbox, and push from there with hooks disabled.

import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Changes, ClaimedTicket } from './types.ts';

const exec = promisify(execFile);
const TS_APPLY = resolve(dirname(fileURLToPath(import.meta.url)), '../../docker/sandbox/ts-apply');
export const PR_LABEL = 'token-santa-pr';
const AUTHOR = ['-c', 'user.name=tokenSanta', '-c', 'user.email=token-santa@users.noreply.github.com'];
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];

export function branchName(ticketId: number, previousAttempts: number): string {
  return `token-santa/ticket-${ticketId}-try-${previousAttempts + 1}`;
}

export interface PrBodyInput {
  summary: string;
  title: string;
  testCommand: string;
  issueNumber?: number | null;
}

export function buildPrBody({ summary, title, testCommand, issueNumber }: PrBodyInput): string {
  const parts = [summary.trim() || `Changes for: ${title}`];
  if (issueNumber) parts.push(`Closes #${issueNumber}`);
  parts.push(
    '---',
    `✔ \`${testCommand}\` passed in an isolated, offline sandbox after this change.`,
    'Made with Claude Code using spare capacity donated through tokenSanta.',
  );
  return parts.join('\n\n') + '\n';
}

export function parsePrUrl(output: string): { url: string; number: number } {
  const m = output.match(/https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/);
  if (!m) throw new Error(`gh did not print a PR URL: ${output.trim().slice(-300)}`);
  return { url: m[0], number: Number(m[1]) };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', [...SAFE_GIT, '-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function gh(args: string[], input?: string): Promise<string> {
  if (input === undefined) {
    const { stdout } = await exec('gh', args, { maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  }
  return new Promise((res, rej) => {
    const child = execFile('gh', args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? rej(new Error(`${err.message}\n${stderr}`)) : res(stdout.trim()),
    );
    child.stdin?.end(input);
  });
}

async function pushTarget(repo: string): Promise<{ remote: string; head: (branch: string) => string }> {
  const canPush = (await gh(['api', `repos/${repo}`, '--jq', '.permissions.push'])) === 'true';
  if (canPush) return { remote: `https://github.com/${repo}.git`, head: (b) => b };
  const login = await gh(['api', 'user', '--jq', '.login']);
  const name = repo.split('/')[1];
  await gh(['repo', 'fork', repo, '--clone=false', '--remote=false']).catch(() => undefined);
  return { remote: `https://github.com/${login}/${name}.git`, head: (b) => `${login}:${b}` };
}

export interface OpenPrInput {
  ticket: ClaimedTicket;
  changes: Changes;
  summary: string;
  issueNumber?: number | null;
  workDir: string;
}

export async function openPullRequest({ ticket, changes, summary, issueNumber, workDir }: OpenPrInput) {
  const dir = join(workDir, 'pr');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const branch = branchName(ticket.ticket_id, ticket.previous_attempts);

  await exec('git', [
    ...SAFE_GIT, 'clone', '--depth', '1', '--branch', ticket.default_branch, '--no-recurse-submodules',
    ticket.clone_url, dir,
  ]);
  if ((await git(dir, ['rev-parse', 'HEAD'])) !== changes.base_sha) {
    await git(dir, ['fetch', '--depth', '1', 'origin', changes.base_sha]);
  }
  await git(dir, ['checkout', '-q', '-b', branch, changes.base_sha]);

  const changesFile = join(workDir, 'pr-changes.json');
  writeFileSync(changesFile, JSON.stringify(changes));
  await exec(process.execPath, [TS_APPLY, changesFile, dir]);
  await git(dir, ['add', '--all']);
  await git(dir, [...AUTHOR, 'commit', '-q', '--no-verify', '-m', `${ticket.title}\n\nMade with Claude Code via tokenSanta.`]);

  const target = await pushTarget(ticket.repo_full_name);
  await git(dir, ['push', '-q', target.remote, `HEAD:refs/heads/${branch}`]);

  const body = buildPrBody({ summary, title: ticket.title, testCommand: ticket.test_command, issueNumber });
  const out = await gh(
    ['pr', 'create', '--repo', ticket.repo_full_name, '--base', ticket.default_branch,
      '--head', target.head(branch), '--title', ticket.title, '--body-file', '-'],
    body,
  );
  const pr = parsePrUrl(out);
  await gh(['pr', 'edit', pr.url, '--add-label', PR_LABEL]).catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  return pr;
}
