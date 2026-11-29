/**
 * dsh-run-deck — 第 4 步：外部按 id 调用。
 *
 * 需求原文："外部按 id 调用（slash command 或 tool）加快捷键"。
 * 两件都做，但它们调的是**同一个** manager 方法——不存在两套逻辑
 * （官方插件开发参考 user-actions.md 的要求）。
 *
 * ## 为什么 tool 是第 4 步的主体
 *
 * slash command 已经在第 2 步做掉了（`/run-deck run <id>`）。这一步补的是
 * **agent 侧**：让模型能按 id 把一个条目跑起来，以及**停下来**。
 *
 * 安全边界与 HTTP 路由完全一致：
 *   - 参数只有 `entry_id`（和可选的 `project_root` 命中的那一条），**不接受命令**
 *   - `stop` / `rerun` 用 `run_id`，那是 host 自己发的，不是外部输入
 *
 * `@deepseek-ai/dsh-tools` 是**动态 import**（可选依赖）：
 * 宿主没装它（或装的是没有 defineTool 的旧版）时，插件照常加载，
 * 只是少一个入口——与 commands / webServer 的处理方式一致。
 */
import { renderCommandLine } from './exec.js';
import { messageOf } from './sessions.js';
import type { RunDeckManager } from './manager.js';
import type { NewTaskInput } from './types.js';

/** `@deepseek-ai/dsh-tools` 导出的 defineTool（动态 import，缺失即降级）。 */
type DshDefineTool = (definition: DshToolDefinition) => unknown;

/** tool 名（模型看到的就是这个）。 */
export const TOOL_NAME = 'run-deck';

/**
 * 工具描述：说清"它只跑 run.json 里声明过的东西"、条目怎么来（可建可手改），
 * 以及几条**不看文档就一定会踩**的事实（每一条都来自实际误用）：
 *
 *   - entry id 属于某一个项目的清单，不是全局 id
 *   - 命令的 cwd 默认是项目根目录，`${workspaceFolder}` 也是项目根目录
 *   - create 只写清单、不启动；run 会返回 run_id，stop/rerun/logs 都要它
 *   - 输出不流式推给模型，要看最近几行必须显式调 logs（可带 wait_ms）
 *   - 清单是本机项目文件，可能被 .gitignore 忽略，写它不等于要提交
 */
const TOOL_DESCRIPTION = [
  'Run a configured entry from a project’s .dsh/run-deck/run.json (VS Code tasks.json vocabulary).',
  'The entry must already exist in that manifest: this tool never accepts a free-form command.',
  'Actions: run, stop, rerun, create, logs.',
  'Facts worth knowing before calling:',
  '(1) entry ids belong to one project’s manifest, not to the machine. run resolves entry_id against the projects the host currently knows',
  '(registered workspaces and session cwds). If the entry lives in another directory, pass project_root = that directory (the one containing .dsh/run-deck/run.json).',
  '(2) The command runs with cwd = the project root by default; ${workspaceFolder} in the manifest also expands to the project root.',
  '(3) create only writes the entry into the manifest — it does not start anything. Without project_root it writes into the calling session’s cwd.',
  'It returns entry_id; call action=run to start it. The button appears on the floating bar within ~3s, and editing the manifest by hand is equally valid.',
  '(4) run returns run_id, status, command_line and cwd. Keep run_id: stop, rerun and logs all take it.',
  '(5) Output is not streamed to you. action=logs returns the last N output lines of a run (or of an entry’s latest run);',
  'add wait_ms to first wait for the run to exit or become ready. Read that tail before guessing why a server did not start — it is the only evidence.',
  '(6) The manifest is a per-project file on this machine and may be git-ignored on purpose; writing it never requires committing it.',
  'Call /run-deck list first when you do not know the entry id.',
].join(' ');

