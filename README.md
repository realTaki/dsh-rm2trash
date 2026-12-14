# dsh-rm2trash

English · [简体中文](README.zh.md)

An independent DeepSeek Harness (DSH) bundle for file removal. Ordinary removal moves files to system Trash. Only the restricted `rm` adapter's explicit `--permanent --` option bypasses Trash. Legal Workbench (`dsh-for-law`) consumes this same source as a pinned Git submodule; no separate installation is needed in that profile.

## What it covers

- **Legal Workbench `bash`:** a direct literal `rm`, `/bin/rm`, `/usr/bin/rm`, or `command rm` is parsed in the Harness and sent to the filesystem service. It never spawns a shell. Multiple files, quoting, `--` and `-f` (ignore missing paths) are supported. `-r`, `-R` and `-d` do not enable directory removal. Compound commands, unquoted globs, substitutions, PowerShell, and other executables are not admitted by this preset.
- **Native DSH filesystem:** replaces the Host `ctx.fs` provider so `deleteFile` and the source-removal step of `moveFile` trash eligible files instead of reaching the stock internal `fs.rm`. Native move still writes the destination before attempting source removal; those effects are not atomic. Version 0.3.0 pins DSH `0.3.0-rc.2` because its shared file-operation hook is internal. Before upgrading DSH, check that this bundle still loads: a skipped bundle does not protect the stock filesystem. Do not bypass version checks.
- **Eligibility:** one or more normal, single-link files under the original workspace, on the same filesystem as the workspace; workspaces must be canonical. The `rm` adapter rejects link traversal. Native DSH callers pass resolved targets, so a link resolved by DSH is checked as its real file. Root or restricted sessions and other unsupported cases fail closed; no permission escalation. Full access must already be available.

## Explicit permanent deletion

Pass these commands to Legal Workbench's restricted `bash` tool or the standalone bundle's `rm2trash_rm` tool, **not** to a system terminal:

- Move to Trash: `rm -- "old draft.docx"`
- Permanently delete: `rm --permanent -- "old draft.docx" another.docx`

The second form requires the exact unquoted `--permanent --` marker before the file paths. It does not accept other options before the delimiter, prompt again, recursively delete directories, or empty Trash. Use it only when permanent deletion is explicitly requested. This flag is an intent signal, not an authorization boundary: the tool does not authenticate chat instructions or guarantee that a model will never choose it. If any target fails initial validation, nothing is removed. During execution a failure stops the batch and reports earlier removals; those cannot be undone. Failed recycling never switches to this mode. The single-file `rm2trash_file` tool and native filesystem operations always recycle.

| Host OS | System trash |
| --- | --- |
| macOS | Foundation Trash for eligible files on local, writable volumes; no root execution. Restore with Finder → Trash → Put Back. |
| Windows | Disabled pending real Windows verification. `DSH_RM2TRASH_WINDOWS_TEST=1` is for isolated developer fixtures only. |
| Linux and others | Not implemented; files are not permanently deleted as a fallback. |

The model's shell restriction is specific to Legal Workbench. This is not a kernel sandbox, Node-wide patch, or backup. Manual terminals, stock shell tools in other presets, raw Node APIs in trusted plugins, overwrites, and tool-owned temporary cleanup are outside the protection. A concurrent local rename can race the final path check. If trash reports uncertainty, inspect both the original path and the operating system's Trash before retrying. A batch is not atomic; earlier entries may have been recycled.

## Integration and tests

Install the standalone tarball or a local checkout through DSH Plugin Manager on a compatible Host. The [bundle patch](cordis.patch.yml) mounts the replacement backend and separate `rm2trash_rm` and `rm2trash_file` tools; it does not replace the stock `bash` tool. To enforce the restricted shell in a preset, mount the exported adapter there and enforce tool dispatch, as Legal Workbench does. Do not install both bundles in one profile. Activate or update the replacement while the Host is quiescent, then restart before relying on it.

```sh
node --test
pnpm pack
```

Set `DSH_INSTALL_DIR` to the checked DSH installation and run the integration tests with its Node. On DSH Desktop for macOS use `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test`. `DSH_RM2TRASH_SMOKE=1` additionally recycles disposable fixtures in the real system Trash, without touching any workspace documents.
