# dsh-rm2trash

English · [简体中文](README.zh.md)

A standalone [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin bundle for recoverable file removal. Choose **Safe trash · 安全回收** when creating a session. The assistant can read, search, write, and edit files, but to remove a file it must show you the exact path and get your confirmation. There is no permanent-delete fallback.

## Install and use

1. For DSH **0.2.2-rc.5**, open **Plugins → Add plugin** and select the absolute path of this checkout (or a `.tgz` built with `pnpm pack`). No extra runtime dependencies or install scripts are needed.
2. Open a **new** session with the **Safe trash · 安全回收** preset. On macOS, the trash operation requires an interactive client and a session already running with **Full access**. The plugin does not grant or request escalation. Leave more restrictive sessions as they are if you don't need trash.
3. Ask, for example: “Move `draft-old.txt` to the Trash.” Check the absolute path on the approval card. Click **Move to system trash** only if it is the intended file. To undo a successful move, locate the item in Finder's Trash and choose **Put Back**.

| Host OS | Removal support |
| --- | --- |
| macOS | Native Foundation Trash for regular files on local, writable volumes. Refuses to run as root. |
| Windows | Disabled by default pending real Windows validation. |
| Linux and others | Unavailable; no permanent deletion or manual trash emulation. |

## Scope and limits

- The preset uses the native tool executor and a dispatch-time allowlist. Shell, PowerShell, PTY, delegation, `apply_patch`, and unreviewed tools (including global MCP tools) cannot run through the preset. Inherited tool schemas may still be advertised. Installing the bundle does **not** patch `fs.rm()`, replace OS commands, or change standard presets, existing sessions, manual actions, or trusted Host code.
- Only one literal regular file at a time, inside the session's **original** directory on the DSH Host. No directories, symlinks, junctions, hard links, wildcard expansion, external roots, or batches. The file and ancestor identities are checked again after confirmation. A small race remains between validation and the native path operation.
- No approval means no move. If the tool cannot confirm the native result, check the original path and the OS trash before doing anything else; the operation may already have happened. Files may later be purged by the OS or a user. The trash is not a backup, and the preset does not version or prevent ordinary file overwrites.
- Full paths appear in the confirmation UI and may be logged in the session or seen by the configured model. The operation does not upload file contents; the trash belongs to the OS account running the DSH Host, not necessarily to the client device.

## Development

```sh
node --test
pnpm pack
```

The dependency-free suite runs without an installed DSH. Set `DSH_INSTALL_DIR` to a verified DSH installation and use its Node runtime to include the Cordis integration tests. On DSH Desktop for macOS, use `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test`. Add `DSH_RM2TRASH_SMOKE=1` to trash **one disposable test file** on macOS; the fixture stays in Trash unless you restore or remove it manually.

The experimental Windows helper requests recycle-only operation via native `IFileOperation` and requires a native recycle receipt. `DSH_RM2TRASH_WINDOWS_TEST=1` enables it **only for isolated developer testing with disposable files**. Do not enable it for real work before testing both restoration and failure conditions (including a disabled or full bin) on Windows. It does not bypass PowerShell execution policy.

## Origin

Extracted from the `safe-trash` plugin in `dsh-for-law` at commit `d6ebcf2`, then adapted for a standalone preset. The package is marked private to prevent accidental npm publication.
