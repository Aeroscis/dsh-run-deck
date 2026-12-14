/**
 * dsh-run-deck — 机器本地的个人覆盖（不进仓库）。
 *
 * 存什么：浮动按钮的**布局**——钉不钉、排序、分组、图标、标题，以及按钮密度。
 * 与 run.json 的分工：run.json 是"这个项目有什么"，本地覆盖是"我怎么看它"。
 * 删掉本地覆盖文件，一切照常，只是浮动层退回 run.json 的原始声明。
 *
 * ## 为什么按项目根目录分组
 *
 * 条上永远只显示**当前焦点项目**的按钮，而不同项目的条目数量与名字差别很大
 * （本机实测：一个项目 1 条，另一个 8 条）。"紧凑还是完整"这种判断天然属于
 * 项目，不属于这台机器：条目多的项目要紧凑、条目少的项目要完整。
 *
 * 早先把 `density` 和 `buttons` 都平铺在文件顶层，于是：
 *   - 在 A 项目里切到"仅图标"，切到 B 项目**还是仅图标**——一个配置管所有工作区；
 *   - `buttons` 按 entry id 索引，而不同项目里难免有同名 id（`port`、`mode`），
 *     在一个项目里收起按钮，另一个项目里那颗也跟着消失。
 *
 * 现在文件分三层：`defaultDensity`（全局缺省档）+ `projects[<项目根目录>]`
 * （该项目的密度与按钮覆盖）。读的时候项目层优先、缺省回落到全局档；
 * 旧版平铺文件读进来会**保留**它的设置——按钮覆盖收进 `*` 桶（对所有项目生效，
 * 直到某个项目写入自己的覆盖），顶层密度变成全局缺省档。
 *
 * 为什么不做成"完整的 run.json 副本"：那样两份清单会漂——改一个字段要在两处同步，
 * 而本地那份迟早过期。只覆盖展示层，配置层永远只有项目里那一份真相。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { normalizeRoot } from './projects.js';
import type { ButtonDensity, ButtonOverride, LocalLayout } from './types.js';

/** 覆盖文件：`<pluginDataDir>/layout.json`。 */
export const LAYOUT_FILE_NAME = 'layout.json';

/**
 * "未分项目"的桶键。
 *
 * 两个用途：旧版平铺文件的按钮覆盖搬进来（对所有项目生效），以及**没有项目根目录**
 * 时写入的覆盖（`POST /button` 不带 projectRoot、或先建条目后建项目这类边界情形）。
 * 它不是通配符语法糖，是一个真实的分组键。
 */
export const SHARED_LAYOUT_KEY = '*';

/** 文件结构版本。v1 是平铺的 `{ buttons, density }`，v2 是本文件的三层结构。 */
export const LAYOUT_FILE_VERSION = 2;

/** `layout.json` 的整体结构（v2）。 */
export interface LayoutFile {
  version: typeof LAYOUT_FILE_VERSION;
  /** 全局缺省档：项目没单独选过时用它。没写过 = 客户端自己的默认（`full`）。 */
  defaultDensity?: ButtonDensity;
  /** 项目根目录（`/` 形式）→ 该项目的外观覆盖。 */
  projects: Record<string, LocalLayout>;
}

export function layoutFileIn(dataDir: string): string {
  const trimmed = dataDir.trim();
  const base = trimmed.length > 0 ? trimmed : '.';
  return `${base}/${LAYOUT_FILE_NAME}`;
}

/** 单个项目（或 `*` 桶）的空覆盖。 */
export function emptyLayout(): LocalLayout {
  return { buttons: {} };
}

/** 整个文件的空覆盖。 */
export function emptyLayoutFile(): LayoutFile {
  return { version: LAYOUT_FILE_VERSION, projects: {} };
}

