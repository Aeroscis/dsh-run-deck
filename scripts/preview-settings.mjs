/**
 * 本地预览：把 ⚙ 面板与官方设置页那一条渲染成真实截图，用来肉眼核样式。
 *
 * 不连宿主、不连浏览器插件系统——从已构建的 `client/client.js` 里取
 * `internals`，**直接调用组件函数**拿到元素树，再序列化成 HTML，用本机
 * Edge 的 headless 模式截图。样式与 DOM 结构都来自产物本身，不会与代码漂移。
 *
 * 用法：node scripts/preview-settings.mjs [输出路径]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundlePath = join(root, 'client', 'client.js');
const outPng = resolve(process.argv[2] ?? join(root, 'docs', 'settings-preview.png'));

/* ── 从产物里取组件与文案（和真插件用的那份字节相同） ── */
const captured = [];
const store = new Map();
const react = {
  Fragment: Symbol('fragment'),
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (value) => ({ current: value }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
};
const window2 = {
  __ModuleLoader__: { load: (registration) => captured.push(registration) },
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  },
  opened: [],
  open: () => ({}),
};
new Function('window', 'React', 'console', readFileSync(bundlePath, 'utf8'))(window2, react, console);
const x = captured[0].factory((spec) => {
  if (spec === 'react') return react;
  throw new Error(`预览脚本不提供 ${spec}`);
}).internals;

const zh = (key) => x.ZH[key] ?? key;
const runtime = { t: zh };
const esc = (text) =>
  String(text).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

/** 把假 React 的元素树序列化成 HTML（只覆盖这些面板会用到的形状）。 */
function toHtml(node) {
  if (node === null || node === undefined || node === false) return '';
  if (Array.isArray(node)) return node.map(toHtml).join('');
  if (typeof node === 'string' || typeof node === 'number') return esc(node);
  if (typeof node !== 'object') return '';
  const { type, props, children } = node;
  const inner = (children ?? []).map(toHtml).join('');
  if (type === react.Fragment) return inner;
  if (typeof type !== 'string') return inner;
  const attrs = [];
  for (const [key, value] of Object.entries(props ?? {})) {
    if (key === 'children' || value === undefined || value === null || typeof value === 'function') continue;
    if (key === 'className') attrs.push(`class="${esc(value)}"`);
    else if (key === 'style' && typeof value === 'object') {
      const css = Object.entries(value)
        .map(([name, v]) => `${name}:${v}`)
        .join(';');
      if (css.length > 0) attrs.push(`style="${esc(css)}"`);
    } else if (key === 'disabled' && value === true) attrs.push('disabled');
    else if (typeof value === 'string' || typeof value === 'number') attrs.push(`${key}="${esc(value)}"`);
  }
  return `<${type}${attrs.length > 0 ? ` ${attrs.join(' ')}` : ''}>${inner}</${type}>`;
}

/* ── 两份预览数据 ── */

const barProps = {
  buttons: [],
  // ⚙ 是工作区级：这里只有本工作区（cteno）的记录。跨工作区的那条在右边。
  runs: [
    { runId: 'r1', projectRoot: 'D:/Flora/ProgramProjects/cteno', entryId: 'debug', label: 'Cteno · debug', status: 'running', startedAt: 2 },
  ],
  density: 'full',
  runtime,
  busy: null,
  actions: { onRun: async () => ({ ok: true }), onStop: async () => ({ ok: true }) },
  onSetDensity: () => {},
  outputFont: x.OUTPUT_FONT_DEFAULT,
  onOutputFont: () => {},
  onOpenAdd: () => {},
  onOpenManage: () => {},
  onOpenEdit: () => {},
  onOpenSettings: () => {},
  onOpenError: () => {},
  onOpenOverflow: () => {},
  openPanel: 'none',
  editingEntry: null,
  onClosePanel: () => {},
  entries: [],
  projectRoot: 'D:/Flora/ProgramProjects/cteno',
  configFile: 'D:/Flora/ProgramProjects/cteno/.dsh/run-deck/run.json',
  warnings: [],
  onReorder: async () => {},
  onPin: async () => {},
  onCreateTask: async () => ({ ok: true, entry: 'x' }),
  onDeleteTask: async () => ({ ok: true }),
  onUpdateTask: async () => ({ ok: true, entry: 'x' }),
  lastError: null,
  pinnedEntry: null,
  onTogglePin: () => {},
  inputPrompt: null,
  onRunWithInputs: async () => ({ ok: true }),
};

