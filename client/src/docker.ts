// Thin wrapper around `docker run` with hardening flags, timeouts and output tails.

import { spawn, spawnSync } from 'node:child_process';

// Overridable for development (e.g. a stub worker image); defaults are the contract names.
export const WORKER_IMAGE = process.env.TS_WORKER_IMAGE?.trim() || 'token-santa/worker:latest';
export const SANDBOX_IMAGE = process.env.TS_SANDBOX_IMAGE?.trim() || 'token-santa/sandbox:latest';
export const TAIL_BYTES = 64 * 1024;

export interface Mount {
  host: string;
  container: string;
  readOnly?: boolean;
}

export interface RunSpec {
  name: string;
  image: string;
  network: boolean;
  mounts: readonly Mount[];
  command: readonly string[];
  workdir?: string;
  /** Plain env values (never secrets). */
  env?: Readonly<Record<string, string>>;
  /** Env var names passed through from the host by name only (value never in argv). */
  passEnv?: readonly string[];
  user?: string;
}

export function hostUser(): string {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  return `${uid}:${gid}`;
}

/** Builds the argv for `docker run`. Pure, so it can be unit-tested. */
export function buildRunArgs(spec: RunSpec): string[] {
  const args = [
    'run', '--rm', '--init',
    '--name', spec.name,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '512',
    '--memory', '4g',
    '--cpus', '2',
    '--user', spec.user ?? hostUser(),
  ];
  if (!spec.network) args.push('--network', 'none');
  for (const m of spec.mounts) {
    args.push('--mount', `type=bind,source=${m.host},target=${m.container}${m.readOnly ? ',readonly' : ''}`);
  }
  if (spec.workdir) args.push('--workdir', spec.workdir);
  for (const [k, v] of Object.entries(spec.env ?? {})) args.push('--env', `${k}=${v}`);
  for (const k of spec.passEnv ?? []) args.push('--env', k);
  args.push(spec.image, ...spec.command);
  return args;
}

export interface RunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** Last TAIL_BYTES of combined stdout+stderr. */
  output: string;
}

/** Keeps only the last `max` bytes of what is appended. */
export class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly max: number = TAIL_BYTES) {}
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - (this.chunks[0]?.length ?? 0) >= this.max && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
  }
  toString(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.max)).toString('utf8');
  }
}

const running = new Set<string>();

export function killContainer(name: string): void {
  spawnSync('docker', ['kill', name], { stdio: 'ignore' });
}

/** Kills every container this process started that is still running. */
export function killAllRunning(): string[] {
  const names = [...running];
  for (const n of names) killContainer(n);
  return names;
}

export interface RunOptions {
  timeoutMs: number;
  /** Called with every output chunk (for -v streaming). */
  onOutput?: (chunk: Buffer) => void;
  /** Env for the docker CLI process itself (holds values for passEnv names). */
  env?: NodeJS.ProcessEnv;
}

export function runContainer(spec: RunSpec, opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const tail = new Tail();
  return new Promise((resolve) => {
    const child = spawn('docker', buildRunArgs(spec), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: opts.env ?? process.env,
    });
    running.add(spec.name);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killContainer(spec.name);
    }, opts.timeoutMs);
    const onData = (chunk: Buffer): void => {
      tail.push(chunk);
      opts.onOutput?.(chunk);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (exitCode: number): void => {
      clearTimeout(timer);
      running.delete(spec.name);
      resolve({ exitCode, timedOut, durationMs: Date.now() - started, output: tail.toString() });
    };
    child.on('error', (err) => {
      tail.push(Buffer.from(`\n[docker] ${err.message}\n`));
      finish(127);
    });
    child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));
  });
}

export function dockerRunning(): boolean {
  return spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore' }).status === 0;
}

export function missingImages(images: readonly string[] = [WORKER_IMAGE, SANDBOX_IMAGE]): string[] {
  return images.filter((img) => spawnSync('docker', ['image', 'inspect', img], { stdio: 'ignore' }).status !== 0);
}
