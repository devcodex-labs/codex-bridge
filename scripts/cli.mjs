#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };
import { editConfig, launch, packageUsage } from './start.mjs';

const [command, ...args] = process.argv.slice(2);
if ((command === undefined || command === '--help') && !args.length) {
  process.stdout.write(packageUsage);
} else if (command === '--version' && !args.length) {
  process.stdout.write(pkg.version + '\n');
} else if (command === 'config' && args[0] === 'edit') {
  try {
    await editConfig(args.slice(1));
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
} else if (command === 'configure') {
  launch(['--configure', ...args], 'start');
} else if (command === 'autostart') {
  launch(args, 'autostart');
} else if (['start', 'doctor', 'stop', 'restart', 'status', 'logs'].includes(command)) {
  launch(command === 'doctor' ? ['--doctor', ...args] : args, command);
} else {
  process.stderr.write(packageUsage);
  process.exitCode = 1;
}
