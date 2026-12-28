/**
 * dsh-run-deck — 客户端半边的离线自测。
 *
 * 不起浏览器、不挂宿主，只验证「ModuleLoader 契约 + 纯函数行为」：
 *   1. 包的 ModuleLoader 契约（id 是包名、版本已注入）
 *   2. 组件都在（浮动条 / 宿主壳 / + 面板 / ⚙ 面板）
 *   3. 纯函数：图标映射、三档密度的文字策略、截断
 *   4. 文案字典键齐备（中英对齐）
 *
 * 运行：`node scripts/smoke-client.mjs`（与 `npm run smoke:client` 等同）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundlePath = join(root, 'client', 'client.js');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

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

/**
 * 在一个假的 ModuleLoader 环境里取出插件导出。
 *
 * `truthyState`：把布尔型 `useState` 的初始值换成 `true`，用来渲染"展开态"
 * （「更多设置」那段只有 `more === true` 才会画出来）。只翻**布尔**初始值——
 * 把 `detection`（对象/null）也翻成 `true` 只是假状态，不是真实渲染路径。
 * 组件函数可以这样直接调用：我们的假 React 只把 JSX 收成一棵普通对象树。
 *
 * `interactive`：给 useState 一个**真的存状态**的实现（state 槽位跨渲染保活），
 * 并交一个 `flushComponent(component, props)`——把挂起的 setter 从"重新渲染"
 * 里放出来。事件从渲染树里取 onClick/onMouseEnter 再手动触发 + flush，
 * 就能测"点删除 → 出现二次确认"这类纯靠"渲染不抛错"盖不到的状态流。
 * bundle 里的组件闭包的就是这份 react——**这不能事后注入**，所以交互检查必须
 * 用自己的这一次装载，不能复用 `x`（那次装载是静态 react）。
 */
function loadPlugin(options = {}) {
  const truthyState = options.truthyState === true;
  const interactive = options.interactive === true;
  /** interactive 模式的 state / ref 槽位：跨渲染保活（同一个组件身份）。 */
  const slots = [];
  const refs = [];
  let index = 0;
  let dirty = true;
  const react = {
    Fragment: Symbol('dsh-run-deck.smoke.fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => {
      const slot = index++;
      if (interactive) {
        if (slots[slot] === undefined) {
          slots[slot] =
            truthyState && typeof initial === 'boolean'
              ? true
              : typeof initial === 'function'
                ? initial()
                : initial;
        }
        return [
          slots[slot],
          (value) => {
            slots[slot] = typeof value === 'function' ? value(slots[slot]) : value;
            dirty = true;
          },
        ];
      }
      return [
        truthyState && typeof initial === 'boolean'
          ? true
          : typeof initial === 'function'
            ? initial()
            : initial,
        () => {},
      ];
    },
    useRef: (value) => {
      if (!interactive) return { current: value };
      const slot = index++;
      if (refs[slot] === undefined) refs[slot] = { current: value };
      return refs[slot];
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  };
  const captured = [];
  const store = new Map();
  const window2 = {
    __ModuleLoader__: { load: (registration) => captured.push(registration) },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
    opened: [],
    open: (...args) => {
      window2.opened.push(args);
      return {};
    },
  };
  const source = readFileSync(bundlePath, 'utf8');
  const run = new Function('window', 'React', 'console', source);
  run(window2, react, console);
  assert.equal(captured.length, 1, '包里应该注册恰好一次');
  const registration = captured[0];
  const exported = registration.factory((spec) => {
    if (spec === 'react') return react;
    throw new Error(`离线自测不提供 ${spec}`);
  });
  const flushComponent = (component, props) => {
    assert.equal(typeof component, 'function', 'flushComponent 需要一个组件函数');
    let tree;
    while (true) {
      index = 0;
      tree = component(props);
      if (!dirty) break;
      dirty = false;
    }
    return tree;
  };
  return { exported, registration, react, window: window2, flushComponent };
}

/**
 * 交互级渲染引擎：装载一份**交互模式**的插件包，然后在它上面驱动 `componentName`
 * 指到的组件做事件重放。
 *
 * 组件仍是纯函数调用（不是真的 DOM 渲染）——事件从渲染树里把 onClick /
 * onMouseEnter / onMouseLeave **手动取出来触发**，触发完 flush 挂起的状态变更，
 * 拿到新的一棵树。这样就能测"点删除 → 出现二次确认 → 确认才动手"、"悬停出卡 →
 * 拿开收卡"这类纯靠"渲染不抛错"盖不到的状态流。
 *
 * 定时器（收卡的 160ms 延迟）用真 setTimeout：setter 只把 dirty 立起，画面要等
 * 下一次手动 flush 才会画出来——所以定时器到点后要再调一次 flush。
 *
 * 关键约束：bundle 里组件闭包的 React 在**装载那一刻**就定死了，不能事后注入。
 * 所以每次 mount 都重新装载一次插件包（十几 KB 的求值，成本可以忽略），
 * 组件闭包住的就是会存状态的那份 react。
 */
function mountInteractions(componentName, props) {
  const { exported, flushComponent } = loadPlugin({ interactive: true });
  const internals = exported.internals ?? {};
  const component = internals[componentName];
  assert.equal(typeof component, 'function', `${componentName} 不在 internals 上`);
  const flush = () => flushComponent(component, props);
  const walk = (node, visit) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, visit);
      return;
    }
    if (typeof node !== 'object') return;
    visit(node);
    walk(node.children, visit);
  };
  const inTree = (tree, predicate) => {
    const found = [];
    walk(tree, (node) => {
      if (predicate(node)) found.push(node);
    });
    return found;
  };
  const buttonText = (node) => {
    const out = [];
    const collect = (value) => {
      if (Array.isArray(value)) {
        value.forEach(collect);
        return;
      }
      if (typeof value === 'string') {
        out.push(value);
        return;
      }
      if (value !== null && typeof value === 'object') collect(value.children);
    };
    collect(node.children);
    return out.join('').trim();
  };
  return {
    /** getter：永远返回最新一次 flush 画出的树（旧引用是过期画面）。 */
    get tree() {
      return flush();
    },
    /** 手动触发树下某次已有事件后再 ask 一次 flush 用（见各检查里的调用）。 */
    flush,
    internals,
    walk,
    inTree,
    buttonsIn: (tree) => inTree(tree, (node) => node.type === 'button'),
    cardsIn: (tree, cardType) => inTree(tree, (node) => node.type === cardType),
    buttonText,
  };
}

console.log('dsh-run-deck client smoke');

