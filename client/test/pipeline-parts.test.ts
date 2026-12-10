import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRunArgs, Tail } from '../src/docker.ts';
import { parseClaudeOutput, PHASE_FAILURE, runDirs, timeoutsFromEnv } from '../src/pipeline.ts';
import { buildPrompt } from '../src/prompt.ts';
import { branchName, buildPrBody, parsePrUrl } from '../src/pr.ts';
import type { ClaimedTicket } from '../src/types.ts';

const ticket: ClaimedTicket = {
  attempt_id: '11111111-2222-3333-4444-555555555555',
  ticket_id: 7,
  kind: 'task',
  size: 'small',
  title: 'Sort blood banks by distance',
  body: 'The list is unsorted.',
  acceptance_criteria: 'Nearest bank appears first.',
  install_command: 'npm ci',
  test_command: 'npm test',
  previous_attempts: 0,
  last_error: null,
  repo_full_name: 'acme/blood-bank-directory',
  clone_url: 'https://github.com/acme/blood-bank-directory.git',
  default_branch: 'main',
};

test('docker run args carry every hardening flag', () => {
  const args = buildRunArgs({
    name: 'ts-abc-verify', image: 'img', network: false, user: '501:20',
    mounts: [{ host: '/h/out/changes.json', container: '/changes.json', readOnly: true }],
    command: ['sh', '-c', 'npm test'],
  });
  for (const flag of ['--rm', '--init', '--cap-drop', 'ALL', 'no-new-privileges', '--pids-limit', '512', '--memory', '4g', '--cpus', '2']) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.deepEqual(args.slice(args.indexOf('--user'), args.indexOf('--user') + 2), ['--user', '501:20']);
  assert.deepEqual(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2), ['--network', 'none']);
  assert.ok(args.includes('type=bind,source=/h/out/changes.json,target=/changes.json,readonly'));
  assert.deepEqual(args.slice(-4), ['img', 'sh', '-c', 'npm test']);
});

test('the Claude token is passed by name only, never by value', () => {
  const args = buildRunArgs({
    name: 'n', image: 'img', network: true, mounts: [], command: ['ts-agent'], passEnv: ['CLAUDE_CODE_OAUTH_TOKEN'],
  });
  assert.ok(args.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.ok(!args.some((a) => a.startsWith('CLAUDE_CODE_OAUTH_TOKEN=')));
  assert.ok(!args.includes('--network'), 'agent phase keeps the network');
});

test('Tail keeps only the last N bytes', () => {
  const t = new Tail(10);
  t.push(Buffer.from('abcdefgh'));
  t.push(Buffer.from('ijklmnop'));
  assert.equal(t.toString(), 'ghijklmnop');
});

test('phase failures map to the contract outcomes', () => {
  assert.equal(PHASE_FAILURE.clone, 'agent_error');
  assert.equal(PHASE_FAILURE.prepare, 'baseline_failed');
  assert.equal(PHASE_FAILURE.baseline, 'baseline_failed');
  assert.equal(PHASE_FAILURE.agent, 'agent_error');
  assert.equal(PHASE_FAILURE.verify, 'tests_failed');
});

test('timeouts default to 5/10/10/20 minutes and are env-overridable', () => {
  assert.deepEqual(timeoutsFromEnv({}), { clone: 300_000, install: 600_000, tests: 600_000, agent: 1_200_000 });
  assert.equal(timeoutsFromEnv({ TS_AGENT_TIMEOUT_MIN: '1' }).agent, 60_000);
});

test('run dirs live under the given base and reject odd attempt ids', () => {
  assert.equal(runDirs('abc-1', '/base').out, '/base/abc-1/out');
  assert.throws(() => runDirs('../etc', '/base'));
});

test('parseClaudeOutput reads the result and flags errors', () => {
  assert.deepEqual(
    parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ' Did it. ' })).summary,
    'Did it.',
  );
  assert.equal(parseClaudeOutput(JSON.stringify({ subtype: 'error_during_execution', is_error: true })).ok, false);
  assert.equal(parseClaudeOutput(JSON.stringify({ subtype: 'error_max_turns', is_error: true })).ok, true);
  assert.equal(parseClaudeOutput('not json').ok, false);
});

test('prompt carries the ticket, the check, baseline tail and the rules', () => {
  const p = buildPrompt({ ticket, baselineOutput: `${'x'.repeat(5000)}END-OF-BASELINE` });
  assert.match(p, /You are volunteering on acme\/blood-bank-directory, an open-source project run by a nonprofit\./);
  assert.match(p, /Sort blood banks by distance/);
  assert.match(p, /Nearest bank appears first\./);
  assert.match(p, /`npm test` runs in a separate offline sandbox/);
  assert.match(p, /END-OF-BASELINE/);
  assert.ok(!p.includes('x'.repeat(1600)), 'baseline output is trimmed to its tail');
  assert.match(p, /Don't say whether you ran the tests/);
  assert.match(p, /under 200 words/);
  assert.doesNotMatch(p, /Previous attempts/);
  assert.doesNotMatch(p, /Do not change application code/);
});

test('prompt includes retries and the tests-kind rule', () => {
  const p = buildPrompt({ ticket: { ...ticket, kind: 'tests', previous_attempts: 2, last_error: 'verify failed (exit 1)' } });
  assert.match(p, /failed 2 time\(s\)/);
  assert.match(p, /verify failed \(exit 1\)/);
  assert.match(p, /Do not change application code/);
});

test('PR branch, body and URL parsing follow the contract', () => {
  assert.equal(branchName(7, 0), 'token-santa/ticket-7-try-1');
  assert.equal(branchName(7, 2), 'token-santa/ticket-7-try-3');
  const body = buildPrBody({ summary: 'Sorted the list.', title: 't', testCommand: 'npm test', issueNumber: 4 });
  assert.match(body, /Sorted the list\./);
  assert.match(body, /Closes #4/);
  assert.match(body, /`npm test` passed in an isolated, offline sandbox/);
  assert.match(body, /Made with Claude Code/);
  assert.deepEqual(parsePrUrl('Creating…\nhttps://github.com/a/b/pull/12\n'), { url: 'https://github.com/a/b/pull/12', number: 12 });
  assert.throws(() => parsePrUrl('nope'));
});
