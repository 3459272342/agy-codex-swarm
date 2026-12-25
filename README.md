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

- **Zero npm dependencies** — Pure Node.js `>=24` built-in ESM modules, verified by 62 automated unit and integration tests on Linux and Windows.
- **Isolated Git Worktrees & Host-Assisted Commits** — Supports `write` coding workers and `readonly` audit workers. Codex never has to touch read-only `.git/` metadata; the host handles branch creation, `core.autocrlf=false` snapshots, pre-merges, and cleanup.
- **Glob Path-Scope Guards** — `allowed_paths` / `forbidden_paths` support directory prefixes (`dir/`), exact files, and globs (`*`, `**/`, `?`) with preflight typo warnings (`foo_` -> suggests `foo_*`) to prevent accidental cross-worker collisions.
- **Windows & POSIX JSONL Test-Trace Verification** — Unwraps `powershell` / `pwsh` / `cmd /c` / `bash -lc` wrappers, handles multiline scripts and directory flags (`go -C`, `cargo --manifest-path`, `pnpm --dir`, `npm --prefix`), executes native test binaries directly on Windows so quoted `|` regexes are never mangled by `cmd.exe`, isolates `GOCACHE`, and detects offline missing-dependency errors (`offline_dependency_missing`).
- **Live Dark-Mode Visual Dashboard** — In-process auto-failover guard (survives short-lived Windows shell exits), incremental DOM updates, real-time tail reading of Codex rollout `token_count` events, multi-project `?root=` tab locking, and multi-wave KPI filtering.
- **Cross-Window Global Concurrency Semaphore** — Shared file-locked slot pool (`slots.mjs`) with dead-PID lock recovery so multiple open agent windows respect your hardware's global concurrency limit.
- **Structured Risk Handoff & Quality Gates** — Write workers report `Out-of-Scope Risks & Broken Assumptions`, which `integrate` forwards automatically to the Integrator. Includes `accept` for documented manual override and an **Adversarial Readonly Review Gate** specification for high-risk protocol/state changes.
- **Skill-Scoped Storage Accounting** — Tracks and optionally purges only `codex-swarm`'s own `.codex-swarm/logs` and matched Codex session rollout files without touching unrelated Codex sessions.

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

# 9. Inspect retained disk usage (only this skill's logs & matched sessions)
node scripts/swarm.mjs storage

# 10. Optional: purge completed swarm logs & matched Codex rollout sessions
node scripts/swarm.mjs cleanup --purge-sessions --purge-logs
```

---

## Running Tests

```bash
npm run check
npm test
```

> In restricted Windows sandboxes where Node's test runner hits `spawn EPERM`, set `NODE_OPTIONS=--test-isolation=none`.

---

## 简体中文说明

**agy-codex-swarm**（AGY × Codex Swarm）是一个专为 **Antigravity（AGY）** 打造（同时兼容 **Claude Code、Cursor** 及任何兼容 `SKILL.md` 的 Agent）、零第三方依赖且经过大型多语言仓库高频实战验证的 **Codex CLI 并行调度 Skill**。它把单个主控窗口变成架构师，通过隔离的 Git worktree 并发调度多个沙箱化的 Codex 子代理（支持编码与只读审计），并在最后由单一 Integrator 完成预合并与验证。

### 核心特性

- **零依赖 & 高覆盖测试**：纯 Node.js `>=24` 原生 ESM，自带 62 项单元测试与集成测试（覆盖 Linux 与 Windows）。
- **Git worktree 隔离与宿主代提交**：适配 Windows / Codex 沙箱 `.git` 只读限制，所有分支创建、快照提交（`core.autocrlf=false`）、预合并与孤儿清扫均由宿主自动完成。
- **Glob 路径作用域门禁与预检**：`allowed_paths` / `forbidden_paths` 支持目录前缀（`dir/`）、单文件及 `*` / `**/` / `?` 通配，并在启动前预警疑似漏写 `*` 的文件前缀。
- **Windows / POSIX 验痕与补测修复**：自动解包 `powershell` / `pwsh` / `cmd /c` / `bash -lc` 包装壳与多行脚本，识别带子目录参数的测试命令；Windows 宿主机直接以原生 argv 启动测试进程，彻底避免 `cmd.exe` 将 `-run "TestA|TestB"` 误拆成管道；内置 `GOCACHE` 隔离与离线缺包提示（`offline_dependency_missing`）。
- **防掉线暗黑进程面板**：运行期进程内自动托管/接管、增量 DOM 刷新、实时尾读 Codex rollout `token_count`、多项目 `?root=` 标签锁定不串台、多波次 KPI 分组筛选。
- **跨窗口全局并发锁**：基于原子锁文件实现跨窗口全局并发上限，支持死进程孤儿锁自动回收。
- **工程化质量门禁**：Write Worker 强制上报 `Out-of-Scope Risks & Broken Assumptions` 并在 `integrate` 时自动汇总给 Integrator；支持 `accept` 人工放行；内置对抗性只读审查门禁（Adversarial Readonly Gate）与反哑巴 Mock 规范。
- **精准留存空间统计与清理**：只统计并按需清理本 skill 自身产生的 `.codex-swarm/logs` 与匹配的 Codex 会话文件，绝不误删无关日常会话。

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
