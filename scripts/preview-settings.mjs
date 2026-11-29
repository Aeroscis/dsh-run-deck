/**
 * 本地预览：把 ⚙ 面板的 run 列表渲染成一张真实截图，用来肉眼核样式。
 *
 * 不连宿主、不连浏览器插件系统——只从已构建的 `client/client.js` 里取
 * `internals.CSS`，再按 `renderRunRows` 产出的同一套 class 手写一段 HTML，
 * 用本机 Edge 的 headless 模式截图。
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
const outPng = resolve(process.argv[2] ?? join(root, 'docs', 'settings-runs-preview.png'));

/* ── 从产物里取 CSS 与文案（和真插件用的那份字节相同） ── */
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
  localStorage: { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)) },
  opened: [],
  open: () => ({}),
};
new Function('window', 'React', 'console', readFileSync(bundlePath, 'utf8'))(window2, react, console);
const x = captured[0].factory((spec) => {
  if (spec === 'react') return react;
  throw new Error(`预览脚本不提供 ${spec}`);
}).internals;

const zh = (key) => x.ZH[key] ?? key;
const esc = (text) =>
  String(text).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

/** 按 renderRunRows 的同一套结构画一行。 */
const row = (run) => `
  <div class="__ru_runRow">
    <span class="__ru_runWhere">
      <span class="__ru_runProj">${esc(x.projectNameOf(run.projectRoot))}</span>
      <span class="__ru_runLabel">${esc(run.label)}</span>
    </span>
    <span class="__ru_runState">${esc(zh(run.status))}${
      run.exitCode !== undefined && run.exitCode !== null ? ` · exit ${run.exitCode}` : ''
    }${run.ready?.url !== undefined ? ` · ${esc(run.ready.url)}` : ''}${
      run.chainedTo !== undefined ? ` · → ${esc(run.chainedTo)}（onReady）` : ''
    }</span>
  </div>`;

const active = [
  { runId: 'a1', projectRoot: 'D:/Flora/ProgramProjects/cteno', label: 'Cteno · debug', status: 'running' },
  { runId: 'a2', projectRoot: 'D:/Flora/ProgramProjects/piscellum', label: '启动客户端', status: 'ready', ready: { url: 'http://127.0.0.1:5180/' } },
];
const finished = [
  { runId: 'f1', projectRoot: 'D:\\Flora\\ProgramProjects\\cteno', label: 'Cteno · debug', status: 'exited', exitCode: 0 },
  { runId: 'f2', projectRoot: 'D:/Flora/ProgramProjects/piscellum', label: '启动客户端', status: 'exited', exitCode: 1 },
];

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<style>
  html,body{margin:0;padding:24px;background:#f3f0e7;font-family:system-ui,"Segoe UI",sans-serif;color:#1f1f1f}
  /* 用宿主那套设计令牌的近似值撑起配色；面板本身的排版全来自插件 CSS */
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
  /* 预览用：把面板从"绝对定位的弹层"放回文档流，好整张截下来 */
  .demo{position:static;max-height:none;width:420px;margin:0 auto}
</style></head>
<body>
  <div class="__ru_pop demo">
    <h4 class="__ru_popTitle">${esc(zh('settingsTitle'))}</h4>
    <div class="__ru_kv">
      <span class="__ru_key">${esc(zh('settingsProject'))}</span>
      <span class="__ru_val">D:/Flora/ProgramProjects/cteno</span>
      <span class="__ru_key">${esc(zh('settingsManifest'))}</span>
      <span class="__ru_val">D:/Flora/ProgramProjects/cteno/.dsh/run-deck/run.json</span>
    </div>
    <div class="__ru_sep"></div>
    <div style="margin-bottom:6px">${esc(zh('settingsRuns'))}</div>
    <div class="__ru_runList">${active.map(row).join('')}</div>
    <div style="margin-bottom:6px;margin-top:10px">${esc(zh('settingsFinishedRuns'))}</div>
    <p class="__ru_popHint" style="margin-top:0">${esc(zh('settingsFinishedHint'))}</p>
    <div class="__ru_runList">${finished.map(row).join('')}</div>
    <p class="__ru_popHint" style="margin-top:0">${esc(zh('settingsRunOutputHint'))}</p>
  </div>
</body></html>`;

/* 临时 HTML 落在系统临时目录、截完就删：`docs/` 里只该留下那张 PNG。 */
const workDir = mkdtempSync(join(tmpdir(), 'run-deck-preview-'));
const htmlPath = join(workDir, 'settings-runs-preview.html');
writeFileSync(htmlPath, html, 'utf8');

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
try {
  execFileSync(edge, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    // Edge 在受限环境下起不来（mojo 命名管道被拒），用一个独立 profile 把状态隔开。
    `--user-data-dir=${join(workDir, 'profile')}`,
    '--force-device-scale-factor=2',
    '--window-size=520,520',
    `--screenshot=${outPng}`,
    `file:///${htmlPath.replaceAll('\\', '/')}`,
  ], { stdio: 'ignore' });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log(`preview: ${outPng}`);
