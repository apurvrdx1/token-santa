// Shared types. Shapes follow the contracts in the build plan (4.2, 4.5, 4.6, 4.7).

export type TicketSize = 'small' | 'medium' | 'large';
export type TicketKind = 'task' | 'tests';

export type TicketStatus =
  | 'blocked'
  | 'queued'
  | 'in_progress'
  | 'pr_open'
  | 'done'
  | 'rejected'
  | 'flagged'
  | 'needs_attention'
  | 'cancelled';

/** Returned by rpc('claim_ticket'). */
export interface ClaimedTicket {
  attempt_id: string;
  ticket_id: number;
  kind: TicketKind;
  size: TicketSize;
  title: string;
  body: string;
  acceptance_criteria: string;
  install_command: string;
  test_command: string;
  previous_attempts: number;
  last_error: string | null;
  repo_full_name: string;
  clone_url: string;
  default_branch: string;
}

export interface ChangedFile {
  path: string;
  mode: '100644' | '100755';
  /** null means the file was deleted. */
  content_base64: string | null;
}

export interface Changes {
  base_sha: string;
  files: ChangedFile[];
}

/** Outcomes the submit-result Edge Function accepts. */
export type SubmitOutcome = 'passed' | 'tests_failed' | 'no_changes' | 'agent_error' | 'baseline_failed';

export interface SubmitRequest {
  attempt_id: string;
  outcome: SubmitOutcome;
  summary?: string;
  error?: string;
  pr_url?: string;
  pr_number?: number;
}

export interface SubmitResponse {
  ok: true;
  ticket_id: number;
  status: TicketStatus;
  attempts: number;
  pr_url?: string;
}

export interface SizeRule {
  size: TicketSize;
  min_remaining_pct: number;
  est_cost_pct: number;
}
