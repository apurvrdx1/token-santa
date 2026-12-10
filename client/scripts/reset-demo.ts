// Wipe all tickets, attempts and queue messages, then seed the four demo tickets again.
//
//   npm run reset-demo
//
// Open demo PRs on GitHub are left alone; the command to close them is printed at the end.

import { fileURLToPath } from 'node:url';
import { fail, loadEnv, ok, rpc } from './lib/demo.ts';
import { seedTickets } from './seed-demo.ts';

interface ResetResult {
  tickets_removed: number;
  messages_purged: number;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const result = await rpc<ResetResult>(env, 'reset_demo');
  ok(`reset: ${result?.tickets_removed ?? 0} tickets removed, ${result?.messages_purged ?? 0} queue messages purged`);

  await seedTickets(env);

  console.log('\nTo close the demo PRs and delete their branches:');
  console.log(`  gh pr list -R ${env.demoRepo} --label token-santa-pr --state open --json number -q '.[].number' \\`);
  console.log(`    | xargs -n1 gh pr close -R ${env.demoRepo} --delete-branch`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    fail(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