/** 收敛一个项目的覆盖：任何形状问题都当"没有覆盖"处理，绝不让坏文件卡住启动。 */
export function coerceLayout(raw: unknown): LocalLayout {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { buttons: {} };
  const record = raw as Record<string, unknown>;
  const density = pickDensityText(record['density']);
  const hidden = record['hidden'] === true;
  const buttonsRaw = record['buttons'];
  if (buttonsRaw === null || typeof buttonsRaw !== 'object' || Array.isArray(buttonsRaw)) {
    return { buttons: {}, ...(density !== undefined ? { density } : {}), ...(hidden ? { hidden: true } : {}) };
  }
  const buttons: Record<string, ButtonOverride> = {};
  for (const [key, value] of Object.entries(buttonsRaw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    buttons[key] = {
      ...(typeof item['pinned'] === 'boolean' ? { pinned: item['pinned'] } : {}),
      ...(typeof item['order'] === 'number' ? { order: item['order'] } : {}),
      ...(typeof item['group'] === 'string' ? { group: item['group'] } : {}),
      ...(typeof item['label'] === 'string' ? { label: item['label'] } : {}),
      ...(typeof item['icon'] === 'string' ? { icon: item['icon'] } : {}),
    };
  }
  return { buttons, ...(density !== undefined ? { density } : {}), ...(hidden ? { hidden: true } : {}) };
}

/**
 * 收敛整个文件，并把 **v1 平铺文件**读成 v2。
 *
 * v1 的 `{ buttons, density }` 没有项目信息，所以只能这样搬：
 *   - 顶层 `density` → `defaultDensity`（全局缺省档）；
 *   - 顶层 `buttons` → `projects['*']`（对所有项目生效的那份）。
 *
 * 搬而不是丢：那些覆盖是用户一个个点出来的，扔了得重新点一遍。
 */
export function coerceLayoutFile(raw: unknown): LayoutFile {
  const empty = emptyLayoutFile();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const record = raw as Record<string, unknown>;
  const projectsRaw = record['projects'];

  // 没有 `projects` 键 = v1 平铺文件（v2 文件一定带这个键，哪怕是空对象）。
  if (projectsRaw === undefined) {
    const legacy = coerceLayout(record);
    const projects: Record<string, LocalLayout> = {};
    if (Object.keys(legacy.buttons).length > 0) {
      projects[SHARED_LAYOUT_KEY] = { buttons: legacy.buttons };
    }
    const density = pickDensityText(record['density']);
    return {
      version: LAYOUT_FILE_VERSION,
      ...(density !== undefined ? { defaultDensity: density } : {}),
      projects,
    };
  }

  const projects: Record<string, LocalLayout> = {};
  let sharedDensity: ButtonDensity | undefined;
  if (projectsRaw !== null && typeof projectsRaw === 'object' && !Array.isArray(projectsRaw)) {
    for (const [key, value] of Object.entries(projectsRaw as Record<string, unknown>)) {
      const name = key.trim();
      if (name.length === 0) continue;
      projects[name] = coerceLayout(value);
      // 手改文件时很容易把 `density` 写进 `*` 桶 —— 那份不服务任何具体项目，
      // 静默忽略就成了"写了却不生效"。按它的本意提升成全局缺省档。
      if (name === SHARED_LAYOUT_KEY) sharedDensity = projects[name]?.density;
    }
  }
  const defaultDensity = pickDensityText(record['defaultDensity']) ?? sharedDensity;
  return {
    version: LAYOUT_FILE_VERSION,
    ...(defaultDensity !== undefined ? { defaultDensity } : {}),
    projects,
  };
}

/** 只认三个合法密度值；别的一律当没写（坏文件不让它影响行为）。 */
function pickDensityText(value: unknown): ButtonDensity | undefined {
  return value === 'full' || value === 'compact' || value === 'icon' ? value : undefined;
}

/** 项目根目录 → 文件里的分组键。空根目录 = `*` 桶。 */
export function layoutKeyOf(root: string | undefined): string {
  const trimmed = (root ?? '').trim();
  if (trimmed.length === 0) return SHARED_LAYOUT_KEY;
  return normalizeRoot(trimmed);
}

/**
 * 在文件里找某个键的分组。
 *
 * 比对大小写不敏感：Windows 上同一个目录可能以 `D:\a\b` 与 `d:/a/b` 两种拼法
 * 出现（工作区注册表、会话 cwd、客户端上报的 cwd 各说各的），键写的是哪一种
 * 不该决定设置生效不生效。
 */
function entryOf(file: LayoutFile, key: string): LocalLayout | undefined {
  const direct = file.projects[key];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const [name, value] of Object.entries(file.projects)) {
    if (name.toLowerCase() === lower) return value;
  }
  return undefined;
}

