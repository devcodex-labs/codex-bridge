import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const configEditUsage = 'codex-bridge config edit [--config <path>]';
export const packageUsage = 'Usage: codex-bridge [--help | --version | start [--configure | --foreground] | configure | doctor] [--config <path>]\n' +
  '       codex-bridge {stop|restart|status|logs} [--config <path>]\n' +
  '       codex-bridge autostart {enable|disable|status} [--config <path>]\n' +
  `       ${configEditUsage}\n` +
  'config edit opens the Bridge JSON configuration in Notepad on Windows.\n' +
  'configure is equivalent to start --configure and may start Bridge and Tunnel.\n';

async function retrySharingViolation(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 8) throw error;
      // A concurrent, exclusive template copy can briefly prevent Windows reads.
      await delay(25);
    }
  }
}

export async function editConfig(args, {
  platform = process.platform, cwd = process.cwd(), dataRoot, spawnEditor = spawn,
  systemRoot = process.env.SystemRoot, statConfig = stat,
  warn = message => process.stderr.write(message + '\n')
} = {}) {
  if (platform !== 'win32') throw new Error('Notepad configuration editing is only available on Windows.');
  const [option, argument] = args;
  if (args.length && (args.length !== 2 || option !== '--config' || !argument?.trim() || argument.startsWith('-'))) {
    throw new Error(`Usage: ${configEditUsage}`);
  }

  const { userDataRoot } = await import('../src/index.mjs');
  const { localPath } = await import('../src/boundary.mjs');
  const invalidPath = 'Invalid configuration path. Use a local absolute or caller-relative file path.';
  const checkPath = file => {
    try { localPath(file, platform); } catch { throw new Error(invalidPath); }
    if (/[\u0000-\u001f\u007f]/u.test(file) || file.slice(3).split(/[\\/]/).some(part =>
      /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/iu.test(part))) {
      throw new Error(invalidPath);
    }
    if (/^(?:tunnel\.local\.json|bridge-token)$/i.test(path.basename(file))) {
      throw new Error('Select a Bridge JSON configuration file. Credential files cannot be opened with config edit.');
    }
  };
  if (argument && /^(?:[A-Za-z]:(?![\\/])|[\\/](?![\\/]))/.test(argument)) throw new Error(invalidPath);
  let selection = argument;
  if (selection === undefined) {
    const root = dataRoot ?? userDataRoot();
    try { localPath(root, platform); } catch { throw new Error('Invalid local Bridge data directory. Set LOCALAPPDATA to a local absolute Windows directory.'); }
    selection = path.join(root, 'config.json');
  }
  const target = path.resolve(cwd, selection);
  checkPath(target);

  let notepad;
  try {
    localPath(systemRoot, platform);
    notepad = path.join(systemRoot, 'System32', 'notepad.exe');
    if (path.relative(notepad, await realpath(notepad)) || !(await stat(notepad)).isFile()) throw new Error();
  } catch {
    throw new Error('Could not locate Notepad in the absolute Windows SystemRoot/System32 directory.');
  }

  let file = await retrySharingViolation(() => realpath(target)).catch(error => {
    if (error.code !== 'ENOENT') throw new Error('Could not locate the selected Bridge configuration.');
  });
  if (file === undefined) {
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(new URL('../config.example.json', import.meta.url), target, constants.COPYFILE_EXCL);
      warn('Created an advanced configuration template. Replace allowedRoots with existing absolute working directories before starting Bridge. Each Thread cwd must match a listed directory exactly. danger-full-access grants the current Windows user’s file and network permissions.');
    } catch (error) {
      if (error.code !== 'EEXIST') throw new Error('Could not create the Bridge configuration from the packaged template.');
    }
    file = await retrySharingViolation(() => realpath(target)).catch(() => { throw new Error('Could not locate the selected Bridge configuration.'); });
  }
  checkPath(file);
  const linkError = 'Could not verify the selected configuration as a regular file with exactly one hard link. Refusing to open it.';
  const verifySingleLink = async () => {
    const info = await statConfig(file);
    if (!info?.isFile() || info.nlink !== 1) {
      throw new Error(linkError);
    }
  };
  let content;
  let verified = false;
  try {
    content = await retrySharingViolation(async () => {
      verified = false;
      await verifySingleLink();
      verified = true;
      return readFile(file, 'utf8');
    });
  } catch {
    throw new Error(verified ? 'Could not read the selected Bridge configuration as a file.' : linkError);
  }
  try { JSON.parse(content); } catch {
    warn('The Bridge configuration contains invalid JSON. You can fix it in Notepad.');
  }

  const currentFile = await retrySharingViolation(() => realpath(file)).catch(() => null);
  if (!currentFile || path.relative(file, currentFile)) {
    throw new Error('The selected Bridge configuration path changed before opening.');
  }
  await retrySharingViolation(verifySingleLink).catch(() => { throw new Error(linkError); });
  try {
    await new Promise((resolve, reject) => {
      const child = spawnEditor(notepad, [file], { shell: false, detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } catch {
    throw new Error('Could not start Notepad (notepad.exe). Check that it is available on Windows.');
  }
}

export function launch(input, installedCommand) {
  const installed = installedCommand !== undefined;
  const windows = process.platform === 'win32';
  const entry = fileURLToPath(new URL(windows ? './start-windows.ps1' : '../src/index.mjs', import.meta.url));
  const switches = new Map([['--configure', '-Configure'], ['--doctor', '-Doctor'], ['--help', '-Help'], ['--web-approvals', '-WebApprovals']]);
  const sourceCommand = input.length && ['--stop', '--restart', '--status', '--logs', '--autostart'].includes(input[0]) ? input.shift().slice(2) : undefined;
  const command = installedCommand ?? sourceCommand;
  const foreground = windows && input.includes('--foreground');
  if (foreground) switches.set('--foreground', '');
  const configIndex = windows ? input.indexOf('--config') : -1;
  const config = configIndex < 0 ? undefined : input.splice(configIndex, 2)[1];
  const autostart = command === 'autostart' && input.length === 1 &&
    ['enable', 'disable', 'status'].includes(input[0]) ? input.shift() : undefined;

  if (!windows && (installed || sourceCommand || (input.length === 1 && ['--configure', '--doctor', '--foreground'].includes(input[0])))) {
    process.stderr.write('This command uses the Windows launcher.\n');
    process.exitCode = 1;
  } else if (windows && ((configIndex >= 0 && (!config || config === '--' || config === '--config' || switches.has(config))) ||
    (command === 'autostart' && !autostart) || input.length > 1 || input.some(argument => !switches.has(argument)) ||
    (command && input.some(argument => !(command === 'doctor' ? ['--doctor'] :
      command === 'start' ? ['--configure', '--foreground'] : []).includes(argument))))) {
    process.stderr.write(installed ? packageUsage :
      'Usage: npm run start, npm run start:configure, or npm run doctor, with optional -- --config <path>\n' +
      '       npm run {stop|restart|status|logs}, with optional -- --config <path>\n' +
      '       npm run autostart -- {enable|disable|status} [--config <path>]\n' +
      '       npm run start -- --foreground\n');
    process.exitCode = 1;
  } else {
    const executable = windows ? 'pwsh.exe' : process.execPath;
    const lifecycle = !autostart && input.length === 0 ? command ?? 'start' : undefined;
    const args = windows
      ? ['-NoLogo', '-NoProfile', '-File', entry, ...input.map(argument => switches.get(argument)).filter(Boolean),
        ...(lifecycle ? ['-Lifecycle', lifecycle] : []),
        ...(autostart ? ['-Autostart', autostart] : []),
        '-NodeExecutable', process.execPath,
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
