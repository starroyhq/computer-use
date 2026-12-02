---
name: computer-use
description: Set up and use the local Computer Use App to operate authorized macOS or Windows application windows and isolated browser pages. Use for screenshot-based desktop interaction, GUI checks, and cross-application workflows, including first use when the App is not installed.
---

# Computer Use

This file is a complete first-use guide. No repository clone, other Skill files, global Node, or MCP server is required. Installation uses the official [Computer Use releases](https://github.com/starroyhq/computer-use/releases/latest). The App supplies its own CLI runtime.

The embedded installers use GitHub and the official [release mirror](https://computer-use-download-1308799022.cos.ap-guangzhou.myqcloud.com/computer-use/latest.json). Only a network failure, timeout, server error or explicit rate limit permits switching sources. Once a release is selected, its version, source commit, size and SHA-256 stay fixed; an incomplete alternate source cannot silently select an older release. Verification failures, invalid metadata, certificate errors and cancellation stop installation. Do not override these checks or substitute a third-party mirror. Official release and download services receive the corresponding network requests. An installed App remains discoverable without network access. The isolated browser's Chromium download is separate and is not mirrored here.

<!-- computer-use-local-binding -->

## Start each conversation

Complete these steps before opening a session or sending any action in every new Agent conversation, even when this Skill and its profile are already installed:

1. Validate the installed package using First connection below. Keep the local binding's profile unless the user explicitly chooses another. If the binding has no `profile` (`"profileSelection": "agent"`), choose and record your own profile as described in Profile selection below; refreshing the guide does not require reinstalling or pairing again.
2. Read that package's CLI `--help`, then run `instructions` when supported and read the returned guide. Reading this Skill, `--help`, or `doctor` alone does not replace this step. Do not use commands remembered from an earlier conversation as the current guide.
3. Run `preflight --profile NAME` when supported, then follow the current guide to connect or handle the reported state. Read `profile.authorization` when present; it is verified only while the host is online. A missing field leaves scope unknown.

Use the installed guide for version-specific commands and fault recovery. If an operation reveals a command or service compatibility problem, reread that guide before handling it. When `instructions` is unsupported, use the embedded guide and CLI schemas as the fallback. Reading a newer guide never expands the user's task or grants permission to bypass pause, emergency stop, revoked access, or system permissions.

## First connection

1. If this file contains a local binding, use its paths and profile as discovery hints, never as commands to execute blindly. Preserve a profile the user chose (`"profileSelection": "user"` or an explicit instruction) as-is; otherwise follow Profile selection in the guide below to choose your own. Validate the complete package using the matching bootstrap below. Save only that fenced script to a private temporary file and execute it with `/bin/bash` on macOS or a normal PowerShell 5+ process on Windows. Prefer the binding’s `packageRoot` (App bundle on macOS, package directory on Windows); otherwise use `cli` or `node`. Supply that path as the script’s first argument (`-Hint` on Windows). With no hint, omit the argument. If a previously exported path is now missing because the App moved, rerun the same script without the hint to discover standard locations; do not treat the stale hint alone as evidence that installation is required. These scripts discover an existing package first and install only when none exists. They do not start the Host, approve permissions, or pair. Multiple packages, incomplete installations and failed checks require review; do not delete them or silently choose another.
2. Use the returned absolute CLI paths: macOS invokes `cli` directly; Windows invokes `node` with `cli` as its first argument. Pass arguments as an array, never interpolate a path into evaluated shell text. Read `--help`. If supported, run `preflight --profile NAME`, then `instructions` and use its current operating guide. These local commands do not require pairing and do not launch the Host. `preflight` is JSON, without a `--json` flag.
3. Use the profile recorded in your installed Skill or selected by the user. If the CLI lists `connect`, run `connect --profile NAME --name "YOUR AGENT NAME"` for first use and reuse. Consult Profile selection below if no binding exists. Older CLIs use `doctor` on an existing profile, or `pair` only for a genuinely new one. A revoked or invalid credential, a user pause/stop or missing system permissions requires local review. First pairing and OS permissions are approved by the user in the local App.
4. Run `doctor --profile NAME`, inspect its authorization, then run `targets --profile NAME`. If the task requires access outside this desktop grant, follow the guide's `request_all_apps` flow to show a single local confirmation directly from the task. After approval refresh targets on the same connection. Open a background session on the intended window and `observe`; inspect the returned image before reporting success.

An existing v0.6.1 package is still an installation even though it lacks `preflight` and `instructions`. Use its `--help`, `schema`, and the guide below. Check only whether the selected credential file exists; never print its contents. macOS profiles live in `~/.config/computer-use/NAME.json`; Windows profiles live in `%LOCALAPPDATA%\Computer Use\credentials\NAME.json`. Pair only if missing. Existing credentials may be invalid or revoked: let `doctor` report authentication failure and have the user review the profile. Windows v0.6.1 supports controlled startup. On an older macOS package without controlled startup, use an already-running Host or ask the user to review its state and upgrade in the App; do not run `open` or the GUI executable to bypass a stop. An unsupported command is never evidence that the App needs installing again.

The first copied Skill remains usable offline with an installed App. It cannot update itself: bootstrap and recovery rules below remain the fallback, while `instructions` and method schemas provide the installed version’s current behavior. Newer instructions may support explicit service-fault recovery through `recover`, but do not authorize broader grants or bypass the user’s pause, stop or task scope. Detect command support from the installed CLI instead of inferring it from the Skill’s age.

{{INSTRUCTIONS}}

## macOS discovery and first installation

Run only on Apple Silicon macOS. Save this block as a temporary `.sh` file and invoke `/bin/bash FILE [APP_OR_CLI_HINT]`. The script emits one JSON result containing the validated App and CLI paths. Its fixed download sources cannot be overridden by environment variables.

<!-- computer-use-bootstrap:macos -->
```bash
{{MACOS_BOOTSTRAP}}
```

## Windows discovery and first installation

Run in the signed-in user’s normal PowerShell on Windows 10 build 17763 or newer. Save this block as a temporary `.ps1` file and invoke it normally, optionally with `-Hint 'PACKAGE_OR_CLI_PATH'`. Do not use `ExecutionPolicy Bypass`; if the host’s policy blocks scripts, have the user follow their normal trusted-script process. The script emits JSON containing the validated package, embedded Node and CLI paths. It uses the native OS architecture, including when PowerShell itself is emulated on ARM64.

<!-- computer-use-bootstrap:windows -->
```powershell
{{WINDOWS_BOOTSTRAP}}
```
