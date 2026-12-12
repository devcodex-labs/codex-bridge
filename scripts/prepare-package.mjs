import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { checkLauncherDeclaration, createPackageManifest, packageFiles, packageManifestName } from '../src/deployment.mjs';

const source = await realpath(fileURLToPath(new URL('..', import.meta.url)));
if (process.argv.length !== 3) throw new Error('Usage: node scripts/prepare-package.mjs <new staging directory>');
checkLauncherDeclaration(pkg);
const requested = path.resolve(process.argv[2]);
const target = path.join(await realpath(path.dirname(requested)), path.basename(requested));
const relative = path.relative(source, target);
if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
  throw new Error('Stage the candidate outside the source checkout');
}
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8', windowsHide: true }).trim();
if (await realpath(git('rev-parse', '--show-toplevel')) !== source) throw new Error('Expected the Bridge source checkout');
const base = git('rev-parse', '--verify', 'HEAD^{commit}');
const lock = await readFile(path.join(source, 'package-lock.json'));
const parsed = JSON.parse(lock);
const declared = parsed.packages?.[''];
if (parsed.name !== pkg.name || parsed.version !== pkg.version || parsed.lockfileVersion !== 3 ||
    declared?.name !== pkg.name || declared.version !== pkg.version ||
    JSON.stringify(declared.dependencies) !== JSON.stringify(pkg.dependencies) ||
    JSON.stringify(declared.bin) !== JSON.stringify(pkg.bin) ||
    JSON.stringify(declared.bundleDependencies) !== JSON.stringify(pkg.bundleDependencies) ||
    JSON.stringify(pkg.bundleDependencies) !== JSON.stringify(Object.keys(pkg.dependencies))) {
  throw new Error('Source package lock does not match the bundle');
}
for (const [file, entry] of Object.entries(parsed.packages)) {
  if (!file) continue;
  const url = new URL(entry.resolved);
  if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password ||
      url.search || url.hash || !url.pathname.endsWith('.tgz') ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) {
    throw new Error('Expected a pinned npm registry tarball for ' + file);
  }
}
const binFiles = new Set(Object.values(pkg.bin).map(file => path.posix.normalize(file)));
if ([...binFiles].some(file => !packageFiles.includes(file))) {
  throw new Error('Every npm bin entry must be included in the package manifest');
}

await mkdir(target);
for (const file of packageFiles) {
  const dest = path.join(target, file);
  await mkdir(path.dirname(dest), { recursive: true });
  if (file === 'npm-shrinkwrap.json') await writeFile(dest, lock, { flag: 'wx' });
  else if (binFiles.has(file)) {
    const bytes = await readFile(path.join(source, file));
    const lf = bytes.indexOf(0x0a);
    // npm bin-links removes the CR from the shebang on install. Hash that form.
    const staged = bytes[0] === 0x23 && bytes[1] === 0x21 && lf > 2 && bytes[lf - 1] === 0x0d
      ? Buffer.concat([bytes.subarray(0, lf - 1), bytes.subarray(lf)])
      : bytes;
    await writeFile(dest, staged, { flag: 'wx' });
  }
  else await copyFile(path.join(source, file), dest);
}
if (git('rev-parse', '--verify', 'HEAD^{commit}') !== base) throw new Error('Source HEAD changed during staging');
const manifest = await createPackageManifest(target, base);
await writeFile(path.join(target, packageManifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log('Staged candidate from base ' + base + ' (source provenance unverified)');