await (async () => {
  const { exported, registration, window: win } = loadPlugin();
  // 纯函数与字典挂在 default 的 internals 上（ModuleLoader 不接受 ESM export）
  const x = exported.internals ?? {};

  await check('ModuleLoader 注册 id 等于包名', () => {
    assert.equal(registration.id, pkg.name);
  });

  await check('客户端版本已注入（与 package.json 一致）', () => {
    assert.equal(x.CLIENT_VERSION, pkg.version);
  });

  await check('inject 只声明必要的两个服务', () => {
    assert.deepEqual([...exported.inject].sort(), ['locale', 'slots']);
  });

  await check('浮动条的组件都在（含新建/管理面板、失败原因面板与输出悬浮卡）', () => {
    for (const name of ['FloatingBar', 'FloatingBarHost', 'AddPanel', 'ManagePanel', 'SettingsPanel', 'ErrorPanel', 'RunPreviewCard']) {
      assert.equal(typeof x[name], 'function', `${name} 不是函数`);
    }
  });

  await check('＋＝只负责新建、☰＝管理（排序 + 收起 + 删除）', () => {
    for (const key of ['createTitle', 'createHelp', 'helpToggle', 'manageTitle', 'deleteEntry', 'deleteConfirm', 'deleteCancel']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
    // 那段常驻说明已收进「?」介绍框：字典里不该再有 createHint / commandSplitHint。
    assert.equal(Object.keys(x.ZH).includes('createHint'), false, 'createHint 应已删除（收进 ? 介绍框）');
    assert.equal(Object.keys(x.ZH).includes('commandSplitHint'), false, 'commandSplitHint 应已删除（纯废话）');
  });

  await check('「?」介绍框：默认收起，点开才出现（标题旁那颗问号钮）', () => {
    const { exported, flushComponent } = loadPlugin({ interactive: true });
    const internals = exported.internals;
    const props = {
      entries: [],
      runtime: { t: (key) => internals.ZH[key] ?? key, locale: 'zh' },
      projectRoot: 'D:/p',
      onClosePanel: () => {},
      onCreateTask: async () => ({ ok: true, entry: 'x' }),
    };
    const tree = flushComponent(internals.AddPanel, props);
    const texts = [];
    const walk = (node) => {
      if (node === null || node === undefined) return;
      if (typeof node === 'string') { texts.push(node); return; }
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (typeof node === 'object') walk(node.children);
    };
    walk(tree);
    assert.ok(texts.includes('?'), '标题旁应该有一颗问号钮');
    assert.ok(!texts.includes(internals.ZH.createHelp), '介绍框默认不该展开');
    // 找到那颗问号钮并点开
    let helpButton = null;
    const findBtn = (node) => {
      if (node === null || node === undefined) return;
      if (Array.isArray(node)) { node.forEach(findBtn); return; }
      if (typeof node !== 'object') return;
      if (node.type === 'button' && node.children?.includes('?')) helpButton = node;
      findBtn(node.children);
    };
    findBtn(tree);
    assert.notEqual(helpButton, null, '找不到问号钮');
    helpButton.props.onClick();
    const opened = flushComponent(internals.AddPanel, props);
    const openedTexts = [];
    const collect = (node) => {
      if (node === null || node === undefined) return;
      if (typeof node === 'string') { openedTexts.push(node); return; }
      if (Array.isArray(node)) { node.forEach(collect); return; }
      if (typeof node === 'object') collect(node.children);
    };
    collect(opened);
    assert.ok(openedTexts.includes(internals.ZH.createHelp), '点开后介绍文字要出现');
    // 「对 agent 说什么」是另一段，带自己的类名（加粗 + 框起来），不能只是并进正文。
    assert.ok(openedTexts.includes(internals.ZH.createHelpAgent), '点开后要教用户怎么跟 agent 开口');
    const classesOf = (node, out = new Set()) => {
      if (node === null || node === undefined) return out;
      if (Array.isArray(node)) { node.forEach((child) => classesOf(child, out)); return out; }
      if (typeof node !== 'object') return out;
      const cls = node.props?.className;
      if (typeof cls === 'string') cls.split(/\s+/u).forEach((name) => name.length > 0 && out.add(name));
      classesOf(node.children, out);
      return out;
    };
    const openedClasses = classesOf(opened);
    for (const cls of ['__ru_helpBox', '__ru_helpText', '__ru_helpAgent']) {
      assert.ok(openedClasses.has(cls), `点开后缺 ${cls}`);
    }
  });

  await check('0 个条目时 ☰ 管理仍能打开：按钮不禁用，面板给出空状态说明', () => {
    const plugin = loadPlugin();
    const internals = plugin.exported.internals;
    const runtime = { t: (key) => internals.ZH[key] ?? key };
    /** FloatingBar / ManagePanel 渲染需要的那组 props（不会被触发的回调给空实现）。 */
    const props = {
      buttons: [],
      runs: [],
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
      projectRoot: 'D:/p',
      warnings: [],
      capabilities: { subprocess: true },
      hostVersion: '0.0.0',
      configSource: 'test',
      onReorder: async () => {},
      onPin: async () => {},
      onCreateTask: async () => ({ ok: true, entry: 'x' }),
      onDeleteTask: async () => ({ ok: true }),
      onUpdateTask: async () => ({ ok: true, entry: 'x' }),
      lastError: null,
      pinnedEntry: null,
      onTogglePin: () => {},
    };

    /** 摊平 JSX 对象树，逐节点判断（假 React 不渲染，只产出普通对象）。 */
    const walk = (node, visit) => {
      if (node === null || node === undefined) return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child, visit);
        return;
      }
      if (typeof node !== 'object') return;
      visit(node);
      walk(node.children, visit);
    };

    // ☰ 按钮：0 个条目时不能再是 disabled（否则点了没反应，用户分不清是空还是坏了）。
    let manage = null;
    walk(internals.FloatingBar(props), (node) => {
      if (node.type === 'button' && node.props?.onClick === props.onOpenManage) manage = node;
    });
    assert.ok(manage !== null, '没有找到 ☰ 管理按钮');
    assert.notEqual(manage.props.disabled, true, '0 个条目时 ☰ 被禁用了，管理面板打不开');

    // 面板打开后不是一片空白：要说明"这个目录还没有启动项"。
    const texts = [];
    walk(internals.ManagePanel(props), (node) => {
      for (const child of node.children ?? []) {
        if (typeof child === 'string') texts.push(child);
      }
    });
    assert.ok(
      texts.includes(internals.ZH.noEntriesNote),
      `管理面板没有显示空状态说明（实际文本：${JSON.stringify(texts)}）`,
    );
  });

  /* ── 纯函数 ── */

  await check('iconGlyph 认识 run.json 里那几个图标名，认不出退化成首字母', () => {
    const glyph = x.iconGlyph;
    for (const name of ['eye', 'play', 'desktop', 'hammer', 'server', 'terminal']) {
      assert.ok(glyph(name).length > 0, `${name} 应该有字形`);
    }
    assert.equal(glyph('whatever'), 'W');
    assert.equal(glyph(''), '•');
  });

  await check('truncate 超长截断并加省略号', () => {
    assert.equal(x.truncate('abc', 10), 'abc');
    assert.equal(x.truncate('abcdefghijklmno', 12), 'abcdefghijk…');
  });

  await check('labelFor 三档密度的文字策略', () => {
    const button = { entry: 'a', icon: 'eye', group: 'g', order: 1, projectRoot: 'p', entryLabel: 'demo · web' };
    assert.equal(x.labelFor(button, 'full'), 'demo · web');
    assert.equal(x.labelFor(button, 'icon'), '');
    assert.ok(x.labelFor(button, 'compact').length <= x.COMPACT_MAX_CHARS);
  });

  await check('labelFor 优先用本地覆盖的 label', () => {
    const button = { entry: 'a', icon: 'eye', group: 'g', order: 1, projectRoot: 'p', entryLabel: '长名字', label: '短' };
    assert.equal(x.labelFor(button, 'full'), '短');
    assert.equal(x.labelFor(button, 'compact'), '短');
  });

  await check('openReadyUrl：只开一次、只认 http(s)（就绪地址由界面交给系统浏览器）', () => {
    const open = x.openReadyUrl;
    assert.equal(typeof open, 'function', 'openReadyUrl 不在 internals 上');
    // 第一次开，第二次同一条 run + 同一个地址不再开（否则每次刷新都弹浏览器）
    assert.equal(open('run-1', 'http://127.0.0.1:5180/'), true);
    assert.equal(open('run-1', 'http://127.0.0.1:5180/'), false);
    // 另一条 run 的同一个地址仍然要开（是不同的运行）
    assert.equal(open('run-2', 'http://127.0.0.1:5180/'), true);
    // 非 http(s) 一律不开，而且**跳过也记住**（否则每次刷新页面都再报一次"没打开"）
    assert.equal(open('run-3', 'file:///C:/x.html'), false);
    assert.equal(open('run-3', 'file:///C:/x.html'), false);
    assert.equal(open('run-4', 'javascript:alert(1)'), false);
    assert.deepEqual(
      win.opened.map((args) => args[0]),
      ['http://127.0.0.1:5180/', 'http://127.0.0.1:5180/'],
    );
  });

  await check('文案字典有浮动层与面板的键（中英各一份）', () => {
    const zh = Object.keys(x.ZH);
    for (const key of [
      'run', 'stop', 'densityFull', 'densityCompact', 'densityIcon', 'densityCycle',
      'overflow', 'add', 'settings', 'createTitle', 'createHelp', 'helpToggle', 'manageTitle',
      'editEntry', 'editSave', 'editTitle', 'editHint', 'editSaved', 'editIdFixed',
      'addPinned', 'addUnpinned',
      'addPin', 'addHide', 'settingsTitle', 'settingsDensity', 'settingsRuns',
      'settingsWarnings', 'settingsCapability', 'noFocus',
      // 隐藏按钮条（⚙ 关、官方设置页恢复）
      'settingsBar', 'settingsHideBar', 'settingsHideBarHint', 'settingsHideBarOldHost',
      'settingsHideBarRunning',
      'settingsHiddenWorkspaces', 'settingsHiddenHint', 'settingsHiddenNone',
      'settingsUnhide', 'settingsUnhiding',
      // 失败原因面板（点"启动失败"看到的是原因，不是设置界面）
      'errorTitle', 'errorHint', 'errorOpenSettings', 'errorClose',
    ]) {
      assert.ok(zh.includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
  });

  await check('输出悬浮卡：样式卡上、文案中英各一份（含图钉那一对与字号那组）', () => {
    const css = String(x.CSS ?? '');
    assert.ok(css.includes('.__ru_outView'), 'CSS 缺 .__ru_outView');
    assert.ok(css.includes('.__ru_hover'), 'CSS 缺 .__ru_hover');
    assert.ok(css.includes('.__ru_pinBtn'), 'CSS 缺 .__ru_pinBtn');
    for (const key of ['output', 'outputEmpty', 'outputHint', 'pin', 'unpin', 'pinStateOn', 'pinStateOff']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }

    // ── 字号那组钮：样式与文案都在，而且字号/尺寸真的走变量 ──
    for (const cls of ['__ru_fontBox', '__ru_fontBtn', '__ru_fontValue']) {
      assert.ok(css.includes(`.${cls}`), `CSS 缺 .${cls}（字号钮画不出来）`);
    }
    for (const key of ['outputFontGroup', 'outputFontSmaller', 'outputFontLarger', 'outputFontReset']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
    // 输出区字号吃变量（写死 11px 的话调字号就是白调）
    assert.ok(
      css.includes(`font-size:var(${x.OUTPUT_FONT_VAR},`),
      '.__ru_outView 的字号没走 --ru-out-font',
    );
    assert.ok(
      css.includes(`line-height:calc(var(${x.OUTPUT_FONT_VAR},`),
      '.__ru_outView 的行高没跟着字号算（大字号下会挤成一片）',
    );
    // 卡尺寸跟着缩放：字大了窗口也得变大，否则只是可见行数变少
    const hoverRule = /\.__ru_hover\{[^}]*\}/u.exec(css)?.[0] ?? '';
    assert.match(hoverRule, /width:min\(calc\(560px \* var\(--ru-out-scale/u, '卡的宽度没跟字号缩放');
    assert.match(
      hoverRule,
      /max-height:min\(46vh,calc\(250px \* var\(--ru-out-scale/u,
      '卡的高度没跟字号缩放',
    );
    // 变量名只在一处定义：JS 写属性、CSS 读属性，两边不能各写一份字面量
    assert.equal(x.OUTPUT_FONT_VAR, '--ru-out-font');
    assert.equal(x.OUTPUT_CARD_SCALE_VAR, '--ru-out-scale');
    assert.equal(x.OUTPUT_CARD_BASE_WIDTH, 560);
    assert.equal(x.OUTPUT_CARD_BASE_HEIGHT, 250);
  });

  await check('三档密度的字号与图标一致：密度只紧盒子，不缩字、不缩图标', () => {
    const css = String(x.CSS ?? '');
    /** 按选择器取一条规则的原文（选择器里的正则元字符全部转义）。 */
    const rule = (selector) =>
      new RegExp(`(${selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')})\\{[^}]*\\}`, 'u').exec(css)?.[0] ??
      '';
    // 字号与图标尺寸只在这条上定义一次：三档密度共用
    const barRule = rule('.__ru_bar');
    assert.match(barRule, /--ru-btn-font:13px/u, `条上没有定义胶囊字号变量（${barRule}）`);
    assert.match(barRule, /--ru-btn-icon:16px/u, '条上没有定义图标尺寸变量');
    assert.match(rule('.__ru_btn'), /font-size:var\(--ru-btn-font/u, '胶囊字号没走 --ru-btn-font');
    // 图标塞在定尺方框里：emoji 本身宽窄不一，不套框就会带着胶囊一起抖
    const iconRule = rule('.__ru_btnIcon');
    assert.match(iconRule, /width:var\(--ru-btn-icon/u, '图标没有定尺宽度');
    assert.match(iconRule, /height:var\(--ru-btn-icon/u, '图标没有定尺高度');
    // 紧凑档：只改高度/内边距/间距 —— **出现 font-size 就是"换档字号变小"回潮**
    const compactBtn = rule('.__ru_bar[data-density="compact"] .__ru_grow .__ru_btn');
    assert.ok(compactBtn.length > 0, '紧凑档的胶囊规则不见了');
    assert.match(compactBtn, /height:22px/u, '紧凑档没有收紧胶囊高度');
    assert.doesNotMatch(compactBtn, /font-size/u, '紧凑档又去改字号了：三档的字必须一样大');
    // 仅图标档：没有文字后胶囊要收成正圆，不能是横向扁条
    const iconOnly = rule('.__ru_bar[data-density="icon"] .__ru_grow .__ru_btn[data-icon-only="true"]');
    assert.ok(iconOnly.length > 0, '仅图标档缺少方形胶囊的规则');
    assert.match(iconOnly, /min-width:26px/u, '仅图标档的胶囊没有最小宽度（会缩成扁条）');
  });

  await check('密度只管内容区：左侧模式钮与右侧 ☰/+/⚙ 在三档里尺寸与位置都不变', () => {
    const css = String(x.CSS ?? '');
    // 密度规则一律挂在 .__ru_grow（内容区）下，**不许**有直接命中整条所有胶囊的写法。
    // 早先 `.__ru_bar[data-density="compact"] .__ru_btn{...}` 会把尾部三个固定钮
    // 一起缩到 22px、内边距 6px，"换个模式右边三个按钮也变了"。
    const densityRules = css.match(/\.__ru_bar\[data-density="[a-z]+"\][^{]*\{[^}]*\}/gu) ?? [];
    assert.ok(densityRules.length >= 2, `密度规则数量不对：${densityRules.length}`);
    for (const ruleText of densityRules) {
      assert.match(
        ruleText,
        /\.__ru_grow/u,
        `密度规则不够具体，会连带改到固定钮：${ruleText}`,
      );
      assert.doesNotMatch(ruleText, /\.__ru_tail/u, `密度规则碰到了右侧固定钮：${ruleText}`);
    }
    // 条的 padding / gap 也由条自己定：密度只改内容区，控件因此落在同一位置。
    assert.doesNotMatch(
      css,
      /\.__ru_bar\[data-density="[a-z]+"\]\{(?![^}]*\.__ru_grow)[^}]*padding/u,
      '密度改到了条的内边距：固定钮的位置会跟着档位横移',
    );
  });

  /* ── 交互级：管理面板的删除二次确认 ── */

  const zh = (key) => x.ZH[key] ?? key;
  const baseBarProps = {
    buttons: [],
    runs: [],
    density: 'full',
    runtime: { t: zh },
    busy: null,
    actions: { onRun: async () => ({ ok: true }), onStop: async () => ({ ok: true }) },
    onSetDensity: () => {},
    outputFont: x.OUTPUT_FONT_DEFAULT,
    onOutputFont: () => {},
    onOpenAdd: () => {},
    onOpenManage: () => {},
    onOpenEdit: () => {},
    onOpenSettings: () => {},
    onHideBar: async () => ({ ok: true }),
    hideSupported: true,
    onOpenError: () => {},
    onOpenOverflow: () => {},
    openPanel: 'none',
    editingEntry: null,
    onClosePanel: () => {},
    entries: [],
    projectRoot: 'D:/p',
    warnings: [],
    capabilities: { subprocess: true },
    hostVersion: '0.0.0',
    configSource: 'test',
    onReorder: async () => {},
    onPin: async () => {},
    onCreateTask: async () => ({ ok: true, entry: 'x' }),
    onDeleteTask: async () => ({ ok: true }),
    onUpdateTask: async () => ({ ok: true, entry: 'x' }),
    lastError: null,
    pinnedEntry: null,
    onTogglePin: () => {},
  };

  await check('可运行项目的按钮三档都带图标框，仅图标档才标 data-icon-only', () => {
    const buttons = [
      { entry: 'a/web', icon: 'eye', group: 'g', order: 10, projectRoot: 'D:/p', entryLabel: '启动 Sandbox' },
    ];
    for (const density of ['full', 'compact', 'icon']) {
      const m = mountInteractions('FloatingBar', { ...baseBarProps, density, buttons });
      const runBtn = m.buttonsIn(m.tree).find((node) => node.props?.['data-entry'] === 'a/web');
      assert.ok(runBtn, `${density}：找不到可运行项目的按钮`);
      assert.equal(
        runBtn.props['data-icon-only'],
        density === 'icon' ? 'true' : 'false',
        `${density}：data-icon-only 不对（仅图标档才该是方形内边距）`,
      );
      const icons = m.inTree(runBtn, (node) =>
        typeof node.props?.className === 'string' &&
        node.props.className.split(/\s+/u).includes('__ru_btnIcon'),
      );
      assert.equal(icons.length, 1, `${density}：图标没有套 __ru_btnIcon 定尺框`);
    }
  });

  await check('管理面板的删除有二次确认：直接删除不动手、取消回得来、确认只删那一条', async () => {
    const entries = [
      {
        id: 'sandbox/launch',
        label: '启动 Sandbox',
        command: 'cmd',
        args: ['/c', 'bin\\启动全套.bat'],
        cwd: 'D:/p',
      },
      {
        id: 'sandbox/client',
        label: '只启动客户端',
        command: 'sandbox.exe',
        args: [],
        cwd: 'D:/p/bin/client',
      },
    ];
    const buttons = [
      { entry: 'sandbox/launch', icon: 'play', group: '运行', order: 10, projectRoot: 'D:/p', entryLabel: '启动 Sandbox' },
      { entry: 'sandbox/client', icon: 'desktop', group: '运行', order: 20, projectRoot: 'D:/p', entryLabel: '只启动客户端' },
    ];
    const calls = { delete: [], pin: [] };
    const props = {
      ...baseBarProps,
      buttons,
      entries,
      onPin: async (entry, pinned) => {
        calls.pin.push([entry, pinned]);
        return { ok: true };
      },
      onDeleteTask: async (entry) => {
        calls.delete.push(entry);
        return { ok: true };
      },
    };
    const m = mountInteractions('ManagePanel', props);
    const confirmButtons = () => m.buttonsIn(m.tree).filter((node) => m.buttonText(node) === x.ZH.deleteConfirm);
    const deleteButtons = () => m.buttonsIn(m.tree).filter((node) => m.buttonText(node) === x.ZH.deleteEntry);
    assert.equal(deleteButtons().length, 2, '每一行一个「删除」');
    assert.equal(confirmButtons().length, 0, '初始不该出现「确认删除」');

    // 点「删除」只是进入确认态：不碰 onDeleteTask
    deleteButtons()[0].props.onClick();
    m.flush();
    assert.equal(calls.delete.length, 0, '二次确认之前不许碰 onDeleteTask');
    assert.equal(confirmButtons().length, 1, '「删除」变成了「确认删除 / 取消」');

    // 取消：退回普通行，什么都没删
    m.buttonsIn(m.tree).filter((node) => m.buttonText(node) === x.ZH.deleteCancel)[0].props.onClick();
    m.flush();
    assert.equal(confirmButtons().length, 0, '取消后确认按钮要消失');
    assert.equal(calls.delete.length, 0, '取消没有删任何任务');

    // 复进确认态、这次真的确认：只删被确认的那一条（第一行 = sandbox/launch）
    deleteButtons()[0].props.onClick();
    m.flush();
    confirmButtons()[0].props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    m.flush();
    assert.deepEqual(calls.delete, ['sandbox/launch'], `确认的删除只对那一条：${JSON.stringify(calls.delete)}`);
    assert.equal(confirmButtons().length, 0, '确认完退回普通行');

    // 行内图钉：已钉行的按钮是「从按钮条收起」，点击 → onPin(entry, false)
    const hideBtn = m.buttonsIn(m.tree).find((node) => m.buttonText(node) === x.ZH.addHide);
    assert.ok(hideBtn, '已钉行应当显示「从按钮条收起」');
    hideBtn.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls.pin[0], ['sandbox/launch', false], '点「收起」调用的是 onPin(entry, false)');

    // 每一行还有一个「编辑」：点击 → onOpenEdit(那一行的 entry id)
    const editCalls = [];
    const editProps = {
      ...props,
      onOpenEdit: (entryId) => editCalls.push(entryId),
    };
    const m2 = mountInteractions('ManagePanel', editProps);
    const editButtons = () => m2.buttonsIn(m2.tree).filter((node) => m2.buttonText(node) === x.ZH.editEntry);
    assert.equal(editButtons().length, 2, '每一行一个「编辑」');
    editButtons()[1].props.onClick();
    assert.deepEqual(editCalls, ['sandbox/client'], '点「编辑」要带上那一行的 entry id');
  });

  /* ── 交互级：⚙ 面板里 run 记录的分组 ── */

  await check('⚙ 面板：只有 `exited` 才进「最近结束」，标题写着"进行中"的那段绝不列历史', () => {
    // 用户报的现象：面板上「进行中的运行」下面列着一串 `App · debug · exited · exit 0`，
    // "明明没在运行了"。两条独立的毛病：界面不过滤（全量铺出来），宿主也从不清记录。
    const runs = [
      { runId: 'r1', projectRoot: 'D:/p', entryId: 'a', label: '还在跑的服务', status: 'running', startedAt: 300 },
      { runId: 'r2', projectRoot: 'D:/p', entryId: 'b', label: '刚结束的一次', status: 'exited', startedAt: 200, exitCode: 0 },
      { runId: 'r3', projectRoot: 'D:/p', entryId: 'c', label: '更早结束的一次', status: 'exited', startedAt: 100, exitCode: 1 },
    ];
    const m = mountInteractions('SettingsPanel', { ...baseBarProps, runs });

    // 段落标题都在（中英各一份）
    for (const key of ['settingsRuns', 'settingsNoRuns', 'settingsFinishedRuns']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
    // 说明性文案**不要**：段名 + 每行末尾的状态已经把话说完了，
    // 再加一句"这些都跑完了""输出在哪看"是纯重复（用户明确删掉过）。
    for (const key of ['settingsFinishedHint', 'settingsRunOutputHint']) {
      assert.equal(Object.keys(x.ZH).includes(key), false, `ZH 不该再有 ${key}`);
      assert.equal(Object.keys(x.EN).includes(key), false, `EN 不该再有 ${key}`);
    }

    // 「进行中」与「最近结束」两段都要真的画出那几行（先前是整块铺出来、不分段）
    const labels = m
      .inTree(m.tree, (node) =>
        typeof node.props?.className === 'string' && node.props.className.split(/\s+/u).includes('__ru_runLabel'),
      )
      .map((node) => m.buttonText(node))
      .filter((text) => text.length > 0);
    assert.ok(labels.includes('还在跑的服务'), '进行中的那条要列出来');
    assert.ok(labels.includes('刚结束的一次'), '已结束的也要能看到');
    assert.ok(labels.includes('更早结束的一次'));

    // 关键断言：`exited` 那两行的**状态文字**不能出现在「进行中」那段之下。
    // 段标题的顺序就是分组边界：`settingsRuns` 之后、`settingsFinishedRuns` 之前的文案
    // 里不许有 exited。
    const flat = m.buttonText({ children: m.tree.children });
    const activeStart = flat.indexOf(x.ZH.settingsRuns);
    const finishedStart = flat.indexOf(x.ZH.settingsFinishedRuns);
    assert.ok(activeStart >= 0, '「进行中的运行」这段标题没画出来');
    assert.ok(finishedStart > activeStart, '「最近结束」要排在「进行中」之后');
    const activeSection = flat.slice(activeStart, finishedStart);
    assert.ok(activeSection.includes('还在跑的服务'), '进行中的那条要在「进行中」段里');
    assert.equal(activeSection.includes('刚结束的一次'), false, '已结束的不许混在「进行中」段里');
    assert.equal(activeSection.includes('exited'), false, '「进行中」段里出现 exited 就是没过滤干净');
    assert.ok(
      flat.slice(finishedStart).includes('刚结束的一次'),
      '「最近结束」段里要列已退出那条',
    );
  });

  await check('⚙ 面板只做索引：一行「项目 / 按钮 / 状态」，绝不把输出抄进来', () => {
    // 用户的原话：这些运行"直接说是哪个工作区哪个按钮不行吗"。
    // 面板列的是**跨项目**的全部记录，所以光写 `debug` 分不清是哪个工作区的。
    const runs = [
      {
        runId: 'r1',
        projectRoot: 'D:\\work\\app',
        entryId: 'debug',
        label: 'debug',
        status: 'exited',
        startedAt: 300,
        exitCode: 0,
        // 故意带一屏输出：它**不该**出现在面板里
        tail: ['[App] 窗口地址: appd 托管的前端（生产形态）', '[App] 启动 appd (127.0.0.1:7200) ...'],
      },
    ];
    const m = mountInteractions('SettingsPanel', { ...baseBarProps, runs });
    const flat = m.buttonText({ children: m.tree.children });

    // 项目名要出现（从路径最后一段取，反斜杠也要认）
    assert.ok(flat.includes('app'), `行里要写清是哪个工作区（实际：${flat}）`);
    // 按钮名要出现
    assert.ok(flat.includes('debug'), '行里要写清是哪个按钮');
    // 状态要是**人话**（走字典），不是裸的 `exited`
    assert.ok(flat.includes(x.ZH.exited), '状态要用人话（走 t(run.status)）');

    // 输出不许抄进来：这两句是 app 脚本自己的输出，属于悬浮卡的地盘
    assert.equal(flat.includes('窗口地址'), false, '⚙ 面板把 run 的输出抄进来了');
    assert.equal(flat.includes('127.0.0.1:7200'), false, '⚙ 面板把 run 的输出抄进来了');

    // 也不许再用那条 pre 样式（早先每条都挂一段 `.__ru_runTail`）
    const tails = m.inTree(m.tree, (node) =>
      typeof node.props?.className === 'string' && node.props.className.split(/\s+/u).includes('__ru_runTail'),
    );
    assert.equal(tails.length, 0, '面板里不该再有输出块');

    // 也不许补一句说明性文字：段名 + 每行状态已经把话说完了
    assert.equal(flat.includes('悬停'), false, '面板里不该再有"输出在哪看"的说明');
    assert.equal(flat.includes('跑完了'), false, '面板里不该再有"这些都跑完了"的说明');
  });

  await check('运行失败：⚙ 那行写出原因，条上亮「启动失败」并把原因带上（不是只留 exit=null）', () => {
    // 真实事故：清单的 cwd 在这台机器上不存在 → PTY 结算失败，记录只剩 exit=null，
    // 界面上就是"点了一下什么都没发生"。
    const failed = {
      runId: 'r-fail',
      projectRoot: 'D:/p',
      entryId: 'server',
      label: 'Server',
      status: 'exited',
      startedAt: 500,
      exitCode: null,
      signal: null,
      error: '工作目录不存在：D:/other/build/out-qt6/Release',
    };

    const panel = mountInteractions('SettingsPanel', { ...baseBarProps, runs: [failed] });
    const panelText = panel.buttonText({ children: panel.tree.children });
    assert.ok(panelText.includes('工作目录不存在'), `面板要写出原因：${panelText}`);
    assert.ok(panelText.includes('out-qt6'), '原因里要带上是哪个目录');

    // 条上：最新一条带 error 的运行会让「启动失败」亮起来——`lastError` 只覆盖"发起即失败"，
    // PTY 结算失败是事后才知道的，不能只躺在日志里。
    const bar = mountInteractions('FloatingBar', { ...baseBarProps, runs: [failed], lastError: null });
    const barText = bar.buttonText({ children: bar.tree.children });
    assert.ok(barText.includes(x.ZH.runFailed), `条上要有「${x.ZH.runFailed}」：${barText}`);
  });

  await check('projectNameOf：Windows / POSIX 路径与结尾斜杠都取到最后一段', () => {
    assert.equal(x.projectNameOf('D:\\work\\app'), 'app');
    assert.equal(x.projectNameOf('D:/work/app'), 'app');
    assert.equal(x.projectNameOf('D:/work/app/'), 'app');
    assert.equal(x.projectNameOf('D:\\work\\app\\\\'), 'app');
    assert.equal(x.projectNameOf('app'), 'app');
  });

  await check('sameProjectPath：旧宿主没有 projectRuns 时按焦点项目自己筛（大小写 / 斜杠不敏感）', () => {
    assert.equal(x.sameProjectPath('D:\\a\\b', 'd:/a/b'), true);
    assert.equal(x.sameProjectPath('D:/a/b/', 'D:/a/b'), true);
    assert.equal(x.sameProjectPath('D:/a/b', 'D:/a/c'), false);
    assert.equal(x.sameProjectPath(' D:/a/b ', 'D:/a/b'), true);
  });

  await check('⚙ 面板：没有 run 时两段都给空态，不画空表格', () => {
    const m = mountInteractions('SettingsPanel', { ...baseBarProps, runs: [] });
    const flat = m.buttonText({ children: m.tree.children });
    assert.ok(flat.includes(x.ZH.settingsNoRuns), '没有进行中的 run 要给出空态文案');
    assert.equal(flat.includes(x.ZH.settingsFinishedRuns), false, '一条记录都没有时不该出现「最近结束」段');
  });

  await check('⚙ 面板：有「隐藏按钮条」，点击调 onHideBar；运行中时提示怎么停', async () => {
    let hid = 0;
    const m = mountInteractions('SettingsPanel', {
      ...baseBarProps,
      onHideBar: async () => {
        hid += 1;
        return { ok: true };
      },
    });
    const hideBtn = m.buttonsIn(m.tree).find((node) => m.buttonText(node) === x.ZH.settingsHideBar);
    assert.ok(hideBtn, '⚙ 面板里找不到「隐藏按钮条」');
    assert.equal(hideBtn.props.disabled, false, '有项目根目录时不该禁用');
    assert.ok(
      String(hideBtn.props.className).includes('__ru_btnDanger'),
      '隐藏按钮要有红色描边（__ru_btnDanger），不能躲在一排普通文字钮里',
    );
    await hideBtn.props.onClick();
    assert.equal(hid, 1, '点了要真的调 onHideBar（写盘与重拉都由壳负责）');

    const running = mountInteractions('SettingsPanel', {
      ...baseBarProps,
      runs: [
        { runId: 'r1', projectRoot: 'D:/p', entryId: 'a', label: 'a', status: 'running', startedAt: 1 },
      ],
    });
    const flat = running.buttonText({ children: running.tree.children });
    assert.ok(flat.includes(x.ZH.settingsHideBarRunning), '有运行中的条目时要提示隐藏后怎么停');

    // 旧宿主（`/state` 里没有 hiddenProjects）：按钮禁用并说明重启，而不是留一颗点了吃 405 的钮
    const oldHost = mountInteractions('SettingsPanel', { ...baseBarProps, hideSupported: false });
    const oldBtn = oldHost
      .buttonsIn(oldHost.tree)
      .find((node) => oldHost.buttonText(node) === x.ZH.settingsHideBar);
    assert.equal(oldBtn.props.disabled, true, '旧宿主上「隐藏」要禁用');
    assert.ok(
      oldHost.buttonText({ children: oldHost.tree.children }).includes(x.ZH.settingsHideBarOldHost),
      '旧宿主上要说明重启 DSH NEXT，而不是让人点了吃 405',
    );
  });

  await check('⚙ 面板只放本工作区的东西：宿主能力 / 版本 / 配置来源 / 数据目录一条都不出现', () => {
    // 用户的要求："应该全都是当前工作区里的东西，全部工作区的设置……应该在官方的设置入口"。
    // 这些是插件级 / 全局信息，归官方设置页那一条（GlobalSettingsSection）。
    const m = mountInteractions('SettingsPanel', {
      ...baseBarProps,
      runs: [
        { runId: 'r1', projectRoot: 'D:/p', entryId: 'a', label: '本工作区的任务', status: 'running', startedAt: 1 },
      ],
    });
    const flat = m.buttonText({ children: m.tree.children });
    for (const key of ['settingsCapability', 'settingsSubprocess', 'settingsHost', 'settingsClient', 'settingsSource', 'settingsDataDir']) {
      assert.equal(flat.includes(x.ZH[key]), false, `⚙ 面板里不该出现 ${key}（那是全局的）`);
    }
    // 本工作区的东西还在
    assert.ok(flat.includes('D:/p'), '项目根目录要在');
    assert.ok(flat.includes('本工作区的任务'), '本工作区的 run 要在');
  });

  await check('官方设置页那一条：默认密度 / 工作区 / 全部运行 / 全部告警 / 诊断都在', () => {
    const state = {
      ok: true,
      pluginVersion: '9.9.9',
      dataDir: 'C:/Users/x/.dsh/plugin-data/dsh-run-deck',
      configSource: 'defaults',
      projects: [
        { root: 'D:/a', name: 'a', entries: [{ id: 'x' }], warnings: [] },
        { root: 'D:/b', name: 'b', entries: [], warnings: [] },
      ],
      // 已隐藏按钮条的工作区：设置页只列这一种，作为恢复入口
      hiddenProjects: [{ root: 'D:/hidden', name: 'hidden' }],
      // 跨工作区：两条来自不同项目
      runs: [
        { runId: 'r1', projectRoot: 'D:/a', entryId: 'x', label: '甲的运行', status: 'running', startedAt: 2 },
        { runId: 'r2', projectRoot: 'D:/b', entryId: 'y', label: '乙的运行', status: 'exited', startedAt: 1, exitCode: 1 },
      ],
      projectRuns: [],
      buttons: [],
      focused: null,
      focusedEntries: [],
      layout: { buttons: {}, density: 'compact' },
      warnings: ['插件数据目录不可用：测试'],
      projectWarnings: [],
      capabilities: { subprocess: true, webServer: true, commands: true, settings: true, canOpenPath: false },
      now: 1,
    };
    const chosen = [];
    const unhidden = [];
    const tree = x.renderGlobalSettingsBody(state, { t: zh }, {
      onChooseDensity: (next) => chosen.push(next),
      onUnhide: (root) => unhidden.push(root),
      unhideBusy: null,
      busy: false,
      error: null,
    });
    const toText = (node) => {
      const out = [];
      const walk = (value) => {
        if (value === null || value === undefined) return;
        if (Array.isArray(value)) { value.forEach(walk); return; }
        if (typeof value === 'string') { out.push(value); return; }
        if (typeof value === 'object') walk(value.children);
      };
      walk(node.children);
      // 拼接**不带分隔符**：`v{version}` 在树里是两段文本，带空格会变成 "v 9.9.9"
      return out.join('');
    };
    const flat = toText(tree);

    // 默认密度：当前档位是 compact，而且三颗选项都在
    for (const key of ['densityFull', 'densityCompact', 'densityIcon']) {
      assert.ok(flat.includes(x.ZH[key]), `缺密度选项 ${key}`);
    }
    assert.ok(flat.includes(x.ZH.settingsDefaultDensity), '要有「默认按钮密度」这一段');

    // 普通工作区列表**不要**：只读、不能点，侧边栏本来就列着工作区，
    // 跨工作区的运行记录也已经带着项目胶囊（用户问"这是做啥的"，结论是没必要）。
    // 例外只有「已隐藏的工作区」：它是恢复入口，可点、必须能找回来。
    for (const key of ['settingsGlobalProjects', 'settingsGlobalNoProjects', 'settingsGlobalNoEntries']) {
      assert.equal(Object.keys(x.ZH).includes(key), false, `ZH 不该再有 ${key}`);
      assert.equal(Object.keys(x.EN).includes(key), false, `EN 不该再有 ${key}`);
    }
    assert.equal(flat.includes(x.ZH.settingsGlobalRuns), true, '「全部运行」这一段要在');
    assert.equal(
      flat.includes('D:/b'),
      false,
      '没有运行记录、也没有被隐藏的工作区不该被列出来',
    );
    // 已隐藏的工作区：设置页唯一的列表，且是可操作的恢复入口
    assert.ok(flat.includes(x.ZH.settingsHiddenWorkspaces), '要有「已隐藏的工作区」这一段');
    assert.ok(flat.includes('D:/hidden'), '已隐藏的工作区路径要列出来');
    // 空列表给空态，不是一段空白
    const emptyTree = x.renderGlobalSettingsBody(
      { ...state, hiddenProjects: [] },
      { t: zh },
      { onChooseDensity: () => {}, onUnhide: () => {}, unhideBusy: null, busy: false, error: null },
    );
    assert.ok(
      toText(emptyTree).includes(x.ZH.settingsHiddenNone),
      '没有隐藏工作区时要给空态文案',
    );

    // 全部运行：跨工作区两条都在，且带项目胶囊
    assert.ok(flat.includes('甲的运行'), 'A 的运行要在全局总览里');
    assert.ok(flat.includes('乙的运行'), 'B 的运行要在全局总览里');

    // 全部告警
    assert.ok(flat.includes('插件数据目录不可用'), '全局告警要在');

    // 诊断：数据目录 / 配置来源 / 能力 / 两个版本
    assert.ok(flat.includes(state.dataDir), '数据目录要在');
    assert.ok(flat.includes('defaults'), '配置来源要在');
    assert.ok(flat.includes(x.ZH.settingsSubprocess), '宿主能力要在');
    assert.ok(flat.includes('v9.9.9'), 'host 版本要在');
    assert.ok(flat.includes(`v${x.CLIENT_VERSION}`), 'client 版本要在');

    // 点默认密度会回调（写的是全局缺省档，不带 projectRoot）
    const buttons = [];
    const collectButtons = (value) => {
      if (value === null || value === undefined) return;
      if (Array.isArray(value)) { value.forEach(collectButtons); return; }
      if (typeof value !== 'object') return;
      if (value.type === 'button') buttons.push(value);
      collectButtons(value.children);
    };
    collectButtons(tree);
    const iconOption = buttons.find((node) => node.children?.some?.((child) => child === x.ZH.densityIcon) || String(node.children).includes(x.ZH.densityIcon));
    assert.ok(iconOption, '没找到「仅图标」那颗密度钮');
    iconOption.props.onClick();
    assert.deepEqual(chosen, ['icon'], '点密度钮要带着那一档回调');

    // 已隐藏工作区那行：点「取消隐藏」把项目根目录传给恢复逻辑
    const unhideButton = buttons.find(
      (node) =>
        node.children?.some?.((child) => child === x.ZH.settingsUnhide) ||
        String(node.children).includes(x.ZH.settingsUnhide),
    );
    assert.ok(unhideButton, '已隐藏工作区那一行要有「取消隐藏」按钮');
    unhideButton.props.onClick();
    assert.deepEqual(unhidden, ['D:/hidden'], '点「取消隐藏」要带着项目根目录回调');
  });

  await check('官方设置页那一条：还没拿到数据时给「读取中」，不抛错', () => {
    const m = mountInteractions('GlobalSettingsSection', { runtime: { t: zh } });
    // 假 React 的 useEffect 是空实现，所以这里看到的就是"首帧"状态
    const flat = m.buttonText({ children: m.tree.children });
    assert.ok(flat.includes(x.ZH.settingsLoading), `没数据时要给读取中（实际：${flat}）`);
    assert.equal(typeof x.RunDeckMark, 'function', '设置页导航图标组件要在');
    assert.equal(typeof x.GlobalSettingsSection, 'function', '设置页那一条要在');
  });

  /* ── 交互级：编辑面板 ── */

  await check('编辑面板：预填清单原样字段、保存调 onUpdateTask(旧id, input)、改 id 成功后提示', async () => {
    const entries = [
      {
        id: 'api',
        label: 'api',
        command: 'node',
        args: ['server.js'],
        cwd: 'D:/p',
        raw: {
          label: 'api',
          id: 'api',
          command: 'node',
          args: ['server.js'],
          options: { cwd: 'bin' },
          isBackground: true,
          problemMatcher: { background: { endsPattern: 'Local:' } },
          presentation: { reveal: 'always' },
        },
      },
      { id: 'other', label: '其他条目', command: 'echo', args: [], cwd: 'D:/p' },
    ];
    const calls = [];
    const props = {
      entryId: 'api',
      entries,
      runtime: { t: zh },
      projectRoot: 'D:/p',
      onUpdateTask: async (entryId, input) => {
        calls.push([entryId, input]);
        return { ok: true, entry: input.id ?? entryId };
      },
      onClosePanel: () => {},
    };
    const m = mountInteractions('EditPanel', props);

    // 预填：名称/命令来自 raw（args 拼回一行），cwd 保持清单原样的相对写法
    const inputs = () => m.inTree(m.tree, (node) => node.type === 'input');
    const valueOf = (input) => input.props.value;
    assert.equal(valueOf(inputs()[0]), 'api', '名称要预填');
    assert.equal(valueOf(inputs()[1]), 'node server.js', '命令要预填成一行');
    // cwd 在「更多设置」里：展开后它预填的是 raw 的原样值（bin，不是绝对路径）
    const moreToggle = m.buttonsIn(m.tree).find((node) =>
      (m.buttonText(node) ?? '').includes(x.ZH.moreShow),
    );
    moreToggle.props.onClick();
    m.flush();
    const expandedInputs = () => m.inTree(m.tree, (node) => node.type === 'input');
    assert.equal(expandedInputs()[2].props.value, 'bin', 'cwd 预填的是清单原样值');

    // 改名称与 id，保存：第一个参数是旧 id（替换目标），第二个是收敛后的字段
    const nameInput = expandedInputs()[0];
    nameInput.props.onChange({ target: { value: 'API dev' } });
    m.flush();
    const idInput = expandedInputs()[3];
    idInput.props.onChange({ target: { value: 'api-dev' } });
    m.flush();
    const save = m.buttonsIn(m.tree).find((node) => m.buttonText(node) === x.ZH.editSave);
    assert.ok(save, '缺「保存」按钮');
    save.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    m.flush();
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.equal(calls[0][0], 'api', '提交的目标是旧 entry id');
    assert.equal(calls[0][1].label, 'API dev');
    assert.equal(calls[0][1].id, 'api-dev');
    assert.equal(calls[0][1].cwd, 'bin');
    assert.equal(calls[0][1].isBackground, true, '预填的长驻要随提交带上');
    assert.equal(calls[0][1].readyPattern, 'Local:');

    // 保存成功 + 改了 id：面板给出"已写回"和"外观搬到新 id"的说明
    const texts = [];
    m.walk(m.tree, (node) => {
      for (const child of node.children ?? []) {
        if (typeof child === 'string') texts.push(child);
      }
    });
    assert.ok(texts.includes(x.ZH.editSaved), '保存成功要有反馈');
    assert.ok(texts.includes(x.ZH.editIdFixed), '改了 id 要说明外观会跟着搬');
  });

  await check('编辑面板：保存与关闭在同一行（不许叠成两行）；提交钮文案是「保存」不是「编辑」', () => {
    const entries = [
      {
        id: 'api',
        label: 'api',
        command: 'node',
        args: [],
        cwd: 'D:/p',
        raw: { label: 'api', id: 'api', command: 'node' },
      },
    ];
    const m = mountInteractions('EditPanel', {
      entryId: 'api',
      entries,
      runtime: { t: zh },
      projectRoot: 'D:/p',
      onUpdateTask: async () => ({ ok: true, entry: 'api' }),
      onClosePanel: () => {},
    });
    // 找到同时含「保存」与「关闭」的那个 __ru_rowActions 容器
    const actionRows = m.inTree(
      m.tree,
      (node) => node.props?.className === '__ru_rowActions',
    );
    const combined = actionRows.filter((row) => {
      const labels = m.buttonsIn({ props: {}, children: [row] }).map((node) => m.buttonText(node));
      return labels.includes(x.ZH.editSave) && labels.includes(x.ZH.addClose);
    });
    assert.equal(combined.length, 1, '保存与关闭必须落在同一个按钮行里');
    // 全树只有一颗「保存」、一颗「关闭」——多出来的都是叠行的残留
    assert.equal(
      m.buttonsIn(m.tree).filter((node) => m.buttonText(node) === x.ZH.editSave).length,
      1,
      '「保存」只能有一颗',
    );
    assert.equal(
      m.buttonsIn(m.tree).filter((node) => m.buttonText(node) === x.ZH.addClose).length,
      1,
      '「关闭」只能有一颗',
    );
    // 文案不能再叫「编辑」：那是管理面板每行入口的名字，同屏两处同名会误导
    assert.equal(
      m.buttonsIn(m.tree).filter((node) => m.buttonText(node) === x.ZH.editEntry).length,
      0,
      '编辑面板内部不该再出现「编辑」按钮',
    );
  });

  await check('编辑面板：坏输入不提交（host 校验报错原样显示）、onReady 下拉不含自己', async () => {
    const entries = [
      {
        id: 'api',
        label: 'api',
        command: 'node',
        args: [],
        cwd: 'D:/p',
        raw: { label: 'api', id: 'api', command: 'node' },
      },
      { id: 'other', label: '其他条目', command: 'echo', args: [], cwd: 'D:/p' },
    ];
    const calls = [];
    const props = {
      entryId: 'api',
      entries,
      runtime: { t: zh },
      projectRoot: 'D:/p',
      onUpdateTask: async (entryId, input) => {
        calls.push([entryId, input]);
        return { ok: false, code: 'BAD_REQUEST', message: 'id 只能由字母、数字、点、下划线、连字符组成' };
      },
      onClosePanel: () => {},
    };
    const m = mountInteractions('EditPanel', props);

    // onReady 下拉：不能出现被编辑条目自己（接续自己 = 死循环）
    const moreToggle = m.buttonsIn(m.tree).find((node) =>
      (m.buttonText(node) ?? '').includes(x.ZH.moreShow),
    );
    moreToggle.props.onClick();
    m.flush();
    const options = m.inTree(m.tree, (node) => node.type === 'option').map((node) => node.props.value);
    assert.ok(!options.includes('api'), `onReady 候选不该含自己：${JSON.stringify(options)}`);
    assert.ok(options.includes('other'), '别的条目仍然可选');

    // host 校验失败：错误原文显示，且状态回不到"已保存"
    m.buttonsIn(m.tree)
      .find((node) => m.buttonText(node) === x.ZH.editSave)
      .props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    m.flush();
    assert.equal(calls.length, 1, '提交要发生一次');
    const texts = [];
    m.walk(m.tree, (node) => {
      for (const child of node.children ?? []) {
        if (typeof child === 'string') texts.push(child);
      }
    });
    assert.ok(
      texts.some((text) => text.includes('id 只能由字母')),
      `host 的校验错误要原样显示：${JSON.stringify(texts)}`,
    );
    assert.ok(!texts.includes(x.ZH.editSaved), '失败时不能显示"已写回"');
  });

  /* ── 交互级：输出悬浮卡 ── */

  await check('输出悬浮卡：未钉 = 📌 普通卡 / 已钉 = 📍 品牌色描边；空 run 给空态；图钉回调到位', () => {
    const run = {
      runId: 'r1',
      entryId: 'sandbox/launch',
      projectRoot: 'D:/p',
      label: '启动 Sandbox',
      status: 'running',
      tail: ['[启动] ready http://127.0.0.1:8800'],
    };
    const toggled = [];
    const clickPin = () => toggled.push('pin');
    const hover = () => {};
    const leave = () => {};

    // 未钉：类是普通 hover 卡；按钮文字说"钉住"、aria-pressed=false、点击回调
    const unPinned = mountInteractions('RunPreviewCard', {
      run,
      runtime: { t: zh },
      pinned: false,
      left: 12,
      onTogglePin: clickPin,
      onPreviewEnter: hover,
      onPreviewLeave: leave,
    });
    assert.equal(unPinned.tree.props.className, '__ru_pop __ru_hover', '未钉时不该有品牌色描边的类');
    // 卡头除了图钉还有字号钮，按类名取，不按"第几颗按钮"取。
    const pinButtonIn = (mounted) =>
      mounted.inTree(mounted.tree, (node) =>
        typeof node.props?.className === 'string' &&
        node.props.className.split(/\s+/u).includes('__ru_pinBtn'),
      )[0];
    const unPinBtn = pinButtonIn(unPinned);
    assert.ok(unPinBtn, '头部有一个图钉按钮');
    assert.equal(unPinBtn.props['aria-pressed'], false);
    assert.equal(unPinBtn.props.title, x.ZH.pin);
    unPinBtn.props.onClick();
    assert.deepEqual(toggled, ['pin'], '点图钉要触发 onTogglePin');
    // 悬浮卡上的悬停/拿开也要接到卡本身（卡内移动鼠标不该让卡闪断）
    assert.equal(typeof unPinned.tree.props.onMouseEnter, 'function', '卡缺 onMouseEnter 接线');
    assert.equal(typeof unPinned.tree.props.onMouseLeave, 'function', '卡缺 onMouseLeave 接线');
    // 输出内容走 tail 那条路
    const pre = unPinned.inTree(unPinned.tree, (node) => node.type === 'pre')[0];
    assert.match(
      unPinned.buttonText(pre) ?? '',
      /ready http:/,
      'run.tail 的输出应该出现在输出面板里',
    );

    // 已钉：卡有品牌色描边、aria-pressed=true、文案与 tooltip 都说"已钉住"
    const pinned = mountInteractions('RunPreviewCard', {
      run,
      runtime: { t: zh },
      pinned: true,
      left: 12,
      onTogglePin: () => {},
      onPreviewEnter: hover,
      onPreviewLeave: leave,
    });
    assert.equal(
      pinned.tree.props.className,
      '__ru_pop __ru_hover __ru_hoverPinned',
      '已钉卡的品牌色描边类要挂上',
    );
    const pinBtn = pinButtonIn(pinned);
    assert.equal(pinBtn.props['aria-pressed'], true);
    assert.equal(pinBtn.props.title, x.ZH.unpin);
    assert.ok(pinned.buttonText(pinBtn).includes(x.ZH.pinStateOn), '按下去的钉要写"已钉住"');

    // 无 run：给空态文案（run 缺席走 settingsNoRuns 那句），不给状态徽章
    const empty = mountInteractions('RunPreviewCard', {
      run: undefined,
      runtime: { t: zh },
      pinned: false,
      left: 12,
      onTogglePin: () => {},
      onPreviewEnter: hover,
      onPreviewLeave: leave,
    });
    const emptyPre = empty.inTree(empty.tree, (node) => node.type === 'pre')[0];
    assert.ok(
      empty.buttonText(emptyPre).includes(x.ZH.settingsNoRuns),
      `没有 run 要显示空态说明（实际：${empty.buttonText(emptyPre)}）`,
    );
  });

  await check('输出卡字号钮：A− / 当前档位 / A+ 三颗，±1 档回调、到头变灰、点数字回默认', () => {
    const run = {
      runId: 'r1',
      entryId: 'sandbox/launch',
      projectRoot: 'D:/p',
      label: '启动 Sandbox',
      status: 'running',
      tail: ['ready'],
    };
    const calls = [];
    const push = (next) => calls.push(next);
    const common = {
      run,
      runtime: { t: zh },
      pinned: true,
      left: 12,
      onTogglePin: () => {},
      onPreviewEnter: () => {},
      onPreviewLeave: () => {},
    };

    // 卡本身：字号写进根节点的自定义属性，并把字号钮（带当前档位与回调）挂上卡头。
    // 离线自测的假 React 不渲染子组件，所以这里验"挂上了什么"，钮的行为在下面单独挂 stepper 验。
    const card = mountInteractions('RunPreviewCard', { ...common, font: 12, onFont: push });
    const stepperEl = card.inTree(card.tree, (node) => node.type === card.internals.OutputFontStepper)[0];
    assert.ok(stepperEl, '卡头没挂字号钮');
    assert.equal(stepperEl.props.font, 12, '卡没把当前字号交给字号钮');
    assert.equal(stepperEl.props.onFont, push, '卡没把改字号的回调交给字号钮');
    // 字号写进卡根节点的自定义属性：输出区与卡尺寸都从这两个变量算（见 CSS 那条）。
    assert.equal(card.tree.props.style[x.OUTPUT_FONT_VAR], '12px', '卡根节点没写字号变量');
    assert.equal(
      card.tree.props.style[x.OUTPUT_CARD_SCALE_VAR],
      String(12 / x.OUTPUT_FONT_DEFAULT),
      '卡根节点没写缩放比（窗口不会跟着字号变大）',
    );

    /** 钮本体：按类名找（中间那颗的子节点是数字，不是字符串，按文字找不到）。 */
    const byClass = (mounted, name) =>
      mounted.inTree(mounted.tree, (node) =>
        typeof node.props?.className === 'string' &&
        node.props.className.split(/\s+/u).includes(name),
      )[0];
    /** 按按钮上的字找（A− / A+），不依赖树里的先后顺序。 */
    const byText = (mounted, text) =>
      mounted.buttonsIn(mounted.tree).find((node) => mounted.buttonText(node) === text);
    const stepperAt = (font) =>
      mountInteractions('OutputFontStepper', { font, runtime: { t: zh }, onFont: push });

    const mid = stepperAt(12);
    const minus = byText(mid, 'A−');
    const value = byClass(mid, '__ru_fontValue');
    const plus = byText(mid, 'A+');
    assert.ok(minus && value && plus, '字号钮要同时有 A− / 当前字号 / A+ 三颗');
    assert.equal(value.children[0], 12, '中间那颗要显示当前字号');
    minus.props.onClick();
    plus.props.onClick();
    value.props.onClick();
    assert.deepEqual(calls, [11, 13, x.OUTPUT_FONT_DEFAULT], '− / + 各 ±1 档，点数字那格回默认档');

    // 到头变灰：不是"点了没反应"，而是看得见"已经到头了"
    const max = stepperAt(x.OUTPUT_FONT_MAX);
    assert.equal(byText(max, 'A+').props.disabled, true, '最大档时 A+ 应该变灰');
    assert.equal(byText(max, 'A−').props.disabled, false, '最大档时 A− 仍然可用');
    assert.equal(byText(stepperAt(x.OUTPUT_FONT_MIN), 'A−').props.disabled, true, '最小档时 A− 应该变灰');

    // 没给 onFont 的渲染（离线预览等）不画这组钮，图钉照旧
    const plain = mountInteractions('RunPreviewCard', common);
    assert.equal(
      plain.inTree(plain.tree, (node) => node.type === plain.internals.OutputFontStepper).length,
      0,
      '没有 onFont 时不该画字号钮',
    );
    assert.ok(
      plain.inTree(plain.tree, (node) =>
        typeof node.props?.className === 'string' &&
        node.props.className.split(/\s+/u).includes('__ru_pinBtn'),
      ).length === 1,
      '图钉要一直在',
    );
  });

  await check('字号与密度纯函数：clampOutputFont / outputCardScale / densityFromPoll', () => {
    // 读进来的怪值一律收敛，绝不让"字号 = NaN"这种状态进到样式里
    assert.equal(x.clampOutputFont(12), 12);
    assert.equal(x.clampOutputFont('14.6'), 15, '字符串也要认，并取整');
    assert.equal(x.clampOutputFont(1), x.OUTPUT_FONT_MIN, '太小夹到最小档');
    assert.equal(x.clampOutputFont(999), x.OUTPUT_FONT_MAX, '太大夹到最大档');
    assert.equal(x.clampOutputFont('nope'), x.OUTPUT_FONT_DEFAULT);
    assert.equal(x.clampOutputFont(undefined), x.OUTPUT_FONT_DEFAULT);
    assert.equal(x.outputCardScale(x.OUTPUT_FONT_DEFAULT), 1);
    assert.equal(x.outputCardScale(x.OUTPUT_FONT_MAX), x.OUTPUT_FONT_MAX / x.OUTPUT_FONT_DEFAULT);

    /**
     * 密度：**这就是"点一下切到完整信息、几秒后自己跳回仅图标"的那个 bug**。
     * 轮询每 2.5 秒带回一次 host 的旧值；本地刚点的档位在 host 确认之前不许被盖。
     */
    assert.equal(x.densityFromPoll('icon', 'full'), null, '本地刚点完整，轮询带回旧图标 → 不许盖');
    assert.equal(x.densityFromPoll('icon', null), 'icon', '本地没改动 → 采纳 host 的值');
    assert.equal(x.densityFromPoll('full', 'full'), 'full', 'host 已经跟上 → 采纳并清掉待确认');
    assert.equal(
      x.densityFromPoll(undefined, 'compact'),
      null,
      '同一个项目、host 还没写回来（待确认中）→ 继续顶住',
    );
    assert.equal(
      x.densityFromPoll(undefined, null),
      'full',
      '项目没写过密度 → 用默认档（不能留着上一个项目的档位）',
    );

    /**
     * 密度**按项目存**：待确认那一档只在它自己的项目里有效。
     *
     * 早先待确认没有项目维度，于是在 A 项目里点了"仅图标"、随即切到 B 项目，
     * B 的轮询值会被判定为"host 还没跟上"而不采纳，B 就顶着 A 的档位不动。
     */
    assert.equal(
      x.densityFromPoll('compact', 'icon', 'D:/p/a', 'D:/p/b'),
      'compact',
      '换了项目：旧项目的待确认作废，直接采纳这一轮的轮询值',
    );
    assert.equal(
      x.densityFromPoll('icon', 'icon', 'D:/p/a', 'D:/p/a'),
      'icon',
      '同一个项目且 host 已跟上 → 采纳',
    );
    assert.equal(
      x.densityFromPoll('compact', 'full', 'D:/p/a', 'D:/p/a'),
      null,
      '同一个项目、host 还是旧值 → 继续顶住',
    );
    assert.equal(
      x.densityFromPoll('compact', null, null, 'D:/p/a'),
      'compact',
      '没有待确认时项目无关，照常采纳',
    );
  });

  /* ── 交互级：浮动条悬停接线 ── */

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await check('浮动条悬停接线：活动按钮悬停出卡、图钉回调带上条目、拿开过了缓冲就收卡', async () => {
    const buttons = [
      { entry: 'sandbox/launch', icon: 'play', group: '运行', order: 10, projectRoot: 'D:/p', entryLabel: '启动 Sandbox', active: true, status: 'running' },
      { entry: 'sandbox/client', icon: 'desktop', group: '运行', order: 20, projectRoot: 'D:/p', entryLabel: '只启动客户端', active: true, status: 'running' },
    ];
    const runs = [
      { runId: 'r1', entryId: 'sandbox/launch', projectRoot: 'D:/p', label: '启动 Sandbox', status: 'running', tail: ['[启动] ready http://x'] },
      { runId: 'r2', entryId: 'sandbox/client', projectRoot: 'D:/p', label: '只启动客户端', status: 'running', tail: ['client up'] },
    ];
    const toggled = [];
    const props = {
      ...baseBarProps,
      buttons,
      runs,
      pinnedEntry: null,
      onTogglePin: (entry) => toggled.push(entry),
    };
    const m = mountInteractions('FloatingBar', props);
    const cards = () => m.cardsIn(m.tree, m.internals.RunPreviewCard);
    assert.equal(cards().length, 0, '没悬停时不该出卡');

    // 悬停在第一条活动按钮上：卡出现，卡里就是它的 run
    const hoverBtn = m.buttonsIn(m.tree).find((node) => typeof node.props.onMouseEnter === 'function');
    assert.ok(hoverBtn, '活动按钮应有悬停接线');
    hoverBtn.props.onMouseEnter({ currentTarget: { offsetLeft: 42 } });
    m.flush();
    assert.equal(cards().length, 1, `悬停要出卡：${cards().length}`);
    assert.equal(cards()[0].props.run.label, '启动 Sandbox', '卡里带的是这条 run');
    // 字号是壳的偏好，条负责把它接到卡上（卡头的 A−/A+ 才能真的改到字号）
    assert.equal(cards()[0].props.font, x.OUTPUT_FONT_DEFAULT, '条没把字号传给卡');
    assert.equal(typeof cards()[0].props.onFont, 'function', '条没把改字号的回调传给卡');
    // 图钉动作从卡上直接可触发，回调带上条目 id
    cards()[0].props.onTogglePin();
    assert.deepEqual(toggled, ['sandbox/launch'], '图钉回调要带条目 id');

    // 拿开鼠标：卡片仍有 ~160ms 缓冲，过了缓冲再 flush 卡就收起
    hoverBtn.props.onMouseLeave();
    m.flush();
    assert.equal(cards().length, 1, '缓冲期内卡还在');
    await sleep(260);
    m.flush();
    assert.equal(cards().length, 0, '拿开且过了缓冲，卡应该收起');
  });

  await check('自动钉住的输出卡跟着长驻 run 走：进程结束才收，一次性命令保留末次输出', () => {
    assert.equal(typeof x.autoPinnedRunEnded, 'function', 'autoPinnedRunEnded 不在 internals 上');
    const runOf = (overrides) => ({
      runId: 'r1',
      projectRoot: 'D:/p',
      entryId: 'sandbox/client',
      label: '启动客户端',
      status: 'running',
      startedAt: 1,
      background: true,
      ...overrides,
    });
    const root = 'D:/p';
    const id = 'sandbox/client';

    assert.equal(x.autoPinnedRunEnded([runOf({})], root, id), false, '还在跑就不该收');
    assert.equal(
      x.autoPinnedRunEnded([runOf({ status: 'exited' })], root, id),
      true,
      '长驻进程结束（关掉软件/点停）就该自动拔钉',
    );
    assert.equal(
      x.autoPinnedRunEnded([runOf({ status: 'exited', background: false })], root, id),
      false,
      '一次性命令跑完要保留末次输出（结果本身就是要看的东西）',
    );
    assert.equal(x.autoPinnedRunEnded([], root, id), true, 'run 从列表里消失也按结束处理');
    assert.equal(x.autoPinnedRunEnded([runOf({})], 'D:/other', id), true, '项目对不上时找不到这条 run');
    assert.equal(x.autoPinnedRunEnded([runOf({})], null, id), false, '没有项目根时按 entry 匹配');
  });

  await check('弹层按「条上方实际可用高度」封顶（新会话输入框居中时顶部不被裁掉）', () => {
    assert.equal(typeof x.popupSpaceFor, 'function', 'popupSpaceFor 不在 internals 上');
    assert.equal(x.POPUP_OFFSET, 8, 'JS 里的缝与 CSS 锚点的 8px 不是同一个数');
    assert.equal(x.POPUP_SPACE_VAR, '--ru-pop-space');

    // 600 - 8（缝）- 12（顶部留白）= 580
    assert.equal(x.popupSpaceFor(600), 580);
    // 最近的裁切祖先（宿主滚动容器）顶边在 76px 处：还要再扣掉 header 那一段
    assert.equal(x.popupSpaceFor(600, 76), 504);
    // 条已经贴到上沿 / 跑到视口外：给 0，不能给负数（负的 max-height 会被当成没设上限）
    assert.equal(x.popupSpaceFor(96, 76), 0);
    assert.equal(x.popupSpaceFor(20), 0);
    // 裁切祖先在视口外（整页滚动）时按视口上沿算
    assert.equal(x.popupSpaceFor(600, -40), 580);

    const css = String(x.CSS ?? '');
    assert.ok(css.includes('bottom:calc(100% + 8px)'), '弹层锚点的缝与 POPUP_OFFSET 不一致');
    assert.ok(css.includes(`var(${x.POPUP_SPACE_VAR},100vh)`), 'CSS 没有引用可用高度变量');

    const ruleOf = (selector) => {
      const start = css.indexOf(selector);
      assert.ok(start >= 0, `CSS 缺 ${selector}`);
      const end = css.indexOf('}', start);
      assert.ok(end > start, `CSS 里 ${selector} 没有闭合`);
      return css.slice(start, end + 1);
    };
    for (const selector of ['.__ru_pop{', '.__ru_pop.__ru_popTall{', '.__ru_hover{', '.__ru_menu{']) {
      assert.match(
        ruleOf(selector),
        /max-height:[^;}]*var\(--ru-pop-space/u,
        `${selector} 没有按条上方的可用高度封顶（新会话里会被裁掉顶部）`,
      );
    }

    // 变量必须真的写进去：CSS 里声明了 var() 但没人赋值，就会一直走 100vh 的兜底。
    const bundle = readFileSync(bundlePath, 'utf8');
    assert.match(bundle, /setProperty\(POPUP_SPACE_VAR/u, '没有把量到的可用高度写进 CSS 变量');
  });

  await check('条永远在：没有按钮/没有清单时也保留条与 + 入口', () => {
    const css = String(x.CSS ?? '');
    assert.ok(css.includes('.__ru_emptyNote'), 'CSS 缺 .__ru_emptyNote（条要留住，中间给说明）');
    for (const key of ['allHiddenNote', 'noEntriesNote', 'noProjectNote', 'noManifestNote', 'restoreAll']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
  });

  await check('条上的文字按 normal 行高撑开：label 与空态说明不被上下裁掉', () => {
    const css = String(x.CSS ?? '');
    const rule = (selector) =>
      new RegExp(`(${selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')})\\{[^}]*\\}`, 'u').exec(css)?.[0] ?? '';
    const label = rule('.__ru_btnLabel');
    assert.match(label, /overflow:hidden/u, 'label 还要靠 overflow:hidden 做横向省略');
    assert.match(label, /text-overflow:ellipsis/u, 'label 丢了横向省略号');
    assert.match(label, /line-height:normal/u, 'label 继承 line-height:1 会裁掉字形上下沿');
    const empty = rule('.__ru_emptyNote');
    assert.match(empty, /line-height:normal/u, '空态说明继承条上的 line-height:1 也会被裁');
  });

  await check('「+」面板：字段控件、检测候选与分段结构都在包里（文案中英各一份）', () => {
    const css = String(x.CSS ?? '');
    for (const cls of ['__ru_advanced', '__ru_chip', '__ru_moreToggle', '__ru_textarea', '__ru_field', '__ru_panel']) {
      assert.ok(css.includes(`.${cls}`), `CSS 缺 .${cls}`);
    }
    for (const key of [
      'fieldName', 'fieldCommand', 'fieldCwd', 'fieldEnv', 'fieldId', 'fieldGroup',
      'fieldBackground', 'fieldReady', 'fieldOpenUrl', 'fieldUrlPattern', 'fieldUriFormat',
      'fieldReveal', 'fieldOnReady', 'fieldIcon', 'fieldButtonGroup',
      'detectTitle', 'detectHint', 'detectLoading', 'detectEmpty', 'detectExists', 'detectTemplates',
      'moreShow', 'moreHide', 'copyTitle', 'copyPlaceholder', 'copyHint', 'createdNote',
    ]) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
  });

  await check('「+」面板常驻红字：agent 代劳那句话不必先点开「?」也能看到', () => {
    const css = String(x.CSS ?? '');
    for (const key of ['createHelpAgent', 'createHelpAgentShort']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
    assert.ok(css.includes('.__ru_agentTip'), 'CSS 缺 .__ru_agentTip（红字提示画不出来）');
    // 红 + 加粗：这两条是"它被看见"的全部依据，缺一条就退回成一行灰字说明。
    const tipRule = /\.__ru_agentTip\{[^}]*\}/u.exec(css)?.[0] ?? '';
    assert.match(tipRule, /font-weight:\s*(?:bold|700)/u, '红字提示没加粗');
    assert.match(tipRule, /color:var\(--dsw-alias-state-error-primary\)/u, '红字提示没用报错红');

    // 渲染树里必须真的出现：默认（收起态、没点问号）就在候选区块末尾。
    const internals = x;
    const rendered = internals.AddPanel({
      entries: [],
      runtime: { t: (key) => internals.ZH[key] ?? key, locale: 'zh' },
      projectRoot: 'D:/p',
      onClosePanel: () => {},
      onCreateTask: async () => ({ ok: true, entry: 'x' }),
    });
    const classes = new Set();
    const texts = [];
    const walk = (node) => {
      if (node === null || node === undefined) return;
      if (typeof node === 'string') { texts.push(node); return; }
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (typeof node !== 'object') return;
      const cls = node.props?.className;
      if (typeof cls === 'string') cls.split(/\s+/u).forEach((name) => classes.add(name));
      walk(node.children);
    };
    walk(rendered);
    assert.ok(classes.has('__ru_agentTip'), '收起态没画出红字提示');
    assert.ok(
      texts.some((text) => text.includes(internals.ZH.createHelpAgentShort)),
      '红字提示的文案没出现在面板里',
    );
    assert.equal(
      texts.includes(internals.ZH.createHelpAgent),
      false,
      '长版那段只该在「?」展开后出现，不该常驻',
    );
  });

  await check('agent 示例必须点名插件（run-deck / 运行配置 / Run deck）', () => {
    for (const text of [x.ZH.createHelpAgent, x.ZH.createHelpAgentShort]) {
      assert.ok(text.includes('run-deck'), '中文示例要点名 run-deck');
      assert.ok(text.includes('运行配置'), '中文示例要点名「运行配置」');
    }
    for (const text of [x.EN.createHelpAgent, x.EN.createHelpAgentShort]) {
      assert.ok(text.includes('run-deck'), 'English hint must name run-deck');
      assert.ok(text.includes('Run deck'), 'English hint must name Run deck');
    }
  });

  await check('红字只用在常驻位：「?」里那段保持普通字色（用户已主动点开，红字会把强调稀释）', () => {
    const css = String(x.CSS ?? '');
    const helpRule = /\.__ru_helpAgent\{[^}]*\}/u.exec(css)?.[0] ?? '';
    assert.ok(helpRule.length > 0, 'CSS 缺 .__ru_helpAgent');
    // 分工：常驻位负责「提醒你别漏」（红字加粗），「?」里负责「讲全」（加粗 + 框起来，不上红）。
    assert.doesNotMatch(
      helpRule,
      /state-error|#[a-f0-9]{6}\b.*(?:red|d00|e06)/iu,
      '「?」里的那段被染红了：红字的意义是抢注意力，放进已点开的框里只剩噪音',
    );
    assert.match(helpRule, /font-weight:\s*(?:bold|600|700)/u, '「?」里那段仍要加粗、框起来');
    // 反过来：常驻那条必须是红的，两边才真的是"一处抢注意力、一处讲全"。
    const tipRule = /\.__ru_agentTip\{[^}]*\}/u.exec(css)?.[0] ?? '';
    assert.match(tipRule, /color:var\(--dsw-alias-state-error-primary\)/u, '常驻那条不是红的');
  });

  await check('「+」面板能渲染：基础两栏 / 探测区块 / 展开后的字段都不抛错', () => {
    /** 把假 React 的 JSX 对象树摊平成"类名集合 + 文本数组"。 */
    const collect = (tree) => {
      const classes = new Set();
      const texts = [];
      const walk = (node) => {
        if (node === null || node === undefined) return;
        if (typeof node === 'string') {
          texts.push(node);
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (typeof node !== 'object') return;
        const nodeProps = node.props;
        const cls = nodeProps === null || nodeProps === undefined ? undefined : nodeProps.className;
        if (typeof cls === 'string') {
          for (const name of cls.split(/\s+/u)) classes.add(name);
        }
        walk(node.children);
      };
      walk(tree);
      return { classes, texts };
    };

    /** 面板真正用到的 props（其余字段它不读）。 */
    const harness = (plugin) => {
      const internals = plugin.exported.internals;
      return {
        internals,
        props: {
          entries: [],
          runtime: { t: (key) => internals.ZH[key] ?? key, locale: 'zh' },
          projectRoot: 'D:/p',
          onClosePanel: () => {},
          onCreateTask: async () => ({ ok: true, entry: 'x' }),
        },
      };
    };

    // 收起态：基础两栏 + 探测区块 + 「展开更多设置」
    const closed = harness(loadPlugin());
    const collapsed = collect(closed.internals.AddPanel(closed.props));
    for (const cls of ['__ru_field', '__ru_fieldLabel', '__ru_panel', '__ru_moreToggle']) {
      assert.ok(collapsed.classes.has(cls), `收起态缺 ${cls}`);
    }
    assert.equal(collapsed.classes.has('__ru_advanced'), false, '收起态不该画更多设置');
    assert.ok(collapsed.texts.includes(closed.internals.ZH.fieldName), '缺名称那一栏');
    assert.ok(collapsed.texts.includes(closed.internals.ZH.fieldCommand), '缺命令行那一栏');

    // 展开态：那些"以前只能手改文件"的字段必须真的出现在渲染树里
    const opened = harness(loadPlugin({ truthyState: true }));
    const expanded = collect(opened.internals.AddPanel(opened.props));
    for (const cls of ['__ru_advanced', '__ru_textarea', '__ru_select', '__ru_check']) {
      assert.ok(expanded.classes.has(cls), `展开态缺 ${cls}`);
    }
    for (const key of ['fieldCwd', 'fieldEnv', 'fieldReady', 'fieldOpenUrl', 'fieldOnReady', 'fieldIcon']) {
      assert.ok(
        expanded.texts.includes(opened.internals.ZH[key]),
        `展开态缺字段 ${key}（文案在字典里不等于字段画出来了）`,
      );
    }
  });

  await check('parseEnvLines：KEY=value 每行一条，坏行把原文指出来', () => {
    const ok = x.parseEnvLines('A=1\n# 注释\n\nB = two words ');
    assert.equal(ok.error, undefined);
    assert.deepEqual(ok.env, { A: '1', B: 'two words' });
    // 空值也是合法的一条（清空变量很有用）
    assert.deepEqual(x.parseEnvLines('EMPTY=').env, { EMPTY: '' });
    // 坏行：不给"第几行"，给原文（文本框会折行，数行数容易数错）
    assert.equal(x.parseEnvLines('A=1\nnope\nB=2').error, 'nope');
    assert.equal(x.parseEnvLines('=1').error, '=1');
  });

  await check('quoteArgument：复制已有条目时含空格的参数补引号', () => {
    assert.equal(x.quoteArgument('dev'), 'dev');
    assert.equal(x.quoteArgument('a b'), '"a b"');
    assert.equal(x.quoteArgument('say "hi"'), '"say \\"hi\\""');
  });
  await check('ansiSpans：颜色转样式片段；光标/擦除序列不留字形；颜色跨行延续', () => {
    const parts = x.ansiSpans([
      '\u001B[32m✓ ready\u001B[0m Plain',
      '\u001B[2K\u001B[1;34mhttp://x/\u001B[0m',
    ]);
    // 两行 → 片段序列里必须**有一个换行片段**（第 3 个）
    assert.equal(parts.length, 4, JSON.stringify(parts));
    assert.equal(parts[0].text, '✓ ready');
    assert.equal(parts[0].fg, '#98c379');
    assert.equal(parts[1].text, ' Plain');
    assert.equal(parts[1].fg, undefined, 'ESC[0m 重置后要回到字色');
    assert.equal(parts[2].text, '\n', '行与行之间必须有换行，否则整段输出会挤成一行');
    assert.equal(parts[2].fg, undefined, '换行片段不带颜色');
    assert.equal(parts[3].bold, true, '1;34m → 粗体+蓝');
    assert.equal(parts[3].fg, '#61afef');
    assert.ok(!JSON.stringify(parts).includes('2K'), '擦除序列不该变成可见字形');
    // 跨行延续：上一行没重置，下一行还是红的
    const carry = x.ansiSpans(['\u001B[31mRed', ' still red\u001B[0m']);
    assert.equal(carry.length, 3);
    assert.equal(carry[0].fg, '#e06c75');
    assert.equal(carry[2].fg, '#e06c75');
    // 空行也要保住（脚本用它分节/对齐，丢掉它同样是"换行没了"）
    const blank = x.ansiSpans(['a', '', 'b']);
    assert.equal(blank.map((part) => part.text).join(''), 'a\n\nb');
    // 总不变量：片段拼起来的文本 === 行用 \n 拼起来的文本（悬浮卡就靠这个换行）；
    // 颜色码本身要被剥掉，所以拿"剥完色的期望值"比。
    const lines = ['one', '\u001B[32mtwo\u001B[0m', '', '   indented  three'];
    assert.equal(
      x.ansiSpans(lines).map((part) => part.text).join(''),
      'one\ntwo\n\n   indented  three',
    );
  });

  /* ── 层叠护栏：弹层必须压得过宿主「回到底部」圆钮 ──
   *
   * 根因（实测）：我们这一行住在宿主的 `composerSeat` 里，而宿主给它的是
   * `position:sticky; z-index:7` —— **那是一个层叠上下文**。「回到底部」圆钮的槽位
   * `X6jxGq_toBottomSlot{z-index:8}` 是 seat 的**兄弟子树**，在父上下文里以 8 压住
   * 整个 seat 子树。于是弹层自己的 `z-index:10` 是"上下文内部的 10"，出不去 ——
   * 把 10 改成 20/999 一点用都没有。唯一的修法是把 seat 抬到 8 以上（宿主自己遇到
   * 同一个问题时就把它抬到 9，见下面 host 契约那一段）。
   *
   * 这几条护栏盯的就是"这一招别被后人改坏"：规则还在不在、**权重还压不压得过**
   * 宿主那条 (0,3,0)、值还高不高于 8、是不是仍然只在弹层打开时生效。
   */

  /** 选择器里"类级别"的 token 数（类 / 属性 / 无参伪类）——本处两个选择器都只有类级 token，
   *  所以它就是特异性里的 b 那一档（`:has(...)` 的参数按规范**替换**伪类本身计入）。
   *  用宿主那条已知的 (0,3,0) 做自校验，见下一条检查。 */
  const classTokens = (selector) =>
    (selector.match(/\[[^\]]+\]|\.[A-Za-z_][\w-]*|:(?!has\()[\w-]+(?!\()/gu) ?? []).length;

  /** 取我们样式表里那条抬升规则（选择器 + z-index）。 */
  const liftRuleOf = (css) => {
    const rule = /([^{}]*\[data-composer-seat\][^{}]*)\{([^}]*)\}/u.exec(css);
    if (rule === null) return null;
    return {
      selector: rule[1].trim(),
      zIndex: Number(/z-index:\s*(\d+)/u.exec(rule[2] ?? '')?.[1] ?? Number.NaN),
      selectors: rule[1].split(',').map((part) => part.trim()).filter((part) => part.length > 0),
    };
  };

  await check('抬升规则在样式表里，且只在我们的弹层打开时生效（:has，不常驻改宿主布局）', () => {
    const lift = liftRuleOf(x.CSS ?? '');
    assert.ok(lift !== null, 'CSS 里没有针对 [data-composer-seat] 的抬升规则');
    assert.ok(
      x.STACK_LIFT_RULE !== undefined && (x.CSS ?? '').includes(x.STACK_LIFT_RULE),
      'CSS 里那份规则与 STACK_LIFT_RULE 常量不是同一份（诊断的 A/B 会摘错东西）',
    );
    for (const selector of lift.selectors) {
      assert.match(selector, /:has\(/u, `选择器没有 :has() 条件：${selector}`);
      assert.match(selector, /__ru_pop|__ru_menu/u, `:has() 里没有盯着我们自己的弹层：${selector}`);
    }
    // 我们碰宿主 seat 的地方**只有这一处**（不允许顺手动宿主的常驻布局）
    assert.equal(
      (x.CSS.match(/\[data-composer-seat\]/gu) ?? []).length,
      lift.selectors.length,
      'CSS 里除了这条抬升规则还动了 [data-composer-seat]',
    );
  });

  await check('抬升规则的权重压得过宿主那条 seat 规则（(0,4,0) vs (0,3,0)）', () => {
    const lift = liftRuleOf(x.CSS ?? '');
    assert.ok(lift !== null, 'CSS 里没有抬升规则');
    // 宿主那条（安装包里读出来的原话，见下面的 host 契约检查）：
    const hostSelector = '.ank0OG_root[data-phase=active] .ank0OG_composerSeat';
    assert.equal(classTokens(hostSelector), 3, '（自校验）宿主那条应该是 (0,3,0)');
    for (const selector of lift.selectors) {
      assert.ok(
        classTokens(selector) > classTokens(hostSelector),
        `权重不够，会被宿主压回去：${selector} → ${classTokens(selector)} vs 3`,
      );
    }
  });

  await check('抬升后的 z-index 严格高于宿主「回到底部」槽位的 8', () => {
    const lift = liftRuleOf(x.CSS ?? '');
    assert.ok(lift !== null, 'CSS 里没有抬升规则');
    assert.ok(Number.isFinite(lift.zIndex), `抬升规则没写 z-index：${lift.selector}`);
    assert.ok(lift.zIndex > 8, `z-index ${lift.zIndex} 压不过宿主圆钮槽位的 8`);
  });

  await check('诊断带层叠 A/B（真机命中序：摘掉规则 / 装回规则）', () => {
    const bundle = readFileSync(bundlePath, 'utf8');
    assert.ok(bundle.includes('elementsFromPoint'), '诊断里没有 elementsFromPoint（命中序只能实测）');
    assert.ok(bundle.includes('probeStacking'), '没有层叠 A/B 探针');
    // A/B 必须是"同一帧里摘掉规则再量一次"，否则只是又读了一遍 CSS
    assert.ok(
      /replace\(\s*STACK_LIFT_RULE/u.test(bundle) || bundle.includes('STACK_LIFT_RULE'),
      'A/B 没有精确摘掉抬升规则',
    );
  });

  /* ── 拖拽排序护栏（"拖起来只有一个虚影"的根因是原生 HTML5 拖放）──
   *
   * 原生 `draggable` 的行为：浏览器给**拖源元素**（那个只有 4 个字形的 `⋮⋮` 手柄）
   * 拍一张半透明快照当拖影、由系统绘制；真正的行留在原地只变淡；顺序只在 `drop`
   * 那一刻才改（拖动中没有即时预览、没有让位动画）；拖影的透明度/动画不受页面控制。
   *
   * 现在是指针事件自己实现：下面这几个纯函数就是"即拖即预览"的全部数学，
   * 离线逐值验；"不再有原生拖放"则由下面那条包体检查盯着。
   */

  await check('moveInOrder：往上/往下各挪一次，不改原数组，from===to 原样', () => {
    const { moveInOrder } = x;
    assert.equal(typeof moveInOrder, 'function', 'moveInOrder 不在 internals 上');
    const list = ['a', 'b', 'c', 'd'];
    assert.deepEqual(moveInOrder(list, 0, 2), ['b', 'c', 'a', 'd']);
    assert.deepEqual(moveInOrder(list, 3, 1), ['a', 'd', 'b', 'c']);
    assert.deepEqual(moveInOrder(list, 1, 1), list);
    assert.deepEqual(list, ['a', 'b', 'c', 'd'], 'moveInOrder 改了原数组');
  });

  await check('restTops：行高 + 行距的累积 top', () => {
    const { restTops } = x;
    assert.deepEqual(restTops([36, 36, 36], 6), [0, 42, 84]);
    assert.deepEqual(restTops([10, 30, 20], 6), [0, 16, 52]);
    assert.deepEqual(restTops([], 6), []);
  });

  await check('dropIndexFor：落点 = 被拖行中心越过谁的"静止中点"', () => {
    const { dropIndexFor } = x;
    assert.equal(typeof dropIndexFor, 'function', 'dropIndexFor 不在 internals 上');
    const equal = [36, 36, 36];
    // 等行高 36 + 行距 6 = 步长 42；第 1 行的中点是 60，被拖行起点中心是 18。
    assert.equal(dropIndexFor(equal, 6, 0, 0), 0);
    assert.equal(dropIndexFor(equal, 6, 0, 41), 0, '还没越过中点就不该落位');
    assert.equal(dropIndexFor(equal, 6, 0, 43), 1, '越过第 1 行中点 → 落到第 1 位');
    assert.equal(dropIndexFor(equal, 6, 0, 85), 2);
    assert.equal(dropIndexFor(equal, 6, 0, 9999), 2, '拖到列表外应该夹在最后一位');
    assert.equal(dropIndexFor(equal, 6, 2, -9999), 0, '往上拖到列表外应该夹在第 0 位');
    assert.equal(dropIndexFor(equal, 6, 1, 0), 1);
    // 行高不一致时按各自的中点算（不是按"步长"）：[10,30,20] 的中点 31 与 62
    const mixed = [10, 30, 20];
    assert.equal(dropIndexFor(mixed, 6, 0, 30), 1);
    assert.equal(dropIndexFor(mixed, 6, 0, 60), 2);
    assert.equal(dropIndexFor(mixed, 6, 2, -32), 1);
    assert.equal(dropIndexFor(mixed, 6, 2, -60), 0);
  });

  await check('previewOffsets：让位的位移用累积高度算（行高不一致也对齐）', () => {
    const { previewOffsets } = x;
    assert.equal(typeof previewOffsets, 'function', 'previewOffsets 不在 internals 上');
    // 等行高：往下挪一位 → 只有被让的那一行上移一个步长
    assert.deepEqual(previewOffsets([36, 36, 36], 6, 0, 1), [42, -42, 0]);
    assert.deepEqual(previewOffsets([36, 36, 36], 6, 2, 0), [42, 42, -84]);
    // 行高不一致：被拖行高 10 + 行距 6 = 16，让位的两行各上移 16
    assert.deepEqual(previewOffsets([10, 30, 20], 6, 0, 2), [62, -16, -16]);
    assert.deepEqual(previewOffsets([10, 30, 20], 6, 2, 0), [26, 26, -52]);
    // 落点没变就没有位移（不然"点一下"也会动）
    assert.deepEqual(previewOffsets([36, 36, 36], 6, 1, 1), [0, 0, 0]);
  });

  await check('拖拽排序不再用原生 HTML5 拖放（虚影的根因），改指针事件 + 过渡', () => {
    const bundle = readFileSync(bundlePath, 'utf8');
    // 注意：不能按裸词查——上面那段解释"为什么不用原生拖放"的注释里就写着 draggable。
    // JSX 属性在编译产物里是对象键（`draggable: true`），所以按 `名字:` 查。
    for (const dead of ['draggable', 'onDragStart', 'onDragOver', 'onDrop', 'onDragEnd']) {
      assert.ok(
        !new RegExp(`\\b${dead}\\s*:`, 'u').test(bundle),
        `包里还有原生拖放的 ${dead}（浏览器会自己画半透明拖影）`,
      );
    }
    assert.ok(!bundle.includes('dataTransfer'), '包里还有原生拖放的 dataTransfer');
    assert.ok(!/__ru_rowDragging\{opacity/u.test(bundle), '还在用"原位置变淡"表示正在拖');
    // 正面要求：指针捕获（移出元素还能拖）、让位过渡、落位过渡
    assert.ok(bundle.includes('setPointerCapture'), '没有 setPointerCapture：移出元素就断');
    assert.ok(bundle.includes('onPointerMove'), '没有 pointermove 处理');
    assert.ok(bundle.includes('__ru_rowShift'), '没有"其余各行让位"的过渡类');
    assert.ok(bundle.includes('__ru_rowSettle'), '没有"松手滑进槽位"的过渡类');
    // 诊断：每次拖动都要在宿主日志里留一行（读不到就没法查"为什么落点不对"）
    assert.ok(bundle.includes('drag-start') && bundle.includes('drag-end'), '拖拽没有诊断上报');
  });

  await check('宿主契约仍然成立（seat 的 z-index:7 / 圆钮槽 8 / 宿主自己也用抬升这一招）', () => {
    // 这两份是**安装包里的字面事实**（根因与修法都从这里读出来）。装了别的版本、
    // 或换台机器没装 DSH 时跳过（不算失败），但只要能读到就必须对得上——
    // 对不上说明宿主改了层叠结构，我们的抬升值要重算。
    const appDir = process.env.DSH_APP_DIR ?? 'C:\\Program Files\\DSH Desktop\\resources\\app';
    const conversation = join(appDir, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js');
    const chat = join(appDir, 'node_modules', '@deepseek-ai', 'dsh-client-ui-chat', 'lib', 'client.js');
    if (!existsSync(conversation) || !existsSync(chat)) {
      console.log(`    – 跳过：读不到安装包（${appDir}）`);
      return;
    }
    const convSource = readFileSync(conversation, 'utf8');
    const chatSource = readFileSync(chat, 'utf8');
    const lift = liftRuleOf(x.CSS ?? '');
    assert.ok(lift !== null, 'CSS 里没有抬升规则');

    // 1. seat 仍然是宿主给的那一条：state-phase=active 下 z-index:7
    const seatRule = /\.ank0OG_composerSeat[^{}]*\{z-index:(\d+);[^}]*position:sticky/u.exec(convSource);
    assert.ok(seatRule !== null, '宿主那份 composerSeat 规则变了（z-index / position:sticky）');
    assert.equal(seatRule[1], '7', `宿主的 composerSeat 已经不是 z-index:7（现在是 ${seatRule[1]}）`);
    assert.ok(lift.zIndex > Number(seatRule[1]), '我们的抬升值不高于宿主的 seat');

    // 2. 圆钮槽位仍然是 z-index:8（就是它把弹层压住的）
    const slotRule = /toBottomSlot\{z-index:(\d+)/u.exec(chatSource);
    assert.ok(slotRule !== null, '宿主那份 toBottomSlot 规则变了');
    assert.equal(slotRule[1], '8', `宿主的 toBottomSlot 已经不是 z-index:8（现在是 ${slotRule[1]}）`);
    assert.ok(lift.zIndex > Number(slotRule[1]), '我们的抬升值不高于圆钮槽位');

    // 3. 宿主的锚点没换名字：seat 上有 data-composer-seat / data-conversation-region
    assert.ok(convSource.includes('"data-composer-seat"'), '宿主 seat 不再挂 data-composer-seat');
    assert.ok(
      convSource.includes('"data-conversation-region": "composer"'),
      '宿主 seat 不再挂 data-conversation-region="composer"（我们的选择器会失效）',
    );

    // 4. 宿主自己也承认这个问题（同一个洞里它就是靠抬升解决的，我们照抄）
    assert.ok(
      /composerSeat:has\(\[data-trigger-menu\]\)\{z-index:9\}/u.test(convSource),
      '宿主那条 :has([data-trigger-menu]){z-index:9} 没了（说明层叠结构可能变了）',
    );
  });

  /* ── 填值面板（promptString）护栏 ──
   *
   * 点跑先弹面板、值收齐才真的跑：这条链路断了的表现是"填了值还是跑旧的命令"，
   * 或者"面板不见了值也丢了"，所以除了纯函数还要走一遍交互流。
   */

  await check('填值面板在 internals 与字典里；entryNeedsInputs 只认 requiredInputs 非空的条目', () => {
    assert.equal(typeof x.InputPromptPanel, 'function', 'InputPromptPanel 不在 internals 上');
    assert.equal(typeof x.entryNeedsInputs, 'function', 'entryNeedsInputs 不在 internals 上');
    for (const key of ['inputsTitle', 'inputsHint', 'inputsSubmit', 'inputsCancel']) {
      assert.ok(Object.keys(x.ZH).includes(key), `ZH 缺 ${key}`);
      assert.ok(Object.keys(x.EN).includes(key), `EN 缺 ${key}`);
    }
    const entries = [
      { id: 'plain', requiredInputs: undefined },
      { id: 'needs', requiredInputs: [{ id: 'target' }] },
    ];
    assert.equal(x.entryNeedsInputs(entries, 'plain'), false);
    assert.equal(x.entryNeedsInputs(entries, 'needs'), true);
    assert.equal(x.entryNeedsInputs(entries, 'ghost'), false);
  });

  await check('填值面板交互流：空值不送；填好提交 → onRun 收到值、面板关闭', async () => {
    const { exported, flushComponent } = loadPlugin({ interactive: true });
    const internals = exported.internals;
    const runtime = { t: (key) => internals.ZH[key] ?? key };
    const submitted = [];
    let closed = false;
    const props = {
      entry: {
        id: 'need',
        label: '需要填值',
        command: 'node',
        args: [],
        cwd: 'D:/p',
        isBackground: false,
        group: 'none',
        requiredInputs: [
          { id: 'target', description: '构建目标' },
          { id: 'suffix', default: 'base' },
        ],
      },
      runtime,
      onRun: async (values) => {
        submitted.push(values);
      },
      onClosePanel: () => {
        closed = true;
      },
    };

    const texts = [];
    const walkTree = (node, visit) => {
      if (node === null || node === undefined) return;
      if (Array.isArray(node)) {
        for (const child of node) walkTree(child, visit);
        return;
      }
      visit(node);
      if (typeof node === 'object') walkTree(node.children, visit);
    };
    const collectTexts = (tree) => {
      const out = [];
      walkTree(tree, (node) => {
        if (typeof node === 'string') out.push(node);
      });
      return out;
    };

    let tree = flushComponent(internals.InputPromptPanel, props);
    texts.push(...collectTexts(tree));
    assert.ok(texts.includes('构建目标'), 'description 要亮出来');
    assert.ok(texts.includes('${input:target}') && texts.includes('${input:suffix}'), '亮出 input 的 id');

    // 两个输入框：第一个是 target（没默认值），第二个是 suffix（默认 base）。
    const inputs = [];
    walkTree(tree, (node) => {
      if (node.type === 'input') inputs.push(node);
    });
    assert.equal(inputs.length, 2, '每个 requiredInput 一个输入框');
    inputs[0].props.onChange({ target: { value: 'web' } });
    inputs[1].props.onChange({ target: { value: '' } });
    tree = flushComponent(internals.InputPromptPanel, props);

    // 点「填好，跑」：只有 target 有值 → onRun 收 {target:'web'}，空值不送
    const buttons = [];
    walkTree(tree, (node) => {
      if (node.type === 'button') buttons.push(node);
    });
    const submit = buttons.find((button) => collectTexts([button]).includes(runtime.t('inputsSubmit')));
    assert.ok(submit !== undefined, '找不到提交按钮');
    submit.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(submitted, [{ target: 'web' }], '空值不送、有值才送');
    assert.equal(closed, true, '提交后面板要关闭');
  });

  console.log(`\n${passed} checks passed${failed > 0 ? `, ${failed} FAILED` : ''}`);
  if (failed > 0) process.exitCode = 1;
})();
