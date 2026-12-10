// Shared helpers for seed-demo.ts and reset-demo.ts.
// Dependency-free: talks to PostgREST RPC with fetch, reads client/.env with
// process.loadEnvFile (Node 22+). Runs under tsx or Node's own type stripping.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const SIZES = ['small', 'medium', 'large'] as const;
export type Size = (typeof SIZES)[number];

export interface DemoTicket {
  issue_number: number;
  size: Size;
  title: string;
  body: string;
  acceptance_criteria: string;
  install_command: string;
  test_command: string;
}

export interface DemoEnv {
  supabaseUrl: string;
  serviceRoleKey: string;
  demoRepo: string; // owner/name
  owner: string;
}

const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TICKETS_FILE = 'token-santa-tickets.json';

export function loadEnv(env: NodeJS.ProcessEnv = process.env): DemoEnv {
  const envFile = join(CLIENT_DIR, '.env');
  if (env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);

  const missing = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DEMO_REPO'].filter((k) => !env[k]?.trim());
  if (missing.length) throw new Error(`Missing in client/.env: ${missing.join(', ')}`);

  const demoRepo = env.DEMO_REPO!.trim();
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(demoRepo);
  if (!match) throw new Error(`DEMO_REPO must look like owner/name, got "${demoRepo}"`);

  return {
    supabaseUrl: env.SUPABASE_URL!.trim().replace(/\/+$/, ''),
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY!.trim(),
    demoRepo,
    owner: match[1],
  };
}

/** Headers for a service-role call. Legacy keys are JWTs (eyJ…) and also go in Authorization; new sb_secret_ keys go in apikey only. */
export function authHeaders(key: string): Record<string, string> {
  const headers: Record<string, string> = { apikey: key, 'Content-Type': 'application/json' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  return headers;
}

export async function rpc<T>(env: DemoEnv, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${env.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: authHeaders(env.serviceRoleKey),
    body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try {
      const err = JSON.parse(text) as { message?: string; hint?: string };
      message = [err.message, err.hint].filter(Boolean).join(' (hint: ') + (err.hint ? ')' : '');
    } catch {
      // not JSON; keep raw text
    }
    throw new Error(`${fn} failed with HTTP ${res.status}: ${message || res.statusText}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** Validate the parsed token-santa-tickets.json. Throws with the first problem found. */
export function parseTickets(raw: unknown): DemoTicket[] {
  const list = (raw as { tickets?: unknown })?.tickets;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${TICKETS_FILE}: "tickets" must be a non-empty array`);

  const seen = new Set<number>();
  return list.map((t: Record<string, unknown>, i) => {
    const where = `${TICKETS_FILE} ticket[${i}]`;
    const n = t.issue_number;
    if (!Number.isInteger(n) || (n as number) < 1) throw new Error(`${where}: issue_number must be a positive integer`);
    if (seen.has(n as number)) throw new Error(`${where}: duplicate issue_number ${n}`);
    seen.add(n as number);
    if (!SIZES.includes(t.size as Size)) throw new Error(`${where}: size must be one of ${SIZES.join(', ')}`);
    for (const key of ['title', 'body', 'acceptance_criteria', 'test_command']) {
      if (typeof t[key] !== 'string' || !(t[key] as string).trim()) throw new Error(`${where}: ${key} is required`);
    }
    if (t.install_command !== undefined && typeof t.install_command !== 'string') {
      throw new Error(`${where}: install_command must be a string`);
    }
    return {
      issue_number: n as number,
      size: t.size as Size,
      title: t.title as string,
      body: t.body as string,
      acceptance_criteria: t.acceptance_criteria as string,
      install_command: (t.install_command as string | undefined) ?? '',
      test_command: t.test_command as string,
    };
  });
}

/** The demo repo is the source of truth for tickets; read the file from its default branch. */
export async function fetchTickets(demoRepo: string, branch = 'main'): Promise<DemoTicket[]> {
  const url = `https://raw.githubusercontent.com/${demoRepo}/${branch}/${TICKETS_FILE}?t=${Date.now()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not fetch ${TICKETS_FILE} from ${demoRepo} (HTTP ${res.status})`);
  return parseTickets(await res.json());
}

/** Issue body in GitHub issue-form format, matching .github/ISSUE_TEMPLATE/token-santa.yml in the demo repo. */
export function issueFormBody(t: DemoTicket, hasTests = true): string {
  const field = (label: string, value: string) => `### ${label}\n\n${value.trim() || '_No response_'}`;
  return [
    field('What needs doing', t.body),
    field('Acceptance criteria', t.acceptance_criteria),
    field('Size', t.size),
    field('Does this repo already have automated tests?', hasTests ? 'Yes' : 'No'),
    field('Install command', t.install_command),
    field('Test command', t.test_command),
  ].join('\n\n') + '\n';
}

export const ok = (msg: string) => console.log(`✔ ${msg}`);
export const fail = (msg: string) => console.error(`✖ ${msg}`);
