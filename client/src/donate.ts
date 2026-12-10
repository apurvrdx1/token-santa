// The donate loop: claim → run pipeline → upload → (open PR) → submit → spend.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FunctionsHttpError, type SupabaseClient } from '@supabase/supabase-js';
import {
  describeBudget, floorPct, normaliseRules, remainingPct, spend, type Budget,
} from './budget.ts';
import { dockerRunning, killAllRunning, missingImages } from './docker.ts';
import { BANNER, bad, ok, outcomeLine, say, secs, warn } from './output.ts';
import { cleanupRun, runPipeline, type PipelineResult } from './pipeline.ts';
import { openPullRequest } from './pr.ts';
import { makeClient, readSupabaseEnv, signIn } from './supabase.ts';
import type { ClaimedTicket, SizeRule, SubmitRequest, SubmitResponse } from './types.ts';

export interface DonateOptions {
  budget: Budget;
  maxTickets: number;
  verbose: boolean;
  keep: boolean;
  prMode: 'gh' | 'bot';
}

export interface DryOptions {
  verbose: boolean;
  keep: boolean;
  skipAgent: boolean;
  ticket: ClaimedTicket;
}

function preflight(needToken: boolean): void {
  if (needToken && !process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    throw new Error('CLAUDE_CODE_OAUTH_TOKEN is not set. Run `claude setup-token` and put it in client/.env.');
  }
  if (!dockerRunning()) throw new Error('Docker is not running. Start OrbStack or Docker Desktop and retry.');
  const missing = missingImages();
  if (missing.length > 0) throw new Error(`Missing Docker image(s): ${missing.join(', ')}. Run: npm run build-images`);
}

async function runWithProgress(ticket: ClaimedTicket, attemptId: string, verbose: boolean, skipAgent = false) {
  return runPipeline(ticket, {
    attemptId,
    verbose,
    skipAgent,
    onPhaseStart: (p) => say(`  → ${p}${p === 'agent' ? ' (Claude Code, file tools only)' : ''}`),
    onPhaseEnd: (p, r) =>
      say(`  ${r.exitCode === 0 ? '✔' : '✖'} ${p} ${secs(r.durationMs)}${r.exitCode === 0 ? '' : ` (exit ${r.exitCode}${r.timedOut ? ', timed out' : ''})`}`),
    onOutput: verbose ? (chunk) => process.stdout.write(chunk.toString('utf8').replace(/^/gm, '    │ ')) : undefined,
  });
}

async function loadRules(client: SupabaseClient): Promise<SizeRule[]> {
  const { data, error } = await client.from('size_rules').select('size,min_remaining_pct,est_cost_pct');
  if (error) warn(`Could not load size_rules (${error.message}); using built-in defaults.`);
  return normaliseRules(data);
}

async function upload(client: SupabaseClient, uid: string, result: PipelineResult, attemptId: string): Promise<void> {
  const files: Array<[string, string]> = [
    ['changes.json', 'application/json'],
    ['patch.diff', 'text/plain'],
    ['log.txt', 'text/plain'],
  ];
  for (const [name, contentType] of files) {
    const file = join(result.dirs.out, name);
    if (!existsSync(file)) continue;
    const { error } = await client.storage
      .from('results')
      .upload(`${uid}/${attemptId}/${name}`, readFileSync(file), { contentType, upsert: false });
    if (error) warn(`Upload of ${name} failed: ${error.message}`);
  }
}

async function submit(client: SupabaseClient, body: SubmitRequest): Promise<SubmitResponse> {
  const { data, error } = await client.functions.invoke('submit-result', { body });
  if (error) {
    let detail = error.message;
    if (error instanceof FunctionsHttpError) {
      const payload = await error.context.json().catch(() => null);
      if (payload && typeof payload.error === 'string') detail = payload.error;
    }
    throw new Error(`submit-result failed: ${detail}`);
  }
  return data as SubmitResponse;
}

async function issueNumberOf(client: SupabaseClient, ticketId: number): Promise<number | null> {
  const { data } = await client.from('tickets').select('issue_number').eq('id', ticketId).maybeSingle();
  return (data?.issue_number as number | null | undefined) ?? null;
}

function printTicket(t: ClaimedTicket): void {
  say();
  say(`Ticket #${t.ticket_id} · ${t.size} · ${t.repo_full_name}`);
  say(`  ${t.title}`);
  if (t.previous_attempts > 0) say(`  retry: ${t.previous_attempts} earlier attempt(s) failed`);
}

