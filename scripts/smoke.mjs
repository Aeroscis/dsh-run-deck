/**
 * dsh-run-deck — 离线冒烟测试（host half）。
 *
 * 不起 DSH、不接浏览器，只验证四件能在进程里直接验的事：
 *   1. run.json 的读取与收敛（stripJsonComments / coerceDocument / resolveEntries）
 *   2. ${input} / ${workspaceFolder} / ${env} 的展开
 *   3. 就绪 pattern 匹配与不可编译 pattern 的降级
 *   4. 事件钩子（beginsPattern / endsPattern / serverReadyAction / onReady）的语义
 *
 * 运行：`node scripts/smoke.mjs`（与 `npm run smoke:host` 等同）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { coerceDocument, resolveEntries, stripJsonComments, loadProject } = await import(
  new URL('../lib/projects.js', import.meta.url)
);
const { expandVariables, deriveId } = await import(new URL('../lib/config.js', import.meta.url));
const { matchReady, renderCommandLine } = await import(new URL('../lib/exec.js', import.meta.url));
const { resolveServerReady, resolveOnReady, wouldCycle, initialHookState, observeLine } =
  await import(new URL('../lib/hooks.js', import.meta.url));
const { dispatchToolArgs, createToolEntry, renderToolResult, TOOL_NAME, TOOL_DESCRIPTION } = await import(new URL('../lib/tool.js', import.meta.url));
const {
  readLayoutFile,
  writeLayoutFile,
  effectiveButtons,
  coerceLayout,
  coerceLayoutFile,
  layoutFor,
  emptyLayoutFile,
  withProjectDensity,
  withProjectButtons,
  withProjectHidden,
  ownLayoutOf,
  SHARED_LAYOUT_KEY,
} = await import(new URL('../lib/store.js', import.meta.url));
const { splitCommandLine, splitExplicitArgs, insertTaskIntoManifestText, removeTaskFromManifestText, replaceTaskInManifestText, retargetButtonsInManifestText } = await import(
  new URL('../lib/manifest-edit.js', import.meta.url)
);

let passed = 0;
let failed = 0;
async function check(name, body) {
  try {
    await body();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log('dsh-run-deck host smoke');

/* ── stripJsonComments ── */

await check('剥掉行注释', () => {
  assert.equal(stripJsonComments('{\n // hi\n "a": 1\n}').trim(), '{\n \n "a": 1\n}'.trim());
});

await check('字符串里的 // 不动', () => {
  assert.equal(stripJsonComments('{"u": "http://x"}').trim(), '{"u": "http://x"}');
});

await check('块注释剥掉', () => {
  assert.equal(stripJsonComments('{"a":1 /* two */ }').replaceAll(' ', ''), '{"a":1}');
});

/* ── coerceDocument ── */

await check('缺 label/command 的条目被丢掉并记告警', () => {
  const { document, warnings } = coerceDocument({
    tasks: [
      { label: 'ok', command: 'python' },
      { command: 'orphan' },
      { label: 'no-command' },
      'not even an object',
    ],
  });
  assert.equal(document.tasks.length, 1);
  assert.equal(document.tasks[0]?.label, 'ok');
  // 三条坏条目各留一句告警，且都能看出是哪一条（无 label 的显式写出「(无 label)」）
  assert.equal(warnings.length, 3);
  assert.ok(warnings.some((warning) => warning.includes('(无 label)')));
  assert.ok(warnings.some((warning) => warning.includes('no-command')));
  // 一条能跑的都不许被丢
  assert.equal(document.tasks.some((entry) => entry.label === 'ok'), true);
});

await check('tasks 不是数组时告警而不是抛错', () => {
  const { document, warnings } = coerceDocument({ tasks: 'nope' });
  assert.deepEqual(document.tasks, []);
  assert.ok(warnings.some((warning) => warning.includes('tasks[]')));
});

await check('args 不是字符串数组时忽略该字段', () => {
  const { document, warnings } = coerceDocument({
    tasks: [{ label: 'a', command: 'x', args: [1, 2] }],
  });
  assert.equal(document.tasks[0]?.args, undefined);
  assert.ok(warnings.some((warning) => warning.includes('args')));
});

await check('serverReadyAction 只认 openExternally', () => {
  const bad = coerceDocument({
    tasks: [{ label: 'a', command: 'x', serverReadyAction: { action: 'debug', pattern: 'x' } }],
  });
  assert.equal(bad.document.tasks[0]?.serverReadyAction, undefined);
  assert.ok(bad.warnings.some((warning) => warning.includes('openExternally')));

  const good = coerceDocument({
    tasks: [
      { label: 'a', command: 'x', serverReadyAction: { action: 'openExternally', pattern: 'r (\\S+)' } },
    ],
  });
  assert.equal(good.document.tasks[0]?.serverReadyAction?.action, 'openExternally');
});

await check('buttons 指向不存在的 entry 时保留声明（由 manager 记告警）', () => {
  const { document } = coerceDocument({
    tasks: [{ label: 'a', id: 'a', command: 'x' }],
    buttons: [{ entry: 'a' }, { entry: 'ghost' }],
  });
  assert.equal(document.buttons?.length, 2);
});

/* ── resolveEntries ── */

await check('id 缺省时从 label 派生并唯一化', () => {
  const { document } = coerceDocument({
    tasks: [
      { label: 'Web', command: 'x' },
      { label: 'Web', command: 'y' },
    ],
  });
  const entries = resolveEntries('D:/p', document);
  assert.deepEqual(entries.map((entry) => entry.id), ['web', 'web-2']);
});

await check('显式 id 相同时追加后缀而不是互相覆盖', () => {
  const { document } = coerceDocument({
    tasks: [
      { label: 'a', id: 'same', command: 'x' },
      { label: 'b', id: 'same', command: 'y' },
    ],
  });
  const entries = resolveEntries('D:/p', document);
  assert.deepEqual(entries.map((entry) => entry.id), ['same', 'same-2']);
});

/* ── expandVariables ── */

const env = { PATH: 'C:/bin', MY_PORT: '9001' };
const ctx = { workspaceFolder: 'D:/proj', inputs: { mode: 'web', port: '5180' }, env };

await check('${input:id} 展开', () => {
  assert.equal(expandVariables('--mode ${input:mode}', ctx), '--mode web');
});

await check('未定义的 input 原样留下', () => {
  assert.equal(expandVariables('${input:missing}', ctx), '${input:missing}');
});

await check('${workspaceFolder} 展开', () => {
  assert.equal(expandVariables('${workspaceFolder}/x', ctx), 'D:/proj/x');
});

await check('${env:NAME} 展开；未定义的是空串', () => {
  assert.equal(expandVariables('${env:MY_PORT}', ctx), '9001');
  assert.equal(expandVariables('${env:NOPE}', ctx), '');
});

await check('不发明新变量：${ready.1} 原样留下', () => {
  // 上一版被否掉的特化设计：把"就绪"变成模板变量。这里必须原样留下。
  assert.equal(expandVariables('${ready.1}', ctx), '${ready.1}');
});

/* ── renderCommandLine ── */

await check('命令行渲染：带空格的参数加引号', () => {
  const { document } = coerceDocument({ tasks: [{ label: 'a', command: 'python', args: ['a b.py'] }] });
  const [entry] = resolveEntries('D:/p', document);
  assert.equal(renderCommandLine(entry), 'python "a b.py"');
});

/* ── matchReady ── */

await check('endsPattern 命中即 ready，第 1 组当 URL', () => {
  const result = matchReady(
    { endsPattern: 'server ready at (http://\\S+)' },
    '✓ server ready at http://localhost:5180/',
  );
  assert.equal(result.ready, true);
  assert.equal(result.url, 'http://localhost:5180/');
});

await check('beginsPattern 单独存在时不产生 ready', () => {
  assert.equal(matchReady({ beginsPattern: '·' }, '· starting').ready, false);
});

await check('不可编译的 pattern 按"不匹配"处理，不抛错', () => {
  const result = matchReady({ endsPattern: 'server (ready at' }, 'server ready at x');
  assert.equal(result.ready, false);
});

await check('没有 problemMatcher 时不匹配', () => {
  assert.equal(matchReady(undefined, 'anything').ready, false);
});

/* ── 本地覆盖（layout.json） ── */

await check('layout 的原子写 + 读回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-'));
  const file = join(dir, 'layout.json');
  await writeLayoutFile(
    file,
    withProjectButtons(emptyLayoutFile(), 'D:/p/demo', { 'demo/web': { pinned: false } }),
  );
  const read = await readLayoutFile(file);
  assert.equal(layoutFor(read, 'D:/p/demo').buttons['demo/web']?.pinned, false);
});

await check('布局文件不存在时是空覆盖（不是错误）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-'));
  const read = await readLayoutFile(join(dir, 'nope.json'));
  assert.deepEqual(read, { version: 2, projects: {} });
});

await check('坏 layout 文件当空覆盖，不卡启动', () => {
  assert.deepEqual(coerceLayout('not an object'), { buttons: {} });
  assert.deepEqual(coerceLayout({ buttons: 'nope' }), { buttons: {} });
  assert.deepEqual(coerceLayout({ buttons: { a: { order: 'x' } } }), { buttons: { a: {} } });
  assert.deepEqual(coerceLayoutFile('not an object'), { version: 2, projects: {} });
  assert.deepEqual(coerceLayoutFile({ projects: 'nope' }), { version: 2, projects: {} });
  // 分组里的坏条目照旧收敛成空覆盖，不影响别的分组
  assert.deepEqual(coerceLayoutFile({ projects: { 'D:/a': { buttons: { x: { order: 'x' } } } } }), {
    version: 2,
    projects: { 'D:/a': { buttons: { x: {} } } },
  });
});

await check('v1 平铺 layout 读成 v2：密度变全局缺省档，按钮覆盖进共享桶', () => {
  const file = coerceLayoutFile({ buttons: { 'demo/web': { pinned: false } }, density: 'compact' });
  assert.equal(file.version, 2);
  assert.equal(file.defaultDensity, 'compact');
  // 旧覆盖不是丢了、也不是塞给某个项目，而是对所有项目生效（等同旧行为）
  assert.equal(layoutFor(file, 'D:/p/anything').buttons['demo/web']?.pinned, false);
  assert.equal(layoutFor(file, 'D:/p/anything').density, 'compact');
  // 旧文件里没写密度：不预设
  assert.equal(coerceLayoutFile({ buttons: {} }).defaultDensity, undefined);
});

await check('密度按项目分开：一个项目切紧凑不影响另一个项目', () => {
  let file = emptyLayoutFile();
  file = withProjectDensity(file, 'D:/p/demo', 'compact');
  assert.equal(layoutFor(file, 'D:/p/demo').density, 'compact');
  assert.equal(layoutFor(file, 'D:/p/app').density, undefined, '另一个项目不该跟着变');
  file = withProjectDensity(file, 'D:/p/app', 'icon');
  assert.equal(layoutFor(file, 'D:/p/app').density, 'icon');
  assert.equal(layoutFor(file, 'D:/p/demo').density, 'compact', '改 B 不该动 A');
  // 没有项目根目录 = 写全局缺省档（只影响没单独选过的项目）
  file = withProjectDensity(file, undefined, 'full');
  assert.equal(file.defaultDensity, 'full');
  assert.equal(layoutFor(file, 'D:/p/other').density, 'full');
  assert.equal(layoutFor(file, 'D:/p/demo').density, 'compact', '项目自己的档位优先于缺省档');
});

await check('按钮覆盖按项目分开：同名 entry id 不互相影响', () => {
  let file = emptyLayoutFile();
  file = withProjectButtons(file, 'D:/p/scratch', { mode: { pinned: false } });
  assert.equal(layoutFor(file, 'D:/p/scratch').buttons['mode']?.pinned, false);
  assert.equal(layoutFor(file, 'D:/p/sample').buttons['mode'], undefined, '另一个项目的 mode 不该被收起');
  // 写 B 只碰 B 的分组
  file = withProjectButtons(file, 'D:/p/sample', { mode: { icon: 'eye' } });
  assert.equal(layoutFor(file, 'D:/p/sample').buttons['mode']?.pinned, undefined);
  assert.equal(layoutFor(file, 'D:/p/scratch').buttons['mode']?.pinned, false);
});

await check('项目键比对大小写与分隔符不敏感（同一个目录不会存两份）', () => {
  let file = emptyLayoutFile();
  file = withProjectDensity(file, 'D:\\P\\Demo', 'compact');
  assert.equal(layoutFor(file, 'd:/p/demo').density, 'compact');
  file = withProjectDensity(file, 'd:/p/demo/', 'icon');
  assert.equal(Object.keys(file.projects).length, 1, '同一个目录只该有一份');
  assert.equal(layoutFor(file, 'D:/p/demo').density, 'icon');
});

await check('共享桶与项目分组是字段级合并（收起 + 新图标能同时成立）', () => {
  let file = emptyLayoutFile();
  file = withProjectButtons(file, SHARED_LAYOUT_KEY, { port: { pinned: false } });
  file = withProjectButtons(file, 'D:/p/demo', { port: { icon: 'eye' } });
  const merged = layoutFor(file, 'D:/p/demo');
  assert.equal(merged.buttons['port']?.pinned, false, '共享桶里的收起不该被项目分组盖掉');
  assert.equal(merged.buttons['port']?.icon, 'eye');
  // ownLayoutOf 只返回本项目自己那一份（写路径不能把共享桶复制进来）
  assert.deepEqual(ownLayoutOf(file, 'D:/p/demo').buttons, { port: { icon: 'eye' } });
});

await check('隐藏按钮条按工作区记：只写这个项目的分组，取消隐藏后不留空壳', () => {
  let file = emptyLayoutFile();
  file = withProjectHidden(file, 'D:/p/demo', true);
  assert.equal(layoutFor(file, 'D:/p/demo').hidden, true);
  assert.equal(layoutFor(file, 'D:/p/app').hidden, undefined, '别的项目不该跟着隐藏');
  // 隐藏不影响按钮覆盖与密度；改按钮/密度也不能把隐藏抹掉
  file = withProjectButtons(file, 'D:/p/demo', { web: { pinned: false } });
  file = withProjectDensity(file, 'D:/p/demo', 'compact');
  assert.equal(layoutFor(file, 'D:/p/demo').hidden, true, '改按钮/密度不能抹掉隐藏');
  assert.equal(ownLayoutOf(file, 'D:/p/demo').hidden, true, '写路径要带着隐藏一起写回');
  // 取消隐藏：只摘字段，按钮覆盖与密度保留
  file = withProjectHidden(file, 'D:/p/demo', false);
  assert.equal(layoutFor(file, 'D:/p/demo').hidden, undefined);
  assert.equal(layoutFor(file, 'D:/p/demo').density, 'compact', '取消隐藏要保留密度');
  assert.equal(layoutFor(file, 'D:/p/demo').buttons['web']?.pinned, false, '取消隐藏要保留按钮覆盖');
  // 只有隐藏这一项时，取消隐藏把整格删掉，不留空壳
  let lone = withProjectHidden(emptyLayoutFile(), 'D:/p/lone', true);
  assert.deepEqual(Object.keys(lone.projects), ['D:/p/lone']);
  lone = withProjectHidden(lone, 'D:/p/lone', false);
  assert.deepEqual(Object.keys(lone.projects), [], '空分组不该留在文件里');
});

await check('`hidden` 只认具体工作区：`*` 桶里写了也不生效', () => {
  const file = coerceLayoutFile({ projects: { [SHARED_LAYOUT_KEY]: { hidden: true, buttons: {} } } });
  assert.equal(layoutFor(file, 'D:/p/anything').hidden, undefined, '共享桶不能隐藏所有项目');
  assert.deepEqual(withProjectHidden(emptyLayoutFile(), undefined, true), emptyLayoutFile());
  // 磁盘上读回来的项目分组要认得 hidden
  const parsed = coerceLayoutFile({ projects: { 'D:/p/x': { hidden: true, buttons: {} } } });
  assert.equal(layoutFor(parsed, 'D:/p/x').hidden, true);
});

await check('手改文件把 density 写进 `*` 桶时，提升成全局缺省档（不是静默忽略）', () => {
  const file = coerceLayoutFile({
    projects: { [SHARED_LAYOUT_KEY]: { density: 'compact', buttons: {} } },
  });
  assert.equal(file.defaultDensity, 'compact');
  assert.equal(layoutFor(file, 'D:/p/anything').density, 'compact');
  // 显式写了 defaultDensity 时以它为准
  const both = coerceLayoutFile({
    defaultDensity: 'icon',
    projects: { [SHARED_LAYOUT_KEY]: { density: 'compact', buttons: {} } },
  });
  assert.equal(both.defaultDensity, 'icon');
});

await check('pinned:false 的按钮从浮动层消失，其余按 order 排', () => {
  const declared = [
    { entry: 'a', order: 30 },
    { entry: 'b', order: 10 },
    { entry: 'c', order: 20 },
  ];
  const effective = effectiveButtons(declared, {
    buttons: { a: { pinned: false }, c: { order: 5 } },
  });
  assert.deepEqual(effective.map((button) => button.entry), ['c', 'b']);
  assert.equal(effective[0]?.order, 5);
});

await check('本地覆盖只影响展示，不改命令', () => {
  const declared = [{ entry: 'a', icon: 'eye' }];
  const effective = effectiveButtons(declared, { buttons: { a: { icon: 'hammer', label: 'x' } } });
  assert.equal(effective[0]?.icon, 'hammer');
  // effectiveButtons 里没有任何字段能改 command / args / cwd
  assert.deepEqual(Object.keys(effective[0] ?? {}).sort(), ['entry', 'group', 'icon', 'label', 'order']);
});

await check('pinned:true 的覆盖把没上条的条目添加上来（钉到按钮条）', () => {
  const declared = [{ entry: 'a', order: 10 }];
  const effective = effectiveButtons(
    declared,
    // b：显式 order 照常生效；c：新钉上来的默认垫底（1000 + 任务序号）；d：没钉不上条
    { buttons: { b: { pinned: true, order: 5 }, c: { pinned: true }, d: { order: 1 } } },
    [{ entry: 'a' }, { entry: 'b' }, { entry: 'c' }, { entry: 'd' }],
  );
  assert.deepEqual(effective.map((button) => button.entry), ['b', 'a', 'c']);
  assert.equal(effective[0]?.order, 5);
  assert.equal(effective[2]?.order, 1002);
  // 添加到条上的命令仍然来自 run.json 的 task：effectiveButtons 只产出展示字段
  assert.deepEqual(Object.keys(effective[2] ?? {}).sort(), ['entry', 'group', 'icon', 'order']);
});

await check('没给 entries 时 pinned:true 的覆盖拿不到条目（保持旧行为）', () => {
  const declared = [{ entry: 'a', order: 10 }];
  const effective = effectiveButtons(declared, { buttons: { b: { pinned: true } } });
  assert.deepEqual(effective.map((button) => button.entry), ['a']);
});

/* ── 界面新建启动项：写回 run.json（和手改同一个文件） ── */

await check('splitCommandLine：按引号拆成 command + args', () => {
  assert.deepEqual(splitCommandLine('npm run dev'), { ok: true, tokens: ['npm', 'run', 'dev'] });
  assert.deepEqual(splitCommandLine('node "my script.js" --x=1'), {
    ok: true,
    tokens: ['node', 'my script.js', '--x=1'],
  });
  assert.deepEqual(splitCommandLine("sh -c 'echo hi'"), {
    ok: true,
    tokens: ['sh', '-c', 'echo hi'],
  });
  assert.deepEqual(splitCommandLine('  npm   run   dev  '), { ok: true, tokens: ['npm', 'run', 'dev'] });
  assert.equal(splitCommandLine('npm "oops').ok, false, '引号不闭合要报错，不能猜');
});

await check('splitExplicitArgs：给了 args 时 command 不再拆分，参数原样保留（含 shell 元字符）', () => {
  // 这一条是"带 -c 脚本的诊断条目"那类需求的核心：一行命令解析不了 `|`，
  // 只有显式数组能让 `Get-ChildItem | Select-Object Name` 原样到达 powershell。
  assert.deepEqual(
    splitExplicitArgs('powershell', ['-NoProfile', '-Command', 'Get-ChildItem | Select-Object Name']),
    { ok: true, tokens: ['powershell', '-NoProfile', '-Command', 'Get-ChildItem | Select-Object Name'] },
  );
  assert.deepEqual(splitExplicitArgs('python', ['-c', 'print("hi")']), {
    ok: true,
    tokens: ['python', '-c', 'print("hi")'],
  });
  // 带空白路径不需要再加引号——数组本身就是边界
  assert.deepEqual(splitExplicitArgs('node', ['C:/My Dir/a.js']), {
    ok: true,
    tokens: ['node', 'C:/My Dir/a.js'],
  });
  // command 带空格 = 调用方把"程序 + 参数"混写了，不猜
  const mixed = splitExplicitArgs('powershell -NoProfile', ['-c', 'x']);
  assert.equal(mixed.ok, false);
  assert.match(mixed.message, /只能是一个程序名/);
  assert.equal(splitExplicitArgs('  ', ['x']).ok, false, '空 command 要拒绝');
  assert.equal(splitExplicitArgs('node', ['a\u0000b']).ok, false, '参数里的控制字符要拒绝');
});

await check('deriveId：纯中文标签派生出 task-<散列>，稳定且互不相撞', () => {
  const a = deriveId('诊断：锁与进程', new Set());
  const b = deriveId('构建', new Set());
  assert.match(a, /^task-[0-9a-f]{6}$/u, `期望 task-<hash>，实际 ${a}`);
  assert.match(b, /^task-[0-9a-f]{6}$/u);
  assert.notEqual(a, b, '两个不同的纯中文标签不该都落到 task');
  // 稳定性：同一条标签在任何项目里派生同一个 id
  assert.equal(deriveId('诊断：锁与进程', new Set()), a);
  // ASCII 标签行为不变
  assert.equal(deriveId('构建 (debug)', new Set()), 'debug');
  assert.equal(deriveId('Web Dev!', new Set()), 'web-dev');
  // 撞了仍然追加序号
  const taken = new Set([a]);
  assert.equal(deriveId('诊断：锁与进程', taken), `${a}-2`);
});

await check('insertTaskIntoManifestText：追加 task 且原样保留注释与已有条目', () => {
  const text = [
    '{',
    '  // 手写的注释要留着',
    '  "version": "2.0.0",',
    '  "tasks": [',
    '    { "label": "a", "command": "node", "args": ["-v"] }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const result = insertTaskIntoManifestText(text, {
    label: 'b',
    command: 'npm',
    args: ['run', 'dev'],
    id: 'b',
  });
  assert.equal(result.ok, true);
  const parsed = JSON.parse(stripJsonComments(result.text));
  assert.equal(parsed.tasks.length, 2);
  assert.deepEqual(parsed.tasks[1], { label: 'b', command: 'npm', args: ['run', 'dev'], id: 'b' });
  assert.ok(result.text.includes('// 手写的注释要留着'), '注释不能被抹掉');
  assert.ok(result.text.includes('"-v"'), '已有条目要原样保留');
});

