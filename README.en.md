---
audience: shared
status: current
---

[中文](README.md) | [English](README.en.md)

# dsh-context-guard

A context-budget and risk safety net for DSH: long output stays out of the context, risky commands ask first.

In long sessions, `ls -la`, whole-file `cat`, `journalctl` and repeated `curl` polls are billed again and again, and DSH's persistent-bash truncates at 16,000 characters by default, so even archived output can be incomplete. This plugin keeps those outputs out of the context while preserving the full evidence on disk.

## The four things that matter most

**1. Risk confirmation (most important)**
`rm -rf`, `git reset --hard`, `curl | bash`, non-allowlisted hosts, shutdown/service stop, database drops, privilege escalation — all ask before running. "Allow once" covers that one command; "always allow" stores a narrow rule so similar commands stop asking. This is a safety net after DSH's own permission policy, not a replacement for permissions or sandboxing. Rules are regex heuristics and may over- or under-report; high-risk production work still deserves a human look. Link checks only look at fetch commands at the start of a shell segment (`curl`/`wget`/`xdg-open` and similar) after stripping wrappers such as `sudo`/`env`/`timeout`/`xargs`/`nice`/`stdbuf`/`busybox`/`watch`/`sh -c`, subshell syntax, `$(…)`/backtick command substitution, and indirection such as `eval`/`find -exec`/`env -S`/`chroot`/`ssh`; document text, non-executed heredoc bodies, and quoted patterns are not treated as visited links, while a heredoc fed to a shell (`bash <<EOF`, `… <<EOF | bash`) is still scanned as commands, and an unquoted heredoc body is scanned only for the command substitutions bash would actually run (`$(…)`/backticks) with its text still treated as documentation. Indirection is first turned back into a real command: `ssh -p 22 host …` skips value-taking options before the host, and `find … -exec sh -c '…'` / `eval '…'` get their quoting restored. Saved host rules also participate in later link checks: the card lists only hosts not yet allowed, and only those hosts get rule entries.

**2. Deduplication**
Same session + same tool + same args, unchanged result within 10 minutes: only a pointer to the previous call comes back. Changed result: only a line-level diff. Commands always really run; the cache only saves context.

**3. Per-turn call gate 80/160**
The 80th bash call in a turn returns one approval reminder (yellow dot in the session list). The 160th is denied, and the Web client fills "继续" for you — press Enter to continue. This stops runaway loops, not normal work.

**4. Command-shape enforcement**
Whole-file `cat`, unscoped recursive searches under the home directory, and bare `curl .../api/...` are denied by default with bounded alternatives (`ops_inspect_local_file`/`ops_grep` under dsh-ops, `read`/`grep` otherwise, plus `jq` and `sed -n`). For complex shell workflows, set `commandLintMode: ask`.

## All features

1. **Bounded summaries** — over-budget output is fully written to disk; the context keeps head/tail, command type and path.
2. **Deduplication** — identical results return a pointer; changes return a line-level diff.
3. **Per-turn call gate** — `ask` at call 80, `deny` at call 160, with Web auto-fill of "继续".
4. **Per-turn output gate** — after 40 KB enters the context in one turn, later results over 800 characters become a summary plus path.
5. **Command-shape enforcement** — `deny` by default, switchable to `ask`; system-prompt guidance is injected too.
6. **Risk confirmation** — risky commands ask first; "allow once" / "always allow" narrow rules with a recorded reason.
7. **Read-only diagnostics** — `scripts/inspect.sh` replaces ad-hoc commands with fixed, bounded patterns.
8. **Compaction archive + metrics + cleanup** — writes `STATUS.md` around compaction, records savings, prunes by retention and quota.
9. **Documentation commit guard** — runs `scripts/check.sh` before `git commit`; bad docs are denied.
10. **Compaction threshold self-check** — `scripts/apply-compaction.sh` checks and replays the four built-in presets.

## Install

From a GitHub Release (recommended, no build step):

```bash
dsh plugin --profile web add https://github.com/person-clouds/dsh-context-guard/releases/latest/download/dsh-context-guard.tgz
```

Or from npm / a local checkout:

```bash
dsh plugin --profile web add @fenghoer/dsh-context-guard
# or
dsh plugin --profile web add link:/home/zh/www/dsh-context-guard
```

Then run the host migration script (it checks the package is installed and backs up the profile first):