/** 工具的参数 schema（JSON Schema 子集，与 dsh-tool-* 的写法一致）。导出给离线检查：smoke 用 dsh-tools 的 defineTool 原样编译它，schema 写错就当场炸。 */
export const PARAMETERS = {
  action: {
    type: 'string',
    required: true,
    enum: ['run', 'stop', 'rerun', 'create', 'logs'],
    description: 'Which action to take: run / stop / rerun / create / logs.',
  },
  entry_id: {
    type: 'string',
    description:
      'Entry id from a project manifest (e.g. "jin/web"). Required for action=run; optional for action=logs '
      + '(logs then shows that entry’s latest run).',
  },
  input_values: {
    type: 'object',
    /**
     * dsh-tools 的 schema 作者规则：object 的 additionalProperties 必须**显式**写
     * 布尔值（缺了就是 fatal load failure，整个插件加载崩溃）。true = 键不限；
     * 值的类型约束不归 schema 管——`asInputValues` 在分发时只收非空字符串。
     */
    additionalProperties: true,
    description:
      'Values for ${input:id} variables the entry references (action=run). Keys are input ids, e.g. {"mode":"web"}. '
      + 'Omit to use manifest defaults; an entry referencing an input without a default fails without these values.',
  },
  run_id: {
    type: 'string',
    description:
      'Run id returned by action=run/rerun (format "run-…"). Required for action=stop and action=rerun; '
      + 'for action=logs it selects that run directly.',
  },
  project_root: {
    type: 'string',
    description:
      'Absolute project root (the directory containing .dsh/run-deck/run.json). '
      + 'For action=create: where to write the entry — defaults to the calling session’s cwd. '
      + 'For action=run: which project’s manifest entry_id is resolved in — set it when the entry belongs to a project other than the session’s own.',
  },
  wait_ms: {
    type: 'number',
    description:
      'Optional for action=run and action=logs: wait up to this many milliseconds (0–30000, default 0) for the run to exit or become ready, '
      + 'then return the final status and recent output. Use it right after a run that may fail in seconds.',
  },
  lines: {
    type: 'number',
    description:
      'How many trailing output lines to return (action=logs and waited runs). Default 60, capped at 400.',
  },
  label: {
    type: 'string',
    description: 'Human-readable name for the new entry. Required for action=create.',
  },
  command: {
    type: 'string',
    description:
      'One command line for the new entry, e.g. "npm run dev". Required for action=create.',
  },
  is_background: {
    type: 'boolean',
    description:
      'Mark the new entry long-running (server that stays up). Only for action=create.',
  },
  ready_pattern: {
    type: 'string',
    description:
      'Regex source (no surrounding slashes); a match marks the run ready, e.g. "(https?://\\S+)". Optional.',
  },
} as const;

/** 工具返回体的 schema。导出给离线检查（同上）。 */
export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string' },
    entry_id: { type: 'string' },
    project_root: { type: 'string' },
    label: { type: 'string' },
    run_id: { type: 'string' },
    status: { type: 'string' },
    exit_code: { type: 'number' },
    signal: { type: 'string' },
    ready_url: { type: 'string' },
    command_line: { type: 'string' },
    cwd: { type: 'string' },
    output: { type: 'string' },
    message: { type: 'string' },
  },
} as const;

export interface ToolRegistration {
  /** 注册成功返回 true；宿主没有 dsh-tools 时为 false（插件照常加载）。 */
  mounted: boolean;
  reason?: string;
}

/** 一条 run 的快照（manager 的 RunRecord 的子集；测试替身也按这个形状给）。 */
export interface ToolRunSnapshot {
  runId?: string;
  projectRoot?: string;
  entryId?: string;
  label?: string;
  status?: string;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  tail?: string[];
  ready?: { url?: string };
}

/** 把一个可能失败的调用结果摊平成工具返回体。 */
function flatten(input: {
  ok: boolean;
  action?: string;
  entry_id?: string;
  project_root?: string;
  label?: string;
  run_id?: string;
  status?: string;
  message?: string;
}): Record<string, unknown> {
  const out: Record<string, unknown> = { ok: input.ok };
  if (input.action !== undefined) out.action = input.action;
  if (input.entry_id !== undefined) out.entry_id = input.entry_id;
  if (input.project_root !== undefined) out.project_root = input.project_root;
  if (input.label !== undefined) out.label = input.label;
  if (input.run_id !== undefined) out.run_id = input.run_id;
  if (input.status !== undefined) out.status = input.status;
  if (input.message !== undefined) out.message = input.message;
  return out;
}

/** 输出行数：默认 60，最多 400（面板自己保留 400 行）。 */
function clampLines(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return 60;
  return Math.min(400, Math.round(number));
}

/** 等待时长：默认 0（立即返回），最多 30 秒。 */
function clampWaitMs(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(30_000, Math.round(number));
}

/** 项目根目录比较：大小写不敏感、`\` 与 `/` 等价（Windows 上 `D:\x` 与 `D:/x` 是同一个目录）。 */
function sameRoot(left: string, right: string): boolean {
  const norm = (value: string): string => value.trim().replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
  return norm(left) === norm(right);
}

