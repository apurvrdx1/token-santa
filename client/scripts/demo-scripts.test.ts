// node --test client/scripts/demo-scripts.test.ts
// Unit tests for the helpers, plus seed/reset run as real subprocesses against a
// fake PostgREST that implements register_repo / create_ticket / reset_demo per PLAN 4.2.
// The ticket list is fetched from the live demo repo, so this needs network access.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { authHeaders, issueFormBody, loadEnv, parseTickets } from './lib/demo.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO_REPO = process.env.DEMO_REPO ?? 'apurvrdx1/blood-bank-directory';

const ticket = {
  issue_number: 1, size: 'small', title: 'T', body: 'Do it', acceptance_criteria: '- works',
  install_command: '', test_command: 'npm test',
};

test('parseTickets accepts a valid list and fills install_command', () => {
  const { install_command: _, ...noInstall } = ticket;
  const t = parseTickets({ tickets: [noInstall] })[0]!;
  assert.equal(t.install_command, '');
  assert.equal(t.size, 'small');
});

test('parseTickets rejects bad size, duplicate numbers, missing test command and empty lists', () => {
  assert.throws(() => parseTickets({ tickets: [{ ...ticket, size: 'huge' }] }), /size/);
  assert.throws(() => parseTickets({ tickets: [ticket, ticket] }), /duplicate/);
  assert.throws(() => parseTickets({ tickets: [{ ...ticket, test_command: ' ' }] }), /test_command/);
  assert.throws(() => parseTickets({ tickets: [{ ...ticket, issue_number: 0 }] }), /issue_number/);
  assert.throws(() => parseTickets({ tickets: [] }), /non-empty/);
});

test('issueFormBody uses the issue-form headings and _No response_ for empty fields', () => {
  const body = issueFormBody(ticket as never);
  assert.match(body, /^### What needs doing\n\nDo it\n\n### Acceptance criteria\n\n- works\n\n### Size\n\nsmall\n\n/);
  assert.match(body, /### Does this repo already have automated tests\?\n\nYes\n/);
  assert.match(body, /### Install command\n\n_No response_\n/);
  assert.match(body, /### Test command\n\nnpm test\n$/);
});

test('authHeaders sends Bearer only for legacy JWT keys', () => {
  assert.equal(authHeaders('eyJabc').Authorization, 'Bearer eyJabc');
  assert.equal(authHeaders('sb_secret_abc').Authorization, undefined);
  assert.equal(authHeaders('sb_secret_abc').apikey, 'sb_secret_abc');
});

test('loadEnv validates required vars and DEMO_REPO shape', () => {
  assert.throws(() => loadEnv({}), /SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DEMO_REPO/);
  const base = { SUPABASE_URL: 'https://x.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'k' };
  assert.throws(() => loadEnv({ ...base, DEMO_REPO: 'nope' }), /owner\/name/);
  const env = loadEnv({ ...base, DEMO_REPO: 'acme/repo' });
  assert.equal(env.owner, 'acme');
  assert.equal(env.supabaseUrl, 'https://x.supabase.co');
});

// ---- fake PostgREST --------------------------------------------------------

interface FakeDb {
  repos: Map<string, { approved: boolean }>;
  tickets: Map<string, number>; // "repo#issue" -> id
  queued: number;
  nextId: number;
  calls: { fn: string; args: Record<string, unknown>; headers: Record<string, unknown> }[];
}

function startFake(): Promise<{ server: Server; url: string; db: FakeDb }> {
  const db: FakeDb = { repos: new Map(), tickets: new Map(), queued: 0, nextId: 1, calls: [] };
  const reply = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const fn = req.url?.replace('/rest/v1/rpc/', '') ?? '';
      const args = raw ? JSON.parse(raw) : {};
      db.calls.push({ fn, args, headers: req.headers });
      if (req.headers.apikey !== 'eyJfake') return reply(res, 401, { message: 'Invalid API key' });
      if (fn === 'register_repo') {
        const keys = ['org_login', 'org_name', 'full_name', 'default_branch', 'installation_id', 'auto_approve'];
        if (Object.keys(args).sort().join() !== keys.sort().join()) return reply(res, 404, { message: 'no such function signature' });
        db.repos.set(args.full_name, { approved: args.auto_approve === true });
        return reply(res, 200, 1);
      }
      if (fn === 'create_ticket') {
        const keys = ['repo_full_name', 'issue_number', 'size', 'title', 'body', 'acceptance', 'install_command', 'test_command', 'repo_has_tests'];
        if (Object.keys(args).sort().join() !== keys.sort().join()) return reply(res, 404, { message: 'no such function signature' });
        if (!db.repos.get(args.repo_full_name)?.approved) return reply(res, 400, { message: 'repo unknown or org not approved' });
        const key = `${args.repo_full_name}#${args.issue_number}`;
        if (!db.tickets.has(key)) { db.tickets.set(key, db.nextId++); db.queued++; }
        return reply(res, 200, db.tickets.get(key));
      }
      if (fn === 'reset_demo') {
        const out = { tickets_removed: db.tickets.size, messages_purged: db.queued };
        db.tickets.clear(); db.queued = 0;
        return reply(res, 200, out);
      }
      return reply(res, 404, { message: `function ${fn} not found` });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as { port: number };
    resolve({ server, url: `http://127.0.0.1:${addr.port}`, db });
  }));
}

function run(script: string, url: string, key = 'eyJfake'): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(HERE, script)], {
      env: { ...process.env, SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key, DEMO_REPO },
    }, (error, out, err) => resolve({ code: error ? (error.code as number) ?? 1 : 0, out, err }));
  });
}

