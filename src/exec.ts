/**
 * dsh-run-deck — 执行通道：**真 PTY**（"点按钮真的跑起来"就在这个文件里）。
 *
 * ## 为什么是 PTY，不是后台 job
 *
 * 第 1 步的探针结论。这些项目的启动脚本把进程树清理挂在 SIGINT / SIGTERM /
 * SIGBREAK 的 Python 处理器上，而 Windows 只有「控制台为进程生成 Ctrl+C /
 * Ctrl+Break」才会把 CTRL_C_EVENT / CTRL_BREAK_EVENT 送给进程组。
 * job（detached + stdio:ignore）派生的进程 `GetConsoleProcessList() == 0`——
 * 没有控制台可挂，信号于是到不了处理器，taskkill /T 也就不会执行，端口被孤儿占住。
 * 三轮探针（SIGTERM ×2、SIGBREAK ×1）实测：处理器一次都没跑。
 *
 * ## 为什么是 `ctx.subprocess.spawnTerminal`，不是 `ctx.terminals`
 *
 * `ctx.terminals` 是 `@deepseek-ai/dsh-terminal` 的 PTY 注册表，**只在
 * `dsh-sdk-minimal` 那类组合里挂载**；桌面版组合（`dsh-base` + `dsh-web-app`）
 * 里没有它——点按钮会报 `宿主没有 terminals 服务（dsh-terminal 未加载）`。
 * 而 `ctx.subprocess` 是 `dsh-base` 必挂的服务（`@deepseek-ai/dsh-subprocess-local`，
 * 底层 node-pty / ConPTY），DSH 自己的终端面板（`@deepseek-ai/dsh-api-terminal-controller`）
 * 走的就是它：`static inject = ["subprocess"]` → `spawnTerminal(...)`。
 *
 * `spawnTerminal` 给的是**真控制台**，所以第 1 步的要求仍然满足：
 * `signalForeground('SIGINT')` 在 win32 上就是往 PTY 写一个 `\x03`
 * （`subprocess-local/lib/index.js` 实测），交付路径与真人按 Ctrl+C 完全一致；
 * POSIX 上走 `signalGroup(前台 pgid, SIGINT)`。
 *
 * 这条路线还顺手去掉了两个包袱：
 *   1. **不再需要 Agent 当 owner**。`ctx.terminals` 的每个操作都要一个活着的 Agent
 *      （`isLiveOwner` 恒等校验），而 `subprocess` 的执行缝不需要——空闲会话点按钮
 *      也能真跑起来（这正是"点了没反应"的另一半原因）。
 *   2. **不再需要 `dsh-terminal` 这个包**。桌面版没有它。
 *
 * 两条硬约束没有变：
 *   1. **命令只有一个来源**：`.dsh/run-deck/run.json` 里的字面量。接口只接受
 *      `{projectRoot, entryId}` 指针（+ 发起会话的 sessionId，只用于记录与 `DSH_SESSION_ID`），
 *      任何接口都不接受自由命令，也绝不扫目录去发现可执行文件。
 *   2. **进程归宿主管**：PTY 由 `subprocess` 服务持有，插件卸载 / 宿主退出时它自己
 *      会终止（`spawnTerminal` 的 handle 在服务里登记）；我们额外在停止时先发 SIGINT，
 *      让脚本自己的清理处理器先跑。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ERROR_CODES, type ResolvedEntry, type RunRecord, type RunStatus } from './types.js';

export interface ExecCapability {
  available: boolean;
  platform?: string;
  reason?: string;
}

/**
 * 探测执行缝（`ctx.subprocess.spawnTerminal`）。
 *
 * 同步、只问"服务在不在、有没有那个方法"——真正的 shell 解析是异步的
 * （`terminalEnvironment()`），放在 `resolveRunRoute()` 里。
 */
export function probeSubprocess(ctx: DshContext): ExecCapability {
  const subprocess = ctx.get<DshSubprocessService>('subprocess');
  if (subprocess === undefined) {
    return {
      available: false,
      reason: '宿主没有 subprocess 服务（@deepseek-ai/dsh-subprocess-local 未加载）',
    };
  }
  if (typeof subprocess.spawnTerminal !== 'function') {
    return { available: false, reason: 'subprocess 服务没有 spawnTerminal（不是本地实现？）' };
  }
  return { available: true };
}