```bash
dsh-context-guard/scripts/apply-profile.sh
```

The script does four things:

- replaces the old `compaction-archive` insert with `context-guard` and fixes the scoped package name; if a profile lacks the package it prints the `dsh plugin --profile <p> add link:...` command and exits non-zero;
- removes the top-level `persistent-bash` block that causes `patch: entry "persistent-bash" not found` and instead overlays the complete `minimal` preset `config.plugins`, setting `maxOutputChars` to `65536` (rerun after upgrading DSH);
- aligns the top-level official `tool-result-pruner` to `6000/3000/1500`;
- if `node_modules/dsh-superagent` is a link to a missing path, prints the fix command.

Verify:

```bash
dsh --profile web --dump-config | grep -E "context-guard|maxOutputChars|tool-result-pruner"
```

## Local setup on this machine

Since 2026-11-22 this host runs "full access, ask when needed", which relies on two pieces of configuration; both need a `dsh-web` restart:

- **Permission preset** — in `~/.dsh/profiles/web/cordis.patch.yml`, the `permission` plugin's `full-access-ask` preset (`sandbox: danger-full-access` + `approval: ask`), selected as the default via `defaultPreset: full-access-ask`. The stock `danger-full-access` preset uses `approval: never`, which auto-rejects risk confirmations within milliseconds and reports `the user rejected tool "bash"`.
- **Risk allowlist** — `kind: "host"` rules in `~/.dsh/context-guard/risk-allow.json` (the file approval cards write to on "always allow"), layered on the built-in defaults in `config/risk-allow-default.json`, e.g. `192.168.31.244`, `100.84.98.28`, `zh-gem-r7.tailb6e152.ts.net`. Host rules only strip `unknown-link` / `insecure-http` when every fetch that will actually run can be proven to hit an allowlisted host; a URL whose host cannot be derived (placeholder, pattern string, runtime expansion via `$`/`{`/`` ` ``, invalid port), a command with no parseable host, or any fetch segment whose target is not visible as a literal URL (`curl "$ENDPOINT"`, `… | xargs curl`), or a segment that carries a literal URL plus a dynamic argument (`curl https://ok.example/ "$ENDPOINT"`, though `$VAR` inside value flags such as `-H`/`-d`/`-o` does not count) keeps the original verdict instead of being silently allowed. Approval uses the same real-fetch-segment extraction as analysis, so `grep` patterns and document-style heredoc bodies neither pollute the host set nor get persisted as host rules. The approval card lists at most 3 not-yet-allowed links (with the total count when there are more), and "always allow" only persists host rules for exactly those listed links — what the card shows is what gets allowlisted. `RiskRuleStore` reads the file only at process start, so manual edits need a restart. Scheme-less `curl`/`wget` targets (`127.0.0.1:11434/api/tags`, `example.com/x`, `[::1]:8080`) are treated as HTTP URLs for host extraction, with the port optional and allowlisted hosts passing directly; `xdg-open` and similar file openers are not treated as URLs. A `curl`/`wget` whose target never appears as a literal URL (`curl "$ENDPOINT"`, `wget -i urls.txt`) is raised as `unverifiable-fetch`: with no visible host, no host rule is written and "always allow" only records that single command.

## Output budgets

Defaults: `thresholdChars=2000`, `headChars=1200`, `tailChars=800`, hard cap 6000.

| Command class | Examples | Budget |
|---|---|---:|
| Default | ordinary bash | 2000 |
| Quick status | `ps`, `df`, `free`, `ss`, `systemctl status` | 1500 |
| Bounded logs | `journalctl --since`, `tail`, `docker logs --tail` | 2500 |
| Bounded source | `sed -n`, `rg`, `grep`, `git show` | 3000 |
| Diff | `git diff` | 3000 |
| Build/test | `npm test`, `go test`, `pytest` | 3000 |
| Errors | non-zero exit | at least 2500 |
| Explicit | first line `# dsh-budget=8000` | up to 6000 |

Unbounded commands (`cat`, `journalctl` without `--since`/`-n`, `find /`, `du /`) are capped at 1500 with a hint to use a bounded command. If writing to disk fails, the original result is returned rather than losing evidence.

## Per-turn gates and command hints

- **Call gate**: the 80th bash call in a turn returns one `ask`; the 160th and later are denied. Denies carry the marker `context-guard:hard-limit-draft`; the Web client fills an **empty** composer with `继续` (never sends automatically — press Enter; at most 3 fills per session and 1 per turn, also restored when the event is within the last 30 minutes; Desktop/TUI silently falls back). `turn/start` resets counters; if that event is missing the plugin falls back to per-session counting and logs a warning. Messages show both the turn's bash-call count and the current `session step`, which are different counters.
- **Step gate**: steps are counted from `step/start` events (multiple tool calls inside one step count once). The 30th step in a turn and the 60th session-cumulative step remind; the 40th / 90th step are denied. At most one `ask` fires per turn, merged with the call reminder into a single message (turn steps / session steps / bash calls / compactions); the session reminder fires once per session. Without `step/start` events the plugin falls back to counting tool calls (results flagged `approx`). A turn deny keeps the `context-guard:hard-limit-draft` marker so Enter can continue one more turn; session denies omit it and tell the user to reply "continue" to extend the session by 30 steps (only short `source.kind=user` replies, repeatable; disable with `stepBudget.continueResume: false`).
- **Compaction reminder**: `compaction/summary` only counts compactions and **never denies**; the count is folded into the per-turn reminder, and reaching `hardMaxCompactions` only logs a warning. Post-compaction headroom comes from the thresholds below.
- **Verify sessions**: in `V：` sessions the per-turn step limits tighten to 25 (reminder) / 40 (deny); session limits stay at the global 60 / 90, and compaction limits stay at 1 / 2 with warnings only.
- **Output gate**: after actual emitted context exceeds `maxTurnOutputChars=40000` in a turn, later results over `exhaustedOutputChars=800` are fully archived while the context receives at most 800 characters plus the path.
- **Command enforcement**: `commandLintMode: deny` by default. Whole-file `cat` points to the active file-read tool (`ops_inspect_local_file({ path, offset, limit })` or `read`) or `sed -n '1,120p'`; unscoped recursive search points to `ops_grep`/`grep` or `--glob '!**/node_modules/**'`; bare `curl .../api/...` points to `| jq '{field1,field2}'` or `-o /tmp/out.json` followed by a query.
- DSH does not allow `tools/pre-execute` to rewrite tool arguments, so the plugin denies the current call and puts the replacement in the model-visible `reason`; the model retries with a bounded call.
- Complex shell workflows can set `commandLintMode: ask` to downgrade to confirmation; `commandGuidanceEnabled: true` also registers system-prompt guidance for the active file tools and `jq`.
- In `ask` mode a command-lint match and a risk match merge into one `ask`; a lint `deny` or an existing `deny`/`cancel` wins.

## Risky-command warnings

`tools/pre-execute` runs after DSH's own permission policy as a final safety net. On a match it returns `ask`, so DSH's approval UI asks the user; the command does not run without confirmation. It does not rewrite commands, sandbox execution, or replace DSH permissions. It checks `bash` / `persistent-bash` / `terminal-bash` and `web_fetch` by default.

| Category | Examples |
|---|---|
| File/repo deletion | `rm -rf`, `rm -rf .git`, `find ... -delete`, `shred`, `truncate -s 0` |
| Destructive git | `git reset --hard`, `git clean -fd`, `git push --force`, `git branch -D` |
| Download-and-execute | `curl ... \| bash`, `bash <(curl ...)` |
| Unknown hosts | `curl` / `wget` / `xdg-open` to non-allowlisted hosts, or plain HTTP |
| System damage | shutdown, stopping services, firewall flush, killing processes, deleting containers/volumes/K8s resources |
| Databases | `DROP DATABASE/TABLE`, `TRUNCATE TABLE`, `DELETE FROM` without `WHERE` |
| Privilege/history | `sudo`, `doas`, `su -`, `history -c` |

Exemption boundaries:

- `rm` skips `destructive-rm` only when every target is under `/tmp`, `/var/tmp`, `$TMPDIR`/`${TMPDIR}`, `~/opt` (including `/home/<user>/opt`), or entirely inside test directories (`test`, `tests`, `__tests__`, `test-*`, `*-test`, `*.test`, `*.spec`). Only explicitly listed files/directories are exempt; the roots themselves and wildcards (`/tmp/*`, `~/opt/*`) are still blocked, as are targets containing `..`/`*`/`?`/`[`, `sudo`, `xargs`, command substitution or backticks.
- `sudo -n true`, `sudo -n -v`, and `sudo -n` with read-only inspection commands (`ls`, `stat`, `cat`, `grep`, `systemctl status`, etc.) do not trigger `privilege-escalation`; self-cleaning write probes (`touch <probe> && rm <same file>`, `f=$(mktemp /tmp/...) && rm -f "$f"`) do not trigger `destructive-rm`.
- These roots, test directories, `~/opt`, build-artifact directories, write probes and the `sudo`/`systemctl` read-only lists all come from [`config/risk-allow-default.json`](config/risk-allow-default.json).

The default host allowlist is also from that file: 28 hosts grouped as `local`, `codeHosting`, `api`, `docs`, `techMedia`. Groups only affect docs and review, not runtime matching. An explicit `riskAllowHosts` overrides the built-ins; hosts saved by "always allow" are unioned with them. Personal/internal domains (such as Tailscale hosts) stay out of the built-ins. If the config is missing or invalid, the plugin falls back to minimal safe defaults (only `localhost`, `127.0.0.1`, `[::1]`) and warns. URLs first drop trailing `,`/`.`/`;` and unmatched `)` (balanced paths such as `Foo_(bar)` are kept), then the host is validated: URLs whose host cannot be proven valid (spaces, brackets, quotes, `$`, …) never produce a host rule and are not silently allowed.

"Always allow" (on DSH 0.3, tick "Remember my choice" and press Allow) resolves a short-lived token from the approval reason back to the original command, re-parses it, and stores a narrow rule in `${DSH_HOME:-~/.dsh}/context-guard/risk-allow.json`:

- It first asks for a reason (required, up to 200 characters), stored as the rule label `reason`, shown only for review and never used for matching. The reason is plaintext — do not enter secrets.
- Build-artifact cleanup becomes a "project prefix + artifact directory" class rule: after confirming `rm -rf ./node_modules`, the same project may run `rm -rf ./dist` or `rm -rf packages/a/build`; `./src`, `..`, `sudo`/`xargs` and command substitution still ask; trailing wildcards inside an artifact directory and `find ... -delete` follow the same class rule.
- Temp cleanup in the current directory gets its own `temp-rm` rule: after confirming `rm -rf .tmp-build`, it applies only to temp/run directory segments (`.tmp*`, `.run*`, `.temp*` by default, from `rm.tempSegmentPrefixes`) under that cwd (`cwd` comes from `exec.arguments.cwd`/`workdir`; without a cwd no rule is stored or matched). Built-in temp roots such as `/tmp` are still allowed directly and never duplicate a rule; `.tmp*/node_modules` still follows the artifact class. `..`, wildcards, a trailing `/`, `~`, `sudo`/`xargs`, redirections, compound commands (`cd … && rm`), paths inside `.git`, and symlinks escaping the cwd are not treated as temp cleanup.
- When the only risk is an unknown link, only that host is stored; if no safe class can be proven, the rule falls back to the exact normalized command hash. Tick "remember only this exact command" to force a hash-only rule and skip class widening. On success the page reports which rule kinds were written (host / command / artifact-rm / artifact-find / temp-rm). Command-shape lint and DSH permissions still apply.
- Set `riskAutoAllowEnabled: false` to disable the button and auto-allow, `riskRuleFile` to move the file, or delete the JSON to revoke all rules.
- **Global switch**: `riskCheckEnabled: false` skips the whole risk check — nothing is analysed, no card appears, no rule token is issued. Command-shape lint (whole-file `cat`, bare `curl`), the documentation commit guard, step/call gates and verify-mode read-only are **unaffected**. `rm -rf`, `dd`, `mkfs` are no longer asked either; risk is left to the model.
- **Risk floor** (`riskFloorEnabled`, default `true`): independent of the global switch and one-click allow; always asks on recursive delete of a directory containing `.git`, `rm -rf` with wildcard targets, recursive delete of a project directory under the home directory or the authorised workspace (`~/proj`, `/home/zh/www/<repo>` — `node_modules`/`dist` and other replayable dirs excluded), and `git clean -fdx`. Disable explicitly with `riskFloorEnabled: false`.
- **One-click allow** (only while `riskCheckEnabled` stays `true`): the panel above the composer offers "allow steps for this session", "allow steps for N hours", "allow risk warnings" and "revoke now". It is per-session, memory-only, and disappears on DSH restart. After allowing risk, **catastrophic** commands are still asked: `rm -rf /`, `dd of=/dev/*`, `mkfs`, `fdisk/parted/wipefs`, shutdown/reboot, `chmod -R 777 /`, root-level directory wildcard deletes. `GUARD_ALLOW=steps|risk|all` only pre-seeds the default for the first session seen.
- Pending entries live in memory for 10 minutes and are also written briefly to `risk-pending.json` (0600, expired entries cleaned) to survive a plugin reload; when the token is gone the plugin falls back to the approval `callId`.
- If saving fails, the page shows the error code and HTTP status (e.g. `approval-rule-expired (HTTP 410)`) in a toast and the console; a save over 2 seconds reports progress first, and 15 seconds counts as a timeout. A failed save leaves "allow once" available.

## Deduplication and diffs

- Cache key: `session + tool + args`; TTL 10 minutes, refreshed on use.
- Only non-error results of at least 800 characters are deduplicated; replacing `ok` with a pointer would be more expensive.
- **The command always really runs** — execution is never cached, because persistent-shell cwd/env state is unreliable.
- Identical result: `[context-guard:dedup]` plus the previous call pointer.
- Changed result: `[context-guard:diff]` with only the changed block between common prefix/suffix.
- The cache is in-process memory and is lost on restart; this is an intentional safety choice.

## Documentation commit guard

`tools/pre-execute` recognizes `git commit` (including `git -C <dir> commit` and `cd <dir> && git commit`) and resolves the target repository. For a registered repository it runs the workspace `scripts/check.sh --repo <repo>` using the central `scripts/docs-policy.json`; a failure returns `deny` with the failing items. It never edits files automatically. Non-commit commands and unregistered repositories are not affected.

Config: `docGuardEnabled` (default `true`), `docGuardWorkspaceRoot` (default `/home/zh/www`), `docGuardTimeoutMs` (default `30000`). Restart the DSH profile after changing them.

## Data directories

```text
${DSH_HOME:-$HOME/.dsh}/tool-output/<session-id>/<timestamp>-<call-id>.log
${DSH_HOME:-$HOME/.dsh}/context-guard/metrics/<session-id>.jsonl
${DSH_HOME:-$HOME/.dsh}/context-guard/metrics/STATUS.md
${DSH_HOME:-$HOME/.dsh}/context-guard/archive/<session-id>/STATUS.md
```

Cleanup: retain 7 days; 50 MB / 300 files per session; 500 MB total; delete oldest files; keep the 3 most recent files for the current session. Directories are 0700 and files 0600.

## Metrics

JSONL fields: `session`, `call`, `tool`, `cmdType`, `originalChars`, `emittedChars`, `savedChars`, `dedup`, `diffSummary`, `isError`, `archived`.

Token savings are estimated as `chars/4`, and `STATUS.md` states this `estimateMethod` explicitly. Metrics are recorded only; no UI yet.

## inspect.sh

```bash
dsh-context-guard/scripts/inspect.sh overview
dsh-context-guard/scripts/inspect.sh service nginx
dsh-context-guard/scripts/inspect.sh app qbittorrent
dsh-context-guard/scripts/inspect.sh logs /var/log/syslog 80
dsh-context-guard/scripts/inspect.sh git /home/zh/www/personalCloud
dsh-context-guard/scripts/inspect.sh ports
dsh-context-guard/scripts/inspect.sh docker
dsh-context-guard/scripts/inspect.sh http http://127.0.0.1:3082/
dsh-context-guard/scripts/inspect.sh report
```

Principles: no sudo, no service start/stop, and every section has line/byte limits. If `linuxops` exists, only read-only subcommands (`sysinfo`, `network ports`, `service status/logs`) are used; otherwise it falls back to `systemctl` / `journalctl` / `ss`. Machine-private extensions belong in `~/.dsh/context-guard/inspect.local.sh`.

## linuxops (optional)

`inspect.sh` does not require `linuxops`; without it, the script falls back to system tools. To unify output format, choose one of three options:

| Option | Who it is for | Command |
|---|---|---|
| A. Do not install | Only system tools needed | Nothing to do; automatic fallback |
| B. Plugin read-only shim | No upstream binary, unified output wanted | `dsh-context-guard/scripts/install-linuxops.sh` |
| C. Install your own/upstream binary | Already built/downloaded a trusted `linuxops` | `dsh-context-guard/scripts/install-linuxops.sh --binary /path/to/linuxops` |

Option B installs a bundled read-only shim, **not the upstream linuxops project**. It implements only the four interfaces used by `inspect.sh`:

```text
linuxops sysinfo
linuxops service status --name <unit>
linuxops service logs --name <unit> --lines <n>
linuxops network ports
```

```bash
# B: install to ~/.local/bin/linuxops (no sudo)
dsh-context-guard/scripts/install-linuxops.sh
# C: hand a built binary to the installer; the plugin never copies or overwrites upstream source
dsh-context-guard/scripts/install-linuxops.sh --binary ./linuxops --force

# Pass LINUXOPS_BIN when it is not on PATH; force-reinstall / uninstall
LINUXOPS_BIN="$HOME/.local/bin/linuxops" dsh-context-guard/scripts/inspect.sh overview
dsh-context-guard/scripts/install-linuxops.sh --force
dsh-context-guard/scripts/install-linuxops.sh --uninstall
```

Notes: only the read-only subcommands above are called; neither the shim nor the installer uses sudo, writes to the system, or starts/stops services; the shim is not a security boundary.

## Compaction threshold self-check

`~/.dsh/cordis.patch.yml` overrides `compaction-basic` thresholds (`0.20/0.03/65536`; with a 1,048,576-token window that triggers at 209,715 and leaves roughly 150k tokens of headroom) for the four built-in presets. Those overrides are full copies of the installed presets, so they go stale after a DSH upgrade. Check and replay them with:

```bash
bash dsh-context-guard/scripts/apply-compaction.sh check     # read-only, exits 0 when all PASS
bash dsh-context-guard/scripts/apply-compaction.sh dry-run   # show which presets would change
bash dsh-context-guard/scripts/apply-compaction.sh apply     # back up, rewrite in place, print rollback
```

`apply` is run by the user in their own terminal (the AI sandbox is read-only for `~/.dsh`); the plugin never calls it. See section 5.5 of [`docs/context-compaction.md`](docs/context-compaction.md) for details.

## Configuration example

```yaml
- insert:
    - id: context-guard
      name: '@fenghoer/dsh-context-guard'
      config:
        thresholdChars: 2000
        headChars: 1200
        tailChars: 800
        hardMaxChars: 6000
        maxCallsPerTurn: 80              # approval reminder at call 80
        hardMaxCallsPerTurn: 160         # hard deny + auto-fill "continue" at call 160
        maxTurnOutputChars: 40000
        exhaustedOutputChars: 800
        stepBudget:                      # step & compaction reminders; enabled: false turns them off
          enabled: true
          maxStepsPerTurn: 30            # legacy: per-turn reminder (not emitted alone in ladder mode)
          hardMaxStepsPerTurn: 40        # per-turn hard deny (still enforced in ladder mode)
          maxStepsPerSession: 60         # unified ladder: one reminder per N session steps (the only reminder source)
          hardMaxStepsPerSession: 90     # session-cumulative hard deny; reply "continue" for +30
          stepReminderLadder: true       # default on; false restores the legacy turn/session/every-N-calls reminders
          maxCompactions: 1              # warning only after the 1st compaction
          hardMaxCompactions: 2          # warning only from the 2nd compaction; never denied
          continueResume: true           # allow a user "continue" to extend the session hard line
          continueGraceSessionSteps: 30  # steps added per resume
          # continueKeywords: [继续, continue]
        # sessionBudgets: replaces the default rules; see "Verify mode"; V: sessions default to 25/40/20000
        # dispatchGuard: {enabled: true, windowMs: 7200000, overrideToken: verify-again}
        commandLintEnabled: true
        commandLintMode: deny      # deny (default, hard block) | ask (confirm complex workflows)
        commandGuidanceEnabled: true
        dedupeMinChars: 800
        dedupTtlMs: 600000
        riskCheckEnabled: true
        riskAutoAllowEnabled: true
        # riskRuleFile: /home/zh/.dsh/context-guard/risk-allow.json
        docGuardEnabled: true
        docGuardWorkspaceRoot: /home/zh/www
        docGuardTimeoutMs: 30000
        # riskToolNames: [bash, persistent-bash, terminal-bash, web_fetch]
        # riskAllowHosts: [localhost, 127.0.0.1, github.com]
        retentionDays: 7
        maxSessionBytes: 52428800
        maxTotalBytes: 524288000
        maxFilesPerSession: 300
```

## Verify mode and duplicate dispatch

A session enters verify mode only when its title matches `sessionBudgets[].match`. The default is one example rule: `^(?:TODO[：:]\s*)?V[：:]` — a full-width or half-width colon after `V` both match, and a `TODO：` / `TODO:` prefix does not break matching; other titles such as `D：` or `G：` do not match and keep the global defaults. The default rule can be replaced through the `sessionBudgets` config (`match` / `denyTools` / `denyCommands` are replaced per rule).

- Entry point: the guard ships no command. With `dsh-workflow-shortcuts` ≥ `0.4.0`, `/V` (implementation verify, title `V：…`) and `/VP` (plan verify, title `V：计划：…`) write the title; with only the guard installed, renaming the session title to `V：…` by hand works just the same, because every title written by any client is matched by the same regex.
- Tighter budgets: by default a reminder at the 25th `bash` call, a hard deny at the 40th, and per-turn output above 20000 chars is reduced to a summary;
- Read-only: `denyTools` (`write`, `edit`, and the dsh-ops write tools `ops_write_file`, `ops_edit_file`, `ops_replace`, `ops_remove`, `ops_move`, `ops_copy`, `ops_batch`) and `denyCommands` (installs, `git commit/push/add`, service restarts) are denied; PTC `run_code` is not in the default deny list, so avoid PTC in a `V：` session.
- Sessions without `V：` keep the global defaults (80 / 160 / 40000).
- `D：` sessions: `scripts/apply-profile.sh` also writes a `D：` / `TODO D：` rule (25 / 40, no `denyTools`, so plans can be written); `sessionBudgets` replaces the defaults as a whole, so keep the `V：` rule when customizing.

The 25 / 40 / 20000 above only describe the default rule and stop applying once you change the config; the defaults live only in `DEFAULT_SESSION_BUDGETS` (`lib/verify-mode.js`), and once a profile writes `sessionBudgets` the config wins.

Duplicate dispatch: when the prompt of a `dispatchTools` call (`subagent`, `subagent_fork`, `workflow`) declares `快照：<sha>`, a second dispatch with the same fingerprint in the same session within 2 hours is denied, so one diff is not reviewed twice; prompts containing `verify-again`, or without a snapshot, are not blocked. The `/VP` plan-verify prompt deliberately omits `快照：<sha>`, so the same plan can be reviewed again and again and does not take part in duplicate-dispatch blocking; the cost is that repeated reviews consume the verify budget.

## Orca migration (orca-plugin/)

`orca-plugin/` ports this repo's risk rules and command-shape lint to Orca as a `trusted-worker` plugin with two fail-closed hooks, `agent.tool.before` and `terminal.send`, plus a 120-call / 10-minute tool budget. It only enforces for Claude Code agents; Orca hooks can deny but cannot ask; output budgeting, deduplication, compaction archiving and the `V：` read-only hard guard are not ported. See [orca-plugin/README.md](/home/zh/www/dsh-context-guard/orca-plugin/README.md) for install, the capability mapping and rollback.

## Tests

```bash
cd dsh-context-guard && npm test
```

Coverage: compaction archive, command classification/budgets, bounded rendering, large-output archival, deduplication, line-level diffs, per-turn call and output gates, hard-limit auto-fill and its 3-use budget, command-shape deny/ask with merged `ask`, metrics, expiry cleanup, risky-command detection and narrow allow rules, documentation commit guard, the verify-mode title contract (`V：`, `TODO：V：`, `V：计划：` match; `D：`, `G：` do not), `inspect.sh` syntax/help, and the Web client script.

## Boundaries

- Handles `bash` / `persistent-bash` / `terminal-bash` by default; other tools can be added via `toolNames`.
- Deduplication is not persisted across processes.
- Risk checks are heuristic safety nets, not a sandbox; `ask` is decided by DSH's approval service, and when no approval service exists DSH rules deny it.
- No write-operation diagnostics (kill, restart, cron, backup restore, etc.).
- linuxops is not installed automatically; use `scripts/install-linuxops.sh` for the optional read-only shim, or point `LINUXOPS_BIN` at your own binary.
