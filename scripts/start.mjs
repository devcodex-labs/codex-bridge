import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const input = process.argv.slice(2);
const windows = process.platform === 'win32';
const entry = fileURLToPath(new URL(windows ? './start-windows.ps1' : '../src/index.mjs', import.meta.url));
const switches = new Map([['--configure', '-Configure'], ['--doctor', '-Doctor'], ['--help', '-Help'], ['--web-approvals', '-WebApprovals']]);

if (!windows && input.length === 1 && ['--configure', '--doctor'].includes(input[0])) {
  process.stderr.write('This command uses the Windows launcher.\n');
  process.exitCode = 1;
} else if (windows && (input.length > 1 || input.some(argument => !switches.has(argument)))) {
  process.stderr.write('Usage: npm run start [-- --web-approvals], npm run start:configure, or npm run doctor\n');
  process.exitCode = 1;
} else {
  const executable = windows ? 'pwsh.exe' : process.execPath;
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-File', entry, ...input.map(argument => switches.get(argument))]
    : [entry, ...input];
  const child = spawn(executable, args, { stdio: 'inherit' });
  child.once('error', error => {
    const message = windows && error.code === 'ENOENT'
      ? 'Install PowerShell 7.2 or later and make pwsh.exe available on PATH.'
      : 'Could not start Codex Bridge.';
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
  });
  if (!windows) process.once('SIGTERM', () => child.kill('SIGTERM'));
}
