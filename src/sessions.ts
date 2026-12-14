/**
 * dsh-run-deck — 少量共用的运行时小工具。
 */

/** 从任意 thrown 值里取一句人能读的话。 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * 新宿主的桌面文件服务（`ctx.desktopFiles`，DSH 0.2.3-alpha.3 起提供）。
 * 缺任何一个方法就当这个宿主没有它——退回旧的两条接口。
 */
function desktopFilesOf(ctx: DshContext): DshDesktopFilesService | undefined {
  const files = ctx.get<DshDesktopFilesService>('desktopFiles');
  if (files === undefined) return undefined;
  if (typeof files.canOpen !== 'function' || typeof files.open !== 'function') return undefined;
  return files;
}

/** 宿主桌面能否在文件管理器里打开路径。 */
export function canOpenPath(ctx: DshContext): boolean {
  const files = desktopFilesOf(ctx);
  if (files !== undefined) {
    try {
      return files.canOpen() === true;
    } catch {
      return false;
    }
  }
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (typeof controller?.canOpenWorkspacePath === 'function') {
    try {
      return controller.canOpenWorkspacePath() === true;
    } catch {
      return false;
    }
  }
  const openPath = ctx.get<DshOpenPathService>('openPath');
  if (typeof openPath?.canOpenPath === 'function') {
    try {
      return openPath.canOpenPath() === true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 在宿主文件管理器里打开一个路径（能力不足时返回 opened:false + 原因）。
 *
 * 三条接口按宿主的代数依次尝试：
 *   1. 0.3.x：`ctx.desktopFiles.open({ path }, signal)`——路径先经宿主文件系统核对，
 *      桌面不可用或路径没有宿主映射时抛错。
 *   2. 0.2.x：`ctx.sessionController.openWorkspacePath({ path }, signal)`。
 *   3. 更早的 `ctx.openPath`（桌面版组合里实测不存在，留着只是不放过任何一代宿主）。
 */
export async function openPathInFileManager(
  ctx: DshContext,
  path: string,
): Promise<{ opened: boolean; reason?: string }> {
  const files = desktopFilesOf(ctx);
  if (files !== undefined) {
    try {
      // 第二个参数是必需的 AbortSignal：实现第一行就 `signal.throwIfAborted()`。
      const result = await files.open({ path }, new AbortController().signal);
      return { opened: result?.opened === true };
    } catch (error) {
      return { opened: false, reason: messageOf(error) };
    }
  }
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (typeof controller?.openWorkspacePath === 'function') {
    try {
      const result = await controller.openWorkspacePath({ path }, new AbortController().signal);
      return { opened: result?.opened === true };
    } catch (error) {
      return { opened: false, reason: messageOf(error) };
    }
  }
  const openPath = ctx.get<DshOpenPathService>('openPath');
  if (typeof openPath?.openPath === 'function') {
    try {
      const result = await openPath.openPath({ path });
      return { opened: result?.opened === true };
    } catch (error) {
      return { opened: false, reason: messageOf(error) };
    }
  }
  return { opened: false, reason: '宿主没有提供打开路径的能力' };
}

/**
 * 打开一个**地址**这件事**不在宿主侧做**（原先的 `openUrlExternally` 已删）。
 *
 * 实测：桌面版组合里 `ctx.openPath` 服务不存在，`sessionController.openWorkspacePath`
 * 要的是**工作区内**的路径（`http://…` 不是它的东西），所以宿主这边没有任何可用入口。
 * 界面侧的 `window.open(url, '_blank')` 会被桌面壳的 `setWindowOpenHandler` 接住
 * （`electron-runtime` 实测 `shell.openExternal(target.href)` → 系统默认浏览器），
 * Web 版也天然成立。所以 `serverReadyAction` 的地址由 client half 打开，
 * 见 `src/client.tsx` 的 `openReadyUrl()`。
 */