await check('insertTaskIntoManifestText：空 tasks / 没有 tasks 键 / 坏清单', () => {
  const empty = insertTaskIntoManifestText('{\n  "tasks": []\n}', { label: 'x', command: 'node' });
  assert.equal(empty.ok, true);
  assert.equal(JSON.parse(stripJsonComments(empty.text)).tasks.length, 1);

  const noTasks = insertTaskIntoManifestText('{\n  "version": "2.0.0"\n}', {
    label: 'x',
    command: 'node',
  });
  assert.equal(noTasks.ok, true);
  const parsedNoTasks = JSON.parse(stripJsonComments(noTasks.text));
  assert.equal(parsedNoTasks.version, '2.0.0', '原有字段不能丢');
  assert.equal(parsedNoTasks.tasks.length, 1);

  // 末尾挂着行注释时（收空白会把逗号卷进注释里），要能换位置插成功
  const trailingComment = insertTaskIntoManifestText(
    '{\n  "tasks": [\n    { "label": "a", "command": "node" } // 末尾注释\n  ]\n}',
    { label: 'b', command: 'node' },
  );
  assert.equal(trailingComment.ok, true);
  assert.equal(JSON.parse(stripJsonComments(trailingComment.text)).tasks.length, 2);

  assert.equal(insertTaskIntoManifestText('{ tasks: ', { label: 'x', command: 'node' }).ok, false);
});

await check('removeTaskFromManifestText：删任务、清悬空 buttons[]、注释保留', () => {
  const text = [
    '{',
    '  // 手写注释',
    '  "tasks": [',
    '    { "label": "a", "id": "a", "command": "node" },',
    '    { "label": "b", "id": "b", "command": "node" },',
    '    { "label": "c", "id": "c", "command": "node" }',
    '  ],',
    '  "buttons": [',
    '    { "entry": "b", "icon": "eye" },',
    '    { "entry": "c", "icon": "play" }',
    '  ]',
    '}',
    '',
  ].join('\n');

  const middle = removeTaskFromManifestText(text, 'b');
  assert.equal(middle.ok, true);
  const parsedMiddle = JSON.parse(stripJsonComments(middle.text));
  assert.deepEqual(parsedMiddle.tasks.map((task) => task.id), ['a', 'c']);
  assert.deepEqual(parsedMiddle.buttons.map((button) => button.entry), ['c'], '悬空的按钮声明要一起清掉');
  assert.ok(middle.text.includes('// 手写注释'), '注释要保留');

  const last = removeTaskFromManifestText(text, 'c');
  assert.deepEqual(JSON.parse(stripJsonComments(last.text)).tasks.map((t) => t.id), ['a', 'b']);
  const first = removeTaskFromManifestText(text, 'a');
  assert.deepEqual(JSON.parse(stripJsonComments(first.text)).tasks.map((t) => t.id), ['b', 'c']);

  const single = removeTaskFromManifestText(
    '{ "tasks": [ { "label": "x", "id": "x", "command": "node" } ] }',
    'x',
  );
  assert.equal(single.ok, true);
  assert.equal(JSON.parse(stripJsonComments(single.text)).tasks.length, 0);

  assert.equal(removeTaskFromManifestText(text, 'nope').ok, false, '不存在的 id 要报错');
  assert.equal(removeTaskFromManifestText('{ broken', 'x').ok, false, '坏清单要拒绝');
});

/* ── 完整样例（需求里给的那一份） ── */

await check('需求给的完整样例能读能解析', () => {
  const document = {
    version: '2.0.0',
    inputs: [{ id: 'mode', type: 'pickString', options: ['dev', 'web', 'release'], default: 'web' }],
    tasks: [
      {
        label: 'demo · web',
        id: 'demo/web',
        type: 'shell',
        command: 'python',
        args: ['start_server_web.py', '--mode', '${input:mode}'],
        options: { cwd: '${workspaceFolder}' },
        isBackground: true,
        problemMatcher: {
          background: {
            activeOnStart: true,
            beginsPattern: '·',
            endsPattern: 'server ready at (http://\\S+)',
          },
        },
        serverReadyAction: {
          action: 'openExternally',
          pattern: 'server ready at (http://\\S+)',
          uriFormat: '%s',
        },
        presentation: { panel: 'dedicated', reveal: 'always', clear: true },
      },
    ],
    buttons: [{ entry: 'demo/web', icon: 'eye', pane: 'float' }],
  };
  const { document: coerced, warnings } = coerceDocument(document);
  assert.deepEqual(warnings, []);
  // 项目根要用真实存在的绝对路径：'D:/demo' 在 POSIX 上不是绝对路径，
  // resolve 之后会变成 $PWD/D:/demo，断言只在 Windows 上碰巧成立。
  const root = mkdtempSync(join(tmpdir(), 'run-deck-sample-'));
  const entries = resolveEntries(root, coerced);
  // resolveEntries 把路径统一成正斜杠，比较前也要归一化，否则 Windows 上必然不等。
  const slashes = (value) => String(value).replace(/\\/g, '/');
  assert.equal(entries[0]?.id, 'demo/web');
  assert.equal(slashes(entries[0]?.cwd), slashes(root));
  assert.deepEqual(entries[0]?.args, ['start_server_web.py', '--mode', 'web']);
});

/* ── 从磁盘读一个真实样例 ── */

await check('磁盘上的样例 manifest 能被读完', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    '// comment\n' +
      JSON.stringify({
        version: '2.0.0',
        tasks: [{ label: 't', id: 't', command: 'echo', args: ['hi'], isBackground: true }],
        buttons: [{ entry: 't', icon: 'eye' }],
      }),
    'utf8',
  );
  const { project } = await loadProject(dir);
  assert.equal(project.entries.length, 1);
  assert.equal(project.entries[0]?.id, 't');
  assert.equal(project.configFile, join(dir, '.dsh', 'run-deck', 'run.json'));
  assert.deepEqual(project.warnings, []);
});

await check('清单还在旧位置 .dsh/run.json：照常读写并告警；新旧并存时以新位置为准', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-legacy-'));
  mkdirSync(join(dir, '.dsh'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'old', id: 'old', command: 'node', args: ['old.js'] }],
    }),
    'utf8',
  );

  const legacy = await loadProject(dir);
  assert.equal(legacy.project.configFile, join(dir, '.dsh', 'run.json'), '旧位置仍是可读的清单');
  assert.deepEqual(legacy.project.entries.map((entry) => entry.id), ['old']);
  assert.ok(
    legacy.project.warnings.some((warning) => warning.includes('旧位置')),
    `要有"挪到新位置"的告警：${legacy.project.warnings.join(' | ')}`,
  );

  // 新旧并存：新位置赢，旧位置只是没人再去读的孤儿（不合并、不删除）
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'new', id: 'new', command: 'node', args: ['new.js'] }],
    }),
    'utf8',
  );
  const both = await loadProject(dir);
  assert.equal(both.project.configFile, join(dir, '.dsh', 'run-deck', 'run.json'));
  assert.deepEqual(both.project.entries.map((entry) => entry.id), ['new']);
});

/* ================================================================== *
 * 第 3 步：事件钩子（problemMatcher.background / serverReadyAction / onReady）
 * ================================================================== */

/** 造一组测试条目：demo/web（就绪 → 接 demo/desktop）、a↔b 成环、无钩子的一条。 */
function fixture() {
  const { document } = coerceDocument({
    inputs: [{ id: 'mode', type: 'pickString', options: ['dev', 'web'], default: 'web' }],
    tasks: [
      {
        label: 'web',
        id: 'demo/web',
        command: 'python',
        args: ['start_server_web.py'],
        isBackground: true,
        problemMatcher: {
          background: {
            activeOnStart: true,
            beginsPattern: '·',
            endsPattern: 'server ready at (http://\\S+)',
          },
        },
        serverReadyAction: {
          action: 'openExternally',
          pattern: 'server ready at (http://\\S+)',
          uriFormat: '%s',
        },
        onReady: 'demo/desktop',
      },
      {
        label: 'desktop',
        id: 'demo/desktop',
        command: 'python',
        args: ['start_server_desktop.py'],
        isBackground: true,
        problemMatcher: {
          background: {
            activeOnStart: true,
            beginsPattern: '·',
            endsPattern: 'starting the desktop shell: (\\S+)',
          },
        },
      },
      {
        label: 'no hooks',
        id: 'demo/plain',
        command: 'echo',
      },
      {
        label: 'cycle a',
        id: 'cycle/a',
        command: 'echo',
        onReady: 'cycle/b',
      },
      {
        label: 'cycle b',
        id: 'cycle/b',
        command: 'echo',
        onReady: 'cycle/a',
      },
    ],
  });
  const entries = resolveEntries('D:/demo', document);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    entries,
    get: (id) => {
      const entry = byId.get(id);
      if (entry === undefined) throw new Error(`fixture 里没有 ${id}`);
      return entry;
    },
  };
}

await check('beginsPattern 未命中时，endsPattern 不生效', () => {
  const fx = fixture();
  const state = initialHookState(false); // activeOnStart: false → 要等 beginsPattern
  const outcome = observeLine(state, fx.get('demo/web'), 'server ready at http://x/', fx.entries);
  assert.equal(outcome.becameReady, false);
  assert.equal(outcome.state.began, false, 'beginsPattern 没出现就不该开始匹配');
  assert.equal(outcome.open, undefined);
});

await check('beginsPattern 命中后，同一句 endsPattern 就 ready', () => {
  const fx = fixture();
  let state = initialHookState(false);
  state = observeLine(state, fx.get('demo/web'), '· starting', fx.entries).state;
  const outcome = observeLine(state, fx.get('demo/web'), '✓ server ready at http://localhost:5180/', fx.entries);
  assert.equal(outcome.becameReady, true);
  assert.equal(outcome.state.ready, true);
  assert.equal(outcome.state.url, 'http://localhost:5180/');
});

await check('activeOnStart:true 时进程一起来就算已开始', () => {
  const fx = fixture();
  const state = initialHookState(true);
  assert.equal(state.began, true);
  const outcome = observeLine(state, fx.get('demo/web'), 'server ready at http://l:1/', fx.entries);
  assert.equal(outcome.becameReady, true);
});

await check('serverReadyAction 在 ready 时被触发一次，且 uriFormat 生效', () => {
  const fx = fixture();
  const state = initialHookState(true);
  const outcome = observeLine(state, fx.get('demo/web'), 'server ready at http://localhost:5180/', fx.entries);
  assert.deepEqual(outcome.open, {
    action: 'openExternally',
    uri: 'http://localhost:5180/',
    captured: 'http://localhost:5180/',
  });
  // 第二次同样的 ready 行：不再触发
  const again = observeLine(outcome.state, fx.get('demo/web'), 'server ready at http://l:1/', fx.entries);
  assert.equal(again.open, undefined);
  assert.equal(again.state.opened, true);
});

await check('uriFormat 把 URL 填进模板', () => {
  const target = resolveServerReady(
    { pattern: 'x', uriFormat: 'http://localhost:9229/json/list?url=%s' },
    'http://localhost:5180/',
  );
  assert.equal(target?.uri, 'http://localhost:9229/json/list?url=http://localhost:5180/');
});

await check('uriFormat 缺省时原样打开抓到的地址', () => {
  const target = resolveServerReady({ pattern: 'x' }, 'http://localhost:5180/');
  assert.equal(target?.uri, 'http://localhost:5180/');
});

await check('没有 serverReadyAction 时不产生 open', () => {
  const fx = fixture();
  const outcome = observeLine(initialHookState(true), fx.get('demo/desktop'), 'starting the desktop shell: D:/x.exe', fx.entries);
  assert.equal(outcome.becameReady, true);
  assert.equal(outcome.open, undefined);
});

await check('onReady 只接受 entry id，解析成功时给出目标 entry', () => {
  const fx = fixture();
  const outcome = observeLine(initialHookState(true), fx.get('demo/web'), 'server ready at http://l:1/', fx.entries);
  assert.equal(outcome.chainTo?.id, 'demo/desktop');
});

await check('onReady 触发一次后不再重复', () => {
  const fx = fixture();
  const state = initialHookState(true);
  const first = observeLine(state, fx.get('demo/web'), 'server ready at http://l:1/', fx.entries);
  const second = observeLine(first.state, fx.get('demo/web'), 'server ready at http://l:2/', fx.entries);
  assert.equal(second.chainTo, undefined);
  assert.equal(second.open, undefined);
});

await check('onReady 不接受命令（带空白/shell 元字符）', () => {
  const fx = fixture();
  for (const bad of ['demo/desktop --force', 'demo/desktop; rm -rf /', 'npm run dev', 'demo/desktop && echo']) {
    const result = resolveOnReady(bad, fx.entries);
    assert.equal(result.ok, false, `应当拒绝：${bad}`);
    if (!result.ok) assert.ok(result.reason.includes('只能是 entry id'), result.reason);
  }
});

await check('onReady 指向不存在的 id 时报错并列出可用 id', () => {
  const fx = fixture();
  const result = resolveOnReady('ghost', fx.entries);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.reason.includes('ghost'));
    assert.ok(result.reason.includes('demo/web'));
  }
});

await check('onReady **不**回落按 label 匹配（label 可重名，不能当接口）', () => {
  const { document } = coerceDocument({ tasks: [{ label: 'web', command: 'x', onReady: 'web' }] });
  const entries = resolveEntries('D:/p', document);
  // label 'web' 派生出的 id 是 'web'，这里恰好相等；换一个 label≠id 的情形：
  const { document: d2 } = coerceDocument({ tasks: [{ label: 'Web App', id: 'w', command: 'x', onReady: 'Web App' }] });
  const entries2 = resolveEntries('D:/p', d2);
  const result = resolveOnReady('Web App', entries2);
  assert.equal(result.ok, false, '不该用 label 当接口');
});

await check('onReady 成环时跳过（A→B→A 不会互相拉起）', () => {
  const fx = fixture();
  assert.equal(wouldCycle('cycle/a', 'cycle/b', fx.entries), true);
  assert.equal(wouldCycle('demo/web', 'demo/desktop', fx.entries), false);
  // 环的条目走完整个链路：就绪了，但不该拉起对方
  const outcome = observeLine(initialHookState(true), fx.get('cycle/a'), 'anything', fx.entries);
  assert.equal(outcome.chainTo, undefined);
});

await check('onReady 指向自己时也当环处理', () => {
  const { document } = coerceDocument({ tasks: [{ label: 's', id: 's', command: 'x', onReady: 's' }] });
  const entries = resolveEntries('D:/p', document);
  assert.equal(wouldCycle('s', 's', entries), true);
});

await check('没有 problemMatcher.background 的条目不做就绪判定', () => {
  const fx = fixture();
  const outcome = observeLine(initialHookState(true), fx.get('demo/plain'), 'anything', fx.entries);
  assert.equal(outcome.becameReady, false);
  assert.equal(outcome.open, undefined);
  assert.equal(outcome.chainTo, undefined);
  // 早先这里每行都带 note，调用方按告警记日志 → 没配 pattern 的条目每 800ms 刷一条噪音。
  assert.equal(outcome.note, undefined, '没配 pattern 是合法状态，不该每行都告警');
});

await check('只写 endsPattern（create 的默认形态）不告警，第一行命中就 ready', () => {
  const { document } = coerceDocument({
    tasks: [
      {
        label: 'nowarn',
        id: 'nowarn',
        command: 'x',
        problemMatcher: { background: { endsPattern: 'ready at (\\S+)' } },
      },
    ],
  });
  const entries = resolveEntries('D:/p', document);
  const outcome = observeLine(initialHookState(false), entries[0], 'ready at http://localhost:5180/', entries);
  assert.equal(outcome.becameReady, true);
  assert.equal(outcome.state.began, true);
  assert.equal(outcome.note, undefined, '缺 beginsPattern 是合法写法，不是"无法编译"');
});

await check('beginsPattern 不可编译时从下一行起都认（否则永远不 ready）', () => {
  const { document } = coerceDocument({
    tasks: [
      {
        label: 'bad',
        id: 'bad',
        command: 'x',
        problemMatcher: { background: { beginsPattern: 'server (ready at', endsPattern: 'ready' } },
      },
    ],
  });
  const entries = resolveEntries('D:/p', document);
  const outcome = observeLine(initialHookState(false), entries[0], 'ready', entries);
  assert.equal(outcome.becameReady, true);
  assert.ok(outcome.note !== undefined && outcome.note.includes('无法编译'));
});

await check('endsPattern 不可编译时永远不就绪，不抛错', () => {
  const { document } = coerceDocument({
    tasks: [
      {
        label: 'bad2',
        id: 'bad2',
        command: 'x',
        problemMatcher: { background: { endsPattern: 'ready at (http://' } },
      },
    ],
  });
  const entries = resolveEntries('D:/p', document);
  const outcome = observeLine(initialHookState(true), entries[0], 'ready at http://x', entries);
  assert.equal(outcome.becameReady, false);
});

await check('真实样例 demo/web 跑完整链路：begins → ready → open + chain', () => {
  const fx = fixture();
  let state = initialHookState(false);
  state = observeLine(state, fx.get('demo/web'), '· checking prerequisites', fx.entries).state;
  assert.equal(state.began, true);
  const outcome = observeLine(state, fx.get('demo/web'), '✓ server ready at http://localhost:5180/', fx.entries);
  assert.equal(outcome.becameReady, true);
  assert.equal(outcome.open?.uri, 'http://localhost:5180/');
  assert.equal(outcome.chainTo?.id, 'demo/desktop');
  assert.equal(outcome.state.ready, true);
  assert.equal(outcome.state.opened, true);
  assert.equal(outcome.state.chained, true);
});


/* ================================================================== *
 * 第 4 步：外部按 id 调用（run-deck 工具的参数分发）
 * ================================================================== */

/** 测试替身：记录被调用了什么，不真的起进程（run/stop/rerun 现在是异步的）。 */
function fakeHost(entries) {
  const calls = [];
  return {
    calls,
    host: {
      listEntries: () => entries,
      run: async (projectRoot, entryId, inputValues, env) => {
        calls.push({ kind: 'run', projectRoot, entryId, ...(env !== undefined ? { env } : {}) });
        return { ok: true, runId: 'run-1', label: 'l', status: 'running' };
      },
      stop: async (runId) => {
        calls.push({ kind: 'stop', runId });
        return { ok: true, runId, label: 'l', status: 'exited', entryId: 'demo/web' };
      },
      rerun: async (runId) => {
        calls.push({ kind: 'rerun', runId });
        return { ok: true, runId: 'run-2', label: 'l', status: 'running', entryId: 'demo/web' };
      },
    },
  };
}

/**
 * 假宿主运行时：`ctx.subprocess`（真 PTY 的执行缝）+ 打开地址。
 *
 * 执行现在**真的会开一条 PTY**（见 src/exec.ts），所以"能跑起来"的测试必须给
 * 执行缝一个替身；同时它也是"点按钮 → 开 PTY → cmd /c 命令行 → SIGINT 停"这条
 * 链路的离线证据。
 *
 * 可选参数都只为测少数分支：spawnError（起不来）、signalError（SIGINT 投不到）、
 * readText（喂给钩子的输出）、exitCode/exitSignal（进程结算）、noShell（问不到 shell）、
 * platform（默认 windows）。
 */
function fakeRuntime(options = {}) {
  const calls = { spawn: [], write: [], signal: [], terminate: [], opened: [], activity: 0 };
  const listeners = new Set();
  const output = {
    setEncoding() {},
    on(event, listener) {
      if (event === 'data') listeners.add(listener);
      return output;
    },
    off(event, listener) {
      if (event === 'data') listeners.delete(listener);
      return output;
    },
    emit(chunk) {
      for (const listener of listeners) listener(chunk);
    },
  };
  const outcome = Promise.withResolvers();
  // `doneError`：模拟真实现里 `handle.done` 被拒绝（PTY 根本起不来，例如 shell 缺失）。
  // 用定时器而不是同步 reject，避免在调用方挂上处理之前就成了 unhandled rejection。
  if (options.doneError !== undefined) {
    setTimeout(() => outcome.reject(new Error(options.doneError)), 10);
  }
  const handle = {
    pid: options.pid ?? 4242,
    output,
    done: outcome.promise,
    write: async (data) => {
      calls.write.push(data);
    },
    resize: async () => {},
    inspectForeground: async () => ({ processGroupId: options.pid ?? 4242, inputWaiting: false }),
    inspectActivity: async () => {
      calls.activity += 1;
      return { state: 'idle', revision: 0 };
    },
    signalForeground: async (signal) => {
      calls.signal.push(signal);
      if (options.signalError !== undefined) throw new Error(options.signalError);
      return options.pid ?? 4242;
    },
    terminate: async () => {
      calls.terminate.push(true);
      outcome.resolve({ exitCode: options.exitCode ?? null, signal: options.exitSignal ?? 'SIGTERM' });
    },
  };
  const subprocess = {
    terminalEnvironment: async () => {
      if (options.noShell === true) return { platform: options.platform ?? 'windows' };
      return {
        platform: options.platform ?? 'windows',
        defaultShell: options.platform === 'posix' ? '/bin/sh' : 'C:/Windows/system32/cmd.exe',
      };
    },
    resolveExecutable: async (command) => command,
    spawnTerminal: async (spec) => {
      calls.spawn.push(spec);
      if (options.spawnError !== undefined) throw new Error(options.spawnError);
      // 真实现是流式的；测试里由用例自己 `feed()` 喂输出。
      return handle;
    },
  };
  return {
    calls,
    handle,
    output,
    subprocess,
    /** 让这条 PTY "打出一行"。 */
    feed: (text) => output.emit(text),
    /** 让这条 PTY 的顶层进程结算（脚本自己退出）。 */
    exit: (exitCode = 0, signal = null) => outcome.resolve({ exitCode, signal }),
    ctx: {
      get: (name) => {
        if (name === 'subprocess') return subprocess;
        // 模拟"会话的 cwd 也是项目来源"：`projectRoots()` 从 sessions.list() 收根目录。
        if (name === 'sessions' && Array.isArray(options.sessionCwds)) {
          return { list: () => options.sessionCwds.map((cwd) => ({ header: { cwd } })) };
        }
        return undefined;
      },
    },
  };
}

/**
 * 一次 spawn 真正要执行的那条命令行。
 *
 * Windows 上它是写在临时 `.bat` 里的（见 exec.ts 的说明：直接当 argv 交给 node-pty，
 * 内层引号会被转义成 `\"` 抵达子进程）；POSIX 上就是 argv 的最后一段。测试只关心
 * "命令与参数拼成什么"，所以从这里取，两种形态都能读。
 */
function commandLineOf(spec) {
  const tail = spec.argv.at(-1);
  if (!tail.endsWith('.bat')) return tail;
  return readFileSync(tail, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => line.length > 0 && !line.startsWith('@echo') && !line.startsWith('exit /b'))
    .join('\n');
}

const ENTRIES = [
  { projectRoot: 'D:/demo', entryId: 'demo/web' },
  { projectRoot: 'D:/demo', entryId: 'demo/desktop' },
  { projectRoot: 'D:/Sample', entryId: 'sample/desktop' },
];

await check('工具名是 run-deck', async () => {
  assert.equal(TOOL_NAME, 'run-deck');
});

await check('工具描述：必须点名插件才认领，create 是明确的新建入口', async () => {
  assert.ok(TOOL_DESCRIPTION.includes('dsh-run-deck'));
  assert.ok(TOOL_DESCRIPTION.includes('运行配置'));
  assert.ok(TOOL_DESCRIPTION.includes('ONLY when the user explicitly names this plugin'));
  assert.ok(TOOL_DESCRIPTION.includes('NOT a request for this tool'));
  assert.ok(TOOL_DESCRIPTION.includes('create adds a new launch button'));
  assert.ok(
    !TOOL_DESCRIPTION.includes('this tool never accepts a free-form command'),
    '不能再写和 create 矛盾的「本工具从不接受自由命令」',
  );
});

await check('action=run 按 entry_id 精确定位并发起', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'run', entry_id: 'demo/web' }, fake.host);
  assert.equal(result.ok, true);
  assert.equal(result.entry_id, 'demo/web');
  assert.equal(result.run_id, 'run-1');
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0], { kind: 'run', projectRoot: 'D:/demo', entryId: 'demo/web' });
});

