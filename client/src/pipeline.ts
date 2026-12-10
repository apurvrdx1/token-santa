// Runs one ticket through the Docker phases:
// clone → prepare → baseline → agent → collect → verify.
// Claude only ever sees the pristine clone (src); charity code runs only in the
// sandbox copy (test), without the token, and offline for tests.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { runContainer, SANDBOX_IMAGE, WORKER_IMAGE, type RunResult, type RunSpec } from './docker.ts';
import { buildPrompt } from './prompt.ts';
import { STATE_DIR } from './supabase.ts';
import type { Changes, ClaimedTicket, SubmitOutcome } from './types.ts';

export type PhaseName = 'clone' | 'prepare' | 'baseline' | 'agent' | 'collect' | 'verify';

export const PHASE_FAILURE: Readonly<Record<PhaseName, SubmitOutcome>> = {
  clone: 'agent_error',
  prepare: 'baseline_failed',
  baseline: 'baseline_failed',
  agent: 'agent_error',
  collect: 'agent_error',
  verify: 'tests_failed',
};

const MINUTE = 60_000;
const ERROR_TAIL_CHARS = 2000;

export interface Timeouts {
  clone: number;
  install: number;
  tests: number;
  agent: number;
}

function minutes(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = Number(env[name]);
  return (Number.isFinite(v) && v > 0 ? v : fallback) * MINUTE;
}

export function timeoutsFromEnv(env: NodeJS.ProcessEnv = process.env): Timeouts {
  return {
    clone: minutes(env, 'TS_CLONE_TIMEOUT_MIN', 5),
    install: minutes(env, 'TS_INSTALL_TIMEOUT_MIN', 10),
    tests: minutes(env, 'TS_TEST_TIMEOUT_MIN', 10),
    agent: minutes(env, 'TS_AGENT_TIMEOUT_MIN', 20),
  };
}

export interface RunDirs {
  root: string;
  src: string;
  test: string;
  out: string;
}

export function runDirs(attemptId: string, base: string = join(STATE_DIR, 'runs')): RunDirs {
  if (!/^[A-Za-z0-9-]+$/.test(attemptId)) throw new Error(`invalid attempt id: ${attemptId}`);
  const root = join(base, attemptId);
  return { root, src: join(root, 'src'), test: join(root, 'test'), out: join(root, 'out') };
}

export interface ClaudeResult {
  ok: boolean;
  summary: string;
  detail: string;
}

/** Interprets /out/claude.json from `claude -p --output-format json`. */
export function parseClaudeOutput(raw: string): ClaudeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, summary: '', detail: 'Claude produced no JSON result.' };
  }
  // Some versions emit an array of events; the result is the last 'result' entry.
  const obj = (Array.isArray(parsed) ? [...parsed].reverse().find((e) => e?.type === 'result') : parsed) as
    | { result?: unknown; is_error?: unknown; subtype?: unknown; num_turns?: unknown }
    | undefined;
  if (!obj || typeof obj !== 'object') return { ok: false, summary: '', detail: 'Claude result was empty.' };
  const summary = typeof obj.result === 'string' ? obj.result.trim() : '';
  const subtype = typeof obj.subtype === 'string' ? obj.subtype : '';
  // Hitting max turns still leaves useful edits; let collect/verify judge them.
  const ok = obj.is_error !== true || subtype === 'error_max_turns';
  const detail = `subtype=${subtype || 'unknown'} turns=${String(obj.num_turns ?? '?')}`;
  return { ok, summary, detail: ok ? detail : `Claude reported an error (${detail}). ${summary}`.trim() };
}

export interface PhaseRecord {
  phase: PhaseName;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
}

export interface PipelineResult {
  outcome: SubmitOutcome;
  summary?: string;
  error?: string;
  failedPhase?: PhaseName;
  changes?: Changes;
  phases: PhaseRecord[];
  dirs: RunDirs;
  durationMs: number;
}

export interface PipelineOptions {
  attemptId: string;
  verbose?: boolean;
  skipAgent?: boolean;
  timeouts?: Timeouts;
  env?: NodeJS.ProcessEnv;
  /** Progress hooks for the CLI. */
  onPhaseStart?: (phase: PhaseName) => void;
  onPhaseEnd?: (phase: PhaseName, result: RunResult) => void;
  onOutput?: (chunk: Buffer) => void;
}

const tailText = (text: string, n: number): string => (text.length > n ? text.slice(-n) : text);

function failure(phase: PhaseName, res: RunResult, timeoutMs: number): string {
  const head = res.timedOut
    ? `${phase} timed out after ${Math.round(timeoutMs / MINUTE)} min`
    : `${phase} failed (exit ${res.exitCode})`;
  const out = tailText(res.output.trim(), ERROR_TAIL_CHARS);
  return out ? `${head}\n${out}` : head;
}