function delay(ms: number): Promise<void> {
  // **不能 unref**：这个定时器是等待逻辑本身的唯一把手，unref 掉之后
  // 事件循环可能直接退出，await 永远不落地（离线 smoke 里表现为
  // "unsettled top-level await"）。
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 把 run 快照里模型真正需要的字段挂到返回体上。
 *
 * 只挂"有"的字段：`exit_code` 为 null 时仍然要给出（`0` 与"还没退出"必须能分开），
 * 所以这里用 `!== undefined` 而不是真值判断。
 */
function attachSnapshot(
  out: Record<string, unknown>,
  snapshot: ToolRunSnapshot | undefined,
  lines: number,
): Record<string, unknown> {
  if (snapshot === undefined) return out;
  if (snapshot.runId !== undefined) out['run_id'] = snapshot.runId;
  if (snapshot.projectRoot !== undefined) out['project_root'] = snapshot.projectRoot;
  if (snapshot.entryId !== undefined) out['entry_id'] = snapshot.entryId;
  if (snapshot.label !== undefined) out['label'] = snapshot.label;
  if (snapshot.status !== undefined) out['status'] = snapshot.status;
  // 只放数字：`exitCode` 可以是 null（被信号杀掉 / 拿不到退出码），而 schema 里
  // `exit_code` 是 number——把 null 塞进去会让整个返回体校验失败。null 的情况由
  // `message` 里那句"exit=null"表达。
  if (typeof snapshot.exitCode === 'number') out['exit_code'] = snapshot.exitCode;
  if (snapshot.signal !== undefined && snapshot.signal !== null) out['signal'] = snapshot.signal;
  if (snapshot.ready?.url !== undefined) out['ready_url'] = snapshot.ready.url;
  const tail = (snapshot.tail ?? []).slice(-lines);
  if (tail.length > 0) out['output'] = tail.join('\n');
  return out;
}

/** 状态的一句人话（模型据此决定下一步：等、读输出、还是停）。 */
function describeStatus(snapshot: ToolRunSnapshot | undefined, waitedMs: number): string {
  if (snapshot === undefined) return '没有拿到运行状态';
  if (snapshot.status === 'ready') return `已就绪${snapshot.ready?.url !== undefined ? `：${snapshot.ready.url}` : ''}`;
  if (snapshot.status === 'exited') {
    const exit = snapshot.exitCode === undefined ? '' : `，exit=${snapshot.exitCode === null ? 'null' : snapshot.exitCode}`;
    const signal = snapshot.signal !== undefined && snapshot.signal !== null ? `，signal=${snapshot.signal}` : '';
    return `进程已退出${exit}${signal}`;
  }
  if (waitedMs > 0) return `等了 ${waitedMs} ms，仍在运行且没有就绪信号（脚本可能不打印就绪行）`;
  return '运行中；用 action=logs + run_id 读最近几行输出';
}

/**
 * 等一条 run 落地：退出或就绪就算"有结论"，超时就返回当前快照。
 *
 * 轮询间隔 250ms：比 manager 自己的 800ms 输出轮询快，所以等待结束时
 * `tail` 通常已经刷新过至少一轮——这正是"脚本为什么没起来"要看的那几行。
 */
async function waitForRun(
  host: Pick<RunDeckToolHost, 'getRun'>,
  runId: string,
  waitMs: number,
): Promise<ToolRunSnapshot | undefined> {
  if (waitMs <= 0 || host.getRun === undefined) return host.getRun?.(runId);
  const deadline = Date.now() + waitMs;
  let latest = host.getRun(runId);
  while (Date.now() < deadline) {
    if (latest !== undefined && (latest.status === 'exited' || latest.status === 'ready')) return latest;
    await delay(Math.min(250, Math.max(0, deadline - Date.now())));
    const next = host.getRun(runId);
    if (next !== undefined) latest = next;
  }
  return latest;
}


/**
 * `action=create` 的宿主面实现：manager.createTask → 钉到按钮条。
 *
 * 单独导出是为了可测：注册过程要 `ctx.tools` + 动态 import，离线跑不了；
 * 而"返回体字段名、钉条失败怎么报"正是容易悄悄写错的地方（实测写错过一次：
 * manager 返回的是 `entry`，不是 `entryId`，类型上可选所以编译不报）。
 */
export async function createToolEntry(
  manager: Pick<RunDeckManager, 'createTask' | 'setButtonOverride'>,
  projectRoot: string,
  input: NewTaskInput,
): Promise<{ ok: boolean; message?: string; entryId?: string }> {
  const created = await manager.createTask(projectRoot, input);
  if (!created.ok) return created;
  const entryId = created.entry;
  if (typeof entryId !== 'string' || entryId.length === 0) {
    return { ok: false, message: '条目已写入清单，但没拿到它的 id（请用 /run-deck list 确认）' };
  }
  // 与「+」面板一致：建完顺手钉到按钮条（写本机 layout.json）。
  // 钉条失败不推翻"条目已建成"——条目是 run.json 里的真东西，外观才是本机的。
  // **带上 projectRoot**：钉住状态按项目存，不带会写成"所有项目"那一桶，
  // 于是这个项目自己的分组里没有它，`/state` 合并后看着像没钉上。
  const pinned = await manager.setButtonOverride(entryId, { pinned: true }, projectRoot);
  return {
    ok: true,
    entryId,
    ...(pinned.ok ? {} : { message: `条目已建成，但钉到按钮条失败：${pinned.message}` }),
  };
}

/** 工具参数里 input_values 的收敛：只留字符串值（空串不算"给了"）。 */
function asInputValues(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string' && item.length > 0) out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 工具参数 → manager 调用。
 *
 * 抽成独立函数是为了可测：注册过程要 `ctx.tools` + 动态 import，离线跑不了；
 * 而"给了什么参数、映射到哪个调用、拒绝什么"正是安全边界所在，必须自己可验证
 * （沙箱里管道 stdio 会失败，起不了宿主）。
 *
 * 约束与 HTTP 路由一致：**run/stop/rerun/logs 只接受 id，不接受命令**。
 * `create` 是另一个动作：它写一条**新**条目进清单（与「+」面板同一条链路，
 * 校验、落盘、写的是哪个文件全在 manager 里），不是"按名字执行自由命令"的口子——
 * 所以它的 host 面是可选的：宿主面没提供 create（老版本测试替身）时明确报错，
 * 绝不悄悄降级成别的动作。
 *
 * 返回体的字段选择有明确的用途：模型看不到进程的 stdout，也看不到 GUI 面板，
 * 所以 `run_id`、`command_line`、`cwd`、`status`、`output` 必须从**返回值**里给全，
 * 否则"它到底跑起来没有、为什么退出"只能靠猜（这是实测到的最大时间黑洞）。
 */
export async function dispatchToolArgs(
  args: Record<string, unknown>,
  host: RunDeckToolHost,
): Promise<Record<string, unknown>> {
  const action = typeof args['action'] === 'string' ? args['action'].trim() : '';
  const lines = clampLines(args['lines']);
  const waitMs = clampWaitMs(args['wait_ms']);

  if (action === 'create') {
    if (host.create === undefined) {
      return flatten({ ok: false, action, message: '这个入口不支持 create' });
    }
    const label = typeof args['label'] === 'string' ? args['label'].trim() : '';
    const command = typeof args['command'] === 'string' ? args['command'].trim() : '';
    const missing: string[] = [];
    if (label.length === 0) missing.push('label');
    if (command.length === 0) missing.push('command');
    if (missing.length > 0) {
      return flatten({ ok: false, action, message: `action=create 需要 ${missing.join(' 和 ')}` });
    }
    let projectRoot =
      typeof args['project_root'] === 'string' ? args['project_root'].trim() : '';
    if (projectRoot.length === 0) projectRoot = host.sessionCwd?.() ?? '';
    if (projectRoot.length === 0) {
      return flatten({
        ok: false,
        action,
        message: 'action=create 需要 project_root（或一个能解析出 cwd 的调用会话）',
      });
    }
    const input: NewTaskInput = {
      label,
      command,
      ...(args['is_background'] === true ? { isBackground: true } : {}),
      ...(typeof args['ready_pattern'] === 'string' && args['ready_pattern'].trim().length > 0
        ? { readyPattern: args['ready_pattern'].trim() }
        : {}),
    };
    const result = await host.create(projectRoot, input);
    if (!result.ok) {
      return flatten({
        ok: false,
        action,
        message: result.hint !== undefined ? `${result.message}（${result.hint}）` : result.message,
      });
    }
    return flatten({
      ok: true,
      action,
      entry_id: result.entryId,
      project_root: projectRoot,
      label,
      // 宿主面可能在"条目已建成但钉条失败"时带回自己的说明，优先用它。
      message:
        result.message ??
        `已写进 ${projectRoot} 的 .dsh/run-deck/run.json，按钮条最多 3 秒内出现。`
        + '只写了清单，没有启动；要跑起来请用 action=run。'
        + '这份清单是本机项目文件，可能被项目的 .gitignore 忽略——是否提交由你决定，不影响使用。',
    });
  }

  if (action === 'run') {
    const entryId = typeof args['entry_id'] === 'string' ? args['entry_id'].trim() : '';
    if (entryId.length === 0) {
      return flatten({ ok: false, action, message: 'action=run 需要 entry_id（用 /run-deck list 看有哪些 id）' });
    }
    const requestedRoot = typeof args['project_root'] === 'string' ? args['project_root'].trim() : '';
    // 按 id 精确定位：不按 label 找（label 可重名，不能当接口）。
    const resolved = await resolveEntryForRun(host, requestedRoot, entryId);
    if ('error' in resolved) return flatten({ ok: false, action, entry_id: entryId, message: resolved.error });
    const found = resolved.found;
    const result = await host.run(found.projectRoot, found.entryId, asInputValues(args['input_values']));
    if (!result.ok) {
      return flatten({
        ok: false,
        action,
        entry_id: entryId,
        message: result.hint !== undefined ? `${result.message}（${result.hint}）` : result.message,
      });
    }
    const snapshot = await waitForRun(host, result.runId ?? '', waitMs);
    const out = flatten({
      ok: true,
      action,
      entry_id: found.entryId,
      project_root: found.projectRoot,
      ...(result.label !== undefined ? { label: result.label } : {}),
      ...(result.runId !== undefined ? { run_id: result.runId } : {}),
      status: result.status ?? 'running',
    });
    attachSnapshot(out, snapshot ?? result, lines);
    out['message'] = describeStatus(snapshot ?? result, waitMs);
    return out;
  }

  if (action === 'stop' || action === 'rerun') {
    const runId = typeof args['run_id'] === 'string' ? args['run_id'].trim() : '';
    if (runId.length === 0) {
      return flatten({
        ok: false,
        action,
        message: `action=${action} 需要 run_id（上一次 run 的返回值里有）`,
      });
    }
    const result = action === 'stop' ? await host.stop(runId) : await host.rerun(runId);
    if (!result.ok) return flatten({ ok: false, action, run_id: runId, message: result.message });
    const out = flatten({ ok: true, action, run_id: result.runId ?? runId });
    attachSnapshot(out, result, lines);
    return out;
  }

  if (action === 'logs') {
    const runId = typeof args['run_id'] === 'string' ? args['run_id'].trim() : '';
    const entryId = typeof args['entry_id'] === 'string' ? args['entry_id'].trim() : '';
    const requestedRoot = typeof args['project_root'] === 'string' ? args['project_root'].trim() : '';
    if (runId.length === 0 && entryId.length === 0) {
      return flatten({
        ok: false,
        action,
        message: 'action=logs 需要 run_id（某一次运行）或 entry_id（该条目最近一次运行）',
      });
    }
    if (host.getRun === undefined && host.listRuns === undefined) {
      return flatten({ ok: false, action, message: '这个入口不支持读输出' });
    }
    let snapshot: ToolRunSnapshot | undefined;
    if (runId.length > 0) {
      snapshot = host.getRun?.(runId);
      if (snapshot === undefined) {
        return flatten({ ok: false, action, run_id: runId, message: `找不到 id 为 ${runId} 的运行` });
      }
    } else {
      const runs = (host.listRuns?.() ?? []).filter(
        (run) =>
          run.entryId === entryId &&
          (requestedRoot.length === 0 || sameRoot(run.projectRoot ?? '', requestedRoot)),
      );
      snapshot = runs.sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))[0];
      if (snapshot === undefined) {
        return flatten({
          ok: false,
          action,
          entry_id: entryId,
          message: `「${entryId}」还没有运行记录（先 action=run；或改用 run_id 指定某一次运行）`,
        });
      }
    }
    const waited = await waitForRun(host, snapshot.runId ?? '', waitMs);
    const finalSnapshot = waited ?? snapshot;
    const out = flatten({ ok: true, action });
    attachSnapshot(out, finalSnapshot, lines);
    out['message'] = describeStatus(finalSnapshot, waitMs);
    return out;
  }

  if (action.length === 0) {
    return flatten({ ok: false, message: '缺少 action（可用 run / stop / rerun / create / logs）' });
  }
  return flatten({ ok: false, message: `未知 action：${action}（可用 run / stop / rerun / create / logs）` });
}

