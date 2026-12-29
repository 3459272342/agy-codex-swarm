import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

// A directory option consumes exactly one argument. Never skip arbitrary
// words looking for "test": e.g. npm install test is not a test run.
const optionValue = /(?:=|\s+)(?:"[^"]+"|'[^']+'|[^\s'"]+)/.source;
export const DEFAULT_TEST_RE = new RegExp('\\b(' + [
  /pytest|vitest|jest|mocha|ava|unittest|ctest/.source,
  'go(?:\\.exe)?(?:\\s+-C' + optionValue + ')?\\s+test',
  'cargo(?:\\.exe)?(?:\\s+(?:--manifest-path' + optionValue + '|--offline|--locked|--frozen))*\\s+test',
  '(?:p?npm|yarn)(?:\\.cmd)?(?:\\s+(?:(?:--prefix|--dir|-C|--cwd|--filter|--workspace)' + optionValue + '|--silent|--offline))*\\s+(?:run\\s+)?test',
  /(?:mvn|gradle|dotnet|bun)\s+test|gradlew(?:\.bat)?\b.*\btest|node(?:\.exe)?\s+--test/.source
].join('|') + ')\\b', 'i');

export function normRel(p) {
  return String(p ?? '').replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
}

function compileRule(rule) {
  const r = normRel(rule);
  if (!r) return () => false;
  if (!/[*?]/.test(r)) {
    const prefix = r.endsWith('/') ? r : r + '/';
    return file => file === r || file.startsWith(prefix);
  }
  // Treat **/ as a unit so its slash disappears for a zero-directory match.
  const source = r.split(/((?<![^/])\*\*\/|\*\*|\*|\?)/).map(part => {
    switch (part) {
      case '**/': return '(?:[^/]+/)*';
      case '**': return '.*';
      case '*': return '[^/]*';
      case '?': return '[^/]';
      default: return RegExp.escape(part);
    }
  }).join('');
  const re = new RegExp('^' + source + '$', 'su');
  return file => re.test(file);
}

export function matchesPathRule(filePath, rule) {
  return compileRule(rule)(normRel(filePath));
}

export const matchesPrefixRule = matchesPathRule;

export function checkScope(files, allowedPaths = [], forbiddenPaths = [], swarmDirName = '.codex-swarm') {
  const allow = (allowedPaths ?? []).filter(Boolean).map(compileRule);
  const forbid = (forbiddenPaths ?? []).filter(Boolean).map(compileRule);
  const violations = [];
  for (const file of files) {
    const f = normRel(file);
    if (f.startsWith(swarmDirName + '/')) continue;
    if (forbid.some(matches => matches(f))) {
      violations.push({ file, reason: 'forbidden_path' });
    } else if (allow.length && !allow.some(matches => matches(f))) {
      violations.push({ file, reason: 'outside_allowed_paths' });
    }
  }
  return { scope_ok: violations.length === 0, scope_violations: violations };
}

export function precheckManifestPathRules(root, tasks = []) {
  const warnings = [];
  for (const task of tasks) {
    if (task.mode === 'readonly') continue;
    for (const field of ['allowed_paths', 'forbidden_paths']) {
      for (const rule of task[field] ?? []) {
        const r = normRel(rule);
        if (!r || /[*?]|\/$/.test(r)) continue;
        const target = path.resolve(root, r);
        const rel = path.relative(root, target);
        let suggestion = null;
        if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
          try {
            const stat = fs.statSync(target, { throwIfNoEntry: false });
            if (stat?.isFile() || stat?.isDirectory()) continue;
            const prefix = path.basename(target);
            const entries = fs.readdirSync(path.dirname(target), { withFileTypes: true });
            if (entries.some(e => e.isFile() && e.name.startsWith(prefix))) suggestion = rule + '*';
          } catch {
            // A missing or inaccessible parent should not prevent manifest loading.
          }
        }
        const message = suggestion
          ? '疑似文件前缀漏写 *，建议改为 ' + suggestion
          : '路径当前不存在（若是新建单文件可忽略；若是目录请补 / 或通配 *）';
        warnings.push({ task_id: task.id, field, rule, suggestion, message });
      }
    }
  }
  return warnings;
}

