# dsh-rm2trash

English · [简体中文](README.zh.md)

Recoverable file removal for DeepSeek Harness (DSH). `dsh-for-law` ships this repository as a pinned submodule and enables it with Legal Workbench by default. No separate plugin, preset, or per-file confirmation is needed.

## What it covers

- **Legal Workbench `bash`:** a direct literal `rm`, `/bin/rm`, `/usr/bin/rm`, or `command rm` is parsed in the Harness and sent to the filesystem service. It never spawns a shell. Multiple files, quoting, `--` and `-f` (ignore missing paths) are supported. `-r`, `-R` and `-d` do not enable directory removal. Compound commands, unquoted globs, substitutions, PowerShell, and other executables are not admitted by this preset.
- **Native DSH filesystem:** replaces the Host `ctx.fs` provider so `deleteFile` and the source-removal step of `moveFile` trash eligible files instead of reaching the stock internal `fs.rm`. Native move still writes the destination before attempting source removal; those effects are not atomic. The package pins DSH `0.2.2-rc.5` because the commit hook is internal. The stock provider is disabled; incompatibility will not fall back to it.
- **Eligibility:** one or more normal, single-link files under the original workspace, on the same filesystem as the workspace; workspaces must be canonical. The `rm` adapter rejects link traversal. Native DSH callers pass resolved targets, so a link resolved by DSH is checked as its real file. Root or read-only sessions and other unsupported cases fail closed; no permission escalation. Full access must already be available.

| Host OS | System trash |
| --- | --- |
| macOS | Foundation Trash for eligible files on local, writable volumes; no root execution. Restore with Finder → Trash → Put Back. |
| Windows | Disabled pending real Windows verification. `DSH_RM2TRASH_WINDOWS_TEST=1` is for isolated developer fixtures only. |
| Linux and others | Not implemented; files are not permanently deleted as a fallback. |

The model's shell restriction is specific to Legal Workbench. This is not a kernel sandbox, Node-wide patch, or backup. Manual terminals, stock shell tools in other presets, raw Node APIs in trusted plugins, overwrites, and tool-owned temporary cleanup are outside the protection. A concurrent local rename can race the final path check. If trash reports uncertainty, inspect both the original path and the operating system's Trash before retrying. A batch is not atomic; earlier entries may have been recycled.

## Integration and tests

Integrators can apply the [backend composition](cordis.patch.yml) to a compatible Host and mount the exported tool adapter only in a restricted Agent preset. A program that still has general shell execution can bypass any command wrapper; the integrator must enforce tool dispatch as well. Do not also install this bundle into a profile that has it through Legal Suite. Activate or update the replacement while the Host is quiescent, then restart before relying on it.

```sh
node --test
npm pack --dry-run
```

Set `DSH_INSTALL_DIR` to the checked DSH installation and run the integration tests with its Node. On DSH Desktop for macOS use `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test`. `DSH_RM2TRASH_SMOKE=1` additionally recycles disposable fixtures in the real system Trash, without touching any workspace documents.
