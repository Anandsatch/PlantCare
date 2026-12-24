import { devNull } from 'node:os';

// The local preview never inherits a hosted password or a provider key.
const testId = process.env.PLANTCARE_TEST_ID;
if (testId && !/^[a-f0-9-]{36}$/i.test(testId)) throw Error('Use a fresh UUID for PLANTCARE_TEST_ID.');
const password = 'local-only-' + (testId || crypto.randomUUID());
if (!testId) {
  if (!process.stdout.isTTY) throw Error('Run interactively or set PLANTCARE_TEST_ID for browser tests.');
  console.log('Local preview user garden, temporary password', password);
}

const worker = Bun.spawn([
  'wrangler', 'dev', '--config', 'wrangler.pilot.toml', '--local', '--ip', '127.0.0.1',
  '--env-file', devNull, ...process.argv.slice(2),
], {
  env: { ...process.env, PILOT_PASSWORD: password, OPENROUTER_API_KEY: 'disabled', GOOGLE_API_KEY: 'disabled' },
  stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
});
process.exitCode = await worker.exited;
