<div align="center">

# agy-codex-swarm

**Give Antigravity (or Claude Code / Cursor) a parallel Codex CLI swarm — isolated Git worktrees, live dark-mode Diff & Cancel dashboard, idle/timeout circuit-breakers, and -72% worker RAM out of the box.**

**给 Antigravity（也兼容 Claude Code / Cursor）装上 Codex CLI 并行蜂群引擎：Git worktree 隔离并发 + 暗黑实时 Diff / 停止面板 + 防卡死超时熔断 + 开箱直降 72% 内存。**

[![CI](https://github.com/3459272342/agy-codex-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/3459272342/agy-codex-swarm/actions/workflows/ci.yml)
[![Release v1.2.0](https://img.shields.io/badge/release-v1.2.0-10b981.svg)](https://github.com/3459272342/agy-codex-swarm/releases/tag/v1.2.0)
[![Lean RAM -72%](https://img.shields.io/badge/worker%20RAM--71.7%25-34d399.svg)](#real-windows-benchmark)
[![Node >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

</div>

---

## Visual Showcase · 实拍预览

> Captured live from `/?demo=1` in dark mode (real Chrome screenshot via CUA). Zero Codex/Git setup required to try it yourself.

<p align="center">
  <img src="./docs/assets/dashboard-overview.png" alt="AGY Codex Swarm Live Dark-Mode Dashboard" width="100%" />
</p>

<p align="center">
  <img src="./docs/assets/dashboard-diff.png" alt="Live Colored Unified Git Diff & Cancel Button" width="100%" />
</p>

### Real Windows Benchmark

<p align="center">
  <img src="./docs/assets/memory-benchmark.svg" alt="Real Windows Benchmark: Lean Runtime vs Baseline" width="100%" />
</p>

---

## One-Line Install & Instant Demo

### 1. Paste this prompt into Antigravity / Claude Code / Cursor

> Install the `3459272342/agy-codex-swarm` skill for me, run `node <skill-dir>/scripts/swarm.mjs doctor`, and check my concurrency limit.

### 2. Or install via CLI

```bash
# Via Skills CLI
npx skills add 3459272342/agy-codex-swarm

# Or manual clone (Antigravity)
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.gemini/config/skills/codex-swarm

# Shared Agents Skills / Cursor
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.agents/skills/codex-swarm

# Claude Code
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.claude/skills/codex-swarm
```

### 3. Instant Preview (No Codex or Git repo required)

```bash
node scripts/swarm.mjs ui
# Open the printed dashboard URL with ?demo=1 appended to explore live logs, colored Diff, and cancellation locally.
```

---

## What's New in `v1.2.0`

- **Idle/Stall Watchdog (`idle_timeout_sec`, default `420s`)**: Detects silently hung Codex or `resume` threads (no new JSONL events and no active build/test command) and aborts early as `STALLED` with `resumable: false` and a clear `stall_hint` so you spawn a fresh worker instead of resuming a dead thread.
- **Build/Test Wall-Clock Grace (`timeout_grace_sec`, default `180s`) & Host Handoff**: When wall-clock `timeout_sec` expires during an active build/test command, grants a grace window. If grace also expires with `scope_ok: true` and dirty edits, hands off directly to host `test_cmds` and snapshots on `FALLBACK_PASS` (`timeout_handoff: true`) instead of discarding clean work.
- **Smart `timeout_sec` Priority & Readonly Soft Budget**: A lower top-level `manifest.timeout_sec` (e.g. `1200`) no longer flattens `high`/`xhigh`/`ultra`/`max` tasks below `defaultTimeoutSec(effort)` (`1800s`) unless `strict_timeout: true` or per-task `timeout_sec` is explicitly set. Readonly audits receive a soft time-budget reminder and salvage the latest `agent_message` into `partial_summary` on timeout.
- **Live Colored Git Diff Drawer (`GET /api/diff`)**: Inspect unified diffs (`+` / `-` / `@@`) right inside each worker card without switching terminals or pulling diffs into coordinator context.
- **One-Click Cancel (`POST /api/cancel`)**: Stop a running worker or resume directly from the dashboard via a scoped sentinel file (`.codex-swarm/cancel/<taskId>`).
- **Adaptive Polling & Visibility Pause**: Polls `1000ms` while live → `2500ms` → `4500ms` when idle, and pauses immediately when `document.hidden` is true to keep background overhead near zero.
- **Clear Watchdog Notices & Demo Mode (`/?demo=1`)**: Surfaces dedicated badges/notices for `STALLED`, `CANCELLED`, and `timeout_handoff`, plus a synthetic multi-project, multi-wave interactive demo mode at `/?demo=1`.

---

## Core Capabilities

- **Zero npm dependencies** — Pure Node.js `>=24` built-in ESM modules, verified by **128 automated unit and integration tests** on Linux and Windows.
- **Lean Codex Runtime by Default (`v1.1.0+`)** — Explicitly disables unused MCP servers (`-c mcp_servers.<name>.enabled=false`), `notify`, plugins, apps, memories, multi-agent, hooks, and browser/computer-use features while keeping `code_mode_host` and `shell_snapshot` enabled so shell execution and coding stay 100% intact. Cuts real Windows worker peak RAM by **71.7% WS / 85.0% PM** (`578.7 MB → 163.6 MB`), with manifest/task-level `runtime` opt-in overrides persisted for `resume`.
- **Resource Guards & Auto `rg` Discovery** — Memory-aware admission (`memory_reserve_gb`), separate bounded host-test slot pool (`max_test_concurrency`), gentle CPU budgets (`GOMAXPROCS` / `CARGO_BUILD_JOBS`), shared repo `GOCACHE` (isolated `GOTMPDIR`/`TMP`/`TEMP`), manifest/task `env` pass-through, and automatic `rg.exe` injection into child `PATH`.
- **Isolated Git Worktrees & Host-Assisted Commits** — Supports `write` coding workers and `readonly` audit workers with async worktree creation. Codex never has to touch read-only `.git/` metadata; the host handles branch creation, `core.autocrlf=false` snapshots, pre-merges, and cleanup.
- **Glob Path-Scope Guards** — `allowed_paths` / `forbidden_paths` support directory prefixes (`dir/`), exact files, and globs (`*`, `**/`, `?`) with preflight typo warnings (`foo_` -> suggests `foo_*`) to prevent accidental cross-worker collisions.
- **Streaming JSONL Verification & Windows Safety** — Streams trace verification in 64 KiB chunks (handles 64 MiB+ traces under tight heap limits), unwraps `powershell` / `pwsh` / `cmd /c` / `bash -lc` wrappers, recognizes safe read-only `git -c` / `--no-optional-locks` / `git grep` / `go -C ... vet` / `Get-Process` checks, guards sandboxed Windows workers against Chromium/Playwright `0x80000003` popups, and fails fast on prolonged network reconnect loops (`network_fail_sec`).
- **Cross-Window Global Concurrency Semaphore** — Shared file-locked slot pool (`slots.mjs`) with dead-PID lock recovery, jittered backoff, and separate host-test pool so multiple open agent windows respect your hardware limits.
- **Structured Risk Handoff & Quality Gates** — Write workers report `Out-of-Scope Risks & Broken Assumptions`, which `integrate` forwards automatically to the Integrator. Includes `accept` for documented manual override and an **Adversarial Readonly Review Gate** specification for high-risk protocol/state changes.
- **Cross-Repo Storage Accounting & Log Pruning** — `storage --all` scans global Codex sessions once across all remembered/explicit repos without double-counting, and `cleanup --keep-logs <N> --prune-logs-days <D>` prunes stale logs while protecting active tasks and unrelated Codex sessions.

---

## Architecture

```mermaid
flowchart LR
    A["Architect Agent<br/>(Antigravity / Claude Code / Cursor)"] --> B["swarm.mjs<br/>Contracts + Manifest"]
    B --> C1["Worker 1<br/>(write worktree)"]
    B --> C2["Worker 2<br/>(write worktree)"]
    B --> C3["Audit Worker<br/>(readonly)"]
    C1 --> D["Scope Glob, Watchdog &<br/>JSONL Trace Gate"]
    C2 --> D
    D --> E["Host Pre-Merge +<br/>Single Integrator"]
    C3 --> E
    E --> F["Adversarial<br/>Readonly Gate"]
    F --> G["cleanup --merge<br/>& Storage Report"]
```

---

## Prerequisites

- **Node.js `>= 24.0.0`** (uses `RegExp.escape`)
- **Git**
- **OpenAI Codex CLI** (`codex` in `PATH`, Codex Desktop bundled binary, or set `CODEX_BIN`)

---

## Quick Start & CLI Reference

```bash
# 1. Check environment and set global max concurrency (persisted once)
node scripts/swarm.mjs config --check
node scripts/swarm.mjs config --set 4

# 2. Full diagnostics
node scripts/swarm.mjs doctor

# 3. Start the live visual dashboard (returns a ?root= scoped URL; append ?demo=1 for demo mode)
node scripts/swarm.mjs ui

# 4. Run parallel workers defined in .codex-swarm/manifest.json
node scripts/swarm.mjs run --manifest .codex-swarm/manifest.json --fresh

# 5. Rework a specific task on its original Codex thread (up to 2 rounds)
node scripts/swarm.mjs resume --task auth-api --prompt-file .codex-swarm/specs/auth-api-rework.md

# 6. Manually accept an offline-blocked worker after code review
node scripts/swarm.mjs accept --task auth-api --commit --reason "Reviewed; verified online at integration"

# 7. Host pre-merge + single Integrator run
node scripts/swarm.mjs integrate \
  --branches "swarm/auth-api,swarm/ui-panel" \
  --spec .codex-swarm/specs/integrate.md \
  --test-cmds '["go -C backend test ./...","npm test"]' \
  --effort high \
  --fresh

# 8. Merge verified integration branch & clean up worktrees/orphans
node scripts/swarm.mjs cleanup --merge

# 9. Inspect retained disk usage (current repo or cross-repo --all)
node scripts/swarm.mjs storage
node scripts/swarm.mjs storage --all

# 10. Optional: prune old logs or purge completed swarm logs & matched sessions
node scripts/swarm.mjs cleanup --keep-logs 10 --prune-logs-days 7
node scripts/swarm.mjs cleanup --purge-sessions --purge-logs
```

---

## Running Tests

```bash
npm run check
npm test
```

> In restricted Windows sandboxes where Node's test runner hits `spawn EPERM`, set `NODE_OPTIONS=--test-isolation=none`.

**Windows browser tests:** The Codex sandbox can deny Mojo named pipes, causing Chromium or Electron to abort with `0x80000003` and a blocking Application Error dialog. Swarm prompts workers to avoid browser launches and overrides Playwright/Puppeteer download and browser paths only for Codex children. `SWARM_ALLOW_SANDBOX_BROWSER=1` disables only the environment overrides. For write tasks, use `"verify_mode": "always_host", "test_cmds": ["npx playwright test"]` so browser tests run with the host's browser settings.

---

## 简体中文说明

**agy-codex-swarm**（AGY × Codex Swarm）是一个专为 **Antigravity（AGY）** 打造（同时兼容 **Claude Code、Cursor** 及任何兼容 `SKILL.md` 的 Agent）、零第三方依赖且经过大型多语言仓库高频实战验证的 **Codex CLI 并行调度 Skill**。

### 一句话安装

把下面这句话直接发给 Antigravity / Claude Code / Cursor：

> 帮我安装 `3459272342/agy-codex-swarm` 这个 skill，跑一下 `doctor` 检查环境，然后看下我本机并发上限。

或者命令行安装：

```bash
npx skills add 3459272342/agy-codex-swarm
```

想先体验界面？启动 `node scripts/swarm.mjs ui` 后访问 `/?demo=1`，无需 Codex CLI 或 Git 仓库即可体验实时日志、彩色 Diff 与一键停止演示。

### `v1.2.0` 新增特性

- **静默卡死早停熔断（`idle_timeout_sec`，默认 `420s`）**：当 Worker 或 `resume` 线程持续无新 JSONL 事件且无活跃编译/测试子进程时提前熔断，标记 `STALLED`（`resumable: false`）并提示新开任务而非继续 `resume` 假死线程。
- **活跃编译/测试宽限期（`timeout_grace_sec`，默认 `180s`）与宿主移交**：墙钟到期时若正在执行编译/测试命令自动给予宽限；宽限到期后若 `scope_ok === true` 且存在脏改动，自动移交宿主 `test_cmds` 补测，通过即提交快照（`timeout_handoff: true`、`FALLBACK_PASS`）不丢代码。
- **智能 `timeout_sec` 优先级与只读软预算**：顶层 `manifest.timeout_sec`（如 `1200`）默认不再把 `high`/`xhigh`/`ultra`/`max` 任务压低于档位默认值（`1800s`），除非显式设置 `strict_timeout: true` 或单任务 `timeout_sec`。只读审计内置软预算收尾提醒，超时自动抢救最后输出至 `partial_summary`。
- **实时彩色 Git Diff 抽屉（`GET /api/diff`）**：在任务卡片内直接展开带 `+` / `-` / `@@` 高亮的统一 Diff，不污染主控对话上下文。
- **一键停止按钮（`POST /api/cancel`）**：通过作用域哨兵文件（`.codex-swarm/cancel/<taskId>`）随时停止运行中的 Worker 或 `resume`。
- **自适应轮询与后台暂停**：活跃时 `1s` → 稳定后 `2.5s` → 空闲时 `4.5s`，页面切至后台（`document.hidden`）自动暂停轮询。
- **清晰熔断提示与演示模式（`/?demo=1`）**：为 `STALLED`、`CANCELLED` 与 `timeout_handoff` 提供明确徽章和原因提示，内置多项目、多波次零依赖交互演示模式。

### 核心能力

- **零依赖 & 128 项自动测试**：纯 Node.js `>=24` 原生 ESM，覆盖 Linux 与 Windows 双平台 CI。
- **默认轻量启动（`v1.1.0+`）**：显式禁用 `~/.codex/config.toml` 中未按需开启的 MCP 服务、插件、记忆、多代理、Hooks、`notify` 及浏览器/桌面特性，同时保留 `code_mode_host` 与 `shell_snapshot` 确保 shell 零损。Windows 真机实测单 Worker 峰值内存直降 **71.7% WS / 85.0% PM**（`578.7 MB → 163.6 MB`），支持 `runtime` 按需恢复并供 `resume` 沿用。
- **资源护栏与自动 `rg` 探测**：实时空闲内存准入（`memory_reserve_gb`）、独立宿主补测并发池（`max_test_concurrency`）、温和 CPU 预算（`GOMAXPROCS`/`CARGO_BUILD_JOBS`）、仓库级共享 `GOCACHE`、Manifest/任务级 `env` 透传，以及自动探测本机 `rg.exe` 注入子进程 `PATH`。
- **Git worktree 隔离与宿主代提交**：适配 Windows / Codex 沙箱 `.git` 只读限制，所有分支创建、快照提交（`core.autocrlf=false`）、预合并与孤儿清扫均由宿主自动完成。
- **Glob 路径作用域门禁与流式验痕**：`allowed_paths` / `forbidden_paths` 支持目录前缀、精确文件与 `*` / `**/` / `?` 通配；`analyzeJsonlTrace` 采用 64 KiB 分块流式解析并识别安全只读后置命令；内置断网早停熔断（`network_fail_sec`）。
- **跨窗口全局并发锁与留存统计**：基于原子锁文件实现跨窗口全局并发上限与死锁回收；`storage --all` 跨仓库统计本 skill 自身留存空间且绝不重复计数；`cleanup --keep-logs <N> --prune-logs-days <D>` 安全裁剪旧日志。

详细的多 Agent 拆单与协作规范请参阅 [SKILL.md](./SKILL.md)。

---

## License

[MIT](./LICENSE)