function sameKey(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** 写一个分组，并把大小写不同但指向同一目录的旧键清掉（不留下两份）。 */
function putProject(file: LayoutFile, key: string, layout: LocalLayout): LayoutFile {
  const projects: Record<string, LocalLayout> = {};
  for (const [name, value] of Object.entries(file.projects)) {
    if (sameKey(name, key)) continue;
    projects[name] = value;
  }
  projects[key] = layout;
  return { ...file, version: LAYOUT_FILE_VERSION, projects };
}

/**
 * 某项目实际生效的覆盖：`projects[<项目>]` 优先，字段级回落 `*` 桶，密度回落全局缺省档。
 *
 * 字段级合并（而不是整条替换）是为了迁移期不出怪事：旧文件里 `port: { pinned: false }`
 * 落在 `*` 桶，用户在新项目里给它设了图标 `{ icon: 'eye' }`，合起来应该是"仍然收起、
 * 图标是眼睛"，而不是"被新项目那条整条盖掉、按钮又冒出来"。
 */
export function layoutFor(file: LayoutFile, root?: string): LocalLayout {
  const key = layoutKeyOf(root);
  const own = key === SHARED_LAYOUT_KEY ? undefined : entryOf(file, key);
  const shared = entryOf(file, SHARED_LAYOUT_KEY);
  const buttons: Record<string, ButtonOverride> = {};
  for (const [entry, override] of Object.entries(shared?.buttons ?? {})) {
    buttons[entry] = { ...override };
  }
  for (const [entry, override] of Object.entries(own?.buttons ?? {})) {
    buttons[entry] = { ...(buttons[entry] ?? {}), ...override };
  }
  const density = own?.density ?? file.defaultDensity;
  // `hidden` **不从 `*` 桶继承**：它回答"这个工作区要不要显示条"，不是全局开关。
  return {
    buttons,
    ...(density !== undefined ? { density } : {}),
    ...(own?.hidden === true ? { hidden: true } : {}),
  };
}

/**
 * 某个键在文件里**自己的**那份覆盖（不合并 `*` 桶、不回落全局缺省档）。
 *
 * 写路径必须用它：如果在合并后的视图上改再写回，`*` 桶里那些"对所有项目生效"的
 * 条目会被复制进这个项目的分组，之后清理 `*` 就再也影响不到它了。
 */
export function ownLayoutOf(file: LayoutFile, root?: string): LocalLayout {
  const key = layoutKeyOf(root);
  const own = entryOf(file, key);
  return {
    buttons: { ...(own?.buttons ?? {}) },
    ...(own?.density !== undefined ? { density: own.density } : {}),
    ...(own?.hidden === true ? { hidden: true } : {}),
  };
}

/** 把密度写进某个项目；没有项目根目录时写全局缺省档。 */
export function withProjectDensity(
  file: LayoutFile,
  root: string | undefined,
  density: ButtonDensity,
): LayoutFile {
  const key = layoutKeyOf(root);
  if (key === SHARED_LAYOUT_KEY) return { ...file, version: LAYOUT_FILE_VERSION, defaultDensity: density };
  const current = entryOf(file, key);
  return putProject(file, key, {
    buttons: { ...(current?.buttons ?? {}) },
    density,
    // 切密度不能顺手把隐藏状态抹掉：它们是同一格里两个独立的偏好。
    ...(current?.hidden === true ? { hidden: true } : {}),
  });
}

/** 把按钮覆盖写进某个项目；没有项目根目录时写 `*` 桶。 */
export function withProjectButtons(
  file: LayoutFile,
  root: string | undefined,
  buttons: Record<string, ButtonOverride>,
): LayoutFile {
  const key = layoutKeyOf(root);
  const current = entryOf(file, key);
  const next: LocalLayout = {
    buttons,
    ...(current?.density !== undefined ? { density: current.density } : {}),
    ...(current?.hidden === true ? { hidden: true } : {}),
  };
  return putProject(file, key, next);
}

/**
 * 设置某个工作区是否隐藏按钮条。
 *
 * - `hidden: true` 写进项目分组，保留已有的按钮覆盖与密度；
 * - `hidden: false` 只摘掉这个字段；摘完这一格空了（没有按钮覆盖、没有密度）
 *   就连键一起删掉，文件里不留 `"D:/x": { "buttons": {} }` 这种空壳。
 *
 * 没有项目根目录时什么也不做：隐藏必须落在具体工作区上，不提供"隐藏所有项目"。
 */
export function withProjectHidden(file: LayoutFile, root: string | undefined, hidden: boolean): LayoutFile {
  const key = layoutKeyOf(root);
  if (key === SHARED_LAYOUT_KEY) return file;
  const current = entryOf(file, key);
  const next: LocalLayout = {
    buttons: { ...(current?.buttons ?? {}) },
    ...(current?.density !== undefined ? { density: current.density } : {}),
    ...(hidden ? { hidden: true } : {}),
  };
  if (!hidden && Object.keys(next.buttons).length === 0 && next.density === undefined) {
    const projects: Record<string, LocalLayout> = {};
    for (const [name, value] of Object.entries(file.projects)) {
      if (sameKey(name, key)) continue;
      projects[name] = value;
    }
    return { ...file, version: LAYOUT_FILE_VERSION, projects };
  }
  return putProject(file, key, next);
}

/** 读覆盖文件；不存在 = 空覆盖（正常情况，不是错误）。 */
export async function readLayoutFile(file: string): Promise<LayoutFile> {
  try {
    const text = await readFile(file, 'utf8');
    return coerceLayoutFile(JSON.parse(text));
  } catch {
    return emptyLayoutFile();
  }
}

/** 原子写覆盖文件（先写 .tmp 再 rename，避免半截文件）。 */
export async function writeLayoutFile(file: string, layout: LayoutFile): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, `${JSON.stringify(layout, null, 2)}\n`, 'utf8');
  const { rename } = await import('node:fs/promises');
  await rename(temp, file);
}

