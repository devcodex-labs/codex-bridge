import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { findOnPath, LauncherError } from '../config.mjs';
import { runEditor } from './common.mjs';

export async function findEditor() {
  for (const name of [process.env.VISUAL, process.env.EDITOR, 'nano', 'vim', 'vi'].filter(Boolean)) {
    const editor = path.isAbsolute(name) ? await realpath(name).catch(() => null)
      : /^[A-Za-z0-9_.+-]+$/.test(name) ? await findOnPath(name) : null;
    if (editor && await access(editor, constants.X_OK).then(() => true, () => false) && (await stat(editor)).isFile()) {
      if (!process.stdin.isTTY || !process.stderr.isTTY) break;
      return editor;
    }
  }
  throw new LauncherError('editor-unavailable', 'Use a terminal with a local VISUAL or EDITOR executable');
}
export const openEditor = (editor, file) => runEditor(editor, [file]);
export const approvalCapability = mode => mode === 'foreground' && !!process.stdin.isTTY && !!process.stderr.isTTY;