await check('action=run 缺 entry_id 时报错，不发起任何调用', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'run' }, fake.host);
  assert.equal(result.ok, false);
  assert.match(result.message, /entry_id/);
  assert.equal(fake.calls.length, 0);
});

await check('action=run 的未知 id 被拒绝，不发起任何调用', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'run', entry_id: 'ghost' }, fake.host);
  assert.equal(result.ok, false);
  assert.match(result.message, /ghost/);
  assert.equal(fake.calls.length, 0);
});

await check('工具**不接受**自由命令：entry_id 里的命令形态被当未知 id 拒绝', async () => {
  const fake = fakeHost(ENTRIES);
  for (const bad of ['python x.py', 'python x.py && echo hi', 'npm run dev', '"])']) {
    const result = await dispatchToolArgs({ action: 'run', entry_id: bad }, fake.host);
    assert.equal(result.ok, false, `应当拒绝：${bad}`);
    assert.equal(fake.calls.length, 0, `不该发起调用：${bad}`);
  }
});

await check('工具**不**回落按 label 匹配（label 可重名，不能当接口）', async () => {
  const fake = fakeHost([{ projectRoot: 'D:/demo', entryId: 'demo/web' }]);
  // label 'demo · web' 与 id 不同，不能当 entry_id 用
  const result = await dispatchToolArgs({ action: 'run', entry_id: 'demo · web' }, fake.host);
  assert.equal(result.ok, false);
  assert.equal(fake.calls.length, 0);
});

await check('action=stop 用 run_id，并发起 stop', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'stop', run_id: 'run-1' }, fake.host);
  assert.equal(result.ok, true);
  assert.deepEqual(fake.calls[0], { kind: 'stop', runId: 'run-1' });
});

await check('action=rerun 用 run_id，并发起 rerun', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'rerun', run_id: 'run-1' }, fake.host);
  assert.equal(result.ok, true);
  assert.equal(result.run_id, 'run-2', 'rerun 返回新 runId');
  assert.deepEqual(fake.calls[0], { kind: 'rerun', runId: 'run-1' });
});

await check('stop/rerun 缺 run_id 时报错，不发起任何调用', async () => {
  for (const action of ['stop', 'rerun']) {
    const fake = fakeHost(ENTRIES);
    const result = await dispatchToolArgs({ action }, fake.host);
    assert.equal(result.ok, false);
    assert.match(result.message, /run_id/);
    assert.equal(fake.calls.length, 0);
  }
});

await check('未知 action 与缺 action 都报错', async () => {
  const fake = fakeHost(ENTRIES);
  assert.equal((await dispatchToolArgs({ action: 'explode' }, fake.host)).ok, false);
  assert.equal((await dispatchToolArgs({}, fake.host)).ok, false);
  assert.equal(fake.calls.length, 0);
});

await check('action 前后的空白被裁掉', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: '  run  ', entry_id: ' demo/web ' }, fake.host);
  assert.equal(result.ok, true);
  assert.deepEqual(fake.calls[0], { kind: 'run', projectRoot: 'D:/demo', entryId: 'demo/web' });
});

await check('manager 调用失败时把原因带回，不假装成功', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.run = () => ({ ok: false, message: '已经有一个进行中的运行' });
  const result = await dispatchToolArgs({ action: 'run', entry_id: 'demo/web' }, fake.host);
  assert.equal(result.ok, false);
  assert.match(result.message, /已经有一个进行中的运行/);
});

await check('成功返回体只用下划线字段名（模型侧是 snake_case）', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'run', entry_id: 'demo/web' }, fake.host);
  const keys = Object.keys(result);
  for (const key of keys) assert.ok(!/[A-Z]/u.test(key), `不该出现驼峰键：${key}`);
  assert.ok(keys.includes('entry_id'));
  assert.ok(keys.includes('run_id'));
});

/* ── action=create：agent 帮用户加启动按钮的那条路（与「+」面板同一条链路） ── */

await check('action=create 落进 create 调用（label+command+project_root）', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.create = async (projectRoot, input) => {
    fake.calls.push({ kind: 'create', projectRoot, input });
    return { ok: true, entryId: 'dev-server' };
  };
  const result = await dispatchToolArgs(
    { action: 'create', label: 'dev server', command: 'npm run dev', project_root: 'D:/demo', is_background: true, ready_pattern: 'http://\\\\S+' },
    fake.host,
  );
  assert.equal(result.ok, true);
  assert.equal(result.entry_id, 'dev-server');
  assert.deepEqual(fake.calls[0], {
    kind: 'create',
    projectRoot: 'D:/demo',
    input: { label: 'dev server', command: 'npm run dev', isBackground: true, readyPattern: 'http://\\\\S+' },
  });
});

await check('action=create 缺 project_root 时用会话 cwd，再缺才报错', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.create = async (projectRoot) => {
    fake.calls.push({ kind: 'create', projectRoot });
    return { ok: true, entryId: 'x' };
  };
  fake.host.sessionCwd = () => 'D:/demo';
  const result = await dispatchToolArgs(
    { action: 'create', label: 'l', command: 'echo hi' },
    fake.host,
  );
  assert.equal(result.ok, true);
  assert.equal(fake.calls[0].projectRoot, 'D:/demo');
  // 连会话 cwd 都没有 → 明确报错，不猜
  const noCwd = fakeHost(ENTRIES);
  noCwd.host.create = async () => ({ ok: true, entryId: 'x' });
  const refused = await dispatchToolArgs({ action: 'create', label: 'l', command: 'echo hi' }, noCwd.host);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /project_root/);
});

await check('action=create 缺 label/command 时报错，不发起调用', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.create = async () => ({ ok: true, entryId: 'x' });
  const noLabel = await dispatchToolArgs({ action: 'create', command: 'echo hi' }, fake.host);
  assert.equal(noLabel.ok, false);
  assert.match(noLabel.message, /label/);
  const noCommand = await dispatchToolArgs({ action: 'create', label: 'l' }, fake.host);
  assert.equal(noCommand.ok, false);
  assert.match(noCommand.message, /command/);
  assert.equal(fake.calls.length, 0, '缺必填项时不该发起 create 调用');
});

await check('action=create 失败时把原因（含 hint）带回，不假装成功', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.create = async () => ({ ok: false, message: '工作目录不存在：D:/nope', hint: '填项目里已有的目录' });
  const result = await dispatchToolArgs(
    { action: 'create', label: 'l', command: 'echo hi', project_root: 'D:/demo' },
    fake.host,
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /工作目录不存在/);
  assert.match(result.message, /填项目里已有的目录/);
});

await check('宿主面没提供 create 时 action=create 明确拒绝（老测试替身不悄悄降级）', async () => {
  const fake = fakeHost(ENTRIES); // host.create 不存在
  const result = await dispatchToolArgs(
    { action: 'create', label: 'l', command: 'echo hi', project_root: 'D:/demo' },
    fake.host,
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /create/);
});

await check('createToolEntry：把 manager 的 `entry` 映射成 entryId 并钉条（字段名陷阱）', async () => {
  const calls = [];
  const okManager = {
    createTask: async (projectRoot, input) => {
      calls.push({ kind: 'create', projectRoot, input });
      return { ok: true, entry: 'dev-server', projectRoot };
    },
    setButtonOverride: async (entry, override) => {
      calls.push({ kind: 'pin', entry, override });
      return { ok: true, entry };
    },
  };
  const result = await createToolEntry(okManager, 'D:/demo', { label: 'dev', command: 'npm run dev' });
  assert.deepEqual(result, { ok: true, entryId: 'dev-server' });
  assert.deepEqual(calls.map((c) => c.kind), ['create', 'pin']);
  assert.deepEqual(calls[1], { kind: 'pin', entry: 'dev-server', override: { pinned: true } });
});

await check('createToolEntry：钉条失败不推翻"条目已建成"，把原因带回', async () => {
  const failPin = {
    createTask: async () => ({ ok: true, entry: 'dev-server', projectRoot: 'D:/demo' }),
    setButtonOverride: async () => ({ ok: false, code: 'FS', message: '写不了本地覆盖文件' }),
  };
  const result = await createToolEntry(failPin, 'D:/demo', { label: 'dev', command: 'npm run dev' });
  assert.equal(result.ok, true);
  assert.equal(result.entryId, 'dev-server');
  assert.match(result.message, /钉到按钮条失败/);
});

await check('createToolEntry：manager 拒绝时原样带回（不钉条）', async () => {
  let pinned = false;
  const reject = {
    createTask: async () => ({ ok: false, code: 'BAD', message: '缺命令' }),
    setButtonOverride: async () => { pinned = true; return { ok: true, entry: 'x' }; },
  };
  const result = await createToolEntry(reject, 'D:/demo', { label: 'dev', command: ' ' });
  assert.equal(result.ok, false);
  assert.match(result.message, /缺命令/);
  assert.equal(pinned, false, '没建成就不该写 layout.json');
});

await check('createToolEntry：manager 返回 ok 但没给 id 时报错（不静默变成 undefined）', async () => {
  const noId = {
    createTask: async () => ({ ok: true, projectRoot: 'D:/demo' }),
    setButtonOverride: async () => ({ ok: true }),
  };
  const result = await createToolEntry(noId, 'D:/demo', { label: 'dev', command: 'npm run dev' });
  assert.equal(result.ok, false);
  assert.match(result.message, /没拿到它的 id/);
});

/* ── action=create 的 args / id 入口（"参数被静默丢掉"的回归） ── */

await check('action=create 收 args 数组并原样传给 manager（不再被吞掉）', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.create = async (projectRoot, input) => {
    fake.calls.push({ kind: 'create', projectRoot, input });
    return { ok: true, entryId: 'lock-probe' };
  };
  const result = await dispatchToolArgs(
    {
      action: 'create',
      label: '诊断：锁与进程',
      command: 'powershell',
      args: ['-NoProfile', '-Command', 'Get-ChildItem | Select-Object Name'],
      id: 'lock-probe',
      project_root: 'D:/demo',
    },
    fake.host,
  );
  assert.equal(result.ok, true, String(result.message ?? ''));
  assert.equal(result.entry_id, 'lock-probe');
  const created = fake.calls.find((call) => call.kind === 'create');
  assert.deepEqual(created.input.args, ['-NoProfile', '-Command', 'Get-ChildItem | Select-Object Name']);
  assert.equal(created.input.id, 'lock-probe');
  assert.equal(created.input.command, 'powershell');
});

await check('action=create 的 args 不是字符串数组时报错，不发起调用', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.create = async () => ({ ok: true, entryId: 'x' });
  const result = await dispatchToolArgs(
    { action: 'create', label: 'l', command: 'python', args: ['-c', 1], project_root: 'D:/demo' },
    fake.host,
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /字符串数组/);
  assert.equal(fake.calls.length, 0);
});

/* ── 陌生参数：必须报错，不能静默丢弃 ── */

await check('认不出的参数直接报错（"字段被一口吞掉"的回归）', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs(
    { action: 'run', entry_id: 'demo/web', arguments: ['-c', 'x'] },
    fake.host,
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /arguments/);
  assert.match(result.message, /args/, '应当指路到正确的字段名');
  assert.equal(fake.calls.length, 0, '参数不对就不该发起任何调用');
});

await check('多个陌生参数一起点名报出来', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs(
    { action: 'list', bogus: 1, other: 2 },
    fake.host,
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /bogus/);
  assert.match(result.message, /other/);
});

/* ── action=run 的单次 env ── */

await check('action=run 收 env 并传进 startRun（只影响这一次）', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs(
    { action: 'run', entry_id: 'demo/web', env: { APP_HOME: 'D:/tmp/app', PORT: '5199' } },
    fake.host,
  );
  assert.equal(result.ok, true);
  const run = fake.calls.find((call) => call.kind === 'run');
  assert.deepEqual(run.env, { APP_HOME: 'D:/tmp/app', PORT: '5199' });
});

await check('action=run 不给 env 时不传这个字段（不污染清单语义）', async () => {
  const fake = fakeHost(ENTRIES);
  await dispatchToolArgs({ action: 'run', entry_id: 'demo/web' }, fake.host);
  const run = fake.calls.find((call) => call.kind === 'run');
  assert.equal(run.env, undefined);
});

/* ── action=list / validate：描述里承诺的只读入口 ── */

await check('action=list 列出全部条目、命令行与最近状态（不再是"文档说有、实现里没有"）', async () => {
  const host = {
    listEntries: () => [
      { projectRoot: 'D:/demo', entryId: 'demo/web' },
      { projectRoot: 'D:/demo', entryId: 'demo/desk' },
    ],
    listProjects: () => [
      {
        root: 'D:/demo',
        name: 'demo',
        entries: [
          {
            id: 'demo/web',
            label: '画廊',
            commandLine: 'python server.py --port 5180',
            cwd: 'D:/demo/server',
            isBackground: true,
            readyPattern: 'ready at (http://\\S+)',
          },
          { id: 'demo/desk', label: '桌面', commandLine: 'npm run build', cwd: 'D:/demo', isBackground: false },
        ],
      },
    ],
    listRuns: () => [
      { runId: 'run-old', entryId: 'demo/web', projectRoot: 'D:/demo', status: 'exited', startedAt: 1 },
      { runId: 'run-new', entryId: 'demo/web', projectRoot: 'D:/demo', status: 'running', startedAt: 5 },
    ],
    run: async () => ({ ok: false, message: 'n/a' }),
    stop: async () => ({ ok: false, message: 'n/a' }),
    rerun: async () => ({ ok: false, message: 'n/a' }),
  };
  const result = await dispatchToolArgs({ action: 'list' }, host);
  assert.equal(result.ok, true);
  assert.equal(result.entries.length, 2);
  const web = result.entries.find((entry) => entry.entry_id === 'demo/web');
  assert.equal(web.command_line, 'python server.py --port 5180');
  assert.equal(web.is_background, true);
  assert.equal(web.ready_pattern, 'ready at (http://\\S+)');
  assert.equal(web.status, 'running', '取最近一次 run 的状态');
  assert.equal(web.run_id, 'run-new');
  // 模型看到的那段文字要真的有内容
  const text = renderToolResult(result);
  assert.match(text, /demo\/web/);
  assert.match(text, /python server\.py/);
  assert.match(text, /🔁/);
});

await check('action=validate 把清单告警当重点报出来（手改 JSON 写错的唯一线索）', async () => {
  const host = {
    listEntries: () => [{ projectRoot: 'D:/demo', entryId: 'a' }],
    listProjects: () => [
      { root: 'D:/demo', name: 'demo', entries: [{ id: 'a', label: 'A', commandLine: 'node a.js', cwd: 'D:/demo', isBackground: false }] },
    ],
    listWarnings: () => ['buttons[] 指向不存在的条目「ghost」，已跳过'],
    run: async () => ({ ok: false, message: 'n/a' }),
    stop: async () => ({ ok: false, message: 'n/a' }),
    rerun: async () => ({ ok: false, message: 'n/a' }),
  };
  const result = await dispatchToolArgs({ action: 'validate' }, host);
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, ['buttons[] 指向不存在的条目「ghost」，已跳过']);
  const text = renderToolResult(result);
  assert.match(text, /ghost/);
});

await check('manager.validate：悬空 buttons[] 是"算按钮"时才发现的，体检要把按钮算一遍', async () => {
  const { manager } = await makeManager({
    version: '2.0.0',
    tasks: [{ label: 'web', id: 'web', command: 'python' }],
    buttons: [{ entry: 'web' }, { entry: 'ghost' }],
  });
  const report = manager.validate();
  assert.equal(report.ok, true);
  assert.equal(report.totalEntries, 1);
  assert.ok(
    report.warnings.some((warning) => warning.includes('ghost')),
    `体检要报出悬空按钮，实际：${report.warnings.join(' / ')}`,
  );
});

await check('action=list 支持 project_root 限定范围', async () => {
  const host = {
    listEntries: () => [],
    listProjects: () => [
      { root: 'D:/demo', name: 'demo', entries: [{ id: 'jw', label: 'W', commandLine: 'x', cwd: 'D:/demo', isBackground: false }] },
      { root: 'D:/other', name: 'other', entries: [{ id: 'ow', label: 'O', commandLine: 'y', cwd: 'D:/other', isBackground: false }] },
    ],
    run: async () => ({ ok: false, message: 'n/a' }),
    stop: async () => ({ ok: false, message: 'n/a' }),
    rerun: async () => ({ ok: false, message: 'n/a' }),
  };
  const result = await dispatchToolArgs({ action: 'list', project_root: 'D:/demo' }, host);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].entry_id, 'jw');
});

await check('action=list 在没有 listProjects 的精简宿主上退回 listEntries', async () => {
  const fake = fakeHost(ENTRIES);
  const result = await dispatchToolArgs({ action: 'list' }, fake.host);
  assert.equal(result.ok, true);
  assert.equal(result.entries.length, ENTRIES.length);
  assert.equal(result.entries[0].entry_id, 'demo/web');
});

await check('action=list 一条都没有时说清怎么建，不空着', async () => {
  const fake = fakeHost([]);
  const result = await dispatchToolArgs({ action: 'list' }, fake.host);
  assert.equal(result.ok, true);
  assert.deepEqual(result.entries, []);
  assert.match(result.message, /action=create/);
});

/* ── action=logs 的全文日志 ── */