/** 把一条 entry 渲染成**给人看的**命令行（也是交给 shell 执行的那个字符串）。 */
export function renderCommandLine(entry: ResolvedEntry): string {
  const parts = [entry.command, ...entry.args];
  return parts
    .map((part) => (/\s/u.test(part) ? `"${part.replaceAll('"', '\\"')}"` : part))
    .join(' ');
}

/* ─────────────────────────── PTY 路线：真的起进程 ─────────────────────────── */

/** 一次执行需要的宿主资源：执行缝 + 解析出来的 shell + 怎么把命令行交给它。 */
export interface RunRoute {
  subprocess: DshSubprocessService;
  platform: string;
  shell: string;
  /** `argv` 里命令行**之前**的那几段（`cmd /d /s /c` 或 `sh -c`）。 */
  shellArgs: string[];
}

/** 路由解析失败时的形状（跟 ApiError 同形，调用方直接返回给 UI）。 */
export interface RunRouteFailure {
  ok: false;
  code: string;
  message: string;
  hint?: string;
}

/**
 * 解析这次执行要用的执行缝与 shell。
 *
 * **不抛错**：每种缺失都给一条能直接显示给人看的原因
 * （"为什么点了没反应"必须说得出话）。
 *
 * 命令怎么交给 shell：
 *   - Windows：`<ComSpec> /d /s /c "<命令行>"`——`/c` 让 shell **执行完就退**，
 *     于是 `handle.done` 结算的那一刻就是"这条任务跑完了"（长驻服务除外），
 *     退出码也是任务自己的退出码；`/d` 跳过 AutoRun，`/s` 让 `/c` 后面的整串
 *     按原样交给命令（`cmd` 自己的引号规则）。
 *   - POSIX：`<shell> -c "<命令行>"`。用 `terminalEnvironment().defaultShell`
 *     （没有就退到 `/bin/sh`）。
 *
 * 为什么不自己 `argv: [command, ...args]` 直接起进程：`npm` 这类命令在 Windows 上
 * 是 `npm.cmd`，CreateProcess 不能直接执行 `.cmd`；而且 run.json 的 `type: shell`
 * 语义本来就允许 shell 语法（`&&`、管道、引号）。走 shell 与 VS Code 的 tasks 一致。
 */
export async function resolveRunRoute(ctx: DshContext): Promise<
  { ok: true; route: RunRoute } | RunRouteFailure
> {
  const probe = probeSubprocess(ctx);
  const subprocess = ctx.get<DshSubprocessService>('subprocess');
  if (!probe.available || subprocess === undefined) {
    return {
      ok: false,
      code: ERROR_CODES.noTerminal,
      message: probe.reason ?? '宿主没有可用的执行通道，按钮点了也跑不起来',
      hint: '这个宿主不允许插件直接开终端进程，长驻的脚本就收不到 Ctrl+C。需要宿主提供 spawnTerminal 能力（详见 README 的"为什么走 PTY"）。',
    };
  }

  let environment: DshSubprocessTerminalEnvironment;
  try {
    environment = await subprocess.terminalEnvironment();
  } catch (error) {
    return {
      ok: false,
      code: ERROR_CODES.noTerminal,
      message: `问不到宿主的终端环境：${String(error)}`,
      hint: '执行缝在，但 terminalEnvironment() 失败——看宿主日志里 subprocess-local 的报错。',
    };
  }

  const windows = environment.platform === 'windows';
  // 宿主声明的默认 shell 优先（Windows 上是 ComSpec）。没有它就用执行缝自己的
  // `resolveExecutable()` 把裸名字解析成绝对路径——那是这个服务对"可执行文件在哪"
  // 的权威回答（PATHEXT / PATH 都是它的事），解析不出来才退回裸名字让 CreateProcess 自己找。
  const declared = (environment.defaultShell ?? '').trim();
  const fallbackName = windows ? 'cmd.exe' : '/bin/sh';
  const shell = declared.length > 0 ? declared : await resolveShellFallback(subprocess, fallbackName);
  if (windows) {
    return {
      ok: true,
      route: {
        subprocess,
        platform: environment.platform,
        shell,
        shellArgs: ['/d', '/s', '/c'],
      },
    };
  }
  return {
    ok: true,
    route: {
      subprocess,
      platform: environment.platform,
      shell,
      shellArgs: ['-c'],
    },
  };
}

