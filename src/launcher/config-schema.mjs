import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

const configFields = new Set(['host', 'port', 'allowedRoots', 'codexExecutable', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'workspaceWrite', 'defaultModel', 'defaultReasoningEffort', 'tempArtifactsDir', 'nativeAppServerProxy', 'threadReleaseThreshold', 'includeSkillDescriptions']);

export async function readConfig(file, optional) {
  let config, resolved, handle;
  try {
    resolved = await realpath(file);
    if (path.relative(file, resolved)) throw new Error();
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > 128 * 1024 ||
        (process.platform !== 'win32' && (before.uid !== process.getuid() || before.mode & 0o022))) throw new Error();
    const buffer = Buffer.alloc(before.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await lstat(file);
    if (bytesRead !== before.size || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs ||
        before.size !== after.size) throw new Error();
    config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
  } catch (error) {
    if (!optional || resolved || error.code !== 'ENOENT') throw new Error('Cannot read the local Bridge JSON configuration');
    // An existing dangling link is an invalid configuration, not an absent default.
    const entry = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw new Error('Cannot read the local Bridge JSON configuration');
    });
    if (entry) throw new Error('Cannot read the local Bridge JSON configuration');
    config = {};
  } finally {
    await handle?.close();
  }
  const { isSandboxMode, localPath } = await import('../boundary.mjs');
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid local Bridge configuration fields');
  }
  const unknownField = Object.keys(config).find(key => !configFields.has(key));
  if (unknownField !== undefined) throw new Error(`Invalid local Bridge configuration field: ${JSON.stringify(unknownField)}`);
  const { host = '127.0.0.1', port = 8765, allowedRoots, codexExecutable, sandbox = 'read-only',
    approvalPolicy, approvalsReviewer, workspaceWrite, defaultModel, defaultReasoningEffort = 'high', tempArtifactsDir,
    nativeAppServerProxy, threadReleaseThreshold = 32, includeSkillDescriptions } = config;
  if (!Number.isSafeInteger(threadReleaseThreshold) || threadReleaseThreshold < 1) {
    throw new Error('Invalid threadReleaseThreshold; expected a positive safe integer');
  }
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Bridge requires the IPv4 loopback address and a valid port');
  }
  if (codexExecutable !== undefined && (typeof codexExecutable !== 'string' || !path.isAbsolute(codexExecutable))) {
    throw new Error('Configure an absolute path to the local native Codex executable');
  }
  if (allowedRoots !== undefined && (!Array.isArray(allowedRoots) || allowedRoots.length < 1 || allowedRoots.length > 32 ||
      !allowedRoots.every(root => typeof root === 'string' && path.isAbsolute(root)))) {
    throw new Error('Configure 1–32 absolute authorized project directories');
  }
  if (!isSandboxMode(sandbox)) throw new Error('Invalid local sandbox policy');
  if (allowedRoots === undefined && sandbox !== 'read-only') {
    throw new Error(`Configure explicit authorized project directories for ${sandbox}`);
  }
  if (approvalPolicy !== undefined && !['on-request', 'never'].includes(approvalPolicy)) {
    throw new Error('Invalid local approvalPolicy; expected on-request or never');
  }
  if (approvalsReviewer !== undefined && !['user', 'auto_review'].includes(approvalsReviewer)) {
    throw new Error('Invalid local approvalsReviewer; expected user or auto_review');
  }
  if (approvalsReviewer === 'auto_review' && approvalPolicy === 'never') {
    throw new Error('Invalid local approvalsReviewer; auto_review requires approvalPolicy on-request');
  }
  if (workspaceWrite !== undefined) {
    if (sandbox !== 'workspace-write') throw new Error('Invalid local workspaceWrite; requires the workspace-write sandbox');
    if (!workspaceWrite || typeof workspaceWrite !== 'object' || Array.isArray(workspaceWrite) ||
        Object.keys(workspaceWrite).some(key => key !== 'networkAccess')) throw new Error('Invalid local workspaceWrite fields');
    if (Object.hasOwn(workspaceWrite, 'networkAccess') && typeof workspaceWrite.networkAccess !== 'boolean') {
      throw new Error('Invalid local workspaceWrite.networkAccess; expected a boolean');
    }
  }
  if (defaultModel !== undefined && (typeof defaultModel !== 'string' || !defaultModel.length ||
      defaultModel.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(defaultModel))) {
    throw new Error('Invalid local defaultModel; expected a model identifier');
  }
  if (defaultReasoningEffort === 'hight') {
    throw new Error('Invalid local defaultReasoningEffort "hight". Did you mean "high"? Check model/list for supported efforts');
  }
  if (typeof defaultReasoningEffort !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(defaultReasoningEffort)) {
    throw new Error('Invalid local defaultReasoningEffort; use a reasoning effort advertised by model/list');
  }
  if (nativeAppServerProxy !== undefined && typeof nativeAppServerProxy !== 'boolean') {
    throw new Error('Invalid local nativeAppServerProxy; expected a boolean');
  }
  if (includeSkillDescriptions !== undefined && typeof includeSkillDescriptions !== 'boolean') {
    throw new Error('Invalid local includeSkillDescriptions; expected a boolean');
  }
  let artifactsDirectory;
  if (tempArtifactsDir !== undefined) {
    try {
      if (typeof tempArtifactsDir !== 'string' || /[\u0000-\u001f\u007f]/u.test(tempArtifactsDir)) throw new Error();
      artifactsDirectory = path.normalize(localPath(tempArtifactsDir));
    } catch {
      throw new Error('Invalid local tempArtifactsDir; expected an absolute local directory path');
    }
  }
  return { resolved, port, allowedRoots, codexExecutable, sandbox, approvalPolicy, approvalsReviewer, threadReleaseThreshold,
    networkAccess: workspaceWrite?.networkAccess ?? false, defaultModel, defaultReasoningEffort, tempArtifactsDir: artifactsDirectory,
    ...(nativeAppServerProxy !== undefined && { nativeAppServerProxy }),
    ...(includeSkillDescriptions !== undefined && { includeSkillDescriptions }) };
}
