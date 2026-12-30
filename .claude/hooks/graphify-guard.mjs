import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

const mode = process.argv[2];
if (mode !== 'search' && mode !== 'read') {
  console.error('Graphify PreToolUse: expected search or read; action not checked.');
  process.exit(1);
}

const binary = process.platform === 'win32' ? 'graphify.exe' : 'graphify';
const directories = new Set([join(homedir(), '.local', 'bin'), ...(process.env.PATH ?? '').split(delimiter)]);
// Avoid implicit working-directory lookup on Windows. The child owns the hook verdict.
for (const directory of directories) {
  if (!isAbsolute(directory) || directory === process.cwd()) continue;
  const executable = join(directory, binary);
  if (!existsSync(executable)) continue;
  const result = spawnSync(executable, ['hook-guard', mode], { stdio: 'inherit' });
  if (result.status !== null) process.exit(result.status);
  console.error(`Graphify PreToolUse (${mode}): ${result.error?.code ?? result.signal}; action not checked.`);
  process.exit(1);
}
console.error(`Graphify PreToolUse (${mode}): ${binary} missing from ~/.local/bin and PATH; action not checked.`);
process.exit(1);