/** 宿主没声明默认 shell 时，用执行缝自己的可执行文件解析；失败就退回裸名字。 */
async function resolveShellFallback(
  subprocess: DshSubprocessService,
  name: string,
): Promise<string> {
  if (typeof subprocess.resolveExecutable !== 'function') return name;
  try {
    return await subprocess.resolveExecutable(name);
  } catch {
    return name;
  }
}

/** PTY 的尺寸。只影响 ConPTY 的换行与重绘，取一个够宽的默认值。 */
const PTY_COLS = 120;
const PTY_ROWS = 30;

/** `terminate()` 的 TERM→KILL 宽限（毫秒）；停止时的第一手信号是 SIGINT，不靠它。 */
const TERMINATE_GRACE_MS = 3000;

/**
 * Windows 上为什么把命令行写进一个临时 `.bat` 再执行。
 *
 * 这一条是实测出来的，不是猜的：`cmd /d /s /c "<命令行>"` 把整条命令当**一个** argv
 * 交给 node-pty，而 node-pty 的 `argsToCommandLine()` 会再给这个含空白的参数加一层引号、
 * 并把里面的每个 `"` 转义成 `\"`（MSVC 规则）。于是进程实际收到的是
 *
 *     cmd.exe /d /s /c "python p.py \"two words\""
 *
 * `cmd` 只剥掉最外那一层，`\"two words\"` 原样进了 argv——python 拿到的是
 * `["\"two", "words\""]` 两个参数，而不是一个 `two words`。实测：
 *   - 任何**含空格的参数或值**都会坏（`--out "C:/My Dir/a.js"`、`-Value "a b"`）
 *   - `powershell -Command "Get-ChildItem | …"` 直接 parse error
 * 这不是本插件这次改动引入的：`renderCommandLine` 一直这么写，所以"参数里带空格"
 * 从第一版起就没真正跑通过（只是多数启动脚本刚好没有这种参数，没被发现）。
 *
 * 修法只有一条真正的出路：**不让引号穿过那一层转义**。把命令行写进一个临时 `.bat`，
 * 让 node-pty 只传一个不含空白的路径（`run-xxx.bat`），引号由 `cmd` 在**批处理内部**
 * 按普通规则解析。实测这样 `"two words"`、`-Command "… | …"` 都能原样到达子进程。
 *
 * 代价与处理：
 *   - 每次运行留一个 `.bat`（小文件），跑完就删；宿主被强杀时留的残渣由启动时的
 *     `sweepCommandScripts()` 清掉（见下）。
 *   - `%VAR%` 在批处理里会被展开（和 `cmd /c` 一样，符合 `type: shell` 语义）。
 *   - 退出码靠 `exit /b %ERRORLEVEL%` 透传，`handle.done` 的 exitCode 仍是脚本自己的。
 *   - 文件里**不能出现非 ASCII**，除非先切代码页：见下面 `chcp 65001` 那段说明。
 *
 * Windows 的中文环境（活动代码页 936）会踩一个坑：这个临时 `.bat` 是用 UTF-8 写的，
 * 而 `cmd` 读批处理时按**当前控制台代码页**解码。于是命令行里的中文路径
 * （`bin\启动.bat`）被当成 GBK 字节拆开，变成 `bin\鍚姩.bat`，
 * cmd 找不到该文件，报一句「不是内部或外部命令」——而同一个脚本双击是好的。
 * 实测四种走法只有「UTF-8 文件 + 936 控制台」坏；同一份文件首行切到 65001 就能过。
 * 所以正文前两行保持纯 ASCII（`@echo off` / `chcp 65001`），先切代码页再执行命令。
 *
 * 代码页切成 65001 之后，子进程的输出也按 UTF-8 走，与这里
 * `handle.output.setEncoding('utf8')` 的解码口径一致（此前 936 的输出会被当 UTF-8 读）。
 */
