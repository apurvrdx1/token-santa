// Supabase client with a file-backed session so the anonymous donor identity persists.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const STATE_DIR = join(homedir(), '.token-santa');

export interface SupabaseEnv {
  url: string;
  anonKey: string;
}

export function readSupabaseEnv(env: NodeJS.ProcessEnv = process.env): SupabaseEnv {
  const url = env.SUPABASE_URL?.trim();
  const anonKey = env.SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) {
    throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY must be set (see client/.env.example).');
  }
  if (!/^https?:\/\//.test(url)) throw new Error(`SUPABASE_URL must start with https://, got "${url}"`);
  return { url, anonKey };
}

export function sessionFile(url: string, dir: string = STATE_DIR): string {
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 16);
  return join(dir, `session-${hash}.json`);
}

/** Minimal storage adapter for supabase-js backed by one JSON file (dir 0700, file 0600). */
export function fileStorage(file: string, dir: string = STATE_DIR) {
  const load = (): Record<string, string> => {
    if (!existsSync(file)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  const save = (data: Record<string, string>): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  };
  return {
    getItem: (key: string): string | null => load()[key] ?? null,
    setItem: (key: string, value: string): void => save({ ...load(), [key]: value }),
    removeItem: (key: string): void => {
      const { [key]: _removed, ...rest } = load();
      save(rest);
    },
  };
}

export function makeClient(env: SupabaseEnv): SupabaseClient {
  return createClient(env.url, env.anonKey, {
    auth: {
      storage: fileStorage(sessionFile(env.url)),
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
}

/** Reuses the saved session, else signs in anonymously. Returns the donor's user id. */
export async function signIn(client: SupabaseClient): Promise<string> {
  const { data: existing } = await client.auth.getSession();
  if (existing.session) {
    const { data, error } = await client.auth.getUser();
    if (!error && data.user) return data.user.id;
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
  }
  const { data, error } = await client.auth.signInAnonymously();
  if (error || !data.user) {
    const msg = error?.message ?? 'no user returned';
    if (/anonymous/i.test(msg) && /disabled/i.test(msg)) {
      throw new Error(
        'Anonymous sign-ins are disabled for this Supabase project. Enable them in ' +
          'Authentication → Sign In / Providers → "Allow anonymous sign-ins".',
      );
    }
    throw new Error(`Could not sign in anonymously: ${msg}`);
  }
  return data.user.id;
}
