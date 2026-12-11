import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

// Reject invisible controls and syntax that would make a single-file confirmation ambiguous.
const unsafe = /[\p{Cc}\p{Cf}\u2028\u2029\uD800-\uDFFF*?]/u;
const trashDirectory = /^(?:\.trash(?:es|-\d+)?|\$recycle\.bin)$/i;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function invalidPath() { return new Error('Specify one regular file inside the original session directory. Links, directories, wildcards, and special paths are not accepted.'); }

function segments(value, p, windows) {
  if (typeof value !== 'string' || !value || unsafe.test(value)) throw invalidPath();
  const prefix = p.parse(value).root;
  if (windows && prefix && !/^[A-Za-z]:[\\/]$/.test(prefix)) throw invalidPath();
  const parts = value.slice(prefix.length).split(windows ? /[\\/]/ : '/');
  if (parts.some(part => !part || part === '..' || part === '.' || trashDirectory.test(part)
      || (windows && (/[:<>"|]|[. ]$/.test(part) || windowsDevice.test(part))))) throw invalidPath();
  return parts;
}

export function targetPath(root, input, platform = process.platform) {
  const windows = platform === 'win32';
  const p = windows ? path.win32 : path.posix;
  if (typeof root !== 'string' || !p.isAbsolute(root)) throw invalidPath();
  root = p.resolve(root);
  segments(root, p, windows); // A filesystem root, UNC share or device namespace is not a workspace.
  segments(input, p, windows);
  if (windows && !p.isAbsolute(input) && p.parse(input).root) throw invalidPath();
  const absolute = p.resolve(root, input);
  const relative = p.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${p.sep}`) || p.isAbsolute(relative)) throw invalidPath();
  return { root, absolute, parts: relative.split(p.sep) };
}

export async function inspectTarget(root, input) {
  const target = targetPath(root, input);
  // realpath also detects a junction/redirected ancestor of the workspace.
  if (path.relative(target.root, await realpath(target.root)) !== '') throw invalidPath();
  const rootStat = await lstat(target.root, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw invalidPath();
  const identity = [[rootStat.dev, rootStat.ino].join(':')];
  let location = target.root;
  for (const [i, name] of target.parts.entries()) {
    location = path.join(location, name);
    const entry = await lstat(location, { bigint: true });
    const leaf = i === target.parts.length - 1;
    if (entry.isSymbolicLink() || entry.dev !== rootStat.dev
        || (leaf ? !entry.isFile() || entry.nlink !== 1n : !entry.isDirectory())) throw invalidPath();
    identity.push((leaf
      ? [entry.dev, entry.ino, entry.ctimeNs, entry.mtimeNs, entry.size, entry.mode, entry.nlink]
      : [entry.dev, entry.ino]).join(':'));
  }
  const absolute = await realpath(location);
  if (path.relative(target.absolute, absolute) !== '') throw invalidPath();
  // Show exactly the path passed to the OS, not an alias supplied by the model.
  targetPath(target.root, absolute);
  return { absolute, identity: identity.join('/') };
}
