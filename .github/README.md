# T3 Code ++

> [!NOTE]
> T3 Code ++ is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. See [TRADEMARK.md](https://github.com/wianvdm/t3code/blob/main/TRADEMARK.md).

T3 Code ++ is a drop-in fork of [T3 Code](https://github.com/pingdotgg/t3code), the "agent harness control surface" that lets you control the agents on your machine. It ships the Electron-based desktop app for Windows and Linux x64 and macOS arm64, all unsigned (Windows shows SmartScreen warnings), along with the web client started by the `t3` CLI. A local install of upstream T3 Code can be reused when it was last run by a stock release no newer than your ++ build's upstream base: T3 Code ++ reads the existing projects, sessions, and data, so nothing has to be migrated. Newer stock homes are not supported; see [Install T3 Code ++](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/install.md#reuse-an-upstream-installation).

Releases are published on [GitHub Releases](https://github.com/WianVDM/t3code/releases).

Works with your subscriptions on Claude Code, Codex, Cursor, OpenCode, Grok Build, Google Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](https://github.com/wianvdm/t3code/blob/main/docs/user/providers-acp.md) agent. If they're set up on your computer, T3 Code ++ can control them.

## "Wait, what are you selling me?"

Nothing. We built T3 Code because we wanted the best possible development experience with agents. We were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met our bar.

We wanted something performant, remote-ready, and truly open. If we ever go the wrong direction, we want you to have everything you need to fork and build the editor that you want.

## Installation

> [!WARNING]
> T3 Code currently supports Codex, Claude, Cursor, Grok Build, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, and any ACP agent. Install and authenticate at least one provider before use:
>
> - Codex: install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`
> - Claude: install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`
> - Cursor: install [Cursor CLI](https://cursor.com/cli) and run `agent login`
> - Grok Build: install [Grok Build CLI](https://x.ai/cli) and run `grok login`
> - OpenCode: install [OpenCode](https://opencode.ai) and run `opencode auth login`
> - Antigravity: enable it in Settings, then use **Install Antigravity** and **Sign in with Google**. No CLI is required.
> - fx: install [fx](https://fx.sh) and run `fx login` on the machine running the T3 Code server ([setup guide](https://github.com/wianvdm/t3code/blob/main/docs/user/providers-fx.md))
> - Kiro, Pi, Muse Code and other ACP agents: see [Provider setup](https://github.com/wianvdm/t3code/blob/main/docs/user/install.md#providers)

### Command line

```bash
curl -fsSL https://raw.githubusercontent.com/WianVDM/t3code/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/WianVDM/t3code/main/scripts/install.ps1 | iex
```

Then run `t3` to start the server and open the local web app. `t3 service install` keeps it running in the background, `t3 update` moves to a newer release, and `t3 --help` has the full reference.

### Desktop app

Installers for Windows x64 (`.exe`) and Linux x64 (`.AppImage`) are published on [GitHub Releases](https://github.com/WianVDM/t3code/releases), alongside `.zip`/`.tar.gz` archives of the `t3` CLI for both platforms. A macOS arm64 `.dmg` manual download is published there too; like every other build it is unsigned, and it is the only desktop build with no in-app updater. There are no other ARM or package-registry builds.

## Some notes

We are very very early in this project. Expect bugs.

We are (mostly) not accepting contributions yet. Small fixes may be considered. Big features will not be.

## T3 Code ++

- [Install T3 Code ++](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/install.md)
- [What ++ adds](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/features.md)
- [Releases, support, and reporting](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/support.md)

## Documentation

[Full docs](https://github.com/wianvdm/t3code/blob/main/docs/README.md) live in the repository. There's no docs site yet.

- [FAQ](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/faq.md)
- [Install and first run](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/install.md)
- [What ++ adds](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/features.md)
- [Releases, support, and reporting](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/support.md)
- [Permission modes](https://github.com/wianvdm/t3code/blob/main/docs/user/permission-modes.md)
- [Keyboard shortcuts](https://github.com/wianvdm/t3code/blob/main/docs/user/keybindings.md)
- [Project settings](https://github.com/wianvdm/t3code/blob/main/docs/user/project-settings.md)
- [Appearance preferences](https://github.com/wianvdm/t3code/blob/main/docs/user/appearance.md)
- [Remote access from a phone or another machine](https://github.com/wianvdm/t3code/blob/main/docs/user/remote-access.md)
- [Connect Claude Code, Codex, ChatGPT and other agents over MCP](https://github.com/wianvdm/t3code/blob/main/docs/user/outside-agents.md)
- [Keeping app and server in sync](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/updating.md)
- [Source control integrations](https://github.com/wianvdm/t3code/blob/main/docs/user/source-control.md)
- Multiple accounts: [Codex](https://github.com/wianvdm/t3code/blob/main/docs/user/providers-codex.md) · [Claude](https://github.com/wianvdm/t3code/blob/main/docs/user/providers-claude.md)
- [Run T3 Code as a background service](https://github.com/wianvdm/t3code/blob/main/docs/user/background-service.md)

Building from source? Start at [docs/internals/01_architecture.md](https://github.com/wianvdm/t3code/blob/main/docs/internals/01_architecture.md).

## If you REALLY want to contribute still.... read this first

### Install `vp`

T3 Code uses Vite+ so you'll need to install the global `vp` command-line tool.

#### macOS / Linux

```bash
curl -fsSL https://vite.plus | bash
```

#### Windows

```bash
irm https://vite.plus/ps1 | iex
```

Checkout their getting started guide for more information: https://viteplus.dev/guide/

### Install dependencies

```bash
vp i
```

Read [CONTRIBUTING.md](https://github.com/wianvdm/t3code/blob/main/.github/CONTRIBUTING.md) before reporting a bug or opening a PR.

Support and feature requests go through the fork, never upstream: see [Releases, support, and reporting](https://github.com/wianvdm/t3code/blob/main/plusplus/docs/support.md) and the [fork's issue forms](https://github.com/WianVDM/t3code/issues/new/choose).