await check('action=logs 带回 log_file 与读进度；offset 读出正文那一段', async () => {
  const full = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`).join('\n');
  const host = {
    listEntries: () => [],
    run: async () => ({ ok: false, message: 'n/a' }),
    stop: async () => ({ ok: false, message: 'n/a' }),
    rerun: async () => ({ ok: false, message: 'n/a' }),
    getRun: (runId) => ({
      runId,
      entryId: 'demo/web',
      status: 'exited',
      exitCode: 1,
      tail: ['last line only'],
    }),
    readLog: async (runId, offset, maxChars) => ({
      ok: true,
      text: full.slice(offset, offset + maxChars),
      offset,
      nextOffset: Math.min(full.length, offset + maxChars),
      size: full.length,
      file: `D:/data/logs/${runId}.log`,
    }),
  };
  const tail = await dispatchToolArgs({ action: 'logs', run_id: 'run-1', log_chars: 100 }, host);
  assert.equal(tail.ok, true);
  assert.equal(tail.log_file, 'D:/data/logs/run-1.log');
  assert.equal(tail.log_size, full.length);
  assert.equal(tail.log_offset, 0);
  // 不带 offset：正文仍然是尾巴（常见诉求）
  assert.equal(tail.output, 'last line only');

  const mid = await dispatchToolArgs({ action: 'logs', run_id: 'run-1', offset: 500, log_chars: 100 }, host);
  assert.equal(mid.log_offset, 500);
  assert.equal(mid.output, full.slice(500, 600), '带 offset 时正文是该段，不是尾巴');

  // 模型看到的那段文字必须写出"全文日志在哪、还能往下读多少"
  const text = renderToolResult(tail);
  assert.match(text, /log_file: D:\/data\/logs\/run-1\.log/);
  assert.match(text, /offset=/);
  // 读到底时说"已到末尾"，不要让人以为还有
  const end = await dispatchToolArgs({ action: 'logs', run_id: 'run-1', offset: full.length, log_chars: 100 }, host);
  assert.match(renderToolResult(end), /全文日志已读到末尾/);
});

await check('action=logs 读不到全文日志时不假装有：留下说明、尾巴照给', async () => {
  const host = {
    listEntries: () => [],
    run: async () => ({ ok: false, message: 'n/a' }),
    stop: async () => ({ ok: false, message: 'n/a' }),
    rerun: async () => ({ ok: false, message: 'n/a' }),
    getRun: (runId) => ({ runId, entryId: 'demo/web', status: 'exited', exitCode: 1, tail: ['boom'] }),
    readLog: async () => ({ ok: false, message: '读不了全文日志（不存在）' }),
  };
  const result = await dispatchToolArgs({ action: 'logs', run_id: 'run-1' }, host);
  assert.equal(result.ok, true);
  assert.equal(result.output, 'boom', '尾巴不能因此丢掉');
  assert.equal(result.log_file, undefined);
});

/* ── 模型看到的那段文字：必须有 run_id / 退出码 / 输出 ── */

await check('renderToolResult：run 的成功结果带 run_id、命令行与 cwd（早先只回 "[running]"）', () => {
  const text = renderToolResult({
    ok: true,
    action: 'run',
    entry_id: 'demo/web',
    label: 'server',
    run_id: 'run-abc',
    status: 'running',
    project_root: 'D:/demo',
    command_line: 'pnpm vite',
    cwd: 'D:/demo/server',
  });
  assert.match(text, /run_id: run-abc/);
  assert.match(text, /\$ pnpm vite/);
  assert.match(text, /cwd: D:\/demo\/server/);
  assert.match(text, /action=logs/);
});

await check('renderToolResult：create 明说"只写清单、未启动"，不再显示成 [running]', () => {
  const text = renderToolResult({
    ok: true,
    action: 'create',
    entry_id: 'dev-server',
    label: 'dev server',
    project_root: 'D:/demo',
    message: '已写进 D:/demo 的 .dsh/run-deck/run.json',
  });
  assert.match(text, /已创建「dev server」/);
  assert.match(text, /未启动/);
  assert.ok(!/\[running\]/u.test(text));
});

await check('renderToolResult：logs 带退出码与输出正文', () => {
  const text = renderToolResult({
    ok: true,
    action: 'logs',
    entry_id: 'demo/web',
    run_id: 'run-abc',
    status: 'exited',
    exit_code: 1,
    output: 'Error: cannot find module',
    message: '进程已退出，exit=1',
  });
  assert.match(text, /\[exited\]/);
  assert.match(text, /exit_code: 1/);
  assert.match(text, /Error: cannot find module/);
});

await check('action=run 带 project_root：只在那个项目的清单里找（别的目录的对照条目也能跑）', async () => {
  const calls = [];
  const host = {
    listEntries: () => [{ projectRoot: 'D:/demo', entryId: 'demo/web' }],
    findEntry: async (projectRoot, entryId) => {
      calls.push({ kind: 'findEntry', projectRoot, entryId });
      return projectRoot === 'D:/probe' && entryId === 'probe/x'
        ? { projectRoot: 'D:/probe', entryId: 'probe/x' }
        : undefined;
    },
    run: async (projectRoot, entryId) => {
      calls.push({ kind: 'run', projectRoot, entryId });
      return { ok: true, runId: 'run-probe', label: 'probe', status: 'running', projectRoot, entryId, tail: ['started'] };
    },
    stop: async () => ({ ok: false, message: 'n/a' }),
    rerun: async () => ({ ok: false, message: 'n/a' }),
    getRun: () => undefined,
  };
  const result = await dispatchToolArgs(
    { action: 'run', entry_id: 'probe/x', project_root: 'D:/probe' },
    host,
  );
  assert.equal(result.ok, true);
  assert.equal(result.run_id, 'run-probe');
  assert.equal(result.project_root, 'D:/probe');
  assert.equal(result.output, 'started');
  assert.deepEqual(calls[0], { kind: 'findEntry', projectRoot: 'D:/probe', entryId: 'probe/x' });
});

await check('action=run 的未知 id：提示"entry id 只属于某个项目"并让用 project_root', async () => {
  const fake = fakeHost([{ projectRoot: 'D:/demo', entryId: 'demo/web' }]);
  const result = await dispatchToolArgs({ action: 'run', entry_id: 'probe/x' }, fake.host);
  assert.equal(result.ok, false);
  assert.match(result.message, /project_root/);
  assert.match(result.message, /demo\/web/);
});

await check('action=run 带 wait_ms：等进程落地后再返回，退出码与输出一起给', async () => {
  const fake = fakeHost(ENTRIES);
  let reads = 0;
  fake.host.getRun = () => {
    reads += 1;
    return reads === 1
      ? { runId: 'run-1', entryId: 'demo/web', status: 'running', tail: [] }
      : { runId: 'run-1', entryId: 'demo/web', status: 'exited', exitCode: 1, signal: null, tail: ['Error: port 5180 taken'] };
  };
  const result = await dispatchToolArgs(
    { action: 'run', entry_id: 'demo/web', wait_ms: 50 },
    fake.host,
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 1);
  assert.equal(result.output, 'Error: port 5180 taken');
  assert.match(result.message, /已退出/);
  assert.ok(reads >= 2, '应当轮询到落地为止');
});

await check('action=logs 按 run_id 读最近输出；没有输出时也如实说明', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.getRun = (runId) =>
    runId === 'run-1'
      ? { runId, entryId: 'demo/web', label: 'server', status: 'exited', exitCode: 1, signal: null, tail: ['boom'] }
      : undefined;
  const result = await dispatchToolArgs({ action: 'logs', run_id: 'run-1' }, fake.host);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 1);
  assert.equal(result.output, 'boom');
  assert.match(result.message, /已退出/);

  const missing = await dispatchToolArgs({ action: 'logs', run_id: 'run-ghost' }, fake.host);
  assert.equal(missing.ok, false);
  assert.match(missing.message, /run-ghost/);
});

await check('action=logs 按 entry_id 取最近一次运行（status 说清"还没跑过"）', async () => {
  const fake = fakeHost(ENTRIES);
  fake.host.listRuns = () => [
    { runId: 'run-old', entryId: 'demo/web', status: 'exited', startedAt: 1, tail: ['old'] },
    { runId: 'run-new', entryId: 'demo/web', status: 'exited', startedAt: 2, tail: ['new'] },
  ];
  const result = await dispatchToolArgs({ action: 'logs', entry_id: 'demo/web' }, fake.host);
  assert.equal(result.ok, true);
  assert.equal(result.run_id, 'run-new');
  assert.equal(result.output, 'new');

  const none = await dispatchToolArgs({ action: 'logs', entry_id: 'demo/desktop' }, fake.host);
  assert.equal(none.ok, false);
  assert.match(none.message, /还没有运行记录/);
});

/* ── configPath 的两种形态（回归：曾经把 <x>/.dsh/run-deck/run.json 读成 <x>/.dsh/.dsh/run-deck/run.json）── */

await check('configPath 指向 <x>/.dsh/run-deck/run.json 时，项目根是 <x>', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 't', id: 't', command: 'echo', args: ['hi'] }],
    }),
    'utf8',
  );
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: join(dir, '.dsh', 'run-deck', 'run.json') }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const projects = manager.listProjects();
  // 项目根必须是 dir 本身；曾经会把最后一段目录名也剥掉，得到 <dir>/.dsh。
  // 注意 normalizeRoot 会把分隔符统一成 `/`，所以比较时也要归一化。
  const want = dir.replaceAll('\\', '/');
  assert.ok(
    projects.some((project) => project.root === want),
    `项目根应当是 ${want}，实际：${projects.map((p) => p.root).join(', ')}`,
  );
  const entry = projects.find((project) => project.root === want)?.entries[0];
  assert.equal(entry?.id, 't');
});

await check('configPath 指向目录时，按普通项目根目录读它的 .dsh/run-deck/run.json', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({ version: '2.0.0', tasks: [{ label: 'd', id: 'd', command: 'echo' }] }),
    'utf8',
  );
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const want = dir.replaceAll('\\', '/');
  assert.ok(manager.listProjects().some((project) => project.root === want));
});

await check('configPath 指向一个不叫 run.json 的清单时如实告警，不假装能读', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-'));
  writeFileSync(join(dir, 'my-tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: join(dir, 'my-tasks.json') }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const warnings = manager.getWarnings();
  assert.ok(
    warnings.some((warning) => warning.includes('只认') && warning.includes('run.json')),
    `应当告警说明只认 .dsh/run-deck/run.json，实际告警：${warnings.join(' | ')}`,
  );
});

await check('configPath 不存在时告警并继续，不抛错', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '/no/such/path/run.json' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  assert.ok(
    manager.getWarnings().some((warning) => warning.includes('configPath 不存在')),
    '应当有一条 configPath 不存在的告警',
  );
});

/* ── 工作区根目录发现：0.4 存储 v3（environments）与旧宿主退回 workspace.path ── */

await check('projectRoots 读 0.4 工作区主目录：environments.mainDirectory(defaultEnvironmentId)', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const asked = [];
  const manager = new RunDeckManager({
    ctx: {
      get: (name) =>
        name === 'workspaceRegistry'
          ? {
              // 0.4 的 Workspace 没有 path：只有 defaultEnvironmentId。
              list: () => [
                { id: 'w1', title: 'demo', defaultEnvironmentId: 'env-1' },
                { id: 'w2', title: 'other', defaultEnvironmentId: 'env-2' },
              ],
              environments: {
                mainDirectory: (id) => {
                  asked.push(id);
                  return id === 'env-1' ? 'D:/work/demo' : 'D:/work/other';
                },
              },
            }
          : undefined,
    },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.refresh();
  assert.deepEqual(asked, ['env-1', 'env-2'], '应当按工作区的 defaultEnvironmentId 问主目录');
  assert.deepEqual(
    manager.listProjects().map((project) => project.root),
    ['D:/work/demo', 'D:/work/other'],
  );
});

await check('projectRoots 兼容旧宿主：没有 environments 时退回 workspace.path', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const manager = new RunDeckManager({
    ctx: {
      get: (name) =>
        name === 'workspaceRegistry'
          ? { list: () => [{ id: 'w1', title: 'legacy', path: 'D:/work/legacy' }] }
          : undefined,
    },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.refresh();
  assert.deepEqual(manager.listProjects().map((project) => project.root), ['D:/work/legacy']);
});

/* ── 第 5 步：浮动按钮本地覆盖只能改展示，不能改执行 ── */

await check('listButtons 合并 run.json 的 buttons[] 与本地覆盖', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btn-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        { label: 'web', id: 'a/web', command: 'python' },
        { label: 'desk', id: 'a/desk', command: 'python' },
      ],
      buttons: [
        { entry: 'a/web', icon: 'eye', group: 'g1', order: 20 },
        { entry: 'a/desk', icon: 'desktop', group: 'g1', order: 10 },
      ],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btndata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const buttons = manager.listButtons();
  assert.equal(buttons.length, 2);
  // order 小的在前：a/desk(10) 在 a/web(20) 前
  assert.deepEqual(buttons.map((b) => b.entry), ['a/desk', 'a/web']);
  assert.equal(buttons[1]?.icon, 'eye');
  assert.equal(buttons[1]?.group, 'g1');
  assert.equal(buttons[1]?.entryLabel, 'web');
});

await check('本地覆盖 pinned:false 只隐藏按钮，不删条目', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btn-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'web', id: 'a/web', command: 'python' }],
      buttons: [{ entry: 'a/web', icon: 'eye' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btndata-'));
  const runtime = fakeRuntime();
  const manager = new RunDeckManager({
    ctx: runtime.ctx,
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  assert.equal(manager.listButtons().length, 1);

  const result = await manager.setButtonOverride('a/web', { pinned: false });
  assert.equal(result.ok, true);
  assert.equal(manager.listButtons().length, 0, '隐藏后浮动层不该再有它');
  // 条目本身还在，仍能被 /run-deck run 调用
  assert.equal(manager.listProjects()[0]?.entries.length, 1);
  const project = manager.listProjects()[0];
  assert.ok(project !== undefined);
  const started = await manager.startRun({ projectRoot: project.root, entryId: 'a/web', sessionId: 'session-1' });
  assert.equal(started.ok, true, '本地覆盖不该影响执行');
});

await check('「钉到按钮条」能把没进 buttons[] 的 task 添加上条，也能再收回去', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btn-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        { label: 'web', id: 'a/web', command: 'python' },
        { label: 'desk', id: 'a/desk', command: 'python' },
      ],
      buttons: [{ entry: 'a/web', icon: 'eye' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btndata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  // 起初只有声明过的一条
  assert.equal(manager.listButtons().length, 1);

  // `+` 面板的"钉到按钮条"：把 a/desk 添加上条
  const add = await manager.setButtonOverride('a/desk', { pinned: true });
  assert.equal(add.ok, true);
  const buttons = manager.listButtons();
  assert.equal(buttons.length, 2, '钉上之后浮动层应该多一颗');
  const deskButton = buttons.find((button) => button.entry === 'a/desk');
  assert.ok(deskButton, '钉上之后应该找得到 a/desk');
  assert.equal(deskButton?.entryLabel, 'desk', '命令/标题仍来自 run.json 的 task');

  // 再点一次（收起）：从浮动层消失，条目本身还在
  const hide = await manager.setButtonOverride('a/desk', { pinned: false });
  assert.equal(hide.ok, true);
  assert.equal(manager.listButtons().length, 1, '收起后浮动层剩声明过的那条');
  assert.equal(manager.listProjects()[0]?.entries.length, 2, '条目不删，仍能被 run');
});

await check('/button 走 HTTP 也认 `pinned: false`（收起不是空操作）', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btnwire-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        { label: 'web', id: 'a/web', command: 'python' },
        { label: 'desk', id: 'a/desk', command: 'python' },
      ],
      buttons: [{ entry: 'a/web' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btnwiredata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const routes = createRoutes({
    manager,
    ready: Promise.resolve(),
    trustedHosts: () => [],
    log: () => {},
  });
  const path = '/dsh-run-deck/api/button';

  const added = await callRoute(routes, path, '', {
    method: 'POST',
    body: { entry: 'a/desk', pinned: true },
  });
  assert.equal(added.ok, true);
  assert.equal(manager.listButtons().length, 2, '钉上：浮动层多一颗');

  const hidden = await callRoute(routes, path, '', {
    method: 'POST',
    body: { entry: 'a/desk', pinned: false },
  });
  assert.equal(hidden.ok, true);
  assert.equal(manager.listButtons().length, 1, 'pinned:false 必须真的收起（早先被整段丢掉）');
  assert.equal(
    manager.getLayout().buttons['a/desk']?.pinned,
    false,
    '落盘的是显式 false，不是"没给这个字段"',
  );
});

await check('HTTP 接口带上 projectRoot 时，密度与按钮覆盖只写进那个项目', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const makeProject = (name) => {
    const dir = mkdtempSync(join(tmpdir(), `run-deck-scope-${name}-`));
    mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
    writeFileSync(
      join(dir, '.dsh', 'run-deck', 'run.json'),
      JSON.stringify({
        version: '2.0.0',
        tasks: [
          { label: 'web', id: 'web', command: 'python' },
          { label: 'desk', id: 'desk', command: 'python' },
        ],
        buttons: [{ entry: 'web' }, { entry: 'desk' }],
      }),
      'utf8',
    );
    return dir;
  };
  const alpha = makeProject('a');
  const beta = makeProject('b');
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-scopedata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: alpha }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  await manager.focusCwd(beta);
  const routes = createRoutes({ manager, ready: Promise.resolve(), trustedHosts: () => [], log: () => {} });

  // alpha 里切紧凑、收起 desk
  const density = await callRoute(routes, '/dsh-run-deck/api/density', '', {
    method: 'POST',
    body: { density: 'compact', projectRoot: alpha },
  });
  assert.equal(density.ok, true);
  const hidden = await callRoute(routes, '/dsh-run-deck/api/button', '', {
    method: 'POST',
    body: { entry: 'desk', pinned: false, projectRoot: alpha },
  });
  assert.equal(hidden.ok, true);

  // beta 完全不受影响
  const betaState = manager.state(beta);
  assert.equal(betaState.layout.density, undefined, 'beta 的密度不该被 alpha 的改动带走');
  assert.deepEqual(betaState.buttons.map((b) => b.entry), ['web', 'desk'], 'beta 的按钮不该被 alpha 收起');

  // alpha 自己生效
  const alphaState = manager.state(alpha);
  assert.equal(alphaState.layout.density, 'compact');
  assert.deepEqual(alphaState.buttons.map((b) => b.entry), ['web']);

  // 落盘结构：两个项目各一格，alpha 那格才有值
  const { readLayoutFile, layoutFileIn } = await import(new URL('../lib/store.js', import.meta.url));
  const written = await readLayoutFile(layoutFileIn(dataDir));
  assert.equal(written.version, 2);
  const alphaKey = alpha.replaceAll('\\', '/');
  assert.equal(written.projects[alphaKey]?.density, 'compact');
  assert.equal(Object.keys(written.projects).includes(beta.replaceAll('\\', '/')), false, 'beta 没写过就不该有分组');
});

await check('手改 layout.json 会在下次同步时生效（不用重启）', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-layoutsync-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        { label: 'web', id: 'a/web', command: 'python' },
        { label: 'desk', id: 'a/desk', command: 'python' },
      ],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-layoutsyncdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  // 没写 buttons[] → 全部条目自动上条
  assert.equal(manager.listButtons().length, 2);

  // 外部手改：收起 a/web（显式把 mtime 拨到未来，避免同毫秒写撞车）
  const layoutFile = join(dataDir, 'layout.json');
  writeFileSync(layoutFile, JSON.stringify({ buttons: { 'a/web': { pinned: false } } }), 'utf8');
  const bumped = new Date(Date.now() + 5000);
  utimesSync(layoutFile, bumped, bumped);
  await manager.syncLayoutFromDisk();
  assert.deepEqual(
    manager.listButtons().map((button) => button.entry),
    ['a/desk'],
    '手改的收起要生效（不必重启 DSH）',
  );

  // 再改回来：全部恢复
  writeFileSync(layoutFile, JSON.stringify({ buttons: {} }), 'utf8');
  const bumpedAgain = new Date(Date.now() + 10000);
  utimesSync(layoutFile, bumpedAgain, bumpedAgain);
  await manager.syncLayoutFromDisk();
  assert.equal(manager.listButtons().length, 2, '改回来也要立刻生效');
});

await check('界面新建启动项：真的写进 run.json 的 tasks[]，条目立刻可用', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-newtask-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  const manifestPath = join(dir, '.dsh', 'run-deck', 'run.json');
  writeFileSync(
    manifestPath,
    [
      '{',
      '  // 人写的注释',
      '  "version": "2.0.0",',
      '  "tasks": [',
      '    { "label": "web", "id": "web", "command": "python" }',
      '  ]',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-newtaskdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();

  const created = await manager.createTask(dir, { label: 'Dev server', command: 'npm run dev' });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const text = readFileSync(manifestPath, 'utf8');
  assert.ok(text.includes('// 人写的注释'), '注释要保留（手改和界面写的是同一个文件）');
  const parsed = JSON.parse(stripJsonComments(text));
  assert.equal(parsed.tasks.length, 2);
  assert.deepEqual(parsed.tasks[1], {
    label: 'Dev server',
    id: 'dev-server',
    command: 'npm',
    args: ['run', 'dev'],
  });

  // 项目被立刻重读：新条目马上出现在条目列表里，界面不用等下一轮轮询
  const project = manager.listProjects()[0];
  assert.ok(project?.entries.some((entry) => entry.id === 'dev-server'));

  // 建完就能钉上条（"加一个按钮"的完整意图）
  await manager.setButtonOverride('dev-server', { pinned: true });
  assert.ok(manager.listButtons().some((button) => button.entry === 'dev-server'));

  // 非法输入：拒绝，且**不许动文件**
  assert.equal((await manager.createTask(dir, { label: '  ', command: 'npm' })).ok, false);
  assert.equal((await manager.createTask(dir, { label: 'x', command: 'echo a\necho b' })).ok, false);
  assert.equal(
    JSON.parse(stripJsonComments(readFileSync(manifestPath, 'utf8'))).tasks.length,
    2,
    '失败的调用不能改文件',
  );

  // 同名再建一次：id 唯一化，不会互相覆盖
  const again = await manager.createTask(dir, { label: 'Dev server', command: 'node server.js' });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.notEqual(again.entry, created.entry);
});

await check('/task · /detect · /task/remove 走 HTTP：建 → 检测标"已在清单" → 删 + buttons[] 清理', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-taskhttp-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }), 'utf8');
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-taskhttpdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const routes = createRoutes({ manager, ready: Promise.resolve(), trustedHosts: () => [], log: () => {} });

  // 缺参必须报错：三个路由都不许"没给 projectRoot 也继续"
  const noRoot = await callRoute(routes, '/dsh-run-deck/api/task', '', { method: 'POST', body: {} });
  assert.equal(noRoot.ok, false);
  assert.match(noRoot.message, /projectRoot/);
  const noDetect = await callRoute(routes, '/dsh-run-deck/api/detect', '', { method: 'POST', body: {} });
  assert.equal(noDetect.ok, false);
  const noRemove = await callRoute(routes, '/dsh-run-deck/api/task/remove', '', {
    method: 'POST',
    body: { projectRoot: dir },
  });
  assert.equal(noRemove.ok, false);

  const taskPath = '/dsh-run-deck/api/task';

  // 字段级校验：给了但类型/取值不对的键要点名报错，不许静默当"没给"。
  // （openUrl 传字符串 "true" 曾经会落成一条不打开的默认任务——正整改的就是它。）
  const badOpenUrl = await callRoute(routes, taskPath, '', {
    method: 'POST',
    body: { projectRoot: dir, label: 'x', command: 'node', openUrl: 'true' },
  });
  assert.equal(badOpenUrl.ok, false);
  assert.match(badOpenUrl.message, /openUrl/, `要点名 openUrl：${badOpenUrl.message}`);
  const badEnv = await callRoute(routes, taskPath, '', {
    method: 'POST',
    body: { projectRoot: dir, label: 'x', command: 'node', env: { PORT: 3000 } },
  });
  assert.match(badEnv.message, /env\.PORT/, `要点名 env.PORT：${badEnv.message}`);
  const badGroup = await callRoute(routes, taskPath, '', {
    method: 'POST',
    body: { projectRoot: dir, label: 'x', command: 'node', group: 'runtime' },
  });
  assert.match(badGroup.message, /group/, `要点名 group：${badGroup.message}`);
  // 这些被拒的调用一个字节都不能落盘
  assert.equal(existsSync(join(dir, '.dsh', 'run-deck', 'run.json')), false, '坏类型请求不许建清单');

  // 显式 openUrl:false 与"没给"等价：合法形状，照常创建、不产生就绪动作
  const noOpen = await callRoute(routes, taskPath, '', {
    method: 'POST',
    body: { projectRoot: dir, label: 'NoOpen', command: 'node keep.js', openUrl: false },
  });
  assert.equal(noOpen.ok, true, `openUrl:false 应当合法：${noOpen.message ?? ''}`);

  // 检测一轮：dev 还是 package.json 里的候选，不该被标"已在清单"（作者标签与 NoOpen 无关）
  const detectPath = '/dsh-run-deck/api/detect';
  const detectBefore = await callRoute(routes, detectPath, '', {
    method: 'POST',
    body: { projectRoot: dir },
  });
  assert.equal(detectBefore.ok, true);
  if (!detectBefore.ok) return;
  assert.equal(detectBefore.packageManager ?? 'npm', 'npm');
  assert.equal(
    detectBefore.candidates.find((candidate) => candidate.key === 'package.json:dev')?.exists,
    false,
  );

  const created = await callRoute(routes, taskPath, '', {
    method: 'POST',
    body: {
      projectRoot: dir,
      label: 'API dev',
      command: 'npm run dev',
      isBackground: true,
      readyPattern: 'Local:',
      openUrl: true,
    },
  });
  assert.equal(created.ok, true, `建条失败：${created.message ?? ''}`);
  if (!created.ok) return;
  const document = JSON.parse(stripJsonComments(readFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), 'utf8')));
  assert.equal(document.tasks.length, 2, 'NoOpen 与 api-dev 两条都在');
  const apiDev = document.tasks.find((task) => task.id === 'api-dev');
  assert.equal(apiDev.isBackground, true);
  const noOpenTask = document.tasks.find((task) => task.label === 'NoOpen');
  assert.equal(noOpenTask.serverReadyAction, undefined, 'openUrl:false 不产生就绪动作');

  // "已在清单"标记不再漂移：dev 现在就是清单里的命令（HTTP 一来一回都不敢断层）
  const detectMid = await callRoute(routes, detectPath, '', {
    method: 'POST',
    body: { projectRoot: dir },
  });
  assert.equal(detectMid.ok, true);
  if (!detectMid.ok) return;
  assert.equal(
    detectMid.candidates.find((candidate) => candidate.key === 'package.json:dev')?.exists,
    true,
  );

  // 先把这条收尾：no-open 这条也走 /task/remove（用创建结果里的真实 id，
  // 顺带验一遍"deriveId 会怎么拼"不再是测试里再猜一遍），
  // 为后面的"删空"断言让路
  const removedNoOpen = await callRoute(routes, '/dsh-run-deck/api/task/remove', '', {
    method: 'POST',
    body: { projectRoot: dir, entryId: noOpen.entry },
  });
  assert.equal(removedNoOpen.ok, true, `no-open 删不掉：${removedNoOpen.message ?? ''}`);

  const removePath = '/dsh-run-deck/api/task/remove';
  const removed = await callRoute(routes, removePath, '', {
    method: 'POST',
    body: { projectRoot: dir, entryId: 'api-dev' },
  });
  assert.equal(removed.ok, true, `删条失败：${removed.message ?? ''}`);
  const after = JSON.parse(stripJsonComments(readFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), 'utf8')));
  assert.equal(after.tasks.length, 0, '删除要把 tasks[] 清空');
  assert.deepEqual(after.buttons ?? [], [], 'buttons[] 里不该留下悬空声明');

  // 删完再检测：dev 的"已在清单"标记要消失（读的是删除后的清单）
  const detectAfter = await callRoute(routes, detectPath, '', {
    method: 'POST',
    body: { projectRoot: dir },
  });
  assert.equal(detectAfter.ok, true);
  if (!detectAfter.ok) return;
  assert.equal(
    detectAfter.candidates.find((candidate) => candidate.key === 'package.json:dev')?.exists,
    false,
  );
});

await check('replaceTaskInManifestText：原位替换、注释与缩进保留、数量不变；找不到/坏清单要拒绝', () => {
  const text = [
    '{',
    '  // 人写的注释',
    '  "tasks": [',
    '    { "label": "web", "id": "web", "command": "python" },',
    '    {',
    '      // 多字段条目自己一行',
    '      "label": "api",',
    '      "id": "api",',
    '      "command": "node",',
    '      "args": ["server.js"]',
    '    }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const replaced = replaceTaskInManifestText(text, 'api', {
    label: 'API dev',
    id: 'api',
    command: 'npm',
    args: ['run', 'dev'],
  });
  assert.equal(replaced.ok, true);
  if (!replaced.ok) return;
  assert.ok(replaced.text.includes('// 人写的注释'), '外层注释要保留');
  // 被替换元素**内部**的注释随元素一起消失（原位替换只承诺元素外的东西不动）；
  // 兄弟条目一个字节都不变；被替换元素自己换成新写法。
  const parsed = JSON.parse(stripJsonComments(replaced.text));
  assert.deepEqual(parsed.tasks[0], { label: 'web', id: 'web', command: 'python' }, '别的条目原样');
  assert.deepEqual(parsed.tasks[1], { label: 'API dev', id: 'api', command: 'npm', args: ['run', 'dev'] });
  assert.equal(parsed.tasks.length, 2, '替换不改条数');

  // 改 id 也定位得到（按旧 id 找位置，新 id 写进替换后的文本）
  const renamed = replaceTaskInManifestText(text, 'api', { label: 'api', id: 'api-dev', command: 'node' });
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  assert.deepEqual(
    JSON.parse(stripJsonComments(renamed.text)).tasks.map((task) => task.id),
    ['web', 'api-dev'],
  );

  // 多字段条目（带 args、超一行长度）改写后保持"一字段一行"，缩进沿用被替换元素自己的
  const rich = replaceTaskInManifestText(text, 'api', {
    label: 'api',
    id: 'api-dev',
    command: 'node',
    args: ['server.js', '--port', '8000'],
    options: { cwd: 'bin' },
  });
  assert.equal(rich.ok, true);
  if (!rich.ok) return;
  assert.ok(rich.text.includes('\n      "args": ['), `字段行要沿用 4 空格缩进：${JSON.stringify(rich.text)}`);

  // 找不到 / 坏清单 / tasks 缺失：一律拒绝
  assert.equal(replaceTaskInManifestText(text, 'nope', { label: 'x', command: 'node' }).ok, false);
  assert.equal(replaceTaskInManifestText('{ tasks: ', 'x', { label: 'x', command: 'node' }).ok, false);
  assert.equal(replaceTaskInManifestText('{}', 'x', { label: 'x', command: 'node' }).ok, false);
});

await check('retargetButtonsInManifestText：buttons[] 里指向旧 id 的声明改指新 id，其余不动', () => {
  const text = JSON.stringify({
    tasks: [{ label: 'a', id: 'a', command: 'node' }],
    buttons: [{ entry: 'a', icon: 'play' }, { entry: 'b', icon: 'eye' }],
  });
  const next = retargetButtonsInManifestText(text, 'a', 'a-dev');
  const parsed = JSON.parse(stripJsonComments(next));
  assert.equal(parsed.buttons[0].entry, 'a-dev');
  assert.equal(parsed.buttons[1].entry, 'b', '不相关的声明不动');
  // 没有指向 from 的声明时原样返回
  assert.equal(retargetButtonsInManifestText(text, 'zz', 'yy'), text);
});

await check('界面编辑启动项：原位替换 run.json、注释保留；自己占着自己的 id 不算冲突', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-edittask-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  const manifestPath = join(dir, '.dsh', 'run-deck', 'run.json');
  writeFileSync(
    manifestPath,
    [
      '{',
      '  // 人写的注释',
      '  "version": "2.0.0",',
      '  "tasks": [',
      '    { "label": "web", "id": "web", "command": "python" },',
      '    { "label": "api", "id": "api", "command": "node", "args": ["server.js"] }',
      '  ],',
      '  "buttons": [{ "entry": "api", "icon": "hammer" }]',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-edittaskdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();

  // 什么都没改也要能保存：编辑视角下自己占着的 id 不算冲突
  const noop = await manager.updateTask(dir, 'api', { label: 'api', command: 'node server.js' });
  assert.equal(noop.ok, true, `原样保存失败：${noop.ok ? '' : noop.message}`);

  // 改命令 + 改 id：原位替换、buttons[] 与本地覆盖都搬到新 id
  // 覆盖要带 projectRoot：按项目存的分组里那份才跟着改名搬（`*` 桶不搬——别的
  // 项目里同名 id 是另一条 task，不该跟着动）。
  await manager.setButtonOverride('api', { pinned: true, icon: 'eye' }, dir);
  assert.ok(manager.listButtons().some((button) => button.entry === 'api' && button.icon === 'eye'));
  const renamed = await manager.updateTask(dir, 'api', {
    label: 'API dev',
    id: 'api-dev',
    command: 'npm run dev',
  });
  assert.equal(renamed.ok, true, `改名保存失败：${renamed.ok ? '' : renamed.message}`);
  if (!renamed.ok) return;
  assert.equal(renamed.entry, 'api-dev');

  const text = readFileSync(manifestPath, 'utf8');
  assert.ok(text.includes('// 人写的注释'), '注释要保留（编辑和手改的是同一个文件）');
  const parsed = JSON.parse(stripJsonComments(text));
  assert.equal(parsed.tasks.length, 2);
  assert.deepEqual(parsed.tasks[1], { label: 'API dev', id: 'api-dev', command: 'npm', args: ['run', 'dev'] });
  assert.equal(parsed.buttons[0].entry, 'api-dev', '清单里的按钮声明要跟到新 id');
  const moved = manager.listButtons().find((button) => button.entry === 'api-dev');
  assert.ok(moved, '本机布局覆盖要搬到新 id');
  assert.equal(moved?.icon, 'eye', '搬过去的覆盖要带上原来的图标');
  assert.equal(manager.listButtons().some((button) => button.entry === 'api'), false, '旧 id 不留孤儿覆盖');

  // 项目立刻重读：新 id 可见、旧 id 消失
  const project = manager.listProjects()[0];
  assert.ok(project?.entries.some((entry) => entry.id === 'api-dev'));
  assert.ok(!project?.entries.some((entry) => entry.id === 'api'));

  // 非法输入拒绝且不动文件；onReady 指向自己仍然禁止
  const badCwd = await manager.updateTask(dir, 'api-dev', { label: 'x', command: 'node', cwd: '不存在的目录' });
  assert.equal(badCwd.ok, false);
  const selfReady = await manager.updateTask(dir, 'api-dev', {
    label: 'API dev',
    command: 'node',
    onReady: 'api-dev',
  });
  assert.equal(selfReady.ok, false, 'onReady 指向自己必须被拒');
  const missing = await manager.updateTask(dir, 'nope', { label: 'x', command: 'node' });
  assert.equal(missing.ok, false, '编辑不存在的条目必须报找不到');
  assert.equal(
    JSON.parse(stripJsonComments(readFileSync(manifestPath, 'utf8'))).tasks.length,
    2,
    '失败的调用不能改文件',
  );
});

await check('/task/update 走 HTTP：改一条 → 检测/删除照旧；缺参与字段报错', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-edithttp-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({ version: '2.0.0', tasks: [{ label: 'web', id: 'web', command: 'python' }] }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-edithttpdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const routes = createRoutes({ manager, ready: Promise.resolve(), trustedHosts: () => [], log: () => {} });
  const updatePath = '/dsh-run-deck/api/task/update';

  // 缺参：entryId 和 projectRoot 都要点名
  const noRoot = await callRoute(routes, updatePath, '', { method: 'POST', body: { entryId: 'web' } });
  assert.equal(noRoot.ok, false);
  const noId = await callRoute(routes, updatePath, '', { method: 'POST', body: { projectRoot: dir } });
  assert.equal(noId.ok, false);

  // 字段级校验沿用 /task 那一套
  const badGroup = await callRoute(routes, updatePath, '', {
    method: 'POST',
    body: { projectRoot: dir, entryId: 'web', label: 'x', command: 'node', group: 'runtime' },
  });
  assert.equal(badGroup.ok, false);
  assert.match(badGroup.message, /group/);

  const ok = await callRoute(routes, updatePath, '', {
    method: 'POST',
    body: { projectRoot: dir, entryId: 'web', label: 'Web', command: 'node dev.js' },
  });
  assert.equal(ok.ok, true, `HTTP 编辑失败：${ok.message ?? ''}`);
  const parsed = JSON.parse(stripJsonComments(readFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), 'utf8')));
  assert.deepEqual(parsed.tasks[0], { label: 'Web', id: 'web', command: 'node', args: ['dev.js'] });
});

await check('同清单两个并发 createTask 不丢改动：两条都落盘、清单可解析、id 各自唯一', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-race-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  const manifestPath = join(dir, '.dsh', 'run-deck', 'run.json');
  writeFileSync(
    manifestPath,
    '{\n  // 冲突会在这里露馅\n  "version": "2.0.0",\n  "tasks": []\n}\n',
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-racedata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();

  // 不加锁时这两个会同时从旧文本出发：后写者把先写者整条吞掉（lost update）；
  // 串行锁让后进者在锁里先看到前者的写入结果。
  const [first, second] = await Promise.all([
    manager.createTask(dir, { label: 'Alpha', command: 'node alpha.js' }),
    manager.createTask(dir, { label: 'Beta', command: 'node beta.js' }),
  ]);
  assert.equal(first.ok, true, `第一路失败：${first.ok ? '' : first.message}`);
  assert.equal(second.ok, true, `第二路失败：${second.ok ? '' : second.message}`);
  if (!first.ok || !second.ok) return;
  // 键的第一语义：先确认两条 id 都跟对方不同（防"两条同名互相覆盖"这一路径）
  assert.notEqual(first.entry, second.entry);

  const document = JSON.parse(stripJsonComments(readFileSync(manifestPath, 'utf8')));
  assert.equal(document.tasks.length, 2, '两条都必须活下来（谁也不许吞谁）');
  assert.ok(
    readFileSync(manifestPath, 'utf8').includes('// 冲突会在这里露馅'),
    '注释仍然保留',
  );
  const ids = document.tasks.map((task) => task.id).sort();
  assert.deepEqual(ids, [first.entry, second.entry].sort());
});

await check('重复显式 id：删除定位用的 id 派生与 resolveEntries 一致（界面看哪条就删哪条）', async () => {
  const text = [
    '{',
    '  "version": "2.0.0",',
    '  "tasks": [',
    '    { "label": "first", "id": "dup", "command": "node", "args": ["a"] },',
    '    { "label": "second", "id": "dup", "command": "node", "args": ["b"] }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const root = join(tmpdir(), 'run-deck-dupid');
  const document = coerceDocument(JSON.parse(stripJsonComments(text))).document;
  const ids = resolveEntries(root, document).map((entry) => entry.id);
  // resolveEntries 的规则：第二条的显式 id 被占用 → 从 **id 串**派生出 dup-2
  assert.deepEqual(ids, ['dup', 'dup-2']);

  const removed = removeTaskFromManifestText(text, 'dup-2');
  assert.equal(removed.ok, true, `dup-2 应该能删到：${removed.ok ? '' : removed.message}`);
  if (!removed.ok) return;
  const remaining = JSON.parse(stripJsonComments(removed.text)).tasks;
  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0].args, ['a'], '删掉的是第二条（不是界面 id 对不上的猜错那条）');
});

await check('空目录也能建第一条：没有 .dsh/run-deck/run.json 时自动创建', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-firsttask-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-firsttaskdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  await manager.ensureProject(dir);

  // 空目录也是焦点：条一直在，只是没有按钮（不该变成"没有焦点"）
  const before = manager.state(dir);
  assert.equal(before.focused?.projectRoot, dir.replaceAll('\\', '/'));
  assert.match(before.focused?.reason ?? '', /这个目录还没有 \.dsh\/run-deck\/run\.json/);
  assert.deepEqual(before.buttons, []);
  assert.deepEqual(before.focusedEntries, []);

  // 界面上建第一条：清单文件自动创建（"不想手写配置文件"的出路）
  const created = await manager.createTask(dir, { label: 'Hello', command: 'node -e console.log(1)' });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const manifest = join(dir, '.dsh', 'run-deck', 'run.json');
  assert.ok(existsSync(manifest), '.dsh/run-deck/run.json 要自动创建出来');
  const parsed = JSON.parse(stripJsonComments(readFileSync(manifest, 'utf8')));
  assert.deepEqual(parsed.tasks[0], {
    label: 'Hello',
    id: 'hello',
    command: 'node',
    args: ['-e', 'console.log(1)'],
  });
  assert.equal(manager.state(dir).focusedEntries.length, 1, '建完立刻能出现在条目列表里');
});

await check('新增条目：工作目录 / 环境变量 / 长驻 / 就绪正则 / 打开地址 全部落进清单', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-rich-task-'));
  mkdirSync(join(dir, 'apps', 'web'), { recursive: true });
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  const manifestPath = join(dir, '.dsh', 'run-deck', 'run.json');
  writeFileSync(
    manifestPath,
    ['{', '  // 人写的注释', '  "version": "2.0.0",', '  "tasks": []', '}', ''].join('\n'),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-richtaskdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();

  const created = await manager.createTask(dir, {
    label: 'Web dev',
    command: 'pnpm run dev',
    cwd: 'apps/web',
    env: { PORT: '3000', NODE_ENV: 'development' },
    isBackground: true,
    group: 'build',
    readyPattern: 'Local:\\s+(https?://\\S+)',
    openUrl: true,
    uriFormat: '%s',
    reveal: 'always',
    id: 'web-dev',
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  assert.equal(created.entry, 'web-dev');

  const text = readFileSync(manifestPath, 'utf8');
  assert.ok(text.includes('// 人写的注释'), '注释要保留（手改和界面写的是同一个文件）');
  const parsed = JSON.parse(stripJsonComments(text));
  assert.deepEqual(parsed.tasks[0], {
    label: 'Web dev',
    id: 'web-dev',
    command: 'pnpm',
    args: ['run', 'dev'],
    options: { cwd: 'apps/web', env: { PORT: '3000', NODE_ENV: 'development' } },
    isBackground: true,
    problemMatcher: { background: { endsPattern: 'Local:\\s+(https?://\\S+)' } },
    serverReadyAction: {
      action: 'openExternally',
      pattern: 'Local:\\s+(https?://\\S+)',
      uriFormat: '%s',
    },
    presentation: { reveal: 'always' },
    group: 'build',
  });
  // 多字段条目写成"一字段一行"：一行会横到屏幕外，但必须仍然是同一条合法 JSON
  assert.match(text, /\{\n\s+"label": "Web dev",\n\s+"id": "web-dev",/u);

  // 写进去的东西必须能被读取链路原样读回来（不是"只写进文件、界面读不到"）
  const entry = manager
    .listProjects()[0]
    ?.entries.find((candidate) => candidate.id === 'web-dev');
  assert.ok(entry !== undefined, '新条目应该能被解析出来');
  // 相对 cwd 相对项目根解析成绝对路径——spawn 拿到的是这个字符串，
  // 而 host 进程的工作目录不是项目根目录。
  assert.equal(entry?.cwd, `${dir.replaceAll('\\', '/')}/apps/web`);
  assert.equal(entry?.isBackground, true);
  assert.equal(entry?.serverReadyAction?.pattern, 'Local:\\s+(https?://\\S+)');
  assert.equal(entry?.raw?.options?.cwd, 'apps/web', 'raw 保留原样（复制时不能用展开后的绝对路径）');
});

await check('新增条目的字段校验：坏正则 / 不存在目录 / 坏变量名 / id 撞车 / onReady 都不落盘', async () => {
  const { buildTaskEntry } = await import(new URL('../lib/newtask.js', import.meta.url));
  const context = {
    root: 'D:/p',
    entries: [
      {
        id: 'web',
        label: 'web',
        type: 'shell',
        command: 'python',
        args: [],
        cwd: 'D:/p',
        isBackground: false,
        group: 'none',
      },
    ],
    directoryExists: async (path) => path.replaceAll('\\', '/') === 'D:/p/apps/web',
  };
  const base = { label: 'x', command: 'node server.js' };
  const cases = [
    [{ ...base, readyPattern: '(unclosed' }, /就绪正则写错了/u],
    [{ ...base, cwd: 'apps/nope' }, /工作目录不存在/u],
    [{ ...base, env: { '1BAD': 'x' } }, /环境变量名不合法/u],
    [{ ...base, env: { OK: 'a\nb' } }, /不能有换行/u],
    [{ ...base, id: 'web' }, /已被这个项目里的另一条占用/u],
    [{ ...base, id: 'has space' }, /只能由字母/u],
    [{ ...base, onReady: 'nope' }, /指向不存在的条目/u],
    [{ ...base, onReady: 'x' }, /不能指向自己/u],
    [{ ...base, openUrl: true }, /就得给一条 URL 正则/u],
    [{ ...base, openUrl: true, urlPattern: '(u', }, /URL 正则写错了/u],
    [{ ...base, openUrl: true, urlPattern: '(u)', uriFormat: 'http://x' }, /必须有 %s/u],
    [{ ...base, label: 'a\nb' }, /控制字符/u],
    [{ label: 'x', command: '"unclosed' }, /没有闭合/u],
  ];
  for (const [input, pattern] of cases) {
    const result = await buildTaskEntry(input, context);
    assert.equal(result.ok, false, `本该拒绝：${JSON.stringify(input)}`);
    assert.match(String(result.ok ? '' : result.message), pattern);
  }

  // 合法的一条：cwd 存在、id 自动派生、onReady 指向已有条目
  const good = await buildTaskEntry(
    {
      ...base,
      cwd: 'apps/web',
      env: { PORT: '3000' },
      isBackground: true,
      readyPattern: '(https?://\\S+)',
      openUrl: true,
      reveal: 'always',
      group: 'build',
      onReady: 'web',
    },
    context,
  );
  assert.equal(good.ok, true, good.ok ? '' : good.message);
  if (!good.ok) return;
  assert.equal(good.entryId, 'x');
  assert.deepEqual(good.task, {
    label: 'x',
    id: 'x',
    command: 'node',
    args: ['server.js'],
    options: { cwd: 'apps/web', env: { PORT: '3000' } },
    isBackground: true,
    problemMatcher: { background: { endsPattern: '(https?://\\S+)' } },
    serverReadyAction: { action: 'openExternally', pattern: '(https?://\\S+)' },
    presentation: { reveal: 'always' },
    group: 'build',
    onReady: 'web',
  });
});

await check('检测候选：读 package.json 的 scripts，猜包管理器 / 长驻 / 分组，并标出"已在清单"', async () => {
  const { detectTasks } = await import(new URL('../lib/detect.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-detect-'));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'demo',
      scripts: { dev: 'vite', build: 'tsc -b', 'test:unit': 'vitest', 'watch:css': 'sass --watch a:b' },
    }),
    'utf8',
  );
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '', 'utf8');
  const entries = [
    {
      id: 'dev',
      label: 'dev',
      type: 'shell',
      command: 'pnpm',
      args: ['run', 'dev'],
      cwd: dir,
      isBackground: true,
      group: 'none',
    },
  ];
  const result = await detectTasks(dir, entries);
  assert.equal(result.packageManager, 'pnpm', '锁文件说了用 pnpm');

  const byKey = new Map(result.candidates.map((candidate) => [candidate.key, candidate]));
  const dev = byKey.get('package.json:dev');
  assert.ok(dev !== undefined);
  assert.equal(dev.command, 'pnpm run dev');
  assert.equal(dev.exists, true, '清单里已有同命令的条目要标出来');
  assert.equal(dev.preset.isBackground, true, 'dev 这类脚本猜成"长驻"');
  assert.match(String(dev.preset.readyPattern), /https\?/u);
  assert.equal(byKey.get('package.json:build')?.preset.group, 'build');
  assert.equal(byKey.get('package.json:build')?.preset.isBackground, undefined);
  assert.equal(byKey.get('package.json:test:unit')?.preset.group, 'test');
  // 模板永远在：目录里什么都没有时也有东西可点
  assert.ok(result.candidates.some((candidate) => candidate.source === 'template'));

  // 没有 package.json 的目录：**不是告警**，只是没有可检测的脚本；模板仍然在。
  const empty = mkdtempSync(join(tmpdir(), 'run-deck-detect-empty-'));
  const none = await detectTasks(empty, []);
  assert.equal(none.warnings.length, 0, '没有 package.json 是正常空状态，不该进告警');
  assert.ok(none.candidates.every((candidate) => candidate.source === 'template'));

  // 文件在但读不了/不是合法 JSON：这才是告警（界面要说清"为什么没检测到"）
  writeFileSync(join(empty, 'package.json'), '{ not json', 'utf8');
  const broken = await detectTasks(empty, []);
  assert.ok(broken.warnings.some((warning) => warning.includes('不是合法 JSON')));
});

await check('界面删除条目：真的从 run.json 移除（含悬空 buttons[] 与本地覆盖）', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-deltask-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  const manifestPath = join(dir, '.dsh', 'run-deck', 'run.json');
  writeFileSync(
    manifestPath,
    [
      '{',
      '  // 手写注释',
      '  "version": "2.0.0",',
      '  "tasks": [',
      '    { "label": "web", "id": "web", "command": "python" },',
      '    { "label": "desk", "id": "desk", "command": "python" }',
      '  ],',
      '  "buttons": [',
      '    { "entry": "web", "icon": "eye" },',
      '    { "entry": "desk", "icon": "desk" }',
      '  ]',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-deltaskdata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  await manager.setButtonOverride('web', { pinned: true, order: 1 }, dir);
  assert.equal(manager.getLayout(dir).buttons['web']?.order, 1);

  const removed = await manager.deleteTask(dir, 'web');
  assert.equal(removed.ok, true);

  const text = readFileSync(manifestPath, 'utf8');
  assert.ok(text.includes('// 手写注释'), '注释要保留');
  const parsed = JSON.parse(stripJsonComments(text));
  assert.deepEqual(parsed.tasks.map((task) => task.id), ['desk']);
  assert.deepEqual(parsed.buttons.map((button) => button.entry), ['desk'], '指向被删条目的按钮声明也要清掉');

  // 项目被重读：条目没了；本机布局里的覆盖也没了
  assert.deepEqual(manager.listProjects()[0]?.entries.map((entry) => entry.id), ['desk']);
  assert.equal(manager.getLayout(dir).buttons['web'], undefined);

  // 删不存在的条目：报错且不动文件
  const missing = await manager.deleteTask(dir, 'nope');
  assert.equal(missing.ok, false);
  assert.equal(JSON.parse(stripJsonComments(readFileSync(manifestPath, 'utf8'))).tasks.length, 1);
});

await check('本地覆盖只改展示字段，写不进 command/args/cwd', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btn-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'web', id: 'a/web', command: 'python', args: ['a.py'] }],
      buttons: [{ entry: 'a/web', icon: 'eye' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btndata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const before = manager.listProjects()[0]?.entries[0];
  await manager.setButtonOverride('a/web', {
    icon: 'hammer',
    group: 'zzz',
    label: 'renamed',
    order: 999,
  });
  const after = manager.listProjects()[0]?.entries[0];
  // entry 的语义字段一个都没动
  assert.equal(after?.command, before?.command);
  assert.deepEqual(after?.args, before?.args);
  assert.equal(after?.cwd, before?.cwd);
  assert.equal(after?.label, before?.label);
  // 展示字段变了
  const button = manager.listButtons()[0];
  assert.equal(button?.icon, 'hammer');
  assert.equal(button?.group, 'zzz');
  assert.equal(button?.label, 'renamed');
  assert.equal(button?.order, 999);
});

await check('buttons[] 指向不存在的条目时跳过并记告警', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btn-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'web', id: 'a/web', command: 'python' }],
      buttons: [{ entry: 'a/web' }, { entry: 'ghost' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btndata-'));
  const runtime = fakeRuntime();
  const manager = new RunDeckManager({
    ctx: runtime.ctx,
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  assert.equal(manager.listButtons().length, 1);
  assert.ok(
    manager.getWarnings().some((warning) => warning.includes('ghost')),
    '应有一条指向不存在条目的告警',
  );
});

await check('本地覆盖写的是 <dataDir>/layout.json，可以读回', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-btn-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'web', id: 'a/web', command: 'python' }],
      buttons: [{ entry: 'a/web' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-btndata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  await manager.setButtonOverride('a/web', { pinned: false, group: 'mine' });
  const layout = manager.getLayout();
  assert.equal(layout.buttons['a/web']?.pinned, false);
  assert.equal(layout.buttons['a/web']?.group, 'mine');
});

/* ================================================================== *
 * 第 5 步改版：焦点项目（按当前会话 cwd）+ 浮动层布局
 * ================================================================== */

/** 造一个带 manifest 的项目目录 + manager。 */
async function makeManager(manifest, runtimeOptions = {}) {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-focus-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), JSON.stringify(manifest, null, 2), 'utf8');
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-focusdata-'));
  const runtime = fakeRuntime(runtimeOptions);
  const manager = new RunDeckManager({
    ctx: runtime.ctx,
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log:
      runtimeOptions.logs !== undefined
        ? (level, message) => runtimeOptions.logs.push(`${level}:${message}`)
        : () => {},
  });
  await manager.initialize();
  return { dir, manager, root: dir.replaceAll('\\', '/'), runtime };
}

/** 造一个 manager，但不把项目目录指进去（模拟"没扫到"）。 */
async function makeDetachedManager() {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-detached-'));
  const runtime = fakeRuntime();
  const manager = new RunDeckManager({
    ctx: runtime.ctx,
    version: '0.0.0',
    config: () => ({ dataDir, configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  return manager;
}

const MANIFEST_3 = {
  version: '2.0.0',
  tasks: [
    { label: 'web', id: 'web', command: 'python' },
    { label: 'desk', id: 'desk', command: 'python' },
    { label: 'build', id: 'build', command: 'python' },
  ],
  buttons: [
    { entry: 'build', order: 30 },
    { entry: 'web', order: 10 },
    { entry: 'desk', order: 20 },
  ],
};

await check('cwd 对不上任何项目时没有焦点，按钮与条目都为空', async () => {
  const { manager } = await makeManager(MANIFEST_3);
  const st = manager.state('D:/somewhere/else');
  assert.equal(st.focused.projectRoot, null);
  assert.deepEqual(st.buttons, []);
  assert.deepEqual(st.focusedEntries, []);
});

await check('state(项目根) 返回该项目的按钮，按 order 排好', async () => {
  const { dir, manager, root } = await makeManager(MANIFEST_3);
  const st = manager.state(dir);
  assert.equal(st.focused.projectRoot, root);
  assert.equal(st.buttons.length, 3);
  // order: web(10) < desk(20) < build(30)
  assert.deepEqual(st.buttons.map((b) => b.entry), ['web', 'desk', 'build']);
  // focusedEntries 是**全部**条目，不受 buttons[] 限制
  assert.equal(st.focusedEntries.length, 3);
});

await check('state()：全局记录与工作区记录分开给（projectRuns / projectWarnings 只含焦点项目）', async () => {
  // 用户的原话："应该全都是当前工作区里的东西，全部工作区的设置……应该在官方的设置入口"。
  // 于是 /state 一次给两份：`runs`/`warnings` 是全量（官方设置页的总览用），
  // `projectRuns`/`projectWarnings` 只含焦点项目（⚙ 面板用）。
  // 切分放在 host 做，前端就没有"忘了筛"的余地。
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dirA = mkdtempSync(join(tmpdir(), 'run-deck-scope-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'run-deck-scope-b-'));
  for (const dir of [dirA, dirB]) mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dirA, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({ version: '2.0.0', tasks: [{ label: 'a', id: 'a', command: 'python' }] }),
    'utf8',
  );
  // B 的清单里有一个悬空按钮：这条告警归 B，不该出现在 A 的面板里。
  writeFileSync(
    join(dirB, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'b', id: 'b', command: 'python' }],
      buttons: [{ entry: 'ghost' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-scope-data-'));
  // B 通过"会话 cwd"进入项目集合（与真实宿主同一条路）。
  const runtime = fakeRuntime({ sessionCwds: [dirB] });
  const manager = new RunDeckManager({
    ctx: runtime.ctx,
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dirA }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  // 一条插件级告警（不属于任何工作区）
  manager.recordWarning('插件数据目录不可用：测试');

  const rootA = dirA.replaceAll('\\', '/');
  const rootB = dirB.replaceAll('\\', '/');
  assert.deepEqual(
    manager.listProjects().map((project) => project.root).sort(),
    [rootA, rootB].sort(),
    '两个项目都要被加载',
  );

  // 在 A 里起一条 run
  const started = await manager.startRun({ projectRoot: rootA, entryId: 'a' });
  assert.equal(started.ok, true);

  const stA = manager.state(dirA);
  assert.equal(stA.projectRuns.length, 1, 'A 的面板只该有 A 的 run');
  assert.equal(stA.projectRuns[0].runId, started.runId);
  assert.equal(stA.runs.length, 1, '全量里也有一条');
  // 插件级告警不进工作区面板
  assert.deepEqual(stA.projectWarnings.filter((w) => w.includes('插件数据目录不可用')), []);
  // B 的悬空按钮告警也不进 A
  assert.deepEqual(stA.projectWarnings.filter((w) => w.includes('ghost')), []);

  const stB = manager.state(dirB);
  assert.deepEqual(stB.projectRuns, [], 'B 没有任何 run');
  assert.equal(stB.runs.length, 1, '全量仍然是全局的');
  assert.ok(
    stB.projectWarnings.some((w) => w.includes('ghost')),
    `B 的悬空按钮告警要归到 B：${JSON.stringify(stB.projectWarnings)}`,
  );
  assert.equal(
    stB.projectWarnings.some((w) => w.includes('插件数据目录不可用')),
    false,
    '插件级告警不属于任何工作区',
  );
  // 没有焦点时（官方设置页那条就是这么问的）：全局有，工作区空
  const global = manager.state();
  assert.equal(global.runs.length, 1);
  assert.ok(global.warnings.some((w) => w.includes('插件数据目录不可用')));
  assert.deepEqual(global.projectRuns, []);
  assert.deepEqual(global.projectWarnings, []);

  await manager.stopRun(started.runId);
});

await check('没有 buttons[] 时自动带出全部条目（策展不是准入）', async () => {
  const { manager, root } = await makeManager({
    version: '2.0.0',
    tasks: [
      { label: 'one', id: 'one', command: 'python' },
      { label: 'two', id: 'two', command: 'python' },
    ],
  });
  assert.deepEqual(manager.state(root).buttons.map((b) => b.entry), ['one', 'two']);
});

await check('buttons[] 指向不存在的条目时跳过并告警', async () => {
  const { manager, root } = await makeManager({
    version: '2.0.0',
    tasks: [{ label: 'one', id: 'one', command: 'python' }],
    buttons: [{ entry: 'one' }, { entry: 'ghost' }],
  });
  const st = manager.state(root);
  assert.equal(st.buttons.length, 1);
  assert.ok(st.warnings.some((w) => w.includes('ghost')));
});

await check('拖拽排序：reorderButtons 把给定顺序写成本地 order', async () => {
  const { manager, root } = await makeManager(MANIFEST_3);
  const result = await manager.reorderButtons(['build', 'desk', 'web'], root);
  assert.equal(result.ok, true);
  assert.deepEqual(manager.state(root).buttons.map((b) => b.entry), ['build', 'desk', 'web']);
});

await check('reorder 只写 order，不动图标/分组/标题', async () => {
  const { manager, root } = await makeManager(MANIFEST_3);
  await manager.setButtonOverride('web', { icon: 'hammer', group: 'mine', label: '我的' }, root);
  await manager.reorderButtons(['build', 'desk', 'web'], root);
  const own = manager.getLayout(root).buttons['web'];
  assert.equal(own?.icon, 'hammer');
  assert.equal(own?.group, 'mine');
  assert.equal(own?.label, '我的');
  assert.equal(typeof own?.order, 'number');
});

await check('密度偏好持久化，且 state 里带回', async () => {
  const { manager, root } = await makeManager(MANIFEST_3);
  assert.equal(manager.state(root).layout.density, undefined, '缺省不该预设密度');
  await manager.setDensity('compact', root);
  assert.equal(manager.state(root).layout.density, 'compact');
  const { readLayoutFile, layoutFileIn, layoutFor } = await import(new URL('../lib/store.js', import.meta.url));
  const file = layoutFileIn(manager.state().dataDir);
  // 落盘的是**这个项目那一格**，不是全局缺省档
  const written = await readLayoutFile(file);
  assert.equal(layoutFor(written, root).density, 'compact');
  assert.equal(written.defaultDensity, undefined, '不该顺手改掉全局缺省档');
});

await check('密度与按钮覆盖按项目隔离（同一个 manager、两个项目）', async () => {
  const { manager, root } = await makeManager(MANIFEST_3);
  // 第二个项目：另一份临时目录里的清单
  const other = mkdtempSync(join(tmpdir(), 'run-deck-other-'));
  mkdirSync(join(other, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(other, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'x', id: 'x', command: 'python' }],
      buttons: [{ entry: 'x' }],
    }),
    'utf8',
  );
  await manager.focusCwd(other);

  // A 项目：切紧凑 + 收起 web
  await manager.setDensity('compact', root);
  await manager.setButtonOverride('web', { pinned: false }, root);

  // B 项目：不该被影响
  assert.equal(manager.state(other).layout.density, undefined, '切 A 的档位不该改到 B');
  assert.equal(manager.state(other).buttons.length, 1, '在 A 里收起 web 不该动到 B 的按钮');
  assert.equal(manager.state(root).buttons.some((b) => b.entry === 'web'), false);

  // B 自己切档，A 保持不变
  await manager.setDensity('icon', other);
  assert.equal(manager.state(other).layout.density, 'icon');
  assert.equal(manager.state(root).layout.density, 'compact', '改 B 不该动 A');
});

await check('同名 entry id 在不同项目里各管各的（port / mode 那类）', async () => {
  const { manager, root } = await makeManager(MANIFEST_3);
  const other = mkdtempSync(join(tmpdir(), 'run-deck-sameid-'));
  mkdirSync(join(other, '.dsh', 'run-deck'), { recursive: true });
  // 两个项目都有一条 id 叫 `desk` 的条目
  writeFileSync(
    join(other, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'desk', id: 'desk', command: 'python' }],
      buttons: [{ entry: 'desk' }],
    }),
    'utf8',
  );
  await manager.focusCwd(other);

  // 在 B 里把 desk 收起
  await manager.setButtonOverride('desk', { pinned: false }, other);
  assert.equal(manager.state(other).buttons.length, 0, 'B 里的 desk 收起');
  assert.ok(
    manager.state(root).buttons.some((b) => b.entry === 'desk'),
    'A 里同名的 desk 不该跟着消失',
  );
});

await check('旧版平铺 layout.json 自动迁移：原有按钮覆盖与密度仍然生效', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-legacy-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        { label: 'one', id: 'one', command: 'python' },
        { label: 'two', id: 'two', command: 'python' },
      ],
      buttons: [{ entry: 'one' }, { entry: 'two' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-legacydata-'));
  // 升级前留下的 v1 文件：顶层 density + 顶层 buttons
  writeFileSync(
    join(dataDir, 'layout.json'),
    `${JSON.stringify({ buttons: { two: { pinned: false } }, density: 'compact' }, null, 2)}\n`,
    'utf8',
  );
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const st = manager.state(dir);
  assert.deepEqual(st.buttons.map((b) => b.entry), ['one'], '旧文件里收起的 two 仍要收起');
  assert.equal(st.layout.density, 'compact', '旧文件里的密度仍要生效');
});

await check('非法密度被拒', async () => {
  const { manager } = await makeManager(MANIFEST_3);
  assert.equal((await manager.setDensity('enormous')).ok, false);
});

await check('正在跑的条目在按钮上带 active/status；停掉即消失', async () => {
  const { manager, root } = await makeManager(MANIFEST_3);
  const started = await manager.startRun({ projectRoot: root, entryId: 'web', sessionId: 'session-1' });
  assert.equal(started.ok, true);
  const web = manager.state(root).buttons.find((b) => b.entry === 'web');
  assert.equal(web?.active, true);
  assert.equal(web?.status, 'running');
  await manager.stopRun(manager.state().runs[0].runId);
  assert.equal(
    manager.state(root).buttons.find((b) => b.entry === 'web')?.active,
    undefined,
  );
});

await check('focusCwd 让任意目录成为焦点（无需注册成工作区）', async () => {
  const manager = await makeDetachedManager();
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-anydir-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({ version: '2.0.0', tasks: [{ label: 'x', id: 'x', command: 'python' }] }),
    'utf8',
  );
  // 初始没扫到这个目录
  assert.equal(manager.state(dir).focused.projectRoot, null);
  const result = await manager.focusCwd(dir);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.focused.projectRoot, dir.replaceAll('\\', '/'));
  // 之后 state 就能看到它
  assert.equal(manager.state(dir).buttons.length, 1);
});

await check('focusCwd 对没有 manifest 的目录：仍是焦点，并说明原因', async () => {
  const manager = await makeDetachedManager();
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-empty-'));
  const result = await manager.focusCwd(dir);
  assert.equal(result.ok, true);
  if (result.ok) {
    // 条要一直在：空目录也算焦点，`+` 才有地方建第一条（而不是"没有焦点"整条消失）
    assert.equal(result.focused.projectRoot, dir.replaceAll('\\', '/'));
    assert.match(result.focused.reason ?? '', /这个目录还没有 \.dsh\/run-deck\/run\.json/);
  }
});

await check('cwd 大小写/分隔符不同也能对上同一个项目', async () => {
  const { dir, manager, root } = await makeManager(MANIFEST_3);
  const st = manager.state(dir.replaceAll('\\', '/').toUpperCase());
  assert.equal(st.focused.projectRoot, root);
  assert.equal(st.buttons.length, 3);
});

/* ────────────────────────────────────────────────────────────────────
 * 会话级插槽那条路。
 *
 * 回归背景：浮动条注册在会话级插槽 `conversation.input.overlay`，而宿主渲染它时
 * owner props 是**空对象**（ui-conversation: `renderSlot(key, {})`），会话 id 只能
 * 从注册项的 `inject(sessionId)` 拿。旧实现在组件里读 `props.sessionId`，于是：
 * 客户端恒为 undefined → 请求里既没有 cwd 也没有 sessionId → /state 返回
 * focused=null、buttons=[] → FloatingBar 返回 null → **按钮条永远不渲染**。
 * 修法：客户端把 sessionId 报上来，host 用内存会话存储的 header.cwd 解析成项目，
 * 并且**在请求时现读磁盘**（启动那一刻 workspaceRegistry/sessions 可能都是空的）。
 * ──────────────────────────────────────────────────────────────────── */

/** 假宿主 ctx：只提供 sessions 服务，形状与 live Inspect 目录一致。 */
function fakeSessionCtx(sessions) {
  return { get: (name) => (name === 'sessions' ? sessions : undefined) };
}

/**
 * 假宿主 ctx：sessions（内存存储）+ sessionController（会话目录）。
 *
 * 形状照抄本机 live 声明：`list → { items: SessionSummary[] }`、
 * `SessionSummary = { sessionId, cwd?, … }`；`inspect → { meta: SessionHeader, events }`、
 * `SessionHeader = { id, cwd?, … }`。
 */
function fakeCatalogCtx({ sessions, controller }) {
  return {
    get: (name) =>
      name === 'sessions' ? sessions : name === 'sessionController' ? controller : undefined,
  };
}

/** 假 ServerResponse：只记状态码与 body。 */
function fakeResponse() {
  return {
    status: 0,
    body: '',
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    writeHead(status) {
      this.status = status;
    },
    end(body) {
      this.body = body;
    },
  };
}

/** 走一次真实的路由（method/url/headers 都是真实形状），返回解析后的 JSON。 */
async function callRoute(routes, path, query, options = {}) {
  const route = routes.find((candidate) => candidate.path === path);
  assert.ok(route !== undefined, `没有注册 ${path}`);
  const res = fakeResponse();
  const payload = options.body === undefined ? null : JSON.stringify(options.body);
  await route.handle(
    {
      method: options.method ?? 'GET',
      url: `${path}${query ?? ''}`,
      headers: { host: '127.0.0.1:43120' },
      ...(payload === null
        ? {}
        : {
            async *[Symbol.asyncIterator]() {
              yield Buffer.from(payload, 'utf8');
            },
          }),
    },
    res,
  );
  return JSON.parse(res.body);
}

await check('sessionCwd 从 host 会话存储的 header.cwd 解析出工作目录', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const manager = new RunDeckManager({
    ctx: fakeSessionCtx({
      get: (id) => (id === 's1' ? { id: 's1', header: { cwd: 'D:/work/demo' } } : undefined),
    }),
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  assert.equal(manager.sessionCwd('s1'), 'D:/work/demo');
  assert.equal(manager.sessionCwd('  '), null);
  assert.equal(manager.sessionCwd('不存在'), null);
});

await check('sessions 服务缺失时 sessionCwd 返回 null，不抛错', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  assert.equal(manager.sessionCwd('s1'), null);
  assert.equal(await manager.sessionCwdAsync('s1'), null);
});

/* ── 会话目录兜底：这是"重启后空闲会话没有按钮"的修复 ── */

await check('空闲会话不在内存存储里时，sessionCwdAsync 退到会话目录（list）并只用对上号的那条', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const calls = { list: 0, inspect: 0 };
  const controller = {
    list: async () => {
      calls.list += 1;
      return {
        items: [
          { sessionId: 'idle-1', agentAvailable: false, cwd: 'D:/work/demo' },
          { sessionId: 'idle-2', agentAvailable: true, cwd: 'D:/work/Sample' },
          { sessionId: 'idle-3', agentAvailable: false }, // 没有 cwd 的条目
        ],
      };
    },
    // 目录里查不到这条会话时，inspect 也**不该**编出一个 cwd 来
    inspect: async (id) => {
      calls.inspect += 1;
      return { meta: { id }, events: [] };
    },
  };
  const manager = new RunDeckManager({
    ctx: fakeCatalogCtx({ sessions: { get: () => undefined, list: () => [] }, controller }),
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  assert.equal(await manager.sessionCwdAsync('idle-1'), 'D:/work/demo');
  assert.equal(await manager.sessionCwdAsync('idle-2'), 'D:/work/Sample');
  assert.equal(calls.list, 2);
  // 同一个会话再来一次：走缓存，不再读目录
  assert.equal(await manager.sessionCwdAsync('idle-1'), 'D:/work/demo');
  assert.equal(calls.list, 2);
  // 目录里找不到的会话：不猜（既不编一个 cwd，也不抛错）
  assert.equal(await manager.sessionCwdAsync('idle-9'), null);
  assert.equal(calls.list, 3);
  assert.equal(calls.inspect, 1);
  // 条目在目录里但没有 cwd ⇒ 结论是"不知道"，不是"随便挑一个"
  assert.equal(await manager.sessionCwdAsync('idle-3'), null);
  assert.equal(await manager.sessionCwdAsync('  '), null);
});

await check('目录 list 里没有 cwd 时退到 inspect，且取 meta.cwd 而不是事件里的 cwd', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  let inspected = 0;
  const controller = {
    list: async () => ({ items: [{ sessionId: 's9' }] }),
    inspect: async (id) => {
      inspected += 1;
      // 事件流里也可能出现 cwd（工具调用），它**不是**这条会话的工作目录
      return { meta: { id, cwd: 'D:/work/scratch' }, events: [{ cwd: 'D:/elsewhere' }] };
    },
  };
  const manager = new RunDeckManager({
    ctx: fakeCatalogCtx({ sessions: { get: () => undefined, list: () => [] }, controller }),
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  assert.equal(await manager.sessionCwdAsync('s9'), 'D:/work/scratch');
  assert.equal(inspected, 1);
  // 第二次从缓存拿，不再调 inspect（inspect 会把整条会话日志读进来，必须只走一次）
  assert.equal(await manager.sessionCwdAsync('s9'), 'D:/work/scratch');
  assert.equal(inspected, 1);
});

await check('sessionController.list 按 0.4 契约收到真实 AbortSignal；没有 inspect 也能解析', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  let seenRequest;
  let seenSignal;
  const controller = {
    list: async (request, signal) => {
      seenRequest = request;
      seenSignal = signal;
      return { items: [{ sessionId: 'cold-1', agentAvailable: false, cwd: 'D:/work/cold' }] };
    },
    // 0.4 的 SessionController 已没有 inspect：这里故意不给。
  };
  const manager = new RunDeckManager({
    ctx: fakeCatalogCtx({ sessions: { get: () => undefined, list: () => [] }, controller }),
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  assert.equal(await manager.sessionCwdAsync('cold-1'), 'D:/work/cold');
  assert.deepEqual(seenRequest, {});
  assert.ok(seenSignal instanceof AbortSignal, 'list 的第二个参数必须是真实 AbortSignal');
  assert.equal(seenSignal.aborted, false);
});

await check('内存存储里有这条会话时不读会话目录；目录抛错也只记告警', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  let listed = 0;
  const live = {
    get: (id) => (id === 's1' ? { id: 's1', header: { cwd: 'D:/live' } } : undefined),
    list: () => [],
  };
  const controller = {
    list: async () => {
      listed += 1;
      throw new Error('目录服务不可用');
    },
  };
  const manager = new RunDeckManager({
    ctx: fakeCatalogCtx({ sessions: live, controller }),
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  assert.equal(await manager.sessionCwdAsync('s1'), 'D:/live');
  assert.equal(listed, 0);
  // 目录抛错：返回 null（不猜），并把原因记进 warnings
  assert.equal(await manager.sessionCwdAsync('idle-1'), null);
  assert.equal(listed, 1);
  assert.ok(manager.getWarnings().some((line) => line.includes('目录服务不可用')));
});

await check('cwd 的来路与"没解析出来"各打一行日志（重启后为什么没按钮要能自查）', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const lines = [];
  const controller = {
    list: async () => ({ items: [{ sessionId: 'idle-1', cwd: 'D:/work/demo' }] }),
  };
  const manager = new RunDeckManager({
    ctx: fakeCatalogCtx({
      sessions: { get: (id) => (id === 's1' ? { id: 's1', header: { cwd: 'D:/live' } } : undefined), list: () => [] },
      controller,
    }),
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: (level, message) => lines.push(`${level}:${message}`),
  });
  assert.equal(await manager.sessionCwdAsync('s1'), 'D:/live');
  assert.ok(lines.some((line) => line.includes('内存会话存储') && line.includes('D:/live')));
  assert.equal(await manager.sessionCwdAsync('idle-1'), 'D:/work/demo');
  assert.ok(lines.some((line) => line.includes('会话目录 sessionController.list')));
  // 同一个会话只打一行（不会被 2.5 秒的轮询刷屏）
  const before = lines.length;
  await manager.sessionCwdAsync('s1');
  await manager.sessionCwdAsync('idle-1');
  assert.equal(lines.length, before);
  // 解析不出来时，日志里必须有一句能读的话，而不是什么都没有
  assert.equal(await manager.sessionCwdAsync('idle-9'), null);
  assert.ok(lines.some((line) => line.includes('没解析出工作目录') && line.includes('整条隐藏')));
});

await check('/state?sessionId= 端到端：会话不在内存存储里（重启后的空闲会话）也能出按钮', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-idle-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), JSON.stringify(MANIFEST_3), 'utf8');
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-idledata-'));
  const manager = new RunDeckManager({
    ctx: fakeCatalogCtx({
      // 内存会话存储是空的 = 重启后这条会话只是被"查看"，没有被激活
      sessions: { get: () => undefined, list: () => [] },
      controller: { list: async () => ({ items: [{ sessionId: 'idle-1', cwd: dir }] }) },
    }),
    version: '0.0.0',
    config: () => ({ dataDir, configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  assert.equal(manager.listProjects().length, 0);

  const routes = createRoutes({
    manager,
    ready: Promise.resolve(),
    trustedHosts: () => [],
    log: () => {},
  });
  const st = await callRoute(routes, '/dsh-run-deck/api/state', '?sessionId=idle-1');
  assert.equal(st.focused.projectRoot, dir.replaceAll('\\', '/'));
  assert.equal(st.buttons.length, 3);
  // 没有会话 id 时仍然没有焦点（不是"随便猜一个项目"）
  const bare = await callRoute(routes, '/dsh-run-deck/api/state', '');
  assert.equal(bare.focused, null);
  assert.equal(bare.buttons.length, 0);
});

await check('ensureProject 把磁盘上的目录现读成项目（启动扫描为空也能用）', async () => {
  const manager = await makeDetachedManager();
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-ensure-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), JSON.stringify(MANIFEST_3), 'utf8');
  assert.equal(manager.listProjects().length, 0);
  assert.equal(await manager.ensureProject(dir), true);
  assert.equal(manager.state(dir).buttons.length, 3);
  // 没有 manifest 的目录不追加，也不抛错
  assert.equal(await manager.ensureProject(mkdtempSync(join(tmpdir(), 'run-deck-none-'))), false);
});

await check('项目先被加载、清单后写出来：下一轮 ensureProject 就重读（不用重启）', async () => {
  const manager = await makeDetachedManager();
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-late-'));
  // 第一次进来时目录里没有清单：项目仍然算焦点（0 条），configFile 是 undefined
  const first = await manager.focusCwd(dir);
  assert.equal(first.ok, true);
  assert.deepEqual(manager.state(dir).buttons, []);

  // 之后手写清单。以前 manifestChanged 对 configFile===undefined 直接返回 false，
  // 于是要重启 DSH 才能看见按钮（Other 加 server 时就是这么被绊住的）。
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), JSON.stringify(MANIFEST_3), 'utf8');
  assert.equal(await manager.ensureProject(dir), true);
  assert.equal(manager.state(dir).buttons.length, 3);
});

await check('清单被改过时自动重读（不用重启、也不用知道 /run-deck list 会重读）', async () => {
  const logs = [];
  const { manager, dir, root } = await makeManager(MANIFEST_3, { logs });
  const manifest = join(dir, '.dsh', 'run-deck', 'run.json');
  assert.equal(manager.state(root).buttons.length, 3);

  // 改清单：换掉 buttons[]（只留一条），并把 mtime 往前推，保证与上次读到的不同
  writeFileSync(
    manifest,
    JSON.stringify({ version: '2.0.0', tasks: MANIFEST_3.tasks, buttons: [{ entry: 'desk' }] }),
    'utf8',
  );
  const later = new Date(Date.now() + 2000);
  utimesSync(manifest, later, later);

  // 走的是 /state 的那条路：先 ensureProject（它负责"现读 + 看 mtime"），再取状态
  await manager.ensureProject(root);
  const after = manager.state(root);
  assert.deepEqual(after.buttons.map((b) => b.entry), ['desk'], '改了 run.json 之后下一轮就该生效');
  assert.ok(logs.some((line) => line.includes('清单变了，已重读')));
  // 没再改就别重复读（只打一行）
  await manager.ensureProject(root);
  await manager.ensureProject(root);
  assert.equal(logs.filter((line) => line.includes('清单变了，已重读')).length, 1);
});

await check('清单被删掉时把过期的项目换掉（不再留旧按钮，但仍是焦点）', async () => {
  const { manager, dir, root } = await makeManager(MANIFEST_3);
  await manager.ensureProject(root);
  assert.equal(manager.state(root).buttons.length, 3);
  rmSync(join(dir, '.dsh', 'run-deck', 'run.json'));
  await manager.ensureProject(root);
  const after = manager.state(root);
  assert.deepEqual(after.buttons, [], '文件没了就不该还留着上一次的按钮');
  assert.equal(after.focused.projectRoot, root, '目录本身还在，条也要在（+ 可以重新建条目）');
  assert.match(after.focused.reason ?? '', /这个目录还没有 \.dsh\/run-deck\/run\.json/);
});

await check('/state?sessionId= 端到端：会话 → 项目 → 按钮（这是浮动条的主路径）', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-wire-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(join(dir, '.dsh', 'run-deck', 'run.json'), JSON.stringify(MANIFEST_3), 'utf8');
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-wiredata-'));
  // configPath 留空 = 模拟"启动时一个项目根目录都没扫到"（日志里的 0 个项目根目录）
  const manager = new RunDeckManager({
    ctx: fakeSessionCtx({ get: (id) => (id === 's1' ? { id: 's1', header: { cwd: dir } } : undefined) }),
    version: '0.0.0',
    config: () => ({ dataDir, configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  assert.equal(manager.listProjects().length, 0);

  const routes = createRoutes({
    manager,
    ready: Promise.resolve(),
    trustedHosts: () => [],
    log: () => {},
  });

  const withSession = await callRoute(routes, '/dsh-run-deck/api/state', '?sessionId=s1');
  assert.equal(withSession.focused.projectRoot, dir.replaceAll('\\', '/'));
  assert.equal(withSession.buttons.length, 3);
  assert.equal(withSession.focusedEntries.length, 3);

  // 不带任何参数 = 没有焦点，浮动层隐藏（切到没有 run.json 的目录就是这条）
  const without = await callRoute(routes, '/dsh-run-deck/api/state', '');
  assert.equal(without.focused, null);
  assert.equal(without.buttons.length, 0);

  // ?cwd= 那条路仍然有效
  const byCwd = await callRoute(
    routes,
    '/dsh-run-deck/api/state',
    `?cwd=${encodeURIComponent(dir)}`,
  );
  assert.equal(byCwd.buttons.length, 3);
});

await check('/ping 把客户端半边的诊断写进 host 日志', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const lines = [];
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir: '', configPath: '' }),
    configSource: () => 'defaults',
    log: () => {},
  });
  const routes = createRoutes({
    manager,
    ready: Promise.resolve(),
    trustedHosts: () => [],
    log: (level, message) => lines.push(`${level}:${message}`),
  });
  const ping = routes.find((candidate) => candidate.path.endsWith('/ping'));
  const res = fakeResponse();
  await ping.handle(
    {
      method: 'POST',
      url: '/dsh-run-deck/api/ping',
      headers: { host: '127.0.0.1:43120' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ stage: 'client-loaded' }), 'utf8');
      },
    },
    res,
  );
  assert.equal(JSON.parse(res.body).ok, true);
  assert.ok(lines.some((line) => line.includes('client ping: client-loaded')));
});

/* ================================================================== *
 * 执行接线：点按钮**真的起终端**（这条链路早先是断的：只登记、不起进程）
 * ================================================================== */

await check('起一条 run：真的开一条 PTY（ctx.subprocess.spawnTerminal）把命令行跑起来', async () => {
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const result = await manager.startRun({
    projectRoot: root,
    entryId: 'web',
    sessionId: 'session-1',
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'running');
  assert.equal(result.pid, 4242);
  assert.equal(result.ownerSessionId, 'session-1');
  // 执行缝收到的是**完全指定**的 argv：shell + `/d /s /c` + 承载命令行的临时 .bat。
  // Windows 走 .bat 是刻意的（见 exec.ts 的说明）：直接把命令行当 argv 交给 node-pty，
  // 它会给整串再加一层引号并把内层 " 转义成 \"，cmd 只剥最外一层，于是带空格的参数
  // 会变成两个参数。这里断言"命令行没有直接出现在 argv 里"，把那条退化守住。
  assert.equal(runtime.calls.spawn.length, 1);
  const spec = runtime.calls.spawn[0];
  assert.equal(spec.argv.length, 5);
  assert.deepEqual(spec.argv.slice(0, 4), ['C:/Windows/system32/cmd.exe', '/d', '/s', '/c']);
  assert.match(spec.argv[4], /\.bat$/u, 'Windows 上应当交给临时 .bat，而不是裸命令行');
  assert.equal(spec.argv.includes('python'), false, '命令行不该直接进 argv（引号会被二次转义）');
  assert.equal(spec.cwd, root);
  assert.equal(spec.shellActivity, false, '执行完就退的 shell 不是交互式 shell');
  assert.equal(spec.terminalType, 'xterm-256color');
  assert.deepEqual(spec.env, { DSH_SESSION_ID: 'session-1' });
  // 同一条目重复跑仍被挡住：不再开第二条 PTY
  const again = await manager.startRun({
    projectRoot: root,
    entryId: 'web',
    sessionId: 'session-1',
  });
  assert.equal(again.ok, false);
  assert.equal(runtime.calls.spawn.length, 1);
});

await check('后台条目自己退出后，状态转 exited 且可以直接重跑（不必先 stop）', async () => {
  // 用户实测的坑：脚本已经 exit 1，run 却回 [running]，再点同一颗按钮被
  // "已经有一个进行中的运行"挡住，必须手动 stop 一次才能重来。
  const manifest = {
    version: '2.0.0',
    tasks: [
      { label: 'watch', id: 'watch', command: 'python', isBackground: true },
    ],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  const started = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  assert.equal(started.ok, true);
  assert.equal(manager.getRun(started.runId)?.status, 'running');

  // 脚本自己 exit 1（没有就绪行，也没有人 stop）
  runtime.exit(1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(manager.getRun(started.runId)?.status, 'exited', '进程没了状态就该是 exited');
  assert.equal(manager.getRun(started.runId)?.exitCode, 1);

  // 直接重跑：不该被旧记录挡住
  const again = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  assert.equal(again.ok, true, `旧记录已经结束，不该拒绝：${again.message ?? ''}`);
  assert.equal(runtime.calls.spawn.length, 2);
});

await check('reapStaleRuns：抓手已经不在的 run 会被结算掉（僵尸记录不会永远占用条目）', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [{ label: 'watch', id: 'watch', command: 'python', isBackground: true }],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  const started = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  // 模拟"宿主先收掉 PTY 句柄、done 没落定"：把抓手摘掉，状态仍写着 running
  manager['taps'].delete(started.runId);
  assert.equal(manager.getRun(started.runId)?.status, 'running', '前提：记录还犟在 running');
  const reaped = manager.reapStaleRuns();
  assert.equal(reaped, 1);
  assert.equal(manager.getRun(started.runId)?.status, 'exited');
  const again = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  assert.equal(again.ok, true);
  assert.equal(runtime.calls.spawn.length, 2);
});

await check('reconcileRuns：抓手还在、done 永不落定，但前台进程组已消失 → 按已退出结算', async () => {
  // 第 4 条反馈真正的病根。同步对账看不出任何异常（抓手在、finished 是 false），
  // 唯一的事实来源是执行缝：`inspectForeground()` 在没进程的终端上返回 undefined。
  const manifest = {
    version: '2.0.0',
    tasks: [{ label: 'watch', id: 'watch', command: 'python', isBackground: true }],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  // 让执行缝报告"前台进程组已消失"，同时 done 永不落定
  runtime.handle.inspectForeground = async () => undefined;
  const started = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  assert.equal(started.ok, true);
  assert.equal(manager.getRun(started.runId)?.status, 'running', '前提：done 没落定，仍是 running');
  assert.equal(manager.reapStaleRuns(), 0, '同步对账看不出问题（这正是当初漏掉的那条路）');

  const reaped = await manager.reconcileRuns();
  assert.equal(reaped, 1, '异步探测要认出"进程没了"');
  assert.equal(manager.getRun(started.runId)?.status, 'exited');

  // 关键：直接重跑不该被挡住
  const again = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  assert.equal(again.ok, true, `进程已消失，不该拒绝：${again.message ?? ''}`);
  assert.equal(runtime.calls.spawn.length, 2);
});

await check('reconcileRuns：问不到前台进程（抛错）时保守不动，不把真在跑的服务判死', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [{ label: 'watch', id: 'watch', command: 'python', isBackground: true }],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  runtime.handle.inspectForeground = async () => {
    throw new Error('执行缝正忙');
  };
  const started = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  assert.equal(started.ok, true);
  const reaped = await manager.reconcileRuns();
  assert.equal(reaped, 0, '问不到 ≠ 死了');
  assert.equal(manager.getRun(started.runId)?.status, 'running');
});

await check('reconcileRuns：前台进程组还在（拿得到 id）时绝不动它', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [{ label: 'watch', id: 'watch', command: 'python', isBackground: true }],
  };
  const { manager, root } = await makeManager(manifest);
  const started = await manager.startRun({ projectRoot: root, entryId: 'watch' });
  const reaped = await manager.reconcileRuns();
  assert.equal(reaped, 0);
  assert.equal(manager.getRun(started.runId)?.status, 'running');
});

await check('已结束的 run 记录只留最近若干条，其余从内存里丢掉（界面不该堆出一屏"进行中"）', async () => {
  // 用户报的现象：⚙ 面板的「进行中的运行」列着一串 `App · debug · exited · exit 0`，
  // 明明早就不在跑了。病根不止界面那一处——`runs` 这个 Map 只增不删，
  // 每点一次按钮就多一条记录，`/state` 每 2.5 秒把它们全部推给界面。
  const manifest = {
    version: '2.0.0',
    tasks: [{ label: 'debug', id: 'debug', command: 'python' }],
  };
  const { manager, root, runtime } = await makeManager(manifest);

  const KEEP = 20; // 与 manager.ts 的 KEEP_FINISHED_RUNS 对齐
  const total = KEEP + 5;
  const ids = [];
  for (let index = 0; index < total; index += 1) {
    const started = await manager.startRun({ projectRoot: root, entryId: 'debug' });
    assert.equal(started.ok, true, `第 ${index + 1} 次起跑应当成功：${started.message ?? ''}`);
    ids.push(started.runId);
    runtime.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(runtime.calls.spawn.length, total);
  const kept = manager.listRuns();
  assert.equal(kept.length, KEEP, `内存里最多留 ${KEEP} 条已结束记录，实际 ${kept.length}`);
  // 自己退出的那条要立刻能重跑（修剪不能把"当前这条"也删掉）
  assert.ok(kept.some((run) => run.runId === ids.at(-1)), '最近一条必须还在');

  // 顺序仍按 startedAt 倒序：界面第一行是最近那条
  for (let index = 1; index < kept.length; index += 1) {
    assert.ok(kept[index - 1].startedAt >= kept[index].startedAt, 'listRuns 必须按 startedAt 倒序');
  }

  // 修剪只碰已结束的：正在跑的一条都不能动
  const live = await manager.startRun({ projectRoot: root, entryId: 'debug' });
  assert.equal(live.ok, true);
  for (let index = 0; index < 3; index += 1) {
    runtime.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      manager.listRuns().some((run) => run.runId === live.runId),
      `正在跑的 ${live.runId} 被当成历史删掉了`,
    );
  }
});

await check('单次运行的 env 叠在 options.env 之上（不写回清单，只影响这一次）', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [
      {
        label: 'web',
        id: 'web',
        command: 'python',
        options: { env: { PORT: '5180', FROM_MANIFEST: 'yes' } },
      },
    ],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  const result = await manager.startRun({
    projectRoot: root,
    entryId: 'web',
    env: { PORT: '5199', APP_HOME: 'D:/tmp/app' },
  });
  assert.equal(result.ok, true);
  const env = runtime.calls.spawn[0].env;
  assert.equal(env.PORT, '5199', '本次运行的 env 优先级更高');
  assert.equal(env.FROM_MANIFEST, 'yes', '清单里的其它键仍然生效');
  assert.equal(env.APP_HOME, 'D:/tmp/app');
  // 清单没被改写
  const entry = manager.findEntry(root, 'web');
  assert.equal(entry?.raw?.options?.env?.PORT, '5180');
  assert.equal(entry?.raw?.options?.env?.APP_HOME, undefined);
});

await check('全文日志：run 的输出落到 <dataDir>/logs/<runId>.log，可按 offset 读', async () => {
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const started = await manager.startRun({ projectRoot: root, entryId: 'web', sessionId: 's' });
  assert.equal(started.ok, true);
  assert.ok(started.logFile !== undefined, 'run 记录要带日志路径');
  assert.match(started.logFile, /logs[\\/]run-.*\.log$/u);

  // 喂两批输出，中间跨过一次轮询
  runtime.feed('first line\nsecond line\n');
  await new Promise((resolve) => setTimeout(resolve, 900));
  runtime.feed('third line\n');
  await new Promise((resolve) => setTimeout(resolve, 900));

  const read = await manager.readRunLog(started.runId, 0, 100_000);
  assert.equal(read.ok, true, String(read.message ?? ''));
  assert.match(read.text, /first line/);
  assert.match(read.text, /second line/);
  assert.match(read.text, /third line/);
  // 文件头自证是哪一条
  assert.match(read.text, new RegExp(started.runId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  assert.equal(read.size, read.text.length);

  // offset 往后读
  const later = await manager.readRunLog(started.runId, read.size, 1000);
  assert.equal(later.ok, true);
  assert.equal(later.text, '');
  assert.equal(later.nextOffset, read.size);
});

await check('readRunLog 对不存在的 run 明确报错（不返回空字符串冒充成功）', async () => {
  const { manager } = await makeManager(MANIFEST_3);
  const read = await manager.readRunLog('run-ghost');
  assert.equal(read.ok, false);
  assert.match(read.message, /run-ghost/);
});

await check('options.env 真的交给 PTY：与宿主环境叠加，值里的 ${env:…} 先展开', async () => {
  const { manager, root, runtime } = await makeManager({
    version: '2.0.0',
    tasks: [
      {
        label: 'web',
        id: 'web',
        command: 'python',
        options: { env: { PATH: 'C:/Qt/6.5.3/msvc2019_64/bin;${env:PATH}', PORT: '9001' } },
      },
    ],
  });
  const expectedPath = `C:/Qt/6.5.3/msvc2019_64/bin;${process.env.PATH ?? ''}`;
  assert.deepEqual(manager.state(root).focusedEntries[0].env, {
    PATH: expectedPath,
    PORT: '9001',
  });

  const result = await manager.startRun({ projectRoot: root, entryId: 'web', sessionId: 's1' });
  assert.equal(result.ok, true);
  const env = runtime.calls.spawn[0].env;
  assert.equal(env.PORT, '9001');
  assert.equal(env.PATH, expectedPath);
  assert.equal(env.DSH_SESSION_ID, 's1');
});

await check('POSIX 上是 <shell> -c + 整条命令行（POSIX 不经过 node-pty 的 MSVC 转义，不需要 .bat）', async () => {
  const posix = await makeManager(MANIFEST_3, { platform: 'posix' });
  await posix.manager.startRun({ projectRoot: posix.root, entryId: 'web', sessionId: 's' });
  assert.deepEqual(posix.runtime.calls.spawn[0].argv, ['/bin/sh', '-c', 'python']);

  // 问不到默认 shell 时 Windows 退到 cmd.exe；命令行走 .bat（与上面那条同一个理由）
  const bare = await makeManager(MANIFEST_3, { noShell: true });
  await bare.manager.startRun({ projectRoot: bare.root, entryId: 'web', sessionId: 's' });
  const argv = bare.runtime.calls.spawn[0].argv;
  assert.deepEqual(argv.slice(0, 4), ['cmd.exe', '/d', '/s', '/c']);
  assert.match(argv[4], /\.bat$/u);
});

await check('带空格的参数不再被引号打碎：命令行落进 .bat，内容与渲染出来的一致', async () => {
  // 实测过的真实故障：`cmd /d /s /c "<命令行>"` 把整串当一个 argv 交给 node-pty，
  // node-pty 再加一层引号并把内层 " 转义成 \"；cmd 只剥最外一层，于是
  //   python p.py "two words"
  // 的子进程实际收到 ["\"two", "words\""]。含空格的参数/值从第一版起就没跑通过。
  // 现在 Windows 上改用临时 .bat 承载，引号由 cmd 在批处理内部解析。
  const manifest = {
    version: '2.0.0',
    tasks: [
      {
        label: 'quoted',
        id: 'quoted',
        command: 'python',
        args: ['p.py', 'two words', '-c', 'print(1)'],
      },
    ],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  const started = await manager.startRun({ projectRoot: root, entryId: 'quoted' });
  assert.equal(started.ok, true);

  const spec = runtime.calls.spawn[0];
  const tail = spec.argv.at(-1);
  assert.match(tail, /\.bat$/u, 'Windows 上命令行必须走 .bat，不能直接当 argv');
  const body = readFileSync(tail, 'utf8');
  // .bat 里应当是与 renderCommandLine 一致的那条命令（含引号），而不是被转义过的版本
  assert.ok(body.includes('"two words"'), `带空格的参数要以引号形式留在脚本里：${body}`);
  assert.ok(!body.includes('\\"'), `不该出现 \\" 转义（那正是会坏掉的那种）：${body}`);
  // CRLF 行尾：cmd 对只带 LF 的 .bat 会当成一行
  assert.ok(body.includes('\r\n'), '批处理要用 CRLF 行尾');
});

