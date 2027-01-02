---
name: codex-swarm
description: AGY Codex Swarm — Single-window coding-agent orchestrator (Antigravity, Claude Code, Cursor, or any SKILL.md agent) that splits medium/large tasks into parallel sandboxed Codex CLI workers (write or read-only audit) via Git worktrees, shows a live dark-mode visual dashboard with token/progress/log tracking, enforces glob path-scope & JSONL test-trace verification, and delegates final integration to one Integrator Codex with host-assisted git merges.
---

# 核心边界

- **Antigravity（主控架构师）**：只做架构拆单、冻结契约、轻量审查、终审放行。**禁止自己直接改业务代码和测试代码**（只写 `.codex-swarm/` 下的契约、任务 Spec 和 `manifest.json`）。
- **部署边界**：编码完成、合流及本地全量测试通过，不等于获准构建镜像、打包发布或部署上线。只执行用户明确指令授权的操作；未获相应指令时，主控停在合流验证通过的本地主分支并向用户汇报。
- **省额度原则**：绝不把全量编译/测试日志拉进对话上下文，只看 `swarm.mjs` 返回的精简 JSON 摘要和关键 `git diff`。
- **Git 权限铁律（Windows / Codex 沙箱适配）**：Codex `workspace-write` 沙箱对主仓 `.git/` 元数据只读，子代理无法在 worktree 中执行 `git add / commit / merge`。因此 **所有 Worker 与 Integrator 只需改文件并跑测试，禁止自己执行 `git commit`**；所有分支创建、预合并与提交均由宿主机上的 `swarm.mjs` 自动完成（使用 `core.autocrlf=false` 保护换行符）。

---

# 第 0 步：环境自检与首次并发定档（只问一次）

每次启用本 Skill，先执行：

```bash
node "<SKILL_DIR>/scripts/swarm.mjs" config --check
```

- 顺手确认返回的 `codex_bin` 已找到（如未找到，提示用户安装 Codex CLI 或设置环境变量 `CODEX_BIN`）。
- 若 `configured: true`：直接使用已保存的 `max_concurrency`，不要再询问用户。
- 若 `configured: false`（首次使用）：
  1. 向用户简短展示检测到的本机配置（CPU 核数、内存）与推荐并发数 `recommended`。
  2. 询问用户设定最大并发数（1–8），并暂停等待用户回复。
  3. 收到数字后立即持久化：
     ```bash
     node "<SKILL_DIR>/scripts/swarm.mjs" config --set <N>
     ```
- 后续仅在用户主动要求修改并发数时再调用 `config --set <N>`。

---

# 第 1 步：冻结契约与拆分并发子任务

1. 快速阅读必要代码，在 `.codex-swarm/contracts.md` 写明公共接口、类型签名、目录边界与全局禁区（如数据库迁移、敏感身份逻辑）。
2. **克制拆单**：按实际独立边界拆分，确保并发写入的目录/文件互不重叠。小改动 1 个，中任务 2–3 个，大型任务才按需用到并发上限，绝不为凑满并发硬拆。
3. **只定契约与验收，不微操实现（护智商原则）**：为每个子任务写独立指令 `.codex-swarm/specs/<task_id>.md` 时，只写清**目标（What）、对外契约、允许/禁止修改的路径、验收条件与必跑测试命令**（并写明「不要执行 `git commit`，改完并跑通测试即可」）；**严禁**替子代理写死内部实现步骤、伪代码或逐行改法，将内部设计与排障推理交给执行模型自主发挥；允许子代理在发现契约本身存在明显缺陷时如实指出而非硬凑。
4. **协议验收，禁止「哑巴 Mock」**：涉及外部/上游协议对齐、代理转发或请求改写，契约与 Spec 必须要求对**最终出站 wire payload 做全字段断言**，严禁只断言 HTTP 200 或成功状态。Mock 上游须严格校验协议，遇非法续传、字段丢失或违反状态约束立即报错。
   - Worker 与 Integrator 须对照真实抓包或协议规范复核旧测试；发现冲突必须指出依据并同步修正错误断言，严禁让实现迁就错误断言。超出写入范围时上报，由主控派给有权限的任务修正。
