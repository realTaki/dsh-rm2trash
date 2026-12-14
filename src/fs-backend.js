import { AsyncLocalStorage } from 'node:async_hooks';
import { unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectTarget } from './target.js';
import { prepareTrash, performTrash, supportsTrash } from './native.js';

export const runtimeVersion = '0.3.0-rc.2';
export const name = 'rm2trash-fs';
export const inject = ['sandboxPolicy'];
export const protectedProvider = Symbol('rm2trash provider');
// Not part of ctx.fs's public contract. Only the explicit adapter calls it.
export const permanentlyDeleteFile = Symbol('rm2trash permanent removal');

export function harnessRequire() {
  const anchor = process.resourcesPath
    ? join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    : process.env.DSH_INSTALL_DIR
      ? join(process.env.DSH_INSTALL_DIR, 'package.json')
      : process.argv[1];
  const require = createRequire(anchor);
  if (require('@deepseek-ai/dsh/package.json').version !== runtimeVersion) {
    throw new Error(`rm2trash requires DSH ${runtimeVersion}; no permanent-delete provider will be installed.`);
  }
  return require;
}

// In 0.3.0-rc.2 LocalFileSystem forwards internals to the shared fileOperation
// for every request. Its `removeFile` hook is a test seam, not a public
// extension contract. Replace the backend, not Node's fs or the stock instance.
// Keep upstream checks, version guards, locks, atomic publication, and outcomes.
export function createTrashFileSystem(SandboxedFileSystem, FsError, {
  inspect = inspectTarget, prepare = prepareTrash, supported = supportsTrash,
} = {}) {
  // Cordis calls service methods with a proxy receiver so that `this.ctx`
  // reflects the caller. Use a closure-owned symbol rather than a #private
  // member (whose brand check fails on that receiver).
  const operationPolicy = Symbol('rm2trash operation policy');
  function checkPolicy(policy, signal) {
    signal?.throwIfAborted();
    if (policy?.mode !== 'danger-full-access' || !policy.workspaceRoot) {
      throw new FsError('File removal requires a verified workspace and full access; no escalation is requested.', 'FS_SANDBOX_DENIED');
    }
    if (!supported()) throw new FsError('System trash is not supported on this platform.', 'FS_IO_ERROR');
  }

  return class TrashFileSystem extends SandboxedFileSystem {
    [operationPolicy] = new AsyncLocalStorage();
    [protectedProvider] = true;

    constructor(ctx, config) {
      super(ctx, config);
      if (!this.internals || Object.hasOwn(this.internals, 'removeFile') ||
          typeof this.files?.deleteFile !== 'function' || typeof this.files?.moveFile !== 'function') {
        throw new Error('rm2trash: unsupported filesystem commit seam');
      }
      this.internals = Object.freeze({ ...this.internals, removeFile: async absolute => {
        const operation = this[operationPolicy].getStore();
        if (!operation?.policy?.workspaceRoot) throw new Error('Missing rm2trash commit policy');
        const { policy, permanent, signal } = operation;
        const first = await inspect(policy.workspaceRoot, absolute);
        if (permanent) {
          if (first.absolute !== permanent.absolute || first.identity !== permanent.identity) {
            throw new Error('The file or its parent changed before permanent deletion.');
          }
          signal?.throwIfAborted();
          // Only the explicit adapter can reach here. Unlink one name; never recurse.
          await unlink(first.absolute);
          return;
        }
        const recycle = await prepare(first.absolute);
        const last = await inspect(policy.workspaceRoot, first.absolute);
        if (first.absolute !== last.absolute || first.identity !== last.identity) {
          throw new Error('The file or its parent changed before recycling.');
        }
        // Once the upstream commit checkpoint has been crossed, settle the
        // native effect. Never retry or fall back to permanent removal.
        await performTrash(recycle);
      } });
    }

    async deleteFile(target, expected, signal, policy = this.ctx.sandboxPolicy.resolve()) {
      checkPolicy(policy, signal);
      return this[operationPolicy].run({ policy }, () => super.deleteFile(target, expected, signal, policy));
    }

    async [permanentlyDeleteFile](target, expected, permanent, signal, policy) {
      checkPolicy(policy, signal);
      if (process.getuid?.() === 0) throw new FsError('Refusing permanent deletion as root.', 'FS_PERMISSION_DENIED');
      if (!expected?.version || !permanent?.identity || permanent.absolute !== target.targetKey) {
        throw new FsError('Permanent deletion requires a version and preflight identity for the exact file.', 'FS_IO_ERROR');
      }
      return this[operationPolicy].run({ policy, permanent, signal }, () => super.deleteFile(target, expected, signal, policy));
    }

    async moveFile(source, destination, options, signal, policy = this.ctx.sandboxPolicy.resolve()) {
      checkPolicy(policy, signal);
      // Reject an ineligible source before the upstream move publishes a copy.
      await inspect(policy.workspaceRoot, source.targetKey);
      return this[operationPolicy].run({ policy }, () => super.moveFile(source, destination, options, signal, policy));
    }
  };
}

export async function apply(ctx, config) {
  const require = harnessRequire();
  const load = id => import(pathToFileURL(require.resolve(`@deepseek-ai/${id}`)).href);
  const [{ SandboxedFileSystem }, { FsError }] = await Promise.all([load('dsh-fs-sandbox'), load('dsh-fs')]);
  const Provider = createTrashFileSystem(SandboxedFileSystem, FsError);
  await ctx.plugin(Provider, config).await();
  if (!(ctx.get('fs') instanceof Provider)) throw new Error('rm2trash filesystem did not activate');
}