function phaseSpecs(ticket: ClaimedTicket, dirs: RunDirs, name: (p: PhaseName) => string, env: NodeJS.ProcessEnv) {
  const install = ticket.install_command.trim() || 'true';
  const test = ticket.test_command;
  const maxTurns = env.TH_MAX_TURNS?.trim();
  const specs: Record<PhaseName, RunSpec> = {
    clone: {
      name: name('clone'), image: WORKER_IMAGE, network: true,
      mounts: [{ host: dirs.src, container: '/work/src' }, { host: dirs.out, container: '/out' }],
      command: ['ts-clone', ticket.clone_url, ticket.default_branch],
    },
    prepare: {
      name: name('prepare'), image: SANDBOX_IMAGE, network: true,
      mounts: [{ host: dirs.src, container: '/src', readOnly: true }, { host: dirs.test, container: '/work/test' }],
      command: ['sh', '-c', 'cp -a /src/. /work/test/ && cd /work/test && exec sh -c "$1"', 'sh', install],
    },
    baseline: {
      name: name('baseline'), image: SANDBOX_IMAGE, network: false, workdir: '/work/test',
      mounts: [{ host: dirs.test, container: '/work/test' }],
      command: ['sh', '-c', test],
    },
    agent: {
      name: name('agent'), image: WORKER_IMAGE, network: true,
      mounts: [{ host: dirs.src, container: '/work/src' }, { host: dirs.out, container: '/out' }],
      passEnv: ['CLAUDE_CODE_OAUTH_TOKEN'],
      env: maxTurns ? { TH_MAX_TURNS: maxTurns } : {},
      command: ['ts-agent'],
    },
    collect: {
      name: name('collect'), image: WORKER_IMAGE, network: false,
      mounts: [{ host: dirs.src, container: '/work/src' }, { host: dirs.out, container: '/out' }],
      command: ['ts-collect'],
    },
    verify: {
      name: name('verify'), image: SANDBOX_IMAGE, network: false,
      mounts: [
        { host: dirs.test, container: '/work/test' },
        { host: join(dirs.out, 'changes.json'), container: '/changes.json', readOnly: true },
      ],
      command: ['sh', '-c', 'ts-apply /changes.json /work/test && cd /work/test && exec sh -c "$1"', 'sh', test],
    },
  };
  return specs;
}

export async function runPipeline(ticket: ClaimedTicket, opts: PipelineOptions): Promise<PipelineResult> {
  const started = Date.now();
  const env = opts.env ?? process.env;
  const timeouts = opts.timeouts ?? timeoutsFromEnv(env);
  const dirs = runDirs(opts.attemptId);
  rmSync(dirs.root, { recursive: true, force: true });
  for (const d of [dirs.src, dirs.test, dirs.out]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const logFile = join(dirs.out, 'log.txt');
  writeFileSync(logFile, `tokenSanta run ${opts.attemptId} · ${ticket.repo_full_name} · ticket ${ticket.ticket_id}\n`);

  const short = opts.attemptId.replace(/-/g, '').slice(0, 8);
  const specs = phaseSpecs(ticket, dirs, (p) => `ts-${short}-${p}`, env);
  const timeoutFor: Record<PhaseName, number> = {
    clone: timeouts.clone, prepare: timeouts.install, baseline: timeouts.tests,
    agent: timeouts.agent, collect: timeouts.clone, verify: timeouts.tests,
  };
  const phases: PhaseRecord[] = [];
  const outputs: Partial<Record<PhaseName, string>> = {};

  const done = (r: Omit<PipelineResult, 'phases' | 'dirs' | 'durationMs'>): PipelineResult => ({
    ...r, phases, dirs, durationMs: Date.now() - started,
  });

  const run = async (phase: PhaseName): Promise<RunResult> => {
    opts.onPhaseStart?.(phase);
    const res = await runContainer(specs[phase], { timeoutMs: timeoutFor[phase], onOutput: opts.onOutput, env });
    phases.push({ phase, exitCode: res.exitCode, timedOut: res.timedOut, durationMs: res.durationMs });
    outputs[phase] = res.output;
    appendFileSync(
      logFile,
      `\n===== ${phase} · exit ${res.exitCode}${res.timedOut ? ' (timed out)' : ''} · ${(res.durationMs / 1000).toFixed(1)}s =====\n${res.output}`,
    );
    opts.onPhaseEnd?.(phase, res);
    return res;
  };

  const order: PhaseName[] = ['clone', 'prepare'];
  if (ticket.kind === 'task') order.push('baseline');
  for (const phase of order) {
    const res = await run(phase);
    if (res.exitCode !== 0) {
      return done({ outcome: PHASE_FAILURE[phase], failedPhase: phase, error: failure(phase, res, timeoutFor[phase]) });
    }
  }

  let summary = '';
  writeFileSync(join(dirs.out, 'prompt.md'), buildPrompt({ ticket, baselineOutput: outputs.baseline }));
  if (!opts.skipAgent) {
    const res = await run('agent');
    const claudeFile = join(dirs.out, 'claude.json');
    const claude = parseClaudeOutput(existsSync(claudeFile) ? readFileSync(claudeFile, 'utf8') : '');
    if (res.exitCode !== 0 && !claude.summary) {
      return done({ outcome: 'agent_error', failedPhase: 'agent', error: failure('agent', res, timeouts.agent) });
    }
    if (!claude.ok) return done({ outcome: 'agent_error', failedPhase: 'agent', error: claude.detail });
    summary = claude.summary;
  }

  const collected = await run('collect');
  if (collected.exitCode !== 0) {
    return done({ outcome: 'agent_error', failedPhase: 'collect', summary, error: failure('collect', collected, timeouts.clone) });
  }
  const changes = JSON.parse(readFileSync(join(dirs.out, 'changes.json'), 'utf8')) as Changes;
  if (changes.files.length === 0) {
    return done({ outcome: 'no_changes', summary, changes, error: 'Claude finished without changing any files.' });
  }

  const verified = await run('verify');
  if (verified.exitCode !== 0) {
    return done({
      outcome: 'tests_failed', failedPhase: 'verify', summary, changes,
      error: failure('verify', verified, timeouts.tests),
    });
  }
  return done({ outcome: 'passed', summary, changes });
}

/** Removes the bulky working copies, keeping out/ (logs, patch, changes). */
export function cleanupRun(dirs: RunDirs): void {
  rmSync(dirs.src, { recursive: true, force: true });
  rmSync(dirs.test, { recursive: true, force: true });
}
