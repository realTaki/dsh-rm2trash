import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windowsScript = fileURLToPath(new URL('./windows-recycle.ps1', import.meta.url));
// Pin the shipped script. A mismatched or missing package must not be executed.
const windowsScriptSha256 = 'd00521fc9c2ac27dffdd5ec2c2a2ec72ad3495c53cf33100770e890e3d335afb';

const macScript = `
ObjC.import('Foundation');
function run(argv) {
  if (argv.length !== 1 || argv[0][0] !== '/') throw Error('Expected one absolute file');
  const url = $.NSURL.fileURLWithPath(argv[0]);
  function flag(key) {
    const value = Ref();
    if (!url.getResourceValueForKeyError(value, key, Ref())) throw Error('File or volume unavailable');
    return ObjC.unwrap(value[0]);
  }
  if (flag($.NSURLVolumeIsLocalKey) !== true || flag($.NSURLVolumeIsReadOnlyKey) !== false ||
      flag($.NSURLIsRegularFileKey) !== true || flag($.NSURLIsSymbolicLinkKey) !== false)
    throw Error('Expected a regular file on a local writable volume');
  // Do not dereference NSURL** through JXA: the borrowed value can be invalid
  // after the bridge call. Foundation's BOOL is the native success receipt.
  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, Ref()))
    throw Error('System trash failed');
  return 'RECYCLED';
}`;

// Windows is not ready for real documents until the native behavior has been
// exercised on Windows (including a disabled/full bin). The flag is for an
// isolated developer Host with disposable fixtures only, not a model input.
export function supportsTrash(platform = process.platform, windowsTest = process.env.DSH_RM2TRASH_WINDOWS_TEST) {
  return platform === 'darwin' || (platform === 'win32' && windowsTest === '1');
}

export async function prepareTrash(absolute, platform = process.platform) {
  if (!supportsTrash(platform)) throw new Error('No supported system trash is enabled on this platform. No file was moved.');
  if (platform === 'darwin') {
    if (process.getuid?.() === 0) throw new Error('Refusing to trash user files as root.');
    return checked(absolute, () => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macScript, '--', absolute], {
      maxBuffer: 16384, timeout: 30000, shell: false,
    }));
  }
  if (platform === 'win32') {
    const root = process.env.SystemRoot;
    if (!root || !/^[a-z]:\\[^:*?"<>|]+$/i.test(root) || path.win32.normalize(root) !== root) {
      throw new Error('Could not identify a trusted Windows system directory.');
    }
    const verifyScript = () => {
      const digest = createHash('sha256').update(readFileSync(windowsScript)).digest('hex');
      if (digest !== windowsScriptSha256) throw new Error('Windows recycle helper failed its integrity check.');
    };
    verifyScript();
    const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return checked(absolute, () => {
      verifyScript();
      return run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', windowsScript], {
        env: { ...process.env, DSH_RM2TRASH_PATH: Buffer.from(absolute, 'utf16le').toString('base64') },
        maxBuffer: 16384, timeout: 60000, windowsHide: true, shell: false,
      });
    });
  }
  throw new Error('No supported system trash is enabled on this platform. No file was moved.');
}

function checked(absolute, recycle) {
  return async () => {
    const result = await recycle();
    try {
      await lstat(absolute);
    } catch (error) {
      if (error.code === 'ENOENT') return result;
      throw error;
    }
    throw new Error('Original path is not vacant');
  };
}

export async function performTrash(recycle) {
  try {
    const result = await recycle();
    if ((result.stdout !== 'RECYCLED\n' && result.stdout !== 'RECYCLED\r\n') || result.stderr) {
      throw new Error('Missing native receipt');
    }
  } catch {
    // A timeout / missing receipt can happen after the OS accepted the operation.
    // Never claim success, try a second move, or use any permanent-delete fallback.
    throw new Error('Could not confirm system trash. Check the original path and the system trash. Do not retry automatically or fall back to permanent deletion.');
  }
}