await check('sweepCommandScripts 清掉旧的临时脚本，但不碰正在跑的（一小时内的）', async () => {
  const { sweepCommandScripts } = await import(new URL('../lib/exec.js', import.meta.url));
  const { utimesSync } = await import('node:fs');
  const dir = join(tmpdir(), 'dsh-run-deck');
  mkdirSync(dir, { recursive: true });
  const fresh = join(dir, 'run-smoke-fresh.bat');
  const old = join(dir, 'run-smoke-old.bat');
  writeFileSync(fresh, '@echo off\r\n', 'utf8');
  writeFileSync(old, '@echo off\r\n', 'utf8');
  // 把"旧"那个的时间推到两小时前
  const twoHoursAgo = Date.now() / 1000 - 7200;
  utimesSync(old, twoHoursAgo, twoHoursAgo);

  const removed = await sweepCommandScripts();
  assert.ok(removed >= 1, `应当至少清掉那个旧的，实际 ${removed}`);
  assert.equal(existsSync(old), false, '两小时前的要清掉');
  assert.equal(existsSync(fresh), true, '刚写出来的不能动（可能正在跑）');

  rmSync(fresh, { force: true });
  rmSync(old, { force: true });
});

await check('临时 .bat 落在系统临时目录、且进程结算后会删掉', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [{ label: 'one', id: 'one', command: 'python', args: ['a.js'] }],
  };
  const { manager, root, runtime } = await makeManager(manifest);
  const started = await manager.startRun({ projectRoot: root, entryId: 'one' });
  assert.equal(started.ok, true);
  const script = runtime.calls.spawn[0].argv.at(-1);
  const normalized = script.replaceAll('\\', '/');
  assert.ok(
    normalized.includes('dsh-run-deck/'),
    `脚本该落在插件自己的临时目录，实际：${script}`,
  );
  assert.ok(
    !normalized.includes(`${root}/`),
    `脚本不该落进用户项目里（.dsh/ 常被提交）：${script}`,
  );
  assert.ok(existsSync(script), '起跑时脚本要在');
  runtime.exit(0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(existsSync(script), false, '进程结算后临时脚本要删掉');
});

