// Plain terminal output: no colours needed, status always in words.

import type { PipelineResult } from './pipeline.ts';
import type { SubmitResponse } from './types.ts';

export const BANNER = 'tokenSanta · thanks for donating your spare limits';

export const say = (line = ''): void => {
  process.stdout.write(`${line}\n`);
};
export const ok = (line: string): void => say(`✔ ${line}`);
export const bad = (line: string): void => say(`✖ ${line}`);
export const warn = (line: string): void => {
  process.stderr.write(`! ${line}\n`);
};

export const secs = (ms: number): string => `${Math.round(ms / 1000)}s`;

const REASON: Record<string, string> = {
  tests_failed: 'tests failed',
  no_changes: 'no changes were made',
  agent_error: 'the agent run failed',
  baseline_failed: "baseline broken: the charity's tests fail before any change",
  passed: 'passed',
};

/** One line describing what happened to the ticket after submit-result. */
export function outcomeLine(result: PipelineResult, response: SubmitResponse): { good: boolean; text: string } {
  const reason = REASON[result.outcome] ?? result.outcome;
  switch (response.status) {
    case 'pr_open':
      return { good: true, text: `PR opened in ${secs(result.durationMs)}: ${response.pr_url ?? '(no URL returned)'}` };
    case 'queued':
      return { good: false, text: `${reason} → back on the queue, at the front (attempt ${response.attempts} of 3)` };
    case 'flagged':
      return { good: false, text: `${reason} → flagged after ${response.attempts} failed attempts; the charity will rewrite or split it` };
    case 'needs_attention':
      return { good: false, text: `${REASON.baseline_failed} → sent back to the charity (no strike)` };
    default:
      return { good: false, text: `${reason} → ticket is now ${response.status}` };
  }
}
