// Load the demo charity repo and its four tickets into Supabase.
//
//   npm run seed-demo              register the repo, create tickets #1..#4 (queued)
//   npm run seed-demo -- --issues  create the labels and real GitHub issues instead,
//                                  for the Tier-3 webhook path (the webhook creates tickets)
//
// Needs client/.env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DEMO_REPO.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  type DemoEnv,
  type DemoTicket,
  fail,
  fetchTickets,
  issueFormBody,
  loadEnv,
  ok,
  rpc,
} from './lib/demo.ts';

const TICKET_LABEL = 'token-santa';
const PR_LABEL = 'token-santa-pr';

export async function registerRepo(env: DemoEnv): Promise<number> {
  return rpc<number>(env, 'register_repo', {
    org_login: env.owner,
    org_name: env.owner,
    full_name: env.demoRepo,
    default_branch: 'main',
    installation_id: null,
    auto_approve: true,
  });
}

export async function seedTickets(env: DemoEnv): Promise<void> {
  const tickets = await fetchTickets(env.demoRepo);
  await registerRepo(env);

  for (const t of tickets) {
    const id = await rpc<number>(env, 'create_ticket', {
      repo_full_name: env.demoRepo,
      issue_number: t.issue_number,
      size: t.size,
      title: t.title,
      body: t.body,
      acceptance: t.acceptance_criteria,
      install_command: t.install_command,
      test_command: t.test_command,
      repo_has_tests: true,
    });
    ok(`#${t.issue_number} ${t.size.padEnd(6)} ${t.title} → ticket ${id}`);
  }
}

function gh(args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function ensureLabels(repo: string): void {
  gh(['label', 'create', TICKET_LABEL, '-R', repo, '--force', '--color', 'a78bfa',
    '--description', 'Opt this issue in to tokenSanta']);
  gh(['label', 'create', PR_LABEL, '-R', repo, '--force', '--color', '4ade80',
    '--description', 'Pull request opened by tokenSanta']);
  ok(`labels ${TICKET_LABEL}, ${PR_LABEL}`);
}

function existingIssueTitles(repo: string): Map<string, number> {
  const out = gh(['issue', 'list', '-R', repo, '--state', 'all', '--limit', '200', '--json', 'number,title']);
  const issues = JSON.parse(out) as { number: number; title: string }[];
  return new Map(issues.map((i) => [i.title, i.number]));
}

function createIssue(repo: string, t: DemoTicket, existing: Map<string, number>): void {
  const found = existing.get(t.title);
  if (found !== undefined) {
    ok(`#${found} ${t.size.padEnd(6)} ${t.title} (already exists)`);
    return;
  }
  const url = gh(['issue', 'create', '-R', repo, '--title', t.title, '--label', TICKET_LABEL,
    '--body', issueFormBody(t)]);
  const number = Number(url.split('/').pop());
  ok(`#${number} ${t.size.padEnd(6)} ${t.title} → ${url}`);
  if (number !== t.issue_number) {
    console.warn(`  note: expected issue #${t.issue_number}; the repo already had other issues`);
  }
}

export async function seedIssues(env: DemoEnv): Promise<void> {
  const tickets = await fetchTickets(env.demoRepo);
  await registerRepo(env);
  ok(`registered ${env.demoRepo}`);
  ensureLabels(env.demoRepo);
  const existing = existingIssueTitles(env.demoRepo);
  for (const t of tickets) createIssue(env.demoRepo, t, existing);
  console.log('Tickets are created by the github-webhook function when it receives these labelled issues.');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--issues');
  if (unknown.length) throw new Error(`Unknown option(s): ${unknown.join(' ')}. Usage: seed-demo [--issues]`);

  const env = loadEnv();
  if (args.includes('--issues')) await seedIssues(env);
  else await seedTickets(env);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    fail(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