/**
 * 合并 run.json 的 buttons[] 与本地覆盖。
 *
 * 规则：**本地覆盖只影响展示，不创造新的执行能力**。一个 entry 无论本地怎么覆盖，
 * 它对应的命令永远来自 run.json 的那一条 task。因此：
 *   - `pinned: false` 只是"我不看它"——把声明过的按钮从浮动层收起；
 *   - `pinned: true` 允许把 **run.json 里已有、但没进 buttons[]** 的条目添加上条
 *     （`+` 面板的"钉到按钮条"）：按钮确实"新出现"，但它执行的仍是清单里那条
 *     task，不是本地发明的第二条通路。`entries` 给出全部可用条目（tasks[] 的
 *     id），没有覆盖出 `pinned: true` 的一律不上条。
 *
 * @param layout **已经按项目解析过**的那份覆盖（`layoutFor(file, cwd)`）。
 */
export function effectiveButtons(
  declared: Array<{ entry: string; icon?: string; group?: string; label?: string; order?: number }>,
  layout: LocalLayout,
  /** 全部可用条目（run.json tasks[] 的 id）；给了它，覆盖里的 `pinned: true` 才能添加按钮。 */
  entries: Array<{ entry: string }> = [],
): Array<{ entry: string; icon: string; group: string; label?: string; order: number }> {
  const out: Array<{ entry: string; icon: string; group: string; label?: string; order: number }> =
    [];
  for (const button of declared) {
    const override = layout.buttons[button.entry] ?? {};
    if (override.pinned === false) continue;
    out.push({
      entry: button.entry,
      icon: override.icon ?? button.icon ?? 'play',
      group: override.group ?? button.group ?? 'default',
      ...(override.label ?? button.label !== undefined ? { label: override.label ?? button.label } : {}),
      order: override.order ?? button.order ?? 100,
    });
  }
  // 本地钉上来的（buttons[] 没声明的）：展示字段照样吃覆盖；没给 order 就垫到末尾
  // （1000 + 任务序号），不和声明过的 order（通常是小数字）抢前排。之后拖一下
  // 排序就会写入显式 order，与声明过的按钮混排。
  const declaredIds = new Set(declared.map((button) => button.entry));
  entries.forEach(({ entry }, index) => {
    if (declaredIds.has(entry)) return;
    const override = layout.buttons[entry];
    if (override?.pinned !== true) return;
    out.push({
      entry,
      icon: override.icon ?? 'play',
      group: override.group ?? 'default',
      ...(override.label !== undefined ? { label: override.label } : {}),
      order: override.order ?? 1000 + index,
    });
  });
  return out.sort((left, right) => left.order - right.order);
}