async function writeCommandScript(
  commandLine: string,
): Promise<{ script: string; cleanup: () => void } | undefined> {
  try {
    // 落在系统临时目录而不是项目里：这些 .bat 是执行的一次性产物，不该出现在用户仓库
    // （`.dsh/` 整目录常被提交，多出一堆 run-<hex>.bat 会被当成垃圾）。
    const dir = join(tmpdir(), 'dsh-run-deck');
    await mkdir(dir, { recursive: true });
    const script = join(dir, `run-${randomBytes(6).toString('hex')}.bat`);
    // `@echo off` 免得把命令行本身回显进输出；末尾显式透传退出码。
    // 用 CRLF：cmd 对只带 LF 的 .bat 会把整个文件当成一行。
    // `chcp 65001` 紧跟在 `@echo off` 后面：文件是 UTF-8 写的，不先切代码页，
    // 936 控制台会把命令行里的中文路径按 GBK 解码成乱码（详见上面那段说明）。
    // 这一段本身是纯 ASCII，所以在任何代码页下都能正确读到。
    const body = `@echo off\r\nchcp 65001 >nul\r\n${commandLine.replace(/[\r\n]+/gu, ' ')}\r\nexit /b %ERRORLEVEL%\r\n`;
    await writeFile(script, body, 'utf8');
    return {
      script,
      cleanup: () => {
        // 删不掉不是错误：临时文件不影响下一次运行（文件名带随机尾巴）。
        void rm(script, { force: true }).catch(() => undefined);
      },
    };
  } catch {
    // 临时目录不可写就退回老路：引号会坏，但命令仍然跑得起来。
    return undefined;
  }
}

/**
 * 清掉上一次宿主进程留下的临时 `.bat`。
 *
 * 正常路径上每个脚本在 `handle.done` 落定后就被删掉（见 `spawnRunTerminal`）；
 * 但宿主崩溃 / 被强杀时来不及删，而"每次运行留一个几十字节的小文件"攒久了也是垃圾。
 * 启动时扫一遍插件自己的临时目录，把一小时前的清掉——阈值的意义是**不碰正在跑的**
 * （一个 run 活过一小时仍可能在跑）。删不掉只跳过，不影响任何功能。
 */
export async function sweepCommandScripts(maxAgeMs = 60 * 60 * 1000): Promise<number> {
  const dir = join(tmpdir(), 'dsh-run-deck');
  let removed = 0;
  try {
    const { readdir, stat } = await import('node:fs/promises');
    const names = await readdir(dir);
    const deadline = Date.now() - maxAgeMs;
    for (const name of names) {
      if (!name.endsWith('.bat')) continue;
      const file = join(dir, name);
      try {
        const stats = await stat(file);
        if (stats.mtimeMs > deadline) continue;
        await rm(file, { force: true });
        removed += 1;
      } catch {
        /* 单个文件删不掉不影响其余 */
      }
    }
  } catch {
    /* 目录还不存在 = 无事可做 */
  }
  return removed;
}

/**
 * 开一条 PTY 把这条 entry 跑起来。
 *
 * @returns 宿主的终端句柄（停止 / 读输出 / 退出判定都按它来）。
 */
export async function spawnRunTerminal(
  route: RunRoute,
  entry: ResolvedEntry,
  commandLine: string,
  sessionId: string | undefined,
  /** 本次运行临时叠加的环境变量（`run` 的 `env`；不写进清单，只影响这一次）。 */
  runEnv?: Record<string, string>,
): Promise<DshSubprocessTerminalHandle> {
  // `options.env` 是叠加而不是替换：subprocess-local 的 childEnv 会把它与宿主环境
  // 合并（Windows 上按大小写不敏感去重），所以这里只递"要改的那几个键"。
  // 本次运行的 `runEnv` 排在最后：它是调用方对这一次的显式覆盖，优先级高于清单。
  const env: Record<string, string> = { ...entry.env, ...runEnv };
  if (sessionId !== undefined && sessionId.length > 0) env.DSH_SESSION_ID = sessionId;

  // Windows：改用临时 .bat 承载命令行，绕开 node-pty 对引号的二次转义（见上面那段说明）。
  const script = route.platform === 'windows' ? await writeCommandScript(commandLine) : undefined;
  /** 交给 shell 的那一段：有脚本文件就是它的路径，否则是整条命令行。 */
  const tail = script === undefined ? commandLine : script.script;

  const handle = await route.subprocess.spawnTerminal({
    argv: [route.shell, ...route.shellArgs, tail],
    cwd: entry.cwd,
    cols: PTY_COLS,
    rows: PTY_ROWS,
    terminalType: 'xterm-256color',
    // 交互式 shell 才设 true。我们是"执行完就退"，于是 handle.done 结算 =
    // 任务结束，宿主也会顺手把这条 handle 从它的登记表里收掉。
    shellActivity: false,
    graceMs: TERMINATE_GRACE_MS,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  });
  // 脚本文件在进程结算后删掉（`done` 落定即任务结束，输出已经读完）。
  if (script !== undefined) void handle.done.then(script.cleanup, script.cleanup);
  return handle;
}