test('seed-demo registers the repo (auto-approved) and prints four ✔ ticket lines', async () => {
  const { server, url, db } = await startFake();
  try {
    const r = await run('seed-demo.ts', url);
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trim().split('\n').filter((l) => l.startsWith('✔'));
    assert.equal(lines.length, 4, r.out);
    assert.deepEqual(lines.map((l) => l.match(/#(\d) (\w+)/)!.slice(1).join(' ')),
      ['1 small', '2 small', '3 medium', '4 large']);
    assert.equal(db.queued, 4);
    const reg = db.calls.find((c) => c.fn === 'register_repo')!;
    assert.deepEqual(reg.args, {
      org_login: DEMO_REPO.split('/')[0], org_name: DEMO_REPO.split('/')[0], full_name: DEMO_REPO,
      default_branch: 'main', installation_id: null, auto_approve: true,
    });
    assert.ok(db.calls.filter((c) => c.fn === 'create_ticket').every((c) => c.args.repo_has_tests === true));
    assert.equal(reg.headers.authorization, 'Bearer eyJfake');
  } finally { server.close(); }
});

test('reset-demo works twice in a row and leaves exactly 4 queued tickets', async () => {
  const { server, url, db } = await startFake();
  try {
    await run('seed-demo.ts', url);
    for (let i = 0; i < 2; i++) {
      const r = await run('reset-demo.ts', url);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /✔ reset: 4 tickets removed, 4 queue messages purged/);
      assert.equal(r.out.split('\n').filter((l) => /^✔ #\d/.test(l)).length, 4);
      assert.match(r.out, /xargs -n1 gh pr close -R .+ --delete-branch/);
      assert.equal(db.queued, 4);
    }
  } finally { server.close(); }
});

test('seed-demo exits 1 with a ✖ line when the key is rejected', async () => {
  const { server, url } = await startFake();
  try {
    const r = await run('seed-demo.ts', url, 'eyJwrong');
    assert.equal(r.code, 1);
    assert.match(r.err, /^✖ register_repo failed with HTTP 401: Invalid API key/m);
  } finally { server.close(); }
});