5. **范围外隐患上报**：Write Worker 严守 `allowed_paths` 和 `forbidden_paths`，首次汇报和返工回复都必附 `## Out-of-Scope Risks & Broken Assumptions` 小节，按文件和符号列明接缝风险与存疑的隐含前提，无则写 `None`（也识别「无」）。
   - `run` 的 `results[]`、`resume` 返回值及任务状态中的 `out_of_scope_risks` 取自最新回复，最多 4000 字符。缺少小节与明确无风险都会返回空字符串，主控须核对漏报。
   - `integrate` 按 `--branches` 汇总所选 Write Worker 的非空风险，在 `worker_risks` 中返回 `{ task_id, risks }` 列表，并在有风险时写入合流指令的 `## Worker-Reported Out-of-Scope Risks & Broken Assumptions` 小节，交 Integrator 逐项核验并报告结论。
6. 写入 `.codex-swarm/manifest.json`：

```json
{
  "base_branch": "main",
  "wave": 1,
  "model": "gpt-5.4",
  "network_access": false,
  "add_dirs": [],
  "tasks": [
    {
      "id": "auth-api",
      "mode": "write",
      "spec": ".codex-swarm/specs/auth-api.md",
      "effort": "medium",
      "allowed_paths": ["backend/internal/auth/", "backend/internal/service/openai_codex_*.go"],
      "forbidden_paths": ["backend/go.mod", "backend/**/config_*.ts", "backend/migrations/", "frontend/"],
      "test_cmds": ["go -C backend test ./internal/auth/... ./internal/service", "npm test -- auth.test.ts"]
    },
    {
      "id": "security-audit",
      "mode": "readonly",
      "model": "o3",
      "spec": ".codex-swarm/specs/security-audit.md",
      "effort": "high"
    }
  ]
}
```