const globalState = {
  ok: true,
  pluginVersion: '0.1.5',
  dataDir: 'C:/Users/Aeroscis/.dsh/plugin-data/dsh-run-deck',
  configSource: 'defaults',
  projects: [
    { root: 'D:/Flora/ProgramProjects/cteno', name: 'cteno', entries: [{ id: 'debug' }], warnings: [] },
    { root: 'D:/Flora/ProgramProjects/piscellum', name: 'piscellum', entries: [{ id: 'client' }, { id: 'launch' }], warnings: [] },
  ],
  runs: [
    { runId: 'r1', projectRoot: 'D:/Flora/ProgramProjects/cteno', entryId: 'debug', label: 'Cteno · debug', status: 'running', startedAt: 2 },
    { runId: 'r2', projectRoot: 'D:/Flora/ProgramProjects/piscellum', entryId: 'client', label: '启动客户端', status: 'exited', startedAt: 1, exitCode: 0 },
  ],
  projectRuns: [],
  buttons: [],
  focused: null,
  focusedEntries: [],
  layout: { buttons: {}, density: 'full' },
  warnings: [],
  projectWarnings: [],
  capabilities: { subprocess: true, webServer: true, commands: true, settings: true, canOpenPath: false },
  now: 1,
};

// 组件函数**直接调用**（假 React 不展开嵌套组件，见 offline smoke 里的同一约束）。
const workspaceHtml = toHtml(x.SettingsPanel(barProps));
const globalHtml = toHtml(
  x.renderGlobalSettingsBody(globalState, runtime, {
    onChooseDensity: () => {},
    busy: false,
    error: null,
  }),
);

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<style>
  html,body{margin:0;padding:24px;background:#f3f0e7;font-family:system-ui,"Segoe UI",sans-serif;color:#1f1f1f}
  /* 宿主设计令牌的近似值；面板本身的排版全部来自插件 CSS */
  :root{
    --dsw-alias-bg-layer-1:#fffdf8; --dsw-alias-bg-layer-2:#f3f0e7;
    --dsw-alias-border-l2:rgba(0,0,0,.12);
    --dsw-alias-label-primary:#1f1f1f; --dsw-alias-label-secondary:#4a4a4a; --dsw-alias-label-tertiary:#8a8a8a;
    --dsw-alias-brand-primary:#3b6ef0; --dsw-alias-interactive-bg-hover:rgba(0,0,0,.05);
    --dsw-alias-interactive-bg-active:rgba(59,110,240,.12);
    --dsw-alias-state-success-primary:#1a8f4a; --dsw-alias-state-warn-primary:#b8791a;
    --dsw-alias-state-error-primary:#c0392b;
    --dsw-font-family-mono:ui-monospace,SFMono-Regular,Menlo,monospace;
    --dsh-composer-side-clearance:16px; --dsh-composer-dock-inset:8px;
    --dsh-composer-card-max-width:986px;
  }
  ${x.CSS}
  /* 预览：把弹层放回文档流，好整张截下来；两栏并排 */
  .demo{position:static;max-height:none;width:420px;margin:0;overflow:visible}
  .wrap{display:flex;gap:24px;align-items:flex-start;justify-content:center}
  .colTitle{font-size:11px;letter-spacing:.04em;color:#8a8a8a;margin:0 0 6px 4px;text-transform:uppercase}
</style></head>
<body>
  <div class="wrap">
    <div>
      <p class="colTitle">⚙ workspace panel</p>
      <div class="__ru_pop demo">${workspaceHtml}</div>
    </div>
    <div>
      <p class="colTitle">Settings → Run configuration (global)</p>
      <div style="width:460px;background:#fffdf8;border-radius:14px;padding:18px 20px;border:1px solid rgba(0,0,0,.12);box-shadow:0 12px 40px rgba(0,0,0,.12)">${globalHtml}</div>
    </div>
  </div>
</body></html>`;

const workDir = mkdtempSync(join(tmpdir(), 'run-deck-preview-'));
const htmlPath = join(workDir, 'settings-preview.html');
writeFileSync(htmlPath, html, 'utf8');

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
try {
  execFileSync(edge, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    `--user-data-dir=${join(workDir, 'profile')}`,
    '--force-device-scale-factor=2',
    '--window-size=1080,760',
    `--screenshot=${outPng}`,
    `file:///${htmlPath.replaceAll('\\', '/')}`,
  ], { stdio: 'ignore' });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log(`preview: ${outPng}`);