export function extractCommandInfo(ev) {
  const item = ev.item;
  if (item?.type === 'command_execution') {
    return {
      isCommand: true,
      phase: ev.type === 'item.started' ? 'start' : ev.type === 'item.completed' ? 'end' : 'other',
      command: Array.isArray(item.command) ? item.command.join(' ') : String(item.command || ''),
      status: item.status,
      exitCode: item.exit_code
    };
  }
  if (ev.type === 'exec_command_begin' || ev.type === 'exec_command_end') {
    return {
      isCommand: true,
      phase: ev.type === 'exec_command_begin' ? 'start' : 'end',
      command: Array.isArray(ev.command) ? ev.command.join(' ') : String(ev.command || ''),
      status: ev.exit_code === 0 ? 'completed' : 'failed',
      exitCode: ev.exit_code
    };
  }
  return { isCommand: false };
}

export function extractUsage(ev) {
  const u = ev.usage || ev.token_usage || ev.turn?.usage;
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.input_tokens || 0);
  const cached = Number(u.cached_input_tokens || 0);
  const output = Number(u.output_tokens || 0);
  if (!input && !cached && !output) return null;
  return { input_tokens: input, cached_input_tokens: cached, output_tokens: output };
}

// Keep quoted arguments intact while scanning for operators. Decode one
// layer of shell quoting only when entering a wrapper's script.
function quoteEnd(line, start) {
  const quote = line[start];
  for (let i = start + 1; i < line.length; i++) {
    if (quote === '"' && line[i] === '\\' && line[i + 1] === '"') i++;
    else if (line[i] === quote) {
      if (line[i + 1] !== quote) return i;
      i++; // PowerShell doubled quotes
    }
  }
  return -1;
}

function unquote(arg) {
  const value = arg.slice(1, -1);
  return arg[0] === "'" ? value.replaceAll("''", "'") : value.replace(/\\"|""/g, '"');
}

function unwrapShell(part) {
  const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s+(.+)$/s.exec(part);
  if (!match) return null;
  const exe = path.win32.basename(match[1] || match[2] || match[3]).replace(/\.exe$/i, '').toLowerCase();
  let flags;
  if (exe === 'powershell' || exe === 'pwsh') {
    flags = /^(?:-(?:NoProfile|NonInteractive|NoLogo|ExecutionPolicy\s+Bypass)\s+)*-(?:Command|c)\s+/i;
  } else if (exe === 'cmd') {
    flags = /^(?:\/[ds]\s+)*\/c\s+/i;
  } else if (exe === 'bash' || exe === 'sh') {
    flags = /^-(?:lc|c)\s+/;
  } else return null;
  if (!flags.test(match[4])) return null;
  const body = match[4].replace(flags, '').trim();
  // cmd.exe treats neither single quotes nor semicolons as shell syntax.
  // Reject ambiguous scripts rather than inventing command boundaries.
  if (exe === 'cmd' && (body.includes(';') || (body.includes("'") && /[&|\n]/.test(body)))) return '';
  if (body.startsWith('"') || body.startsWith("'")) {
    if (quoteEnd(body, 0) === body.length - 1) {
      const payload = unquote(body);
      return body[0] === "'" && /^(?:powershell|pwsh)$/.test(exe)
        ? payload.replaceAll('\\"', '"') : payload;
    }
    // Some traces display the script with literal inner quotes (notably
    // cmd /s /c). Only accept complete quoted arguments, never join two
    // separate wrapper calls across an operator.
    if (!body.endsWith(body[0])) return null;
    const inner = body.slice(1, -1);
    const arg = body[0] === '"' ? /[\s=]"[^"\n;&]+"(?=\s|$|[;&|])/g : /[\s=]'[^'\n;&]+'(?=\s|$|[;&|])/g;
    return inner.replace(arg, '').includes(body[0]) ? null : inner;
  }
  return body;
}