/**
 * run 的条目解析：给了 `project_root` 就**只**在那个项目的清单里找，没给才跨项目找。
 *
 * 为什么需要这条：entry id 属于某一个项目的清单，不是全局 id。早先只能跨已加载的
 * 项目找，于是"在别的目录建一条对照条目再跑"会直接回"找不到 id"——那个目录不在
 * 会话 cwd / 已注册工作区里，清单再新也扫不到。
 */
async function resolveEntryForRun(
  host: RunDeckToolHost,
  requestedRoot: string,
  entryId: string,
): Promise<{ found: { projectRoot: string; entryId: string } } | { error: string }> {
  if (requestedRoot.length > 0) {
    let found: { projectRoot: string; entryId: string } | undefined;
    if (host.findEntry !== undefined) {
      found = await host.findEntry(requestedRoot, entryId);
    } else {
      found = host.listEntries().find(
        (candidate) => sameRoot(candidate.projectRoot, requestedRoot) && candidate.entryId === entryId,
      );
    }
    if (found !== undefined) return { found };
    const siblings = host
      .listEntries()
      .filter((candidate) => sameRoot(candidate.projectRoot, requestedRoot))
      .map((candidate) => candidate.entryId);
    return {
      error:
        `项目 ${requestedRoot} 的清单里没有 id 为 ${entryId} 的条目`
        + (siblings.length > 0
          ? `（这个项目有：${siblings.slice(0, 12).join(', ')}）`
          : '（这个目录下没有 .dsh/run-deck/run.json，或清单里没有条目）'),
    };
  }
  const found = host.listEntries().find((candidate) => candidate.entryId === entryId);
  if (found !== undefined) return { found };
  const ids = host.listEntries().map((candidate) => candidate.entryId);
  return {
    error:
      `找不到 id 为 ${entryId} 的条目`
      + (ids.length > 0 ? `（当前已加载的项目里只有：${ids.slice(0, 12).join(', ')}）` : '（当前没有加载到任何条目）')
      + '。entry id 只属于某一个项目的清单：如果这条在别的目录，用 project_root 指向那个目录再试。',
  };
}