await check('没有 sessionId 也能跑（执行缝不需要 Agent owner）；缺执行缝时明确失败且不起进程', async () => {
  // sessionId 现在只是记录 + DSH_SESSION_ID，不再用来定 owner：
  // 空闲会话点按钮也能真跑起来（"点了没反应"的另一半原因就是这个）。
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const anonymous = await manager.startRun({ projectRoot: root, entryId: 'web' });
  assert.equal(anonymous.ok, true);
  assert.equal(anonymous.ownerSessionId, undefined);
  assert.equal(runtime.calls.spawn[0].env, undefined);
  await manager.stopRun(anonymous.runId);

  // 有项目、没有 subprocess 服务（原样告诉人"缺什么"，而不是假装在跑）
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-nosub-'));
  const noSeam = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: root }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await noSeam.initialize();
  const failed = await noSeam.startRun({ projectRoot: root, entryId: 'web', sessionId: 'session-1' });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /subprocess/);
  assert.equal(failed.code, 'TERMINAL_UNAVAILABLE');

  // spawnTerminal 自己抛错 → 一条能读懂的失败
  const broken = await makeManager(MANIFEST_3, { spawnError: 'ConPTY 分配失败' });
  const spawnFailed = await broken.manager.startRun({
    projectRoot: broken.root,
    entryId: 'web',
    sessionId: 'session-1',
  });
  assert.equal(spawnFailed.ok, false);
  assert.match(spawnFailed.message, /ConPTY 分配失败/);
  assert.equal(spawnFailed.code, 'SPAWN_FAILED');
});