function commandParts(command, depth = 0) {
  if (typeof command !== 'string' || depth > 8) return null;
  const line = command.trim().replace(/\r\n?/g, '\n').replace(/(?<!\d)2>&1(?=$|[\s;|&'"])/g, ' ');
  if (!line || /[\x00\x60<>]|\$\(|\$\{|@\(/.test(line)) return null;
  const payload = unwrapShell(line);
  if (payload !== null) return commandParts(payload, depth + 1);
  const parts = [];
  let start = 0;
  for (let i = 0; i <= line.length; i++) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      if (line[i - 1] === '\\') return null;
      i = quoteEnd(line, i);
      if (i < 0) return null;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return null;
    if (ch !== undefined && ch !== '\n' && ch !== ';' && ch !== '|' && ch !== '&') continue;
    if (/[\\^]/.test(line[i - 1])) return null;
    const part = line.slice(start, i).trim();
    if (!part && ch === '\n') continue;
    if (!part && ch === undefined && line.endsWith(';') && parts.length) break;
    if (!part || (ch === '&' && line[i + 1] !== '&')) return null;
    if (part !== line) {
      const nested = commandParts(part, depth + 1);
      if (!nested) return null;
      parts.push(...nested);
    } else {
      // Unresolved escapes or embedded newlines can hide an operator in
      // another shell dialect. Only wrappers may decode those constructs.
      if (/\\['"]|\n/.test(part)) return null;
      parts.push(part);
    }
    if (ch === '&') i++;
    start = i + 1;
  }
  return parts;
}

const READONLY_TOOL = /^(?:ls|dir|pwd|cat|head|tail|Get-Content|Select-String|Get-ChildItem|Get-Process|rg|grep|findstr|echo|Write-Host|wc|sha256sum|Get-FileHash|Test-Path|Get-Item|Measure-Object|Select-Object|Where-Object|Sort-Object|Format-Table|Format-List)(?:\s|$)/i;
const WRITE_TOOL = /(?:^|[\s'"\\/])(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item|tee|rm|mv|cp|touch|mkdir|sed\s+-\S*i|git\s+(?:add|commit|checkout|switch|reset|apply|clean|rm|mv|merge|rebase)|(?:p?npm|cargo)\s+(?:install|add)|python[\d.]*|node\s+(?:-e|--eval))(?:\s|['"=]|$)/i;

const SAFE_GIT_KEY = /^(?:core\.(?:safecrlf|autocrlf|quotepath|filemode)|diff\.(?:algorithm|renames)|(?:color|status|grep|i18n)(?:\.[a-z][a-z0-9-]*)+)$/i;

// Consume exactly one literal argument, keeping -C (directory) distinct from
// -c (Git config). Never search ahead for a familiar subcommand.
function skipLiteralOption(args) {
  const option = /^(-[Cc])\s+((?:[a-zA-Z0-9.-]+=)?(?:"[^'"]+"|'[^'"]+')|[^\s'"]+)\s+/.exec(args);
  if (!option) return '';
  const value = option[2].replace(/['"]/g, '');
  if (/[;&|$%^!*?\[\]]/.test(value) || value.endsWith('\\')) return '';
  if (option[1] === '-c') {
    const key = /^([^=]+)=/.exec(value)?.[1];
    if (!key || !SAFE_GIT_KEY.test(key) || /\.textconv$/i.test(key)) return '';
  }
  return args.slice(option[0].length);
}

function readonlyGit(args) {
  while (args.startsWith('-')) {
    const flag = /^--(?:no-optional-locks|no-pager|no-lazy-fetch)\s+/.exec(args);
    args = flag ? args.slice(flag[0].length) : skipLiteralOption(args);
  }
  // Git grep also accepts a pager command attached to short -O.
  if (/^grep(?:\s|$)/i.test(args)) return !/\s-[a-zA-Z]*O/.test(args.replace(/['"]/g, ''));
  return /^(?:status|diff|log|show|rev-parse|ls-files)(?:\s|$)/i.test(args);
}

function readonlyPart(part) {
  const unquoted = part.replace(/['"]/g, '');
  if (WRITE_TOOL.test(unquoted)) return false;
  // Only allow simple property comparisons in PowerShell filter blocks.
  const plain = part.replace(/^Where-Object\s+\{\s*\$_(?:\.\w+)*\s+-(?:gt|lt|ge|le|eq|ne)\s+(?:-?\d+|\$\w+|'[^']*'|"[^"]*")\s*\}$/i, 'Where-Object');
  if (/[{}()]|%[^%]+%|\s-(?:OutVariable|PipelineVariable|ErrorVariable|ov|pv|ev)\b/i.test(plain)) return false;
  if (/\s(?:--(?:output|ext-diff|textconv|pre|open-files-in-pager|generateTrace|generateCpuProfile|tsBuildInfoFile)|--?(?:vettool|toolexec|o))(?:[=\s]|$)/i.test(unquoted)) return false;
  if (READONLY_TOOL.test(part)) return true;
  if (/^git\s+branch(?:\s|$)/i.test(part)) {
    return /^git\s+branch(?:\s+(?:-[arv]+|--(?:list|all|remotes|show-current|verbose|no-color)))*$/i.test(part);
  }
  if (/^git\s/i.test(part)) return readonlyGit(part.replace(/^git\s+/i, ''));
  if (/^go(?:\.exe)?\s/i.test(part)) {
    const args = part.replace(/^go(?:\.exe)?\s+/i, '');
    return /^vet(?:\s|$)/i.test(args.startsWith('-C') ? skipLiteralOption(args) : args);
  }
  if (/^(?:cargo\s+check|pnpm(?:\.cmd)?\s+(?:run\s+)?typecheck|npm(?:\.cmd)?\s+run\s+typecheck)(?:\s|$)/i.test(part)) return true;
  if (/^tsc(?:\.cmd)?\s/i.test(part)) {
    return /\s--noEmit(?:\s|$)/i.test(part) && !/\s--noEmit\s+false\b/i.test(unquoted);
  }
  return /^node(?:\.exe)?\s+--check(?:\s|$)/i.test(part) && !/\s-(?:[epr]|-eval|-require|-import)/i.test(unquoted);
}

export function isReadonlyCommand(command) {
  return classifyCommand(command) === 'readonly';
}

function isTestPart(part, customTest) {
  if (READONLY_TOOL.test(part)) return false;
  if (customTest) return customTest.test(part);
  // Match an executable, never a test name in another command's arguments.
  const match = DEFAULT_TEST_RE.exec(part);
  if (!match) return false;
  const prefix = part.slice(0, match.index);
  return /^(?:\w+=\S+\s+)*(?:(?:npx|pnpm\s+exec|yarn|bunx|python[\d.]*\s+-m|uv\s+run)\s+)?(?:[^\s]*[\\/])?$/i.test(prefix);
}

// Live progress and final verification must interpret the same unmodified shell input.
export function classifyCommand(command, customTest) {
  const parts = commandParts(command);
  if (!parts) return 'other';
  // JSONL reports one exit code for the entire invocation. Only allow
  // known read-only inspections between the last test and that exit.
  const lastTest = parts.findLastIndex(part => isTestPart(part, customTest));
  if (lastTest >= 0) return parts.slice(lastTest + 1).every(readonlyPart) ? 'test' : 'other';
  return parts.every(readonlyPart) ? 'readonly' : 'other';
}

function* traceLines(file) {
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let partial = '';
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      const chunk = decoder.write(buffer.subarray(0, n));
      // Search only new text: a single event may span many chunks.
      let start = 0;
      for (let end; (end = chunk.indexOf('\n', start)) !== -1; start = end + 1) {
        const line = partial + chunk.slice(start, end);
        partial = '';
        yield line.endsWith('\r') ? line.slice(0, -1) : line;
      }
      partial += chunk.slice(start);
    }
    partial += decoder.end();
    if (partial) yield partial;
  } finally {
    fs.closeSync(fd);
  }
}

export function analyzeJsonlTrace(jsonlPath, testPatternStr) {
  const customTest = testPatternStr ? new RegExp(testPatternStr, 'i') : null;
  let threadId = null;
  let turnCompleted = false;
  let lastPass = -1;
  let lastPassCmd = null;
  let lastFileChange = -1;
  let lastMutation = -1;
  let lastFailure = -1;
  let failedTestCmd = null;
  let eventsParsed = 0;
  const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };

  for (const line of traceLines(jsonlPath)) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    eventsParsed++;
    threadId = ev.thread_id || ev.session_id || threadId;
    if (ev.type === 'turn.started') turnCompleted = false;
    if (ev.type === 'turn.completed') turnCompleted = true;
    const u = extractUsage(ev);
    if (u) {
      for (const key of Object.keys(usage)) usage[key] += u[key];
    }
    if (['file_change', 'patch_apply', 'apply_patch'].includes(ev.item?.type)) lastFileChange = eventsParsed;
    const ci = extractCommandInfo(ev);
    if (ci.phase !== 'end') continue;
    const kind = classifyCommand(ci.command, customTest);
    if (kind === 'test') {
      if (ci.status === 'completed' && ci.exitCode === 0) {
        lastPass = eventsParsed;
        lastPassCmd = ci.command;
      } else {
        lastFailure = eventsParsed;
        failedTestCmd = ci.command + ' (exit=' + ci.exitCode + ', status=' + ci.status + ')';
      }
    } else if (kind !== 'readonly') {
      lastMutation = eventsParsed;
    }
  }

  let reason = 'ok';
  if (!turnCompleted) reason = 'turn_incomplete';
  else if (lastFailure > lastPass) reason = 'test_failed: ' + failedTestCmd;
  else if (lastPass === -1) reason = 'no_test_command_found';
  else if (lastFileChange > lastPass) reason = 'files_modified_after_last_passing_test';
  else if (lastMutation > lastPass) reason = 'commands_run_after_last_passing_test';
  return { thread_id: threadId, verified: reason === 'ok', reason, last_pass_cmd: lastPassCmd, events_parsed: eventsParsed, usage };
}

const OFFLINE_RE = /failed to select a version|could not resolve host|ERR_PNPM_(?:META_)?FETCH|ERR_PNPM_NO_OFFLINE_(?:TARBALL|META)|proxy\.golang\.org|no matching package named|failed to download|\b(?:EAI_AGAIN|ENOTFOUND)\b|network access is disabled|no such host|dial tcp|module lookup disabled by GOPROXY=off/i;

export function detectOfflineDependencyHint(output) {
  return OFFLINE_RE.test(output) ? 'offline_dependency_missing' : null;
}

export function normalizeTestCommands(testCmd, testCmds) {
  const list = testCmds ?? testCmd;
  if (Array.isArray(list)) {
    const commands = list.filter(cmd => typeof cmd === 'string').map(cmd => cmd.trim()).filter(Boolean);
    if (commands.length) return commands;
  }
  return typeof testCmd === 'string' && testCmd.trim() ? [testCmd.trim()] : [];
}

function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: 5000
    });
    if (result.status !== 0) child.kill();
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

function startCommand(command, options) {
  if (process.platform !== 'win32') return spawn(command, { ...options, shell: true });

  // Parse manifest quotes before cmd.exe can interpret a regex as a pipe.
  // Direct argv also lets child.kill() stop a native test without taskkill.
  const argv = [];
  let word = null;
  let shell = false;
  let script = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '"' || ch === "'") {
      const end = quoteEnd(command, i);
      if (end < 0) throw new Error('Unterminated quote in test command');
      const value = unquote(command.slice(i, end + 1));
      word = (word ?? '') + value;
      // For batch files and chains, keep metacharacters inside double
      // quotes. A literal quote needs escaping for both cmd and native argv.
      script += '"' + value.replaceAll('"', '"\\^""') + '"';
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      if (word !== null) argv.push(word);
      word = null;
    } else word = (word ?? '') + ch;
    if (/[&|<>^();\r\n]/.test(ch)) shell = true;
    // cmd has no ';' separator. Fail fast so a later successful check
    // cannot hide a failing test's exit code.
    script += ch === ';' ? ' && ' : ch;
  }
  if (word !== null) argv.push(word);
  const [file, ...args] = argv;
  if (!shell && !/%[^%]+%/.test(command) && /^(?:node|go|cargo|dotnet|python[\d.]*|.*\.exe)$/i.test(file)) {
    return spawn(file, args, options);
  }
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + script + '"'], {
    ...options, windowsVerbatimArguments: true
  });
}

async function runOne(cwd, command, { timeoutSec = 300, env, killProcessTree = stopTree }) {
  const windows = process.platform === 'win32';
  let combined = '';
  let hint = null;
  const append = chunk => {
    combined += chunk;
    hint ??= detectOfflineDependencyHint(combined);
    combined = combined.slice(-16000);
  };
  let outputPath, fd, timer, killDeadline;
  let timedOut = false;
  let code;
  try {
    // Windows sandbox policies can deny anonymous pipes (spawn EPERM).
    if (windows) {
      outputPath = path.join(os.tmpdir(), 'swarm-test-' + randomUUID() + '.log');
      fd = fs.openSync(outputPath, 'wx+');
    }
    const child = startCommand(command, {
      cwd, env: { ...process.env, ...env }, detached: !windows, windowsHide: true,
      stdio: ['ignore', fd ?? 'pipe', fd ?? 'pipe']
    });
    child.stdout?.setEncoding('utf8').on('data', append);
    child.stderr?.setEncoding('utf8').on('data', append);
    code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
      if (!(timeoutSec > 0)) return;
      timer = setTimeout(() => {
        timedOut = true;
        // A descendant may keep inherited pipes open after the parent exits.
        killDeadline = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          resolve(null);
        }, 5000);
        try { killProcessTree(child); } catch { stopTree(child); }
        if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
      }, timeoutSec * 1000);
      timer.unref();
    });
    if (windows && (code !== 0 || timedOut)) {
      const decoder = new StringDecoder('utf8');
      const buf = Buffer.allocUnsafe(65536);
      // Never chase new output from a surviving descendant.
      const size = fs.fstatSync(fd).size;
      let offset = 0;
      while (offset < size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
        if (!n) break;
        append(decoder.write(buf.subarray(0, n)));
        offset += n;
      }
      append(decoder.end());
    }
  } catch (err) {
    append(err.message);
    code = 1;
  } finally {
    clearTimeout(timer);
    clearTimeout(killDeadline);
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.rmSync(outputPath, { force: true, maxRetries: 3 });
    }
  }
  if (!timedOut && code === 0) return { status: 'FALLBACK_PASS', exit_code: 0, tail: '' };
  const tail = combined.trim().split(/\r?\n/).slice(-35).join('\n').slice(-1800);
  return {
    status: timedOut ? 'FALLBACK_TIMEOUT' : 'FALLBACK_FAIL',
    exit_code: timedOut ? 124 : code ?? 1,
    tail: timedOut ? '[TIMEOUT ' + timeoutSec + 's]\n' + tail : tail,
    ...(hint && { hint })
  };
}

export async function runFallbackTests(cwd, testCmdOrCmds, opts = {}) {
  const commands = normalizeTestCommands(testCmdOrCmds);
  if (!commands.length) return { status: 'NO_TEST_CMD', exit_code: null, tail: '', duration_ms: 0 };
  const started = Date.now();
  const total = commands.length;
  for (const [index, command] of commands.entries()) {
    const result = await runOne(cwd, command, opts);
    if (result.status !== 'FALLBACK_PASS') {
      return {
        ...result, duration_ms: Date.now() - started, total_cmds: total,
        passed_cmds: index, failed_cmd: command, failed_index: index
      };
    }
  }
  return {
    status: 'FALLBACK_PASS', exit_code: 0, tail: '', duration_ms: Date.now() - started,
    total_cmds: total, passed_cmds: total
  };
}