/** 供 `dispatchToolArgs` 用的最小 manager 面（也便于测试替身）。 */
export interface RunDeckToolHost {
  listEntries(): Array<{ projectRoot: string; entryId: string }>;
  run(
    projectRoot: string,
    entryId: string,
    inputValues?: Record<string, string>,
  ): Promise<{ ok: boolean; message?: string; hint?: string } & ToolRunSnapshot>;
  stop(runId: string): Promise<{ ok: boolean; message?: string; hint?: string; entryId?: string } & ToolRunSnapshot>;
  rerun(runId: string): Promise<{ ok: boolean; message?: string; hint?: string; entryId?: string } & ToolRunSnapshot>;
  /** 「+」面板同款新建（可选：不提供就拒绝 action=create）。 */
  create?(projectRoot: string, input: NewTaskInput): Promise<{ ok: boolean; message?: string; hint?: string; entryId?: string }>;
  /** 当前调用会话的 cwd（action=create 缺 project_root 时的落点；可选）。 */
  sessionCwd?(): string | undefined;
  /** 按 projectRoot 精确定位条目（可选：没有时退回按 listEntries 过滤）。 */
  findEntry?(projectRoot: string, entryId: string): Promise<{ projectRoot: string; entryId: string } | undefined>;
  /** 读一次 run 的状态与最近输出（action=logs 与 wait_ms 用；可选）。 */
  getRun?(runId: string): ToolRunSnapshot | undefined;
  /** 全部 run 记录（action=logs 按 entry_id 找最近一次；可选）。 */
  listRuns?(): ToolRunSnapshot[];
}