await check('停止：先给前台进程组发 SIGINT（脚本自己的清理处理器就挂在那上面）', async () => {
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const started = await manager.startRun({
    projectRoot: root,
    entryId: 'web',
    sessionId: 'session-1',
  });
  const stopped = await manager.stopRun(started.runId);
  assert.equal(stopped.ok, true);
  assert.deepEqual(runtime.calls.signal, ['SIGINT']);
  assert.equal(runtime.calls.terminate.length, 0, 'SIGINT 投递成功时不该直接关掉 PTY');
  assert.equal(manager.state().runs.find((run) => run.runId === started.runId)?.status, 'exited');
});

await check('SIGINT 没投到时兜底 terminate 掉这条 PTY', async () => {
  const { manager, root, runtime } = await makeManager(MANIFEST_3, { signalError: '前台进程组解析不出来' });
  const started = await manager.startRun({
    projectRoot: root,
    entryId: 'web',
    sessionId: 'session-1',
  });
  await manager.stopRun(started.runId);
  assert.deepEqual(runtime.calls.signal, ['SIGINT']);
  assert.equal(runtime.calls.terminate.length, 1, 'SIGINT 未投递要落到 terminate');
});

await check('输出轮询：就绪 pattern → ready + 打开地址 + onReady 接力下一条（ANSI 要剥掉）', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [
      {
        label: 'desk',
        id: 'desk',
        command: 'python',
        isBackground: true,
        problemMatcher: {
          background: {
            activeOnStart: true,
            beginsPattern: '·',
            endsPattern: 'starting the desktop shell: (\\S+)',
          },
        },
        onReady: 'build',
      },
      {
        label: 'build',
        id: 'build',
        command: 'python',
        args: ['--build'],
        isBackground: true,
        problemMatcher: {
          background: {
            activeOnStart: true,
            beginsPattern: '·',
            endsPattern: 'built server served at (http\\S+)',
          },
        },
        serverReadyAction: {
          action: 'openExternally',
          pattern: 'built server served at (http\\S+)',
          uriFormat: '%s',
        },
      },
    ],
  };
  // 先让 desk 就绪（触发 onReady→build），再让 build 就绪（触发 openExternally）。
  // 输出里故意夹了 ANSI 颜色（ConPTY 的输出就是这个样子）。
  const logs = [];
  const { manager, root, runtime } = await makeManager(manifest, { logs });

  const started = await manager.startRun({
    projectRoot: root,
    entryId: 'desk',
    sessionId: 'session-1',
  });
  assert.equal(started.ok, true);
  runtime.feed('· 启动\r\n');
  runtime.feed('\u001B[32m✓ starting the desktop shell: app.exe\u001B[0m\r\n');
  // pollOnce 是内部方法：这里直接驱动一次，免得等 800ms 的定时器
  manager.pollOnce(started.runId);
  const desk = manager.state().runs.find((run) => run.runId === started.runId);
  assert.equal(desk.status, 'ready');
  // desk 的 endsPattern 第 1 组是 exe 路径（demo/desktop 就是这样），不是 URL
  assert.equal(desk.ready.url, 'app.exe');
  // 最近几行输出留在记录里（面板要说清"脚本自己为什么没起来"）
  assert.deepEqual(desk.tail, ['· 启动', '✓ starting the desktop shell: app.exe']);
  // 原始行带着颜色码一起留（输出悬浮卡画彩色控制台靠它）
  assert.equal(
    desk.rawTail?.[1],
    '\u001B[32m✓ starting the desktop shell: app.exe\u001B[0m',
  );
  // 轮询必须顺手让执行缝记一笔进程树（`inspectActivity()`）：它是 `terminate()`
  // 清理整棵树的唯一线索——这些脚本的中间进程会重新挂父，事后快照就找不回后代了
  // （实测泄漏的 vite preview 就是这么留下、并一直占着端口的）。
  assert.ok(runtime.calls.activity >= 1, '轮询里要调用 inspectActivity() 记进程树');

  // onReady 接力是 fire-and-forget：等一拍让它落地
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runtime.calls.spawn.length, 2, 'onReady 应当把下一条也起起来');
  assert.deepEqual(runtime.calls.spawn[1].argv.slice(0, 4), [
    'C:/Windows/system32/cmd.exe',
    '/d',
    '/s',
    '/c',
  ]);
  // 接力这件事要记进 run：界面得能说出"点这一条还顺带起了谁"
  // （否则"点一个按钮却跑起来两条"看起来就是故障）
  const deskAfter = manager.state().runs.find((run) => run.runId === started.runId);
  assert.equal(deskAfter.chainedTo, 'build');

  // 再接一步：build 的 poller 读到它的就绪行 → serverReadyAction 打开地址
  const buildRun = manager.state().runs.find((run) => run.entryId === 'build');
  assert.ok(buildRun !== undefined);
  runtime.feed('· build\r\nbuilt server served at http://127.0.0.1:5300/\r\n');
  manager.pollOnce(buildRun.runId);
  const buildAfter = manager.state().runs.find((run) => run.entryId === 'build');
  assert.equal(buildAfter.status, 'ready');
  assert.equal(buildAfter.ready.url, 'http://127.0.0.1:5300/');
  // 打开浏览器这件事**不在宿主侧做**：桌面版没有可用入口（实测），
  // 宿主只把地址记进 run + 留一行日志，由界面侧 window.open 交给系统浏览器。
  assert.deepEqual(runtime.calls.opened, [], '宿主不该自己去开浏览器');
  assert.ok(
    logs.some((line) => line.includes('serverReadyAction') && line.includes('http://127.0.0.1:5300/')),
    '日志里要留下"这个地址该被打开"的痕迹',
  );
});

