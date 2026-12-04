#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };
import { launch, packageUsage } from './start.mjs';

const [command, ...args] = process.argv.slice(2);
if ((command === undefined || command === '--help') && !args.length) {
  process.stdout.write(packageUsage);
} else if (command === '--version' && !args.length) {
  process.stdout.write(pkg.version + '\n');
} else if (command === 'configure') {
  launch(['--configure', ...args], 'start');
} else if (command === 'start' || command === 'doctor') {
  launch(command === 'doctor' ? ['--doctor', ...args] : args, command);
} else {
  process.stderr.write(packageUsage);
  process.exitCode = 1;
}
