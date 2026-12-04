import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const packageUsage = 'Usage: codex-bridge [--help | --version | start [--configure] | configure | doctor] [--config <path>]\n' +
  'configure is equivalent to start --configure and may start Bridge and Tunnel.\n';

export function launch(input, installedCommand) {
  const installed = installedCommand !== undefined;
  const windows = process.platform === 'win32';
  const entry = fileURLToPath(new URL(windows ? './start-windows.ps1' : '../src/index.mjs', import.meta.url));
  const switches = new Map([['--configure', '-Configure'], ['--doctor', '-Doctor'], ['--help', '-Help'], ['--web-approvals', '-WebApprovals']]);
  const configIndex = windows ? input.indexOf('--config') : -1;
  const config = configIndex < 0 ? undefined : input.splice(configIndex, 2)[1];

  if (!windows && (installed || (input.length === 1 && ['--configure', '--doctor'].includes(input[0])))) {
    process.stderr.write('This command uses the Windows launcher.\n');
    process.exitCode = 1;
  } else if (windows && ((configIndex >= 0 && (!config || config === '--' || config === '--config' || switches.has(config))) ||
    input.length > 1 || input.some(argument => !switches.has(argument)) ||
    (installed && input.some(argument => argument !== (installedCommand === 'doctor' ? '--doctor' : '--configure'))))) {
    process.stderr.write(installed ? packageUsage :
      'Usage: npm run start, npm run start:configure, or npm run doctor, with optional -- --config <path>\n');
    process.exitCode = 1;
  } else {
    const executable = windows ? 'pwsh.exe' : process.execPath;
    const args = windows
      ? ['-NoLogo', '-NoProfile', '-File', entry, ...input.map(argument => switches.get(argument)),
        ...(installed ? ['-Installed'] : []),
        ...(config === undefined ? [] : ['-Config', config])]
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
      process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
    });
    if (!windows) process.once('SIGTERM', () => child.kill('SIGTERM'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  launch(process.argv.slice(2));
}