await check('脚本自己退出（handle.done 结算）→ run 判为已退出，并带上退出码', async () => {
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const started = await manager.startRun({
    projectRoot: root,
    entryId: 'web',
    sessionId: 'session-1',
  });
  assert.equal(started.ok, true);
  runtime.feed('done\r\n');
  runtime.exit(3, null);
  // 结算走的是 handle.done 的 then（微任务），等一拍再驱动一次轮询
  await new Promise((resolve) => setTimeout(resolve, 10));
  manager.pollOnce(started.runId);
  const run = manager.state().runs.find((candidate) => candidate.runId === started.runId);
  assert.equal(run.status, 'exited');
  assert.equal(run.exitCode, 3);
  assert.equal(run.endedAt !== undefined, true);
});

/* ── /run-deck validate：手改清单之后的第一件事 ── */

await check('/run-deck validate 把告警原话列出来（"按钮永远转圈"要能自查）', async () => {
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const { createRunDeckCommand } = await import(new URL('../lib/commands.js', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-validate-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      // args 写成数字数组 → 收敛时记一条告警；buttons 指向不存在的条目 → 再记一条
      tasks: [{ label: 'web', id: 'web', command: 'python', args: [1, 2] }],
      buttons: [{ entry: 'web' }, { entry: 'ghost' }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-validatedata-'));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: () => {},
  });
  await manager.initialize();
  const command = createRunDeckCommand({ manager, ready: Promise.resolve() });
  const result = await command.handler({ rawInput: 'validate', agent: { id: 'session-1' } });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /ghost/, '悬空 buttons[] 要报出来');
  assert.match(result.text, /args/, '坏掉的 args 要报出来');
  assert.match(result.text, /告警/);
});

await check('几毫秒就退出的失败脚本：退出前的最后几行输出必须留在 tail 里', async () => {
  // 回归：早先 handle.done 一落定就 settleRun，把 tap 删掉；第一次 800ms 轮询还没跑，
  // 于是 stderr 的最后几行（"脚本为什么没起来"的唯一证据）永远丢掉了。
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const started = await manager.startRun({ projectRoot: root, entryId: 'web', sessionId: 'session-1' });
  assert.equal(started.ok, true);
  runtime.feed('Error: cannot find module\r\nsys: exit 1\r\n');
  runtime.exit(1, null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const run = manager.getRun(started.runId);
  assert.equal(run.status, 'exited');
  assert.equal(run.exitCode, 1);
  assert.deepEqual(run.tail, ['Error: cannot find module', 'sys: exit 1']);
});

await check('tail 只留最近 200 行（输出面板要能看清"最近发生了什么"，又不无限吃内存）', async () => {
  const { manager, root, runtime } = await makeManager(MANIFEST_3);
  const started = await manager.startRun({ projectRoot: root, entryId: 'web', sessionId: 'session-1' });
  assert.equal(started.ok, true);
  for (let index = 0; index < 230; index += 1) runtime.feed(`第 ${index} 行\r\n`);
  manager.pollOnce(started.runId);
  const run = manager.state().runs.find((candidate) => candidate.runId === started.runId);
  assert.equal(run.tail.length, 200, '应恰好取最后 200 行');
  assert.equal(run.tail[0], '第 30 行', '前 30 行应被挤出尾巴');
  assert.equal(run.tail.at(-1), '第 229 行');
});

/* ================================================================== *
 * promptString（跑前填值）与 runOptions.runOn: "folderOpen"（宿主启动自动跑）
 * ================================================================== */

const PROMPT_MANIFEST = {
  version: '2.0.0',
  inputs: [
    { id: 'mode', type: 'pickString', options: ['dev', 'release'], default: 'dev' },
    { id: 'target', type: 'promptString', description: '构建目标' },
    { id: 'suffix', type: 'promptString', description: '可留空的后缀', default: 'base' },
  ],
  tasks: [
    {
      label: '需要填值',
      id: 'need',
      command: 'node',
      args: [
        'build.js',
        '--mode',
        '${input:mode}',
        '--target',
        '${input:target}',
        '--suffix',
        '${input:suffix}',
      ],
    },
    {
      label: '自动跑',
      id: 'auto',
      command: 'python',
      args: ['-m', 'server'],
      runOptions: { runOn: 'folderOpen' },
    },
  ],
};

await check('promptString：requiredInputs 只列没有默认值的；其余加载时就用默认值展开', async () => {
  const { manager, root } = await makeManager(PROMPT_MANIFEST);
  const entry = manager.findEntry(root, 'need');
  assert.deepEqual(
    entry.requiredInputs.map((input) => input.id),
    ['target'],
    '只有 target 没有默认值（pickString 与带 default 的 promptString 都有兜底）',
  );
  assert.equal(entry.requiredInputs[0].description, '构建目标');
  assert.deepEqual(entry.args, [
    'build.js',
    '--mode',
    'dev',
    '--target',
    '${input:target}',
    '--suffix',
    'base',
  ]);
});

await check('startRun：缺 requiredInputs 的值要拒绝执行；给了值就按"现场值 ?? 默认值"重展开', async () => {
  const { manager, root, runtime } = await makeManager(PROMPT_MANIFEST);
  const missing = await manager.startRun({ projectRoot: root, entryId: 'need' });
  assert.equal(missing.ok, false);
  assert.ok(missing.message.includes('target'), `缺的 input id 要出现在错误里：${missing.message}`);
  assert.equal(runtime.calls.spawn.length, 0, '拒绝执行就不该起进程');

  const started = await manager.startRun({
    projectRoot: root,
    entryId: 'need',
    inputValues: { target: 'web', suffix: 'extra' },
  });
  assert.equal(started.ok, true);
  const commandLine = commandLineOf(runtime.calls.spawn[0]);
  assert.ok(commandLine.includes('--target web'), `现场值要进命令行：${commandLine}`);
  assert.ok(commandLine.includes('--suffix extra'), '现场值能覆盖带默认值的 promptString');
  assert.ok(commandLine.includes('--mode dev'), '没给的 input 用清单默认值（pickString）');
});

await check('runOn: "folderOpen"——宿主启动自动跑：只跑声明的、要填值的跳过、闸门只开一次', async () => {
  const manifest = {
    version: '2.0.0',
    inputs: [{ id: 'who', type: 'promptString' }],
    tasks: [
      {
        label: 'auto',
        id: 'auto',
        command: 'python',
        args: ['-m', 'server'],
        runOptions: { runOn: 'folderOpen' },
      },
      {
        label: 'auto-needs-value',
        id: 'needv',
        command: 'node',
        args: ['x.js', '${input:who}'],
        runOptions: { runOn: 'folderOpen' },
      },
      { label: 'manual', id: 'manual', command: 'node', args: ['y.js'] },
    ],
  };
  const logs = [];
  const { manager, runtime } = await makeManager(manifest, { logs });
  await manager.autoStartOnLaunch();
  assert.equal(runtime.calls.spawn.length, 1, '只自动跑 auto（要填值的跳过，manual 没声明）');
  assert.ok(commandLineOf(runtime.calls.spawn[0]).includes('-m server'));
  await manager.autoStartOnLaunch();
  assert.equal(runtime.calls.spawn.length, 1, 'autoStartOnLaunch 在每个宿主进程里只触发一轮');
  assert.ok(logs.some((line) => line.includes('info:启动自动跑：')), '日志要留下自动跑的痕迹');
  assert.ok(
    logs.some((line) => line.includes('promptString')),
    '被跳过的条目要在日志里说明原因',
  );
});

await check('执行缝一直不可用时，自动跑放弃并留一行可读的日志（不死等）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-deck-autostart-'));
  mkdirSync(join(dir, '.dsh', 'run-deck'), { recursive: true });
  writeFileSync(
    join(dir, '.dsh', 'run-deck', 'run.json'),
    JSON.stringify({
      version: '2.0.0',
      tasks: [{ label: 'auto', id: 'auto', command: 'python', runOptions: { runOn: 'folderOpen' } }],
    }),
    'utf8',
  );
  const dataDir = mkdtempSync(join(tmpdir(), 'run-deck-autostartdata-'));
  const logs = [];
  const { RunDeckManager } = await import(new URL('../lib/manager.js', import.meta.url));
  const manager = new RunDeckManager({
    ctx: { get: () => undefined },
    version: '0.0.0',
    config: () => ({ dataDir, configPath: dir }),
    configSource: () => 'defaults',
    log: (level, message) => logs.push(`${level}:${message}`),
    autoStartRetryMs: 1,
    autoStartAttempts: 1,
  });
  await manager.initialize();
  await manager.autoStartOnLaunch();
  assert.ok(
    logs.some((line) => line.includes('warn:启动自动跑放弃')),
    '要有"放弃"的一行日志',
  );
});

await check('界面编辑一条带 runOn 的条目：表单没有的字段不丢（runOn 与 beginsPattern 原样保留）', async () => {
  const manifest = {
    version: '2.0.0',
    tasks: [
      {
        label: 'server',
        id: 'server',
        command: 'python',
        args: ['-m', 'server'],
        isBackground: true,
        problemMatcher: {
          background: { activeOnStart: true, beginsPattern: '·', endsPattern: 'ready at (\\S+)' },
        },
        runOptions: { runOn: 'folderOpen' },
      },
    ],
  };
  const { manager, root } = await makeManager(manifest);
  const updated = await manager.updateTask(root, 'server', {
    label: 'server（改名）',
    command: 'python -m server',
    isBackground: true,
    readyPattern: 'ready at (\\S+)',
  });
  assert.equal(updated.ok, true);
  const entry = manager.findEntry(root, 'server');
  assert.equal(entry.runOn, 'folderOpen', '改个名字不能把 folderOpen 摘掉');
  assert.equal(entry.raw.problemMatcher.background.beginsPattern, '·', 'endsPattern 没动时 beginsPattern 保留');
  assert.equal(entry.raw.problemMatcher.background.activeOnStart, true);
  assert.equal(entry.label, 'server（改名）');
});

await check('/api/run 收 inputValues 并透传（startRun 的缺值拒绝原样返回）', async () => {
  const { createRoutes } = await import(new URL('../lib/routes.js', import.meta.url));
  const { manager, root } = await makeManager(PROMPT_MANIFEST);
  const routes = createRoutes({ manager, ready: Promise.resolve(), trustedHosts: () => [], log: () => {} });
  const refused = await callRoute(routes, '/dsh-run-deck/api/run', '', {
    method: 'POST',
    body: { projectRoot: root, entryId: 'need' },
  });
  assert.equal(refused.ok, false);
  assert.ok(refused.message.includes('target'));

  const started = await callRoute(routes, '/dsh-run-deck/api/run', '', {
    method: 'POST',
    body: { projectRoot: root, entryId: 'need', inputValues: { target: 'web' } },
  });
  assert.equal(started.ok, true, `带值应当起得来：${started.message}`);
  const run = manager.getRun(started.runId);
  assert.equal(run.entryId, 'need');
});

await check('cwd 不存在：起跑当场失败并给可读原因，不留一条"假 exited"记录', async () => {
  // 真实事故（other 的 Server）：清单写的是 Windows 构建目录，Linux 上不存在。
  // spawnTerminal 仍会给句柄，失败要到 handle.done 被拒绝才浮现，记录里只剩 exit=null
  // ——界面上就是"点了一下什么都没发生"。
  const missingCwd = join(tmpdir(), 'run-deck-missing-cwd-xyz');
  const { manager, root } = await makeManager({
    version: '2.0.0',
    tasks: [{ label: 'bad', id: 'bad', command: 'echo', options: { cwd: missingCwd } }],
  });
  const result = await manager.startRun({ projectRoot: root, entryId: 'bad' });
  assert.equal(result.ok, false, '应当直接拒绝，而不是留一条跑过的记录');
  assert.match(result.message, /工作目录不存在/);
  assert.match(result.message, /run-deck-missing-cwd-xyz/, '原因里要带上是哪个目录');
  assert.ok((result.hint ?? '').includes('options.cwd'), '还要告诉人改哪里');
  assert.equal(manager.listRuns().length, 0);
  assert.equal(
    manager.getWarnings().some((warning) => warning.includes('工作目录不存在')),
    true,
    '⚙ 面板的告警里也要有，不能只写日志',
  );
});

await check('PTY 结算失败（handle.done 拒绝）：记录上带 error，而不是只留 exit=null', async () => {
  const { manager, root } = await makeManager(
    { version: '2.0.0', tasks: [{ label: 'boom', id: 'boom', command: 'echo' }] },
    { doneError: 'spawn /usr/bin/bash ENOENT' },
  );
  const started = await manager.startRun({ projectRoot: root, entryId: 'boom' });
  assert.equal(started.ok, true, 'PTY 给了句柄就算起了，失败是事后结算');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const run = manager.getRun(started.runId);
  assert.equal(run.status, 'exited');
  assert.match(run.error ?? '', /启动失败：spawn \/usr\/bin\/bash ENOENT/);
  assert.equal(
    manager.getWarnings().some((warning) => warning.includes('启动失败')),
    true,
    '失败原因也要进告警',
  );
});

await check('run-deck 工具的 schema 用 dsh-tools 的 defineTool 原样编译（写错当场炸，不能等宿主加载时崩）', async () => {
  // 2026-11-12 真实事故：input_values 是 object 但没写 additionalProperties，
  // dsh-tools 的作者校验直接 fatal load failure，插件服务进程退出。
  // defineTool 是纯函数（离线可调），所以在这里原样编译一次 Parameters + Output。
  let defineTool;
  try {
    ({ defineTool } = await import('@deepseek-ai/dsh-tools'));
  } catch {
    console.log('    – 跳过：装不上 @deepseek-ai/dsh-tools');
    return;
  }
  const { TOOL_NAME, PARAMETERS, OUTPUT_SCHEMA } = await import(
    new URL('../lib/tool.js', import.meta.url)
  );
  const tool = defineTool({
    name: TOOL_NAME,
    description: 'smoke',
    parameters: PARAMETERS,
    output: { schema: OUTPUT_SCHEMA, render: () => [{ type: 'text', text: '' }] },
    execute: async () => ({ ok: true }),
  });
  assert.equal(tool.name, TOOL_NAME);

  // 运行期校验也顺带走一遍：缺 action 抛错；带 input_values 的合法参数能到达 execute。
  await assert.rejects(() => tool.execute({}), undefined, '缺 action 要被参数校验拦下');
  const reached = await tool.execute({
    action: 'run',
    entry_id: 'some/entry',
    input_values: { target: 'web' },
  });
  assert.equal(reached.ok, true, '合法参数（含 input_values）应通过校验到达 execute');
});

/* ── 打开目录：三代宿主接口的取舍（desktopFiles → sessionController → openPath） ── */

const { canOpenPath, openPathInFileManager } = await import(new URL('../lib/sessions.js', import.meta.url));

function openerCtx({ files, controller, openPath } = {}) {
  return {
    get: (name) => {
      if (name === 'desktopFiles') return files;
      if (name === 'sessionController') return controller;
      if (name === 'openPath') return openPath;
      return undefined;
    },
  };
}

await check('canOpenPath：desktopFiles 优先，缺方法当旧宿主', () => {
  assert.equal(canOpenPath(openerCtx()), false, '一个服务都没有 → false');
  assert.equal(
    canOpenPath(openerCtx({ files: { canOpen: () => true, open: async () => ({ opened: true }) } })),
    true,
  );
  assert.equal(
    canOpenPath(openerCtx({
      files: { canOpen: () => false, open: async () => ({ opened: true }) },
      controller: { canOpenWorkspacePath: () => true },
    })),
    false,
    'desktopFiles 在时不再问旧接口',
  );
  assert.equal(canOpenPath(openerCtx({ controller: { canOpenWorkspacePath: () => true } })), true, '0.2.x 宿主仍可');
  assert.equal(canOpenPath(openerCtx({ openPath: { canOpenPath: () => true } })), true, '更早的宿主仍可');
  assert.equal(
    canOpenPath(openerCtx({ files: { canOpen: () => true } })),
    false,
    '缺 open() 的半套服务当旧宿主处理，此时没有任何旧接口 → false',
  );
  assert.equal(
    canOpenPath({
      get: (name) => (name === 'desktopFiles'
        ? { canOpen() { throw new Error('boom') }, open: async () => ({ opened: true }) }
        : undefined),
    }),
    false,
    'desktopFiles 抛错就是打不开，不猜旧接口',
  );
});

await check('openPathInFileManager：desktopFiles.open({ path }, signal)', async () => {
  const calls = [];
  const ctx = openerCtx({
    files: {
      canOpen: () => true,
      async open(request, signal) {
        calls.push({ request, signal });
        return { opened: true };
      },
    },
  });
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), { opened: true });
  assert.deepEqual(calls[0].request, { path: 'D:/proj' });
  assert.equal(
    typeof calls[0].signal?.throwIfAborted,
    'function',
    '真实现第一行就 signal.throwIfAborted()；少传 signal 会抛',
  );
});

await check('openPathInFileManager：desktopFiles 抛错 → 降级成原因', async () => {
  const ctx = openerCtx({
    files: {
      canOpen: () => true,
      async open() {
        throw new Error('Path has no verified Host path')
      },
    },
  });
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), {
    opened: false,
    reason: 'Path has no verified Host path',
  });
});

await check('openPathInFileManager：0.2.x 宿主走 sessionController.openWorkspacePath', async () => {
  const calls = [];
  const ctx = openerCtx({
    controller: {
      async openWorkspacePath(request, signal) {
        calls.push({ request, signal });
        return { opened: true };
      },
    },
  });
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), { opened: true });
  assert.deepEqual(calls[0].request, { path: 'D:/proj' });
  assert.equal(typeof calls[0].signal?.throwIfAborted, 'function');
});

await check('openPathInFileManager：只有 openPath 时走它', async () => {
  const ctx = openerCtx({
    openPath: {
      canOpenPath: () => true,
      async openPath({ path }) {
        return { opened: path === 'D:/proj' };
      },
    },
  });
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), { opened: true });
});

await check('openPathInFileManager：一个都没有 → 如实说明能力不足', async () => {
  const result = await openPathInFileManager(openerCtx(), 'D:/proj');
  assert.equal(result.opened, false);
  assert.match(result.reason, /没有提供/);
});

console.log(`\n${passed} checks passed${failed > 0 ? `, ${failed} FAILED` : ''}`);
if (failed > 0) process.exitCode = 1;
