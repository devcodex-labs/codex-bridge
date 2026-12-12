import { darwin } from './darwin.mjs';
import { linux } from './linux.mjs';
import { windows } from './windows.mjs';

export const platforms = Object.freeze({ darwin, linux, win32: windows });
export const platform = platforms[process.platform];
