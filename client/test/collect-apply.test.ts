// ts-collect and ts-apply run outside Docker against scratch git repos.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Changes } from '../src/types.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const COLLECT = join(ROOT, 'docker/worker/ts-collect');
const APPLY = join(ROOT, 'docker/sandbox/ts-apply');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', cwd, ...args]).toString().trim();
}

function scratchRepo(): { src: string; out: string; sha: string } {
  const base = mkdtempSync(join(tmpdir(), 'ts-collect-'));
  const src = join(base, 'src');
  const out = join(base, 'out');
  mkdirSync(src);
  mkdirSync(out);
  git(src, 'init', '-q');
  writeFileSync(join(src, 'edit.js'), 'export const a = 1;\n');
  writeFileSync(join(src, 'gone.js'), 'old\n');
  writeFileSync(join(src, 'keep.js'), 'same\n');
  git(src, 'add', '.');
  git(src, 'commit', '-q', '-m', 'init');
  return { src, out, sha: git(src, 'rev-parse', 'HEAD') };
}

function collect(src: string, out: string): Changes {
  const res = spawnSync(process.execPath, [COLLECT], { env: { ...process.env, TH_SRC: src, TH_OUT: out } });
  assert.equal(res.status, 0, res.stderr.toString());
  return JSON.parse(readFileSync(join(out, 'changes.json'), 'utf8')) as Changes;
}

test('ts-collect: edit + add + delete + symlink → 3 files, symlink skipped', () => {
  const { src, out, sha } = scratchRepo();
  writeFileSync(join(src, 'edit.js'), 'export const a = 2;\n');
  mkdirSync(join(src, 'lib'));
  writeFileSync(join(src, 'lib', 'new.sh'), '#!/bin/sh\necho hi\n');
  chmodSync(join(src, 'lib', 'new.sh'), 0o755);
  unlinkSync(join(src, 'gone.js'));
  symlinkSync('/etc/passwd', join(src, 'link'));

  const changes = collect(src, out);
  assert.equal(changes.base_sha, sha);
  const byPath = Object.fromEntries(changes.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ['edit.js', 'gone.js', 'lib/new.sh']);
  assert.equal(byPath['gone.js']?.content_base64, null);
  assert.equal(Buffer.from(byPath['edit.js']!.content_base64!, 'base64').toString(), 'export const a = 2;\n');
  assert.equal(byPath['edit.js']?.mode, '100644');
  assert.equal(byPath['lib/new.sh']?.mode, '100755');

  const patch = readFileSync(join(out, 'patch.diff'), 'utf8');
  assert.match(patch, /-export const a = 1;/);
  assert.match(patch, /\+export const a = 2;/);
  assert.match(patch, /deleted file mode/);
  assert.match(patch, /new file mode 100755/);
  assert.doesNotMatch(patch, /passwd/);
});

test('ts-collect: no changes → empty file list', () => {
  const { src, out } = scratchRepo();
  assert.deepEqual(collect(src, out).files, []);
});

test('ts-apply reproduces the collected change set in a fresh copy', () => {
  const { src, out } = scratchRepo();
  const copy = mkdtempSync(join(tmpdir(), 'ts-apply-'));
  execFileSync('cp', ['-a', `${src}/.`, copy]);
  writeFileSync(join(src, 'edit.js'), 'changed\n');
  writeFileSync(join(src, 'added.txt'), 'new\n');
  chmodSync(join(src, 'added.txt'), 0o755);
  unlinkSync(join(src, 'gone.js'));
  collect(src, out);

  const res = spawnSync(process.execPath, [APPLY, join(out, 'changes.json'), copy]);
  assert.equal(res.status, 0, res.stderr.toString());
  assert.equal(readFileSync(join(copy, 'edit.js'), 'utf8'), 'changed\n');
  assert.equal(readFileSync(join(copy, 'added.txt'), 'utf8'), 'new\n');
  assert.equal(statSync(join(copy, 'added.txt')).mode & 0o111, 0o111);
  assert.equal(existsSync(join(copy, 'gone.js')), false);
  assert.equal(readFileSync(join(copy, 'keep.js'), 'utf8'), 'same\n');
});

function applyRaw(files: unknown[], setup?: (dir: string) => void): { status: number | null; dir: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ts-apply-bad-'));
  setup?.(dir);
  const file = join(mkdtempSync(join(tmpdir(), 'ts-changes-')), 'changes.json');
  writeFileSync(file, JSON.stringify({ base_sha: '0'.repeat(40), files }));
  const res = spawnSync(process.execPath, [APPLY, file, dir]);
  return { status: res.status, dir, stderr: res.stderr.toString() };
}

const b64 = (s: string): string => Buffer.from(s).toString('base64');

for (const [label, path] of [
  ['parent traversal', '../escape.txt'],
  ['absolute path', '/tmp/ts-apply-absolute.txt'],
  ['.git directory', '.git/hooks/pre-commit'],
  ['nested .git', 'sub/.git/config'],
] as const) {
  test(`ts-apply refuses ${label}`, () => {
    const ok = { path: 'fine.txt', mode: '100644', content_base64: b64('ok') };
    const { status, dir, stderr } = applyRaw([ok, { path, mode: '100644', content_base64: b64('x') }]);
    assert.notEqual(status, 0);
    assert.match(stderr, /refusing/);
    // Nothing is applied when any entry is bad.
    assert.equal(existsSync(join(dir, 'fine.txt')), false);
  });
}

test('ts-apply refuses writing through a symlinked directory', () => {
  const outside = mkdtempSync(join(tmpdir(), 'ts-outside-'));
  const { status, stderr } = applyRaw(
    [{ path: 'link/pwned.txt', mode: '100644', content_base64: b64('x') }],
    (dir) => symlinkSync(outside, join(dir, 'link')),
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /symlink/);
  assert.equal(existsSync(join(outside, 'pwned.txt')), false);
});