/**
 * 注册 `run-deck` 工具。
 *
 * @param ctx host Cordis 上下文
 * @param manager 业务核心（与 HTTP 路由、slash command 共用同一个）
 * @param ready 插件启动完成后才处理调用
 */
export async function registerRunDeckTool(
  ctx: DshContext,
  manager: RunDeckManager,
  ready: Promise<void>,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<ToolRegistration> {
  const tools = ctx.get<DshToolsService>('tools');
  if (tools === undefined || typeof tools.register !== 'function') {
    return { mounted: false, reason: '宿主没有提供 tools 服务' };
  }

  // defineTool 是可选的：动态 import，失败就少一个入口。
  let defineTool: DshDefineTool | undefined;
  try {
    const module = (await import('@deepseek-ai/dsh-tools')) as { defineTool?: DshDefineTool };
    defineTool = module.defineTool;
  } catch (error) {
    return { mounted: false, reason: `拿不到 @deepseek-ai/dsh-tools：${messageOf(error)}` };
  }
  if (defineTool === undefined) {
    return { mounted: false, reason: '@deepseek-ai/dsh-tools 没有导出 defineTool' };
  }

  /** manager → 工具参数分发的最小面。 */
  const host: RunDeckToolHost = {
    listEntries: () =>
      manager.listProjects().flatMap((project) =>
        project.entries.map((entry) => ({ projectRoot: project.root, entryId: entry.id })),
      ),
    run: (projectRoot, entryId, inputValues) =>
      manager.startRun({
        projectRoot,
        entryId,
        ...(inputValues !== undefined ? { inputValues } : {}),
      }),
    stop: (runId) => manager.stopRun(runId),
    rerun: (runId) => manager.rerun(runId),
    create: (projectRoot, input) => createToolEntry(manager, projectRoot, input),
  };

  /** 工具描述里要带的条目清单（模型先看这里就知道有哪些 id）。 */
  const entryList = (): string => {
    const lines: string[] = [];
    for (const project of manager.listProjects()) {
      if (project.entries.length === 0) continue;
      lines.push(`${project.name} (${project.root}):`);
      for (const entry of project.entries) lines.push(`  - ${entry.id}: ${entry.label}`);
    }
    return lines.length > 0 ? `\n\nDeclared entries:\n${lines.join('\n')}` : '';
  };

  const tool = defineTool({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION + entryList(),
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    output: {
      schema: OUTPUT_SCHEMA as unknown as Record<string, unknown>,
      render: (_args, value) => [{ type: 'text', text: renderToolResult(value) }],
    },
    async execute(args: Record<string, unknown>, exec?: DshToolExecContext) {
      await ready;
      // 每次调用都重读磁盘：另一个 profile / 用户刚编辑了 run.json 也要看得见。
      await manager.refresh();
      // owner = **调用这个工具的 Agent**：终端归发起它的会话（见 exec.ts 的 owner 说明）。
      const ownerSessionId = exec?.agent?.id;
      const callHost: RunDeckToolHost = {
        listEntries: host.listEntries,
        run: (projectRoot, entryId, inputValues) =>
          manager.startRun({
            projectRoot,
            entryId,
            ...(inputValues !== undefined ? { inputValues } : {}),
            ...(ownerSessionId !== undefined ? { sessionId: ownerSessionId } : {}),
          }),
        stop: (runId) => manager.stopRun(runId),
        rerun: (runId) => manager.rerun(runId),
        create: host.create,
        // action=create 缺 project_root 时，用**本次调用会话**的 cwd 当落点。
        sessionCwd: () => exec?.agent?.session?.header?.cwd,
        // 按 project_root 精确定位：目录可能不在已扫描的项目里（刚在别的目录 create 的对照条目），
        // ensureProject 现读磁盘并登记，之后再按 id 找。
        findEntry: async (projectRoot, entryId) => {
          if (!(await manager.ensureProject(projectRoot))) return undefined;
          const project = manager
            .listProjects()
            .find((candidate) => sameRoot(candidate.root, projectRoot));
          const entry = project?.entries.find((candidate) => candidate.id === entryId);
          return entry === undefined ? undefined : { projectRoot: project!.root, entryId: entry.id };
        },
        getRun: (runId) => manager.getRun(runId),
        listRuns: () => manager.listRuns(),
      };
      const result = await dispatchToolArgs(args, callHost);
      // 成功时补上命令行和 cwd——让模型（和人）一眼看出"这一条到底跑什么"。
      const entryId = typeof result['entry_id'] === 'string' ? result['entry_id'] : '';
      if (result['ok'] === true && entryId.length > 0) {
        const root = typeof result['project_root'] === 'string' ? result['project_root'] : '';
        const entry = manager
          .listProjects()
          .flatMap((project) =>
            root.length === 0 || sameRoot(project.root, root)
              ? project.entries.map((candidate) => ({ project, candidate }))
              : [],
          )
          .find((item) => item.candidate.id === entryId);
        if (entry !== undefined) {
          result['command_line'] = renderCommandLine(entry.candidate);
          result['cwd'] = entry.candidate.cwd;
          // 仍在跑且这条没配就绪正则：说清楚"状态不会自己变成 ready"，
          // 免得模型把"一直 running"当成插件坏了（实测被误判过）。
          if (
            result['status'] === 'running' &&
            entry.candidate.problemMatcher?.background?.endsPattern === undefined &&
            (result['action'] === 'run' || result['action'] === 'logs')
          ) {
            const base = typeof result['message'] === 'string' ? `${result['message']}；` : '';
            result['message'] = `${base}这条条目没有 ready_pattern，状态不会自动变成 ready`;
          }
        }
      }
      return result;
    },
    presentCall: (args: Record<string, unknown>) => ({
      card: 'generic',
      title: `Run configuration · ${String(args['action'] ?? '?')}`,
      kind: args['action'] === 'stop' ? 'other' : 'read',
      rawInput: args['entry_id'] ?? args['run_id'] ?? undefined,
    }),
  });

  const dispose = tools.register(tool);
  ctx.effect(() => dispose, 'dsh-run-deck: run-deck tool');
  log('info', `已注册 ${TOOL_NAME} 工具`);
  return { mounted: true };
}

/**
 * 工具结果 → 模型看到的那段文字。
 *
 * 为什么单独抽出来：模型侧能看到的就是这段文本（结构化字段只给渲染器用），
 * 早先这里只拼了 `label [status]`，于是 create 显示成"正在跑"、run 不返回
 * `run_id`、退出码和输出一个字都没有——使用者实测被这个卡了很久。
 * 所以规则是：**状态、run_id、命令行、cwd、退出码、最近输出，成功时全部写出来**。
 */
export function renderToolResult(value: Record<string, unknown>): string {
  if (value['ok'] !== true) return `❌ ${String(value['message'] ?? '失败')}`;
  const text = (key: string): string | undefined =>
    value[key] === undefined || value[key] === null ? undefined : String(value[key]);
  const action = text('action') ?? '';
  const label = text('label');
  const entryId = text('entry_id');
  const runId = text('run_id');
  const status = text('status');
  const exitCode = text('exit_code');
  const signal = text('signal');
  const lines: string[] = [];

  const name = label ?? entryId ?? 'run';
  if (action === 'create') {
    lines.push(`✅ 已创建「${name}」${entryId !== undefined ? `（id: ${entryId}）` : ''} — 只写清单，未启动`);
  } else if (action === 'logs') {
    const head = entryId ?? runId ?? name;
    const detail = [status !== undefined ? `[${status}]` : '', exitCode !== undefined ? `exit=${exitCode}` : '', signal !== undefined ? `signal=${signal}` : '']
      .filter((part) => part.length > 0)
      .join(' ');
    lines.push(`📄 ${head} 的输出${detail.length > 0 ? ` ${detail}` : ''}`);
  } else if (action === 'stop') {
    lines.push(`⏹ 已停止「${name}」${status !== undefined ? ` [${status}]` : ''}`);
  } else if (action === 'rerun') {
    lines.push(`🔁 已重跑「${name}」${status !== undefined ? ` [${status}]` : ''}`);
  } else {
    lines.push(`▶ 已启动「${name}」${status !== undefined ? ` [${status}]` : ''}`);
  }

  if (runId !== undefined) lines.push(`run_id: ${runId}`);
  const root = text('project_root');
  if (root !== undefined) lines.push(`project: ${root}`);
  const cwd = text('cwd');
  if (cwd !== undefined) lines.push(`cwd: ${cwd}`);
  const commandLine = text('command_line');
  if (commandLine !== undefined) lines.push(`$ ${commandLine}`);
  const readyUrl = text('ready_url');
  if (readyUrl !== undefined) lines.push(`ready: ${readyUrl}`);
  if (action === 'logs') {
    if (exitCode !== undefined) lines.push(`exit_code: ${exitCode}`);
    if (signal !== undefined) lines.push(`signal: ${signal}`);
  }
  const message = text('message');
  if (message !== undefined) lines.push(message);
  const output = text('output');
  if (output !== undefined) {
    lines.push('--- 最近输出 ---', output);
  } else if (action === 'logs') {
    lines.push('（还没有输出行）');
  }
  if (runId !== undefined && action === 'run' && status !== 'exited') {
    lines.push(`读输出：action=logs + run_id=${runId}；停止：action=stop + run_id=${runId}`);
  }
  return lines.join('\n');
}

/** 供命令面板用的"跑一条"说明（与工具描述分开：命令是人看的）。 */
export function describeRun(entryId: string, manager: RunDeckManager): string {
  for (const project of manager.listProjects()) {
    const entry = project.entries.find((candidate) => candidate.id === entryId);
    if (entry !== undefined) return renderCommandLine(entry);
  }
  return '';
}
