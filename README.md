# agy-codex-swarm

[![CI](https://github.com/3459272342/agy-codex-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/3459272342/agy-codex-swarm/actions/workflows/ci.yml)
[![Node >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**AGY × Codex Swarm** — A zero-dependency, battle-tested **Git-worktree orchestrator skill** built for **Antigravity (`agy`)** (and compatible with **Claude Code**, **Cursor**, or any `SKILL.md`-compatible agent) that turns a single coding-agent window into an Architect dispatching parallel sandboxed **OpenAI Codex CLI** workers.

---

## What It Solves

Running multiple coding agents in parallel usually breaks down on file collisions, bloated coordinator context, read-only `.git` sandbox errors on Windows, flaky shell quoting, and "dumb mocks" that pass unit tests while breaking real protocols.

**agy-codex-swarm** fixes these at the orchestrator layer:

- **Zero npm dependencies** — Pure Node.js `>=24` built-in ESM modules, verified by 112 automated unit and integration tests on Linux and Windows.
- **Lean Codex Runtime by Default (`v1.1.0`)** — Explicitly disables unused MCP servers (`-c mcp_servers.<name>.enabled=false`), `notify`, plugins, apps, memories, multi-agent, hooks, and browser/computer-use features while keeping `code_mode_host` and `shell_snapshot` enabled so shell execution and coding stay 100% intact. Cuts real Windows worker peak RAM by ~72% WS / ~85% PM (578 MB → 163 MB), with manifest/task-level `runtime` opt-in overrides persisted for `resume`.
- **Resource Guards & Auto `rg` Discovery** — Memory-aware admission (`memory_reserve_gb`), separate bounded host-test slot pool (`max_test_concurrency`), gentle CPU budgets (`GOMAXPROCS` / `CARGO_BUILD_JOBS`), shared repo `GOCACHE` (isolated `GOTMPDIR`/`TMP`/`TEMP`), manifest/task `env` pass-through, and automatic `rg.exe` injection into child `PATH`.
- **Isolated Git Worktrees & Host-Assisted Commits** — Supports `write` coding workers and `readonly` audit workers with async worktree creation. Codex never has to touch read-only `.git/` metadata; the host handles branch creation, `core.autocrlf=false` snapshots, pre-merges, and cleanup.
- **Glob Path-Scope Guards** — `allowed_paths` / `forbidden_paths` support directory prefixes (`dir/`), exact files, and globs (`*`, `**/`, `?`) with preflight typo warnings (`foo_` -> suggests `foo_*`) to prevent accidental cross-worker collisions.
- **Streaming JSONL Verification & Windows Safety** — Streams trace verification in 64 KiB chunks (handles 64 MiB+ traces under tight heap limits), unwraps `powershell` / `pwsh` / `cmd /c` / `bash -lc` wrappers, recognizes safe read-only `git -c` / `--no-optional-locks` / `git grep` / `go -C ... vet` / `Get-Process` checks, guards sandboxed Windows workers against Chromium/Playwright `0x80000003` popups, and fails fast on prolonged network reconnect loops (`network_fail_sec`) with effort-scaled timeouts (`1800s` for `high`/`max`) and `resume_hint`.
- **Live Dark-Mode Visual Dashboard** — In-process auto-failover guard, 50 ms fast startup probe, coalesced 350 ms `state.json` writer, incremental DOM updates, cached rollout `token_count` tail reading, async non-blocking storage scans, persistent multi-project `?root=` tab locking, and multi-wave KPI filtering.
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
    C1 --> D["Scope Glob &<br/>JSONL Trace Gate"]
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

## Installation

### Via Skills CLI

```bash
npx skills add 3459272342/agy-codex-swarm
```

### Manual Clone

**Antigravity:**

```bash
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.gemini/config/skills/codex-swarm
```

**Shared Agents Skills / Cursor:**

```bash
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.agents/skills/codex-swarm
```

**Claude Code:**

```bash
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.claude/skills/codex-swarm
```

---

## Quick Start & CLI Reference

```bash
# 1. Check environment and set global max concurrency (persisted once)
node scripts/swarm.mjs config --check
node scripts/swarm.mjs config --set 4

# 2. Full diagnostics
node scripts/swarm.mjs doctor

# 3. Start the live visual dashboard (returns a ?root= scoped URL)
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

**agy-codex-swarm**（AGY × Codex Swarm）是一个专为 **Antigravity（AGY）** 打造（同时兼容 **Claude Code、Cursor** 及任何兼容 `SKILL.md` 的 Agent）、零第三方依赖且经过大型多语言仓库高频实战验证的 **Codex CLI 并行调度 Skill**。它把单个主控窗口变成架构师，通过隔离的 Git worktree 并发调度多个沙箱化的 Codex 子代理（支持编码与只读审计），并在最后由单一 Integrator 完成预合并与验证。

### 核心特性

- **Windows 浏览器保护**：Codex 沙箱内启动 Chromium/Electron 可能触发 `0x80000003` 和阻塞弹窗。Swarm 自动提示子代理避免启动浏览器，仅为 Codex 子进程覆盖 Playwright/Puppeteer 下载与路径变量（`SWARM_ALLOW_SANDBOX_BROWSER=1` 只关闭变量覆盖）。写任务用 `"verify_mode": "always_host"`，将浏览器测试放入 `test_cmds` 交给宿主运行。
- **零依赖 & 高覆盖测试**：纯 Node.js `>=24` 原生 ESM，自带 112 项单元测试与集成测试（覆盖 Linux 与 Windows）。
- **默认轻量启动（`v1.1.0`）**：显式禁用 `~/.codex/config.toml` 中未按需开启的 MCP 服务、插件、记忆、多代理、Hooks、`notify` 及浏览器/桌面特性，同时保留 `code_mode_host` 与 `shell_snapshot` 确保 shell 零损。Windows 真机实测单 Worker 峰值内存降 **~72% WS / ~85% PM**（578 MB → 163 MB），支持 `runtime` 字段按任务恢复并供 `resume` 沿用。
- **资源护栏与自动 `rg` 探测**：支持实时空闲内存准入（`memory_reserve_gb`）、独立宿主补测并发池（`max_test_concurrency`）、温和 CPU 预算（`GOMAXPROCS`/`CARGO_BUILD_JOBS`）、仓库级共享 `GOCACHE`、Manifest/任务级 `env` 透传，以及自动探测本机 `rg.exe` 注入子进程 `PATH`。
- **Git worktree 隔离与宿主代提交**：适配 Windows / Codex 沙箱 `.git` 只读限制，支持异步创建 worktree；所有分支创建、快照提交（`core.autocrlf=false`）、预合并与孤儿清扫均由宿主自动完成。
- **Glob 路径作用域门禁与预检**：`allowed_paths` / `forbidden_paths` 支持目录前缀（`dir/`）、单文件及 `*` / `**/` / `?` 通配，并在启动前预警疑似漏写 `*` 的文件前缀。
- **流式验痕、断网早停与只读识别**：`analyzeJsonlTrace` 改为 64 KiB 分块流式解析；支持安全 `git -c` / `--no-optional-locks` / `git grep` / `go -C ... vet` / `Get-Process` 等只读后置命令识别，防止误触发宿主补测；内置连续断网早停熔断（`network_fail_sec`）、按推理档位缩放默认超时（`high`/`max` 默认 `1800s`）及 `resume_hint`。
- **防掉线暗黑进程面板**：50 ms 快速探活、单项目 350 ms 合并写盘、增量 DOM 刷新、Rollout `token_count` 缓存 + 缺失负缓存、后台异步分批存储扫描、持久化多项目 `?root=` 标签锁定不串台、多波次 KPI 分组筛选。
- **跨窗口全局并发锁**：基于原子锁文件实现跨窗口全局并发上限，支持死进程孤儿锁自动回收与有界抖动退避。
- **工程化质量门禁**：Write Worker 强制上报 `Out-of-Scope Risks & Broken Assumptions` 并在 `integrate` 时自动汇总给 Integrator；支持 `accept` 人工放行；内置对抗性只读审查门禁（Adversarial Readonly Gate）与反哑巴 Mock 规范。
- **跨仓库留存统计与日志裁剪**：`storage --all` 一次性扫描全局会话且不重复计数；`cleanup --keep-logs <N> --prune-logs-days <D>` 按数量/天数安全裁剪旧日志并自动保护活跃任务，绝不误删无关日常会话。

### 安装

```bash
# 通过 Skills CLI 一键安装
npx skills add 3459272342/agy-codex-swarm

# 或手动克隆到技能目录（以 Antigravity 为例）
git clone https://github.com/3459272342/agy-codex-swarm.git ~/.gemini/config/skills/codex-swarm
```

依赖环境：**Node.js `>= 24.0.0`**、**Git**、以及本机已安装的 **OpenAI Codex CLI**（可通过 `CODEX_BIN` 环境变量覆盖路径）。

### 本地校验与测试

```bash
npm run check
npm test
```

详细的多 Agent 拆单与协作规范请参阅 [SKILL.md](./SKILL.md)。

---

## License

[MIT](./LICENSE)