async function buildSubmission(
  client: SupabaseClient, ticket: ClaimedTicket, result: PipelineResult, prMode: 'gh' | 'bot',
): Promise<SubmitRequest> {
  const base: SubmitRequest = {
    attempt_id: ticket.attempt_id,
    outcome: result.outcome,
    summary: result.summary || undefined,
    error: result.error,
  };
  if (result.outcome !== 'passed' || prMode !== 'gh' || !result.changes) return base;
  say('  → opening pull request with gh');
  try {
    const pr = await openPullRequest({
      ticket, changes: result.changes, summary: result.summary ?? '',
      issueNumber: await issueNumberOf(client, ticket.ticket_id), workDir: result.dirs.root,
    });
    return { ...base, pr_url: pr.url, pr_number: pr.number };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    bad(`could not open the PR: ${msg.split('\n')[0]}`);
    return { ...base, outcome: 'agent_error', error: `Opening the pull request failed: ${msg}` };
  }
}

export async function donate(opts: DonateOptions): Promise<void> {
  preflight(true);
  const client = makeClient(readSupabaseEnv());
  const uid = await signIn(client);
  const rules = await loadRules(client);
  const floor = floorPct(rules);
  let budget = opts.budget;
  let current: ClaimedTicket | null = null;
  let stopping = false;

  process.on('SIGINT', () => {
    if (stopping) process.exit(130);
    stopping = true;
    say('\nStopping: killing containers…');
    const killed = killAllRunning();
    if (killed.length > 0) say(`  killed ${killed.join(', ')}`);
    const attempt = current;
    if (!attempt) process.exit(130);
    void Promise.resolve(client.rpc('abandon_attempt', { attempt_id: attempt.attempt_id }))
      .then(({ error }) => {
        if (error) bad(`could not release ticket #${attempt.ticket_id}: ${error.message}`);
        else ok(`ticket #${attempt.ticket_id} back on the queue, at the front (counts as one failed attempt)`);
      })
      .catch((err: unknown) => bad(`could not release ticket #${attempt.ticket_id}: ${String(err)}`))
      .finally(() => process.exit(130));
  });

  say(BANNER);
  say(describeBudget(budget, rules));

  for (let n = 0; n < opts.maxTickets && !stopping; n++) {
    const left = remainingPct(budget);
    if (left < floor) {
      say(`Below ${floor}% left: stopping. Thank you!`);
      break;
    }
    const { data, error } = await client.rpc('claim_ticket', { remaining_pct: Math.floor(left) });
    if (error) throw new Error(`claim_ticket failed: ${error.message}`);
    if (!data) {
      say('No tickets fit right now.');
      break;
    }
    const ticket = data as ClaimedTicket;
    current = ticket;
    printTicket(ticket);

    const result = await runWithProgress(ticket, ticket.attempt_id, opts.verbose);
    if (stopping) return;
    await upload(client, uid, result, ticket.attempt_id);
    const submission = await buildSubmission(client, ticket, result, opts.prMode);
    const response = await submit(client, submission);
    current = null;
    const line = outcomeLine({ ...result, outcome: submission.outcome }, response);
    (line.good ? ok : bad)(line.text);
    if (!opts.keep) cleanupRun(result.dirs);

    budget = spend(budget, ticket.size, rules);
    say(describeBudget(budget, rules));
  }
}

export async function dryRun(opts: DryOptions): Promise<PipelineResult> {
  preflight(!opts.skipAgent);
  process.on('SIGINT', () => {
    killAllRunning();
    process.exit(130);
  });
  say(`${BANNER} (dry run: no claim, no submit)`);
  printTicket(opts.ticket);
  const attemptId = opts.ticket.attempt_id || `dry-${randomUUID()}`;
  const result = await runWithProgress(opts.ticket, attemptId, opts.verbose, opts.skipAgent);
  const files = result.changes?.files.length ?? 0;
  (result.outcome === 'passed' ? ok : bad)(
    `dry run outcome: ${result.outcome} · ${files} file(s) changed · ${secs(result.durationMs)}`,
  );
  if (result.error) say(result.error.split('\n').slice(-15).join('\n'));
  if (result.summary) say(`\nPR description from Claude:\n${result.summary}`);
  say(`\nRun folder: ${result.dirs.root} (log: out/log.txt, patch: out/patch.diff)`);
  if (!opts.keep) cleanupRun(result.dirs);
  return result;
}