### 字段说明
- `mode`: `"write"`（默认，独立 Git worktree 编码）或 `"readonly"`（只读审计/调研型子代理，跳过 `test_cmd` 与自动提交，结果写入 `.codex-swarm/reports/<id>.md`）。
- `model`（可选）按任务级、`--model`、清单顶层、Codex 默认模型的顺序取值。显式模型通过 `-m` 透传，`resume` 默认沿用上次显式选择，也可用 `--model` 覆盖。
- `test_cmds`：宿主按数组顺序补测，兼容单字符串 `"test_cmd": "npm test"`；只读任务跳过测试。
- `allowed_paths` / `forbidden_paths` 均支持目录前缀 `backend/internal/auth/`、精确单文件 `backend/go.mod`、文件通配 `backend/internal/service/openai_codex_*.go` 和 `backend/**/config_*.ts`。`*` 不跨目录，`?` 匹配单个非斜杠字符，`**/` 匹配零层或多层目录。`run` 启动 Worker 前预检规则，疑似漏写 `*` 时警告；越界标记 `SCOPE_VIOLATION` 并拒绝提交脏改动。
- `add_dirs` / `network_access`: 需要访问共享依赖缓存（如 `D:\GoWorkspace`、`D:\.pnpm-store`）或在线安装依赖时按需填写；每个任务还会自动获得私有可写 `.codex-swarm/tmp/<id>` 目录。
- `runtime`（可选，默认 `lean` 轻量模式）：默认显式禁用 `~/.codex/config.toml` 中配置的 MCP 服务（`-c mcp_servers.<name>.enabled=false`）、`notify`、`plugins`/`apps`/`memories`/`multi_agent`/`hooks` 及浏览器/桌面插件（保留 `code_mode_host` 与 `shell_snapshot` 确保 shell 正常），大幅降低单 Worker 内存；单任务或顶层可通过 `runtime: { "profile": "inherit" }` 或按需白名单 `{ "mcp": ["rea"], "plugins": true, "browser": true, "memories": true, "multi_agent": true, "hooks": "inherit", "notify": true }` 恢复，`resume` 自动沿用（环境变量覆盖：`SWARM_RUNTIME_PROFILE=inherit`、`SWARM_KEEP_HOOKS=1`）。
- `resources`（可选）：控制资源护栏——`memory_reserve_gb`（内存余量阈值，≥16 GiB 默认 `4`，`<16 GiB` 默认 `1.5`，`0` 关闭，环境变量 `SWARM_MEM_RESERVE_GB`）、`max_test_concurrency`（宿主补测独立并发池，默认 `2`，环境变量 `SWARM_MAX_TEST_CONCURRENCY`）、`cpu_budget`（为 Codex 与补测注入温和的 `GOMAXPROCS` / `CARGO_BUILD_JOBS` 等默认值，`0` 关闭，环境变量 `SWARM_CPU_BUDGET`）、`shared_go_cache`（默认 `true`，复用 `.codex-swarm/cache/go-build`；设 `OMB_SWARM_GOCACHE` 优先覆盖，`false` 退回每任务独立缓存；`GOTMPDIR`/`TMP`/`TEMP` 始终按任务隔离）。
- `env`（可选，顶层与任务级）：透传给 Codex 子进程与宿主补测的自定义环境变量（如 `{"CGO_ENABLED":"0"}`），任务级覆盖顶层，并持久化供 `resume` 沿用。
- `network_fail_sec`（可选，默认 `60`，`0` 关闭，环境变量 `SWARM_NETWORK_FAIL_SEC`）：连续 5 次以上网络重连错误且持续达到阈值时早停熔断（标为 `NETWORK_DISCONNECTED` 并附 `resume_hint`）。
- `verify_mode`: `"trace_or_fallback"`（默认，验 JSONL 痕迹，测试后再执行非只读命令或未测过才补跑）或 `"always_host"`（总是由宿主补跑全部校验命令）。
- **Windows 浏览器测试**：Codex 沙箱拒绝创建 Mojo 命名管道，启动 Chromium/Electron（包括通过 Playwright/Puppeteer 启动）可能触发 `0x80000003` 和阻塞弹窗。Swarm 自动提示子代理不要启动浏览器，仅在 Codex 子进程中覆盖下载和浏览器路径变量；`SWARM_ALLOW_SANDBOX_BROWSER=1` 只关闭环境变量保护。写任务使用 `"verify_mode": "always_host", "test_cmds": ["npx playwright test"]`，由宿主运行浏览器测试。
- `timeout_sec` 与 `strict_timeout`: 单任务超时熔断秒数（未显式设置时按推理档位缩放：`high`/`xhigh`/`ultra`/`max` 默认 `1800`，`low`/`medium` 默认 `1200`）；顶层 `timeout_sec` 默认作为下限保护，不会把 `high` 及以上任务压低于档位默认值，除非显式设 `strict_timeout: true` 或在单任务上显式指定 `timeout_sec`。只读任务内置软预算收尾提醒，超时时自动抢救最后输出至 `partial_summary`。超时或断网时若存在 `thread_id`，返回 `resumable: true` 与 `resume_hint`。
- `idle_timeout_sec`（可选，默认 `420`，`0` 关闭，环境变量 `SWARM_IDLE_TIMEOUT_SEC`）：无新 JSONL 事件且无活跃编译/测试命令持续达阈值时提前熔断，标为 `STALLED`（`resumable: false`），并提示改用新任务重跑而非继续 `resume` 假死线程。
- `timeout_grace_sec`（可选，默认 `180`，`0` 关闭，环境变量 `SWARM_TIMEOUT_GRACE_SEC`）：墙钟到期时若正在执行活跃编译/测试命令，自动给予宽限期；宽限到期若仍 `scope_ok === true` 且存在脏改动，自动移交宿主 `test_cmds` 补测，通过即提交快照（`timeout_handoff: true`）不丢改动。

