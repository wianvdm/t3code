# T3 Code ++ features

T3 Code ++ follows upstream T3 Code and adds these features:

- **Context bridge** routes another provider's instructions and skills into a supported provider; Antigravity can also route hooks. Choose routes under **Settings → Providers**.
- **Token efficiency** adds an opt-in, per-project checklist that helps agents reduce unnecessary context and tool output. Read the [Token efficiency guide](./token-efficiency.md).
- **Usage limits** keeps account-level and monetary-only usage visible in pooled limits, shows provider-reported dollar amounts, and adds model vendor icons. See [Usage and limits](../../docs/user/usage.md#track-subscription-limits).
- **Process details** lists a thread's active terminals and background work, with status, elapsed time, available details, and controls to open or stop work.
- **Old-fork import** brings settings, provider sign-ins, and saved history from a previous `~/.t3-fork` installation without resuming live work. See [Importing your old fork](./install.md#importing-your-old-fork).

## Maintainer tools

- **Upstream merge** is a maintainer-only tool that appears only with push access to the fork. The sidebar pill, **Settings** row and the update check open one dialog that starts the merge in its own worktree and follows it: phases, gates, merged and conflicted counts, and the stops that need a person. A halted run can be re-run, discarded or turned into a merge draft thread; a ready run finishes after you confirm; a finished run shows the push and pull request commands. The app never pushes.
