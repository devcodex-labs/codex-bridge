#!/usr/bin/env node
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { launcherArchitectures, launcherPlatforms, requireDeployment, stableVersion } from '../src/deployment.mjs';

export const usage = 'Usage:\n' +
  '  codex-bridge --help\n' +
  '  codex-bridge --version\n' +
  '  codex-bridge update [--check | --version VERSION]\n' +
  '  codex-bridge --update [--check | --version VERSION]\n' +
  '  codex-bridge config edit [--config PATH]\n' +
  '  codex-bridge chrome-dedicated {register|status|unregister|mcp} --config PATH (Windows)\n' +
  '  codex-bridge configure [--config PATH]\n' +
  '  codex-bridge start [--foreground] [--config PATH]\n' +
  '  codex-bridge start --foreground --visual-trial [--config PATH] (Windows synthetic page only)\n' +
  '  codex-bridge {stop|restart|status|logs|doctor} [--config PATH]\n' +
  '  codex-bridge autostart {enable|disable|status} [--config PATH]\n\n' +
  'Config edit creates {} only for a missing file. Defaults use read-only access and the platform workspace.\n' +
  'Start prompts for credentials on first use. Use a dedicated Tunnel or confirm every other Runtime on it has stopped.\n' +
  'On Ubuntu, interactive start and configure offer to install the verified Codex CLI if it is missing.\n' +
  'For non-interactive configure, supply both CONTROL_PLANE_TUNNEL_ID and CONTROL_PLANE_API_KEY.\n' +
  'When self-update requires manual npm maintenance, update can show the verified command.\n' +
  'Configure verifies and saves credentials for a stopped instance, then starts it. Stop and restart interrupt tasks.\n' +
  'Windows background operation uses the current user. Ubuntu background operation requires systemd --user and linger.\n' +
  'macOS background operation uses the current user launchd session. Use start --foreground if it is unavailable.\n';

export function parseCommand([name = '--help', ...args]) {
  const invalid = () => { throw new Error('invalid-arguments'); };
  if (name === '--help' || name === '--version') {
    if (args.length) invalid();
    return { name };
  }
  if (name === 'update' || name === '--update') {
    if (args.length === 0) return { name: 'update' };
    if (args.length === 1 && args[0] === '--check') return { name: 'update', check: true };
    if (args.length === 2 && args[0] === '--version' && stableVersion(args[1])) {
      return { name: 'update', version: args[1] };
    }
    invalid();
  }
  const action = ['config', 'autostart', 'chrome-dedicated'].includes(name) ? args.shift() : undefined;
  if (name === 'config' ? action !== 'edit'
    : name === 'autostart' ? !['enable', 'disable', 'status'].includes(action)
      : name === 'chrome-dedicated' ? !['register', 'status', 'unregister', 'mcp'].includes(action)
        : !['configure', 'start', 'stop', 'restart', 'status', 'logs', 'doctor'].includes(name)) invalid();
  let configPath;
  let foreground = false;
  let visualTrial = false;
  while (args.length) {
    const option = args.shift();
    if (option === '--config' && configPath === undefined) {
      configPath = args.shift();
      if (!configPath?.trim() || configPath.startsWith('-') || /[\u0000-\u001f\u007f]/u.test(configPath)) invalid();
    } else if (option === '--foreground' && name === 'start' && !foreground) {
      foreground = true;
    } else if (option === '--visual-trial' && name === 'start' && !visualTrial) {
      visualTrial = true;
    } else invalid();
  }
  if (name === 'chrome-dedicated' && !configPath) invalid();
  if (visualTrial && !foreground) invalid();
  return { name, action, configPath, foreground, ...(visualTrial && { visualTrial }) };
}

async function callerDirectory(deployment, name) {
  if (deployment.installed || !process.env.INIT_CWD) return process.cwd();
  const { INIT_CWD, npm_lifecycle_event, npm_package_json } = process.env;
  const expected = name === 'config' ? 'config:edit' : name;
  if (npm_lifecycle_event !== expected || !npm_package_json ||
      path.relative(await realpath(npm_package_json), await realpath(new URL('../package.json', import.meta.url)))) {
    return process.cwd();
  }
  if (!path.isAbsolute(INIT_CWD) || !(await stat(INIT_CWD)).isDirectory()) throw new Error('configuration-invalid');
  return realpath(INIT_CWD);
}

async function main() {
  let command;
  try {
    command = parseCommand(process.argv.slice(2));
  } catch {
    process.stderr.write('invalid-arguments\n' + usage);
    return 2;
  }
  if (command.name === '--help') { process.stdout.write(usage); return 0; }
  if (command.name === '--version') { process.stdout.write(pkg.version + '\n'); return 0; }
  if (!launcherPlatforms.includes(process.platform)) throw new Error('platform-unsupported');
  if (!launcherArchitectures.includes(process.arch)) throw new Error('architecture-unsupported');
  if (command.visualTrial && (process.platform !== 'win32' || !process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error('visual-trial-requires-windows-terminal');
  }
  if (command.name === 'chrome-dedicated' && process.platform !== 'win32') throw new Error('managed-windows-only');
  if (command.name === 'update') {
    const { runUpdate } = await import('../src/launcher/update.mjs');
    return runUpdate(command, { deployment: command.check ? undefined : await requireDeployment(), invoked: process.argv[1] });
  }
  const deployment = await requireDeployment();
  if (command.name === 'start' && deployment.installed && process.stderr.isTTY) {
    const { showUpdateNotice } = await import('../src/launcher/update.mjs');
    showUpdateNotice();
  }
  if (command.name === 'chrome-dedicated') {
    const { runManagedChrome } = await import('./managed-chrome.mjs');
    return runManagedChrome(command.action, command);
  }
  const cwd = await callerDirectory(deployment, command.name);
  const { runCommand } = await import('../src/launcher/commands.mjs');
  return runCommand(command, { deployment, cwd });
}

// Node loads the resolved module, but npm's POSIX bin symlink remains in argv.
// Windows can give the entry and the loaded module different aliases for the same file.
async function sameWindowsEntry(invoked, loaded) {
  try {
    const [a, b] = await Promise.all([stat(invoked, { bigint: true }), stat(loaded, { bigint: true })]);
    return a.isFile() && b.isFile() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}
const loaded = fileURLToPath(import.meta.url);
const invoked = process.argv[1] && await realpath(process.argv[1]).catch(() => null);
if (invoked && (invoked === loaded || (process.platform === 'win32' && await sameWindowsEntry(invoked, loaded)))) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const message = error instanceof Error && /^[a-z][a-z0-9-]+(?:: [^'\r\n]+)?$/.test(error.message) &&
      (error.name === 'LauncherError' || !error.message.includes(':')) ? error.message : 'operation-failed';
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  }
}
