import { linux } from './linux.mjs';
import { windows } from './windows.mjs';
export const platform = process.platform === 'win32' ? windows : linux;
