// tokenSanta donor CLI. Commands: donate, status.

import { parseArgs } from 'node:util';
import { parsePct } from './budget.ts';
import { donate, dryRun } from './donate.ts';
import { BANNER, bad, say } from './output.ts';
import { makeClient, readSupabaseEnv, signIn } from './supabase.ts';
import type { ClaimedTicket } from './types.ts';

const USAGE = `Usage:
  npm run donate -- [--five-hour N] [--weekly N] [--max-tickets 10] [--once] [-v] [--keep]
  npm run donate -- --dry --repo <https clone url> [--branch main] [--install CMD] [--test CMD]
                    [--title T] [--body B] [--kind task|tests] [--skip-agent] [-v] [--keep]
  npm run status

  --five-hour / --weekly  simulated % of your Claude limits left (default: DONOR_FIVE_HOUR_LEFT / DONOR_WEEKLY_LEFT)
  --dry                   run the Docker phases against a repo without the database (dev aid)
  --skip-agent            with --dry: skip the Claude phase (no token needed)
  --keep                  keep the run's src/ and test/ folders under ~/.token-santa/runs/`;

const OPTIONS = {
  'five-hour': { type: 'string' },
  weekly: { type: 'string' },
  'max-tickets': { type: 'string', default: '10' },
  once: { type: 'boolean', default: false },
  verbose: { type: 'boolean', short: 'v', default: false },
  keep: { type: 'boolean', default: false },
  dry: { type: 'boolean', default: false },
  repo: { type: 'string' },
  branch: { type: 'string', default: 'main' },
  install: { type: 'string', default: '' },
  test: { type: 'string', default: 'npm test' },
  title: { type: 'string', default: 'Dry run: make a small improvement' },
  body: { type: 'string', default: '' },
  kind: { type: 'string', default: 'task' },
  'skip-agent': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

function maxTickets(values: Values): number {
  if (values.once) return 1;
  const n = Number(values['max-tickets']);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--max-tickets must be a positive integer, got "${values['max-tickets']}"`);
  return n;
}

function repoFromUrl(url: string): string {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/);
  if (!m?.[1]) throw new Error(`--repo must be an https GitHub URL like https://github.com/owner/name, got "${url}"`);
  return m[1];
}

function dryTicket(values: Values): ClaimedTicket {
  if (!values.repo) throw new Error('--dry needs --repo <https://github.com/owner/name>');
  const full = repoFromUrl(values.repo);
  if (values.kind !== 'task' && values.kind !== 'tests') throw new Error('--kind must be task or tests');
  return {
    attempt_id: '',
    ticket_id: 0,
    kind: values.kind,
    size: 'small',
    title: values.title,
    body: values.body,
    acceptance_criteria: '',
    install_command: values.install,
    test_command: values.test,
    previous_attempts: 0,
    last_error: null,
    repo_full_name: full,
    clone_url: `https://github.com/${full}.git`,
    default_branch: values.branch,
  };
}

async function status(): Promise<void> {
  const client = makeClient(readSupabaseEnv());
  await signIn(client);
  say(BANNER);
  const { data: stats, error: statsErr } = await client.from('impact_stats').select('*').maybeSingle();
  if (statsErr) throw new Error(`impact_stats: ${statsErr.message}`);
  if (stats) {
    say(
      `PRs opened ${stats.prs_opened} · merged ${stats.prs_merged} · queued ${stats.queued} · ` +
        `in progress ${stats.in_progress} · waiting on charity ${stats.needs_charity} · charities ${stats.charities}`,
    );
  }
  const { data: attempts, error } = await client
    .from('attempts')
    .select('started_at,outcome,error,tickets(id,title,size,pr_url)')
    .order('started_at', { ascending: false })
    .limit(10);
  if (error) throw new Error(`attempts: ${error.message}`);
  say('\nYour last 10 attempts (only you can see these):');
  if (!attempts || attempts.length === 0) say('  none yet');
  for (const a of attempts ?? []) {
    const t = (Array.isArray(a.tickets) ? a.tickets[0] : a.tickets) as
      | { id: number; title: string; size: string; pr_url: string | null }
      | null;
    const when = new Date(a.started_at as string).toLocaleString();
    say(`  ${when} · ${a.outcome} · #${t?.id ?? '?'} ${t?.size ?? ''} ${t?.title ?? ''}${t?.pr_url ? ` · ${t.pr_url}` : ''}`);
  }
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const command = positionals[0];
  if (values.help || !command) {
    say(USAGE);
    return;
  }
  if (command === 'status') return status();
  if (command !== 'donate') throw new Error(`unknown command "${command}"\n\n${USAGE}`);

  if (values.dry) {
    await dryRun({ verbose: values.verbose, keep: values.keep, skipAgent: values['skip-agent'], ticket: dryTicket(values) });
    return;
  }
  const prMode = (process.env.PR_MODE ?? 'gh').trim();
  if (prMode !== 'gh' && prMode !== 'bot') throw new Error(`PR_MODE must be gh or bot, got "${prMode}"`);
  await donate({
    budget: {
      fiveHour: parsePct(values['five-hour'] ?? process.env.DONOR_FIVE_HOUR_LEFT ?? '100', '--five-hour'),
      weekly: parsePct(values.weekly ?? process.env.DONOR_WEEKLY_LEFT ?? '100', '--weekly'),
    },
    maxTickets: maxTickets(values),
    verbose: values.verbose,
    keep: values.keep,
    prMode,
  });
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (err: unknown) => {
    bad(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