/** 给前台进程组投一个信号（停止的首选：让脚本自己的清理处理器跑）。 */
export async function signalRunTerminal(
  handle: DshSubprocessTerminalHandle,
  signal: 'SIGINT' | 'SIGTERM',
): Promise<{ delivered: boolean; processGroupId?: number; reason?: string }> {
  try {
    const processGroupId = await handle.signalForeground(signal);
    return { delivered: true, processGroupId };
  } catch (error) {
    return { delivered: false, reason: String(error) };
  }
}

/** 关掉这条 PTY 并等进程树停稳（信号没投到、或脚本不理会 Ctrl+C 时的兜底）。 */
export async function killRunTerminal(handle: DshSubprocessTerminalHandle): Promise<void> {
  await handle.terminate();
}

/* ─────────────────────────── 输出：一条流 + 行缓冲 ─────────────────────────── */

/**
 * ConPTY 的输出里带 ANSI 转义（颜色、光标、清行）。就绪 pattern 是按**文本**写的
 * （`gallery ready at (http://\S+)`），不剥掉转义就会因为中间的 `\x1b[…m` 匹配不上。
 */
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]|(?:[0-9A-Za-z][^\u0007\u001B]*)?(?:\u0007|\u001B\\))/gu;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/**
 * 一条 PTY 的输出抓手：把流按行切好放进队列，等轮询来取。
 *
 * 为什么要有它：`handle.output` 是一条**流**（不读会把 PTY 背压住），而钩子层是
 * "一行一行喂"的。这里做三件事：
 *   1. 立刻消费流，按 `\r\n` / `\n` / `\r` 切行（ConPTY 重绘会带 `\r`）；
 *   2. 剥 ANSI，去掉空行；
 *   3. 留一个**有界**的尾巴（`tail`）给 ⚙ 面板与日志用，不无限吃内存。
 */
export interface TerminalTap {
  /** 这条 PTY 的句柄（停止、信号、terminate 都要它）。 */
  readonly handle: DshSubprocessTerminalHandle;
  /** 还没被取走的行（按顺序）。 */
  take(): string[];
  /** 最近若干行（面板展示用）。 */
  tail(): string[];
  /**
   * 最近若干行的**原始版**（ANSI 颜色码原样留着）——输出悬浮卡画彩色控制台靠它；
   * ⚙ 面板与就绪判定继续只认剥过色的 `tail()`。
   */
  rawTail(): string[];
  /** 进程是否已经结算（`done` 落定）。 */
  readonly finished: boolean;
  /** 结算结果（`finished` 之后才有意义）。 */
  readonly outcome: DshSubprocessOutcome | undefined;
  /** 结算的 promise（失败也 resolve，绝不抛给轮询）。 */
  readonly settled: Promise<DshSubprocessOutcome>;
  /**
   * 结算失败的原因（`handle.done` 被 reject 时才有）。
   *
   * 为什么单独拿出来：`done` 拒绝时 `outcome` 只能给 `exitCode: null`，
   * 光看记录像"进程跑过又正常结束"。典型场景是工作目录不存在——
   * PTY 起不来，错误只在 done 的拒绝值里（`spawn … ENOENT`）。
   */
  readonly failure: string | undefined;
}