---

# 第 2 步：先吐看板链接，再后台并发派发

1. 先秒启看板拿到固定链接：
   ```bash
   node "<SKILL_DIR>/scripts/swarm.mjs" ui
   ```
2. **立即**用一行播报本波次派发的 Codex 子代理数（含编码与只读审计）。每次向用户展示面板时，必须且只能使用 Markdown 链接 `[进程面板](<ui 返回的 dashboard_url>)`（例如 [进程面板](http://127.0.0.1:47921)，实际务必填入 `ui` 返回的带 `?root=...` 精确地址，防止多窗口串面板），让用户只看到可点击的「进程面板」四字；严禁展示裸 URL。
   `run` / `resume` / `integrate` 已内置防掉线托管与多项目切换：面板未启动时由当前进程兜底，外部面板中途断连时自动接管，多窗口并行时按 `?root=` 互不串台且可在顶部 Tab 自由切换。面板支持实时彩色统一 Diff 查看（`查看 Diff`）、运行中一键停止任务（`停止`）、自适应轮询与切后台暂停，以及零配置演示预览（`/?demo=1`）。
3. 启动并发调度（如是新一轮重跑可加 `--fresh` 自动清理同名旧分支/旧 worktree；Antigravity 下可后台运行等待完成通知，无需轮询）：
   ```bash
   node "<SKILL_DIR>/scripts/swarm.mjs" run --manifest .codex-swarm/manifest.json --fresh
   ```

---

# 第 3 步：轻量审查与精准返工

根据 `swarm.mjs` 返回的精简 JSON 摘要逐项审查：
1. 检查 `scope_ok === true`（无越界改动）与 `timed_out === false`。
2. 编码任务检查 `test_verification.status` 是否为 `TEST_VERIFIED` 或 `FALLBACK_PASS`；只读审计任务须确认 `REPORT_READY` 并阅读 `.codex-swarm/reports/<id>.md`。该状态仅表示本轮产出了非空报告，审查结论由主控判定。
3. 对关键文件与测试文件抽查 `git -C <worktree> diff <base_branch> -- <files>`，确认没有偷改断言或破坏契约。
4. 不通过时，把精确到文件与行号的修改意见写入 `.codex-swarm/specs/<task_id>-rework.md`，按原 `thread_id` 定向返工（`swarm.mjs` 会显式恢复 `workspace-write` 沙箱与 `writable_roots`，每个任务最多 2 轮）：
   ```bash
   node "<SKILL_DIR>/scripts/swarm.mjs" resume --task <task_id> --prompt-file .codex-swarm/specs/<task_id>-rework.md
   ```
5. **人工放行例外**：仅当 Worker 无越界、未超时，单测仅因离线缺包（`hint: "offline_dependency_missing"`）或轻微环境限制失败，且主控人工核验代码无误时，可将待补测命令写入合流 Spec，交由 Integrator 联网统验：
   ```bash
   node "<SKILL_DIR>/scripts/swarm.mjs" accept --task <task_id> --commit --reason "代码已人工核验，交由 Integrator 联网验通"
   ```
   宿主安全提交该 worktree 中尚未提交的改动，面板卡片标为「人工放行」（`accepted`）并显示原因；放行不代表测试已通过。
6. 每次 `run`、`resume` 或 `accept` 完成，汇报本次结果时须附下方「留存空间」统计，不等合流再报。

---

# 第 4 步：宿主预合并 + 单 Integrator 合流与终审

所有子任务审查通过后：
1. 写合流指令 `.codex-swarm/specs/integrate.md`（写明跨模块接线点、本地全量编译与测试命令、需要重点回归的场景）。
2. 启动 Integrator（`swarm.mjs` 会先在宿主机把已验收分支依次预合并到 `__integrator__` worktree；若遇冲突保留冲突标记交给 Integrator Codex 解决，随后跑全量测试并由宿主自动提交）：
   ```bash
   node "<SKILL_DIR>/scripts/swarm.mjs" integrate \
     --branches "swarm/task-a,swarm/task-b" \
     --spec .codex-swarm/specs/integrate.md \
     --base-branch main \
     --test-cmd "npm test" \
     --model gpt-5.4 \
     --effort high \
     --network-access \
     --add-dirs "/path/to/go-cache,/path/to/pnpm-store" \
     --timeout-sec 1800 \
     --fresh
   ```
   - `--branches` 按合并顺序列出已验收分支（逗号分隔），`--spec` 指定合流指令，`--base-branch` 指定合流基线；重跑时用 `--fresh` 重建合流分支与 worktree。
   - 单条补测用 `--test-cmd "npm test"`，多条可用 `--test-cmds '["go -C backend test ./...","npm test"]'` 或 `--test-cmds "go -C backend test ./...;;npm test"`。`--model` 指定模型，`--effort` 设推理档位。
   - 按需用 `--network-access` 开启联网、`--add-dirs` 追加可写目录（逗号分隔）、`--timeout-sec` 设超时秒数。
3. **对抗性只读审查门禁（Adversarial Readonly Gate）**：涉及外部协议对齐、长连接池、状态机、计费/缓存或安全边界的中高风险改动，合流后、终审合入及构建上线前，必须另派 1 个未参与实现或合流的独立 `readonly` Worker。
   - 审查 Spec 指明合流基线与合流提交，要求以「证伪/挑刺」为目标，逐项核查两者间的全量 diff、最终出站载荷、接缝假设与旧测试，给出反例或核验依据，严禁顺着实现方思路草草背书。
   - 用独立任务 ID 和 `mode: "readonly"` 通过 `run` 派发，保留合流任务记录（不要用 `--reset`）。未通过则阻断合并与发布，返工并重跑全量测试后重新审查。审查通过方可进入终审；是否部署由用户决定。
   - 协议断言、独立审查与部署授权由主控按上述流程把关；`cleanup --merge` 不会自动校验审查结论。
4. 主控对合流结果与跨模块接缝做终审；不通过则 `resume --task __integrator__` 并按上述门禁复审，通过后执行合并本地主分支与清场：
   ```bash
   node "<SKILL_DIR>/scripts/swarm.mjs" cleanup --merge
   ```
   `cleanup` 默认也会安全回收残留的孤儿 worktree 和 `swarm/*` 分支，可用 `cleanup --prune-orphans` 显式请求清扫。
5. `integrate`、合流返工 `resume` 和 `cleanup` 每次完成时分别汇报结果与留存空间；清场后使用清场后的统计。

多波次（Wave 1/2/3…）时，`run` 默认保留历史任务。各波次使用不同的任务 ID，重用 ID 会更新同一条记录。用 `--reset` 可清空历史任务。进程面板自动按波次分组，KPI 默认只统计当前活跃波次，可切换至历史波次或全部波次。

### 留存空间：每次完成必报
- 每次 `run`、`resume`、`integrate` 或 `cleanup` 完成，必须读取 `swarm.mjs` 返回 JSON 中的 `storage` 字段，或执行 `node "<SKILL_DIR>/scripts/swarm.mjs" storage` 查看当前明细；也可用 `storage --all [--roots "a,b"]` 汇总跨仓库留存空间。**只向用户汇报本 skill 自身产生的多余留存空间**（即 `summary_zh`：本仓库 `.codex-swarm/` 大小 + 已匹配的本 skill Codex 会话大小 + 两者合计 `combined_mb`），不要把用户平时正常使用 Codex 产生的无关会话算入。
- 默认不自动删除 Codex 会话，以保留 `resume` 返工能力。仅当用户要求释放空间时，可执行 `node "<SKILL_DIR>/scripts/swarm.mjs" cleanup --purge-sessions --purge-logs`（或按数量/天数裁剪旧日志：`cleanup --keep-logs 10 --prune-logs-days 7`）。