export function tapRunTerminal(
  handle: DshSubprocessTerminalHandle,
  maxTail = 400,
): TerminalTap {
  const pending: string[] = [];
  const tail: string[] = [];
  /** 原始行（ANSI 颜色码原样）——输出悬浮卡画彩色控制台用。 */
  const raw: string[] = [];
  let buffer = '';
  let finished = false;
  let outcome: DshSubprocessOutcome | undefined;

  const push = (line: string): void => {
    const clean = stripAnsi(line).replace(/\s+$/u, '');
    if (clean.trim().length === 0) return;
    pending.push(clean);
    tail.push(clean);
    while (tail.length > maxTail) tail.shift();
    // 同一步收两条账：tail 是剥过色的纯文本（⚙ 面板/就绪判定用），raw 是原样
    // （界面画颜色用）。门 仍然按"剥完色还有字"判断——纯颜色码的行没有信息。
    raw.push(line.replace(/\s+$/u, ''));
    while (raw.length > maxTail) raw.shift();
  };

  const consume = (chunk: string): void => {
    buffer += chunk;
    // `\r\n` / `\n` / 单独 `\r`（进度行重绘）都算一次换行。
    let index = buffer.search(/[\r\n]/u);
    while (index >= 0) {
      const line = buffer.slice(0, index);
      // 吃掉 `\r\n` 这一对
      const skip = buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
      buffer = buffer.slice(index + skip);
      push(line);
      index = buffer.search(/[\r\n]/u);
    }
  };

  handle.output.setEncoding?.('utf8');
  handle.output.on('data', (chunk: unknown) => {
    consume(typeof chunk === 'string' ? chunk : String(chunk));
  });

  /** `done` 被 reject 时的那句原因（结算成功恒为 undefined）。 */
  let failure: string | undefined;
  const settled = handle.done.then(
    (result) => {
      finished = true;
      outcome = result;
      // 最后一段没有换行结尾的输出也要交出去（脚本可能不换行就打印了就绪地址）。
      if (buffer.length > 0) {
        push(buffer);
        buffer = '';
      }
      return result;
    },
    (error: unknown) => {
      finished = true;
      outcome = { exitCode: null, signal: null };
      failure = error instanceof Error ? error.message : String(error);
      push(`(终端结算失败：${String(error)})`);
      return outcome;
    },
  );

  return {
    handle,
    take() {
      return pending.splice(0, pending.length);
    },
    tail() {
      return [...tail];
    },
    rawTail() {
      return [...raw];
    },
    get finished() {
      return finished;
    },
    get outcome() {
      return outcome;
    },
    get failure() {
      return failure;
    },
    settled,
  };
}

/**
 * 就绪判定：`problemMatcher.background.endsPattern` 命中即 ready。
 *
 * 与端口探测的分工：**pattern 为主，端口只做兜底**。原因（需求里定死的）：
 * 光探端口区分不了"我们起来了"和"端口被别的进程占了"，会给出假绿点。
 * 脚本自己会判断端口上是不是我们的服务（jin 的 is_our_gallery），
 * 所以它打出来的 stdout 才是权威信号。
 */
export interface ReadyMatch {
  ready: boolean;
  url?: string;
  captured?: string;
}

/** 用两条 pattern（beginsPattern / endsPattern）匹配一行输出。 */
export function matchReady(
  patterns: { beginsPattern?: string; endsPattern?: string } | undefined,
  line: string,
): ReadyMatch {
  if (patterns === undefined || patterns.endsPattern === undefined) return { ready: false };
  const ends = compilePattern(patterns.endsPattern);
  if (ends === undefined) return { ready: false };
  const match = ends.exec(line);
  if (match === null) return { ready: false };
  // 第 1 组约定是 URL（VS Code 的 serverReadyAction 也是这样用它）
  const url = match[1];
  const captured = match[0];
  return url !== undefined && url.length > 0 && captured !== undefined
    ? { ready: true, url, captured }
    : captured !== undefined
      ? { ready: true, captured }
      : { ready: true };
}

/** 编译一条 pattern；编译失败返回 undefined（调用方按"不匹配"处理并记告警）。 */
function compilePattern(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return undefined;
  }
}

/**
 * 一条 run 的推进：状态变更的统一入口，保证时间戳不留空。
 *
 * 留给第 3 步（事件钩子）用：那时 host 会收到终端的就绪/退出事件，
 * 需要一个「只改该改的、其余保持」的入口，而不是每个调用方手拼对象。
 */
export function transition(
  record: RunRecord,
  next: {
    status?: RunStatus;
    exitCode?: number | null;
    signal?: string | null;
    ready?: { url?: string; captured?: string };
    error?: string;
    now: number;
  },
): RunRecord {
  const updated: RunRecord = { ...record };
  if (next.status !== undefined) updated.status = next.status;
  if (next.exitCode !== undefined) updated.exitCode = next.exitCode;
  if (next.signal !== undefined) updated.signal = next.signal;
  if (next.ready !== undefined) updated.ready = next.ready;
  if (next.error !== undefined) updated.error = next.error;
  if (next.status === 'exited' && updated.endedAt === undefined) updated.endedAt = next.now;
  return updated;
}
