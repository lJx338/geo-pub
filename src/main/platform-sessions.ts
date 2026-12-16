import { assertDistributionInput, assertRequiredFillFields } from '../shared/distribution-requirements.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserWindow, session, WebContents, WebContentsView } from 'electron';
import type { DesktopStatus, Platform, PlatformStatus } from '../shared/protocol.js';
import { PLATFORMS } from '../shared/protocol.js';
import { BackgroundExecutionHost } from './background-execution-host.js';
import { AttentionRequiredError, type AttentionCode, type AttentionRequired } from './attention-required.js';
import { fillBaijiaDraft } from './baijia-adapter.js';
import { diagnosticError } from './diagnostics.js';
import { fillNeteaseDraft } from './netease-adapter.js';
import { fillPenguinDraft } from './penguin-adapter.js';
import { TOUTIAO_ARTICLES_URL, PENGUIN_ARTICLES_URL, publishFilledDraft, withPublishEvidence, type PublishResult } from './publish-adapter.js';
import { fillSohuDraft } from './sohu-adapter.js';
import { evidenceDirectory } from './runtime-paths.js';
import { setupStealthInjection, setupStealthSession, setupStealthUserAgent } from './stealth.js';
import { fillToutiaoDraft } from './toutiao-adapter.js';
import { fillZhihuDraft } from './zhihu-adapter.js';
import { fillDouyinDraft, publishDouyinDraft, type DouyinContext } from './douyin-adapter.js';
import { douyinManagementPath, readDouyinWork, recheckDouyinWork, waitForDouyinWork, type DouyinWorkLookup } from './douyin-management.js';
import { fillLiejuDraft } from './lieju-adapter.js';
import { normalizeArticleTags, renderArticleDocument, type ArticleDocument } from '../shared/article-document.js';
import { restorePlatformCookies, restorePlatformRendererStorage, snapshotPlatformCookies, snapshotPlatformRendererStorage, type RendererStorageSnapshot } from './cookie-vault.js';
import type { PlatformOptions } from '../shared/platform-settings.js';
import type { WechatAdapter } from './wechat/adapter.js';
import { PLATFORM_HORIZONTAL_SCROLLBAR_THEME, PLATFORM_SCROLLBAR_CSS, installPlatformHorizontalScrollbar } from './platform-scrollbars.js';
import { PLATFORM_NOTICE_HEIGHT, readPlatformPageHealth, type PlatformPageHealth } from './platform-page-health.js';

const defaultPlatformUrls: Record<Platform, string> = {
  baijia: 'https://baijiahao.baidu.com/builder/rc/edit',
  toutiao: 'https://mp.toutiao.com/profile_v4/graphic/publish',
  zhihu: 'https://zhuanlan.zhihu.com/write',
  penguin: 'https://om.qq.com/main/creation/article',
  sohu: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addarticle?contentStatus=1',
  netease: 'https://mp.163.com/subscribe_v4/index.html#/article-publish',
  wechat: 'https://mp.weixin.qq.com/',
  douyin: 'https://creator.douyin.com/creator-micro/content/upload',
  lieju: 'https://www.lieju.com/login/',
};

const PLATFORM_URLS: Record<Platform, string> = process.env.GEO_PUBLISHER_TEST_PLATFORM_URL
  ? Object.fromEntries(PLATFORMS.map((platform) => [platform, process.env.GEO_PUBLISHER_TEST_PLATFORM_URL])) as Record<Platform, string>
  : defaultPlatformUrls;

type ViewHost = 'interactive' | 'background';

interface ManagedView {
  platform: Platform;
  view: WebContentsView;
  partition: Electron.Session;
  host: ViewHost;
  loading: boolean;
  cancelled: boolean;
  lastUsedAt: number;
  cookieSnapshotTimer: NodeJS.Timeout | null;
  cookieChangeListener: (() => void) | null;
  pageHealth: PlatformPageHealth;
  navigationStartedAt: number;
  navigationGeneration: number;
  domReady: boolean;
  healthProbePending: boolean;
  healthTimer: NodeJS.Timeout | null;
  recoveryTimer: NodeJS.Timeout | null;
  recoveryAttempts: number;
}

const MAX_RESIDENT_INTERACTIVE_VIEWS = 1;
const OPERATION_TIMEOUT_MS = 4 * 60 * 1000;
const DOUYIN_PUBLISH_RECHECK_MS = 120_000;

export function pickEvictionCandidate(
  views: Array<{ platform: Platform; lastUsedAt: number }>,
  activePlatform: Platform | null,
  requestedPlatform: Platform,
): Platform | null {
  return views
    .filter(({ platform }) => platform !== requestedPlatform)
    .sort((left, right) => {
      if (left.platform === activePlatform) return 1;
      if (right.platform === activePlatform) return -1;
      return left.lastUsedAt - right.lastUsedAt;
    })[0]?.platform ?? null;
}

export function platformRuntimeState(
  created: boolean,
  attached: boolean,
  executingInBackground = false,
): PlatformStatus['runtimeState'] {
  if (attached) return 'active';
  if (executingInBackground) return 'background';
  return created ? 'resident' : 'not_loaded';
}

/**
 * The editor adapters use Chromium input events, clipboard paste and file
 * chooser state. On Windows those paths need a real foreground BrowserWindow;
 * the hidden, non-focusable execution host is suitable for inspection but not
 * for reliable editor filling.
 */
export function shouldForegroundPlatformAutomation(runtimePlatform = process.platform): boolean {
  return runtimePlatform === 'win32';
}

export function projectPartitionName(projectId: string, platform: Platform): string {
  return `persist:geo-publisher-${projectId}-${platform}`;
}

/** Browser storage remains isolated per customer project. */
export function platformPartitionName(projectId: string, platform: Platform): string {
  return projectPartitionName(projectId, platform);
}

function originalErrorCode(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return message.match(/^([A-Z][A-Z0-9_]+):/)?.[1] ?? null;
}

async function withEvidenceTimeout<T>(operation: Promise<T>, timeoutMs = 1_500): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('EVIDENCE_CAPTURE_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class OperationTimeoutError extends Error {
  readonly details: unknown;

  constructor(details: unknown) {
    super('PLATFORM_OPERATION_TIMEOUT: 平台页面在 4 分钟内没有完成，请检查网络或重新登录后再试');
    this.details = details;
  }
}

export async function withOperationDeadline<T>(
  task: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Promise<unknown>,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      void onTimeout().then(
        (details) => reject(new OperationTimeoutError(details)),
        () => reject(new OperationTimeoutError(null)),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([task, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function attentionFromError(platform: Platform, error: unknown, url: string): AttentionRequired | null {
  const message = error instanceof Error ? error.message : String(error);
  const original = originalErrorCode(error);
  if (original?.endsWith('_LOGIN_REQUIRED')) {
    return { platform, code: 'LOGIN_REQUIRED', message: `${original}: 请完成登录后重新执行任务`, url };
  }
  if (platform === 'sohu' && original?.endsWith('_LOGIN_UNKNOWN_ERROR')) {
    return {
      platform,
      code: 'RISK_CONTROL_REQUIRED',
      message: `${original}: 搜狐登录接口返回“发生未知错误”，请重新完成图形验证码和短信验证码；若仍失败，请先在搜狐号处理账号审核状态`,
      url,
    };
  }
  if (original?.endsWith('_VERIFICATION_REQUIRED') || /(?:验证码|滑块验证|人机验证|安全验证)/.test(message)) {
    return { platform, code: 'VERIFICATION_REQUIRED', message: `${original || 'VERIFICATION_REQUIRED'}: 请完成验证后重新执行任务`, url };
  }
  if (original?.endsWith('_ACCOUNT_NOT_APPROVED') || /(?:未通过审核|审核未通过|重新选择注册类型)/.test(message)) {
    return { platform, code: 'RISK_CONTROL_REQUIRED', message: `${original || 'ACCOUNT_NOT_APPROVED'}: 当前账号未通过平台审核，请先在搜狐号修改注册信息或重新选择注册类型`, url };
  }
  if (/(?:风控|账号异常|异常操作|风险控制)/.test(message)) {
    return { platform, code: 'RISK_CONTROL_REQUIRED', message: `${original || 'RISK_CONTROL_REQUIRED'}: 请处理平台风险提示后重新执行任务`, url };
  }
  return null;
}

async function detectVisibleAttention(webContents: WebContents, platform: Platform): Promise<AttentionRequired | null> {
  const state = await webContents.executeJavaScript(`(() => {
    const visible=(element)=>element instanceof HTMLElement&&(()=>{const rect=element.getBoundingClientRect();const style=getComputedStyle(element);return rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden';})();
    const normalize=(value)=>String(value||'').replace(/\\s+/g,' ').trim();
    const dialogs=[...document.querySelectorAll('[role="dialog"],[class*="modal"],[class*="Modal"],[class*="dialog"],[class*="Dialog"],[class*="verify"],[class*="Verify"]')]
      .filter(visible).map((element)=>normalize(element.textContent)).join(' ');
    const hasPassword=[...document.querySelectorAll('input[type="password"]')].some(visible);
    const visibleText=[...document.querySelectorAll('button,a,[role="button"],label')].filter(visible).map((element)=>normalize(element.textContent)).join(' ');
    return { url: location.href, dialogs, hasPassword, visibleText, pageText: normalize(document.body?.innerText || '') };
  })()`);
  const text = `${state.dialogs} ${state.visibleText} ${state.pageText}`;
  if (platform === 'sohu' && /发生未知错误/.test(text)) {
    return {
      platform,
      code: 'RISK_CONTROL_REQUIRED',
      message: 'SOHU_LOGIN_UNKNOWN_ERROR: 搜狐登录接口返回“发生未知错误”，请重新完成图形验证码和短信验证码；若仍失败，请先在搜狐号处理账号审核状态',
      url: state.url,
    };
  }
  if (/(?:未通过审核|审核未通过|重新选择注册类型)/.test(text) || /\/register\/status/i.test(state.url)) {
    return { platform, code: 'RISK_CONTROL_REQUIRED', message: 'SOHU_ACCOUNT_NOT_APPROVED: 当前搜狐号未通过审核，请先修改注册信息或重新选择注册类型', url: state.url };
  }
  if (/(?:验证码|滑块验证|人机验证|安全验证|请完成验证)/.test(text)) {
    return { platform, code: 'VERIFICATION_REQUIRED', message: 'VERIFICATION_REQUIRED: 页面出现可见验证，请完成后重新执行任务', url: state.url };
  }
  if (/(?:风控|账号异常|异常操作|风险控制|安全校验)/.test(text)) {
    return { platform, code: 'RISK_CONTROL_REQUIRED', message: 'RISK_CONTROL_REQUIRED: 页面出现可见风险提示，请处理后重新执行任务', url: state.url };
  }
  // Article pages can legitimately contain reader-facing copy such as
  // “必须登录才能查看全文”. Only treat actionable login prompts as a blocked
  // session; otherwise a logged-in editor is incorrectly rejected.
  if (state.hasPassword || /(?:请先登录|请登录后|登录后(?:继续|发布|操作)|扫码登录|重新登录|登录\/注册)/.test(text) || /(?:login|passport)/i.test(state.url)) {
    return { platform, code: 'LOGIN_REQUIRED', message: 'LOGIN_REQUIRED: 页面需要登录，请完成后重新执行任务', url: state.url };
  }
  return null;
}

export class PlatformSessions {
  private readonly views = new Map<Platform, ManagedView>();
  private readonly executionHost: BackgroundExecutionHost;
  private background: ManagedView | null = null;
  private activePlatform: Platform | null = null;
  private executingPlatform: Platform | null = null;
  private attentionRequired: AttentionRequired | null = null;
  private operationTail: Promise<void> = Promise.resolve();
  private pendingOperations = 0;
  private uiOverlayOpen = false;
  private projectId: string | null = null;
  private readonly interactiveOpens = new Map<Platform, Promise<PlatformStatus>>();
  // NetEase keeps part of its login handshake in renderer storage. Keep a
  // memory-only handoff when the Draft.js safety reset replaces its view;
  // values are never logged or written to the diagnostic record.
  private readonly rendererStorageSnapshots = new Map<Platform, RendererStorageSnapshot>();

  constructor(
    private readonly window: BrowserWindow,
    private readonly version: string,
    private readonly onAttentionRequired: (attention: AttentionRequired) => void = () => undefined,
    private readonly onBusyChanged: (busy: boolean) => void = () => undefined,
    private readonly wechat?: WechatAdapter,
    private readonly douyinContext?: (projectId: string) => DouyinContext,
  ) {
    this.executionHost = new BackgroundExecutionHost();
  }

  /** Bring the editor surface back before an automated fill/publish starts. */
  private revealPlatformAutomationWindow(): void {
    if (!shouldForegroundPlatformAutomation()) return;
    if (this.window.isDestroyed()) return;
    if (this.window.isMinimized()) this.window.restore();
    if (!this.window.isVisible()) this.window.show();
    this.window.moveTop();
    this.window.focus();
  }

  currentProjectId(): string | null { return this.projectId; }

  async selectProject(projectId: string): Promise<void> {
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 发布任务运行中，暂时不能切换客户项目');
    if (this.projectId === projectId) return;
    await this.flushStorage();
    await this.closeBackground();
    for (const managed of [...this.views.values()]) this.closeInteractiveView(managed);
    this.projectId = projectId;
    this.rendererStorageSnapshots.clear();
    this.activePlatform = null;
    this.attentionRequired = null;
  }

  async clearProject(): Promise<void> {
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 发布任务运行中，暂时不能切换客户项目');
    await this.flushStorage();
    await this.closeBackground();
    for (const managed of [...this.views.values()]) this.closeInteractiveView(managed);
    this.projectId = null;
    this.rendererStorageSnapshots.clear();
    this.activePlatform = null;
    this.attentionRequired = null;
  }

  async deleteProjectData(projectId: string): Promise<void> {
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 发布任务运行中，暂时不能删除客户项目');
    if (this.projectId === projectId) await this.clearProject();
    for (const platform of PLATFORMS) {
      const partition = session.fromPartition(platformPartitionName(projectId, platform));
      await partition.clearStorageData();
      await partition.clearCache();
      await partition.flushStorageData();
    }
  }

  ensureProject(projectId?: string): string {
    if (!this.projectId) throw new Error('PROJECT_REQUIRED: 请先在 Lingxi Workspace 中新建并选择客户项目');
    if (projectId && projectId !== this.projectId) throw new Error('PROJECT_CONTEXT_CHANGED: 当前客户项目已切换，请重新生成文章后再发布');
    return this.projectId;
  }

  async open(platform: Platform): Promise<PlatformStatus> {
    const pending = this.interactiveOpens?.get(platform);
    if (pending) return pending;
    const opening = this.openInteractive(platform);
    this.interactiveOpens?.set(platform, opening);
    try { return await opening; }
    finally { if (this.interactiveOpens?.get(platform) === opening) this.interactiveOpens.delete(platform); }
  }

  private async openInteractive(platform: Platform): Promise<PlatformStatus> {
    const projectId = this.ensureProject();
    if (this.isBusy()) {
      if (this.executingPlatform === platform && this.background) {
        this.showRunningPlatform(this.background);
        return this.platformStatus(platform);
      }
      throw new Error('PUBLISHER_BUSY: 发布任务运行中，请等待任务完成后再打开平台页面');
    }
    let managed = this.views.get(platform);
    if (this.background?.platform === platform && platform === 'douyin') {
      this.showRunningPlatform(this.background);
    } else if (this.background?.platform === platform) {
      await this.promoteBackground(platform);
      return this.platformStatus(platform);
    } else if (!managed) {
      await this.evictIdleInteractiveView(platform);
      this.ensureProject(projectId);
      managed = await this.createView(platform, 'interactive');
      if (this.projectId !== projectId) {
        managed.cancelled = true;
        this.removeCookieSubscription(managed);
        managed.view.webContents.close({ waitForBeforeUnload: false });
        throw new Error('PROJECT_CONTEXT_CHANGED: 当前客户项目已切换，请重新打开平台');
      }
      this.views.set(platform, managed);
      // Give the document a real viewport before its first script runs. Return
      // immediately so the workspace can show its toolbar and loading notice;
      // slow fonts, analytics and iframes must not hold the open-platform IPC.
      this.attachInteractive(managed);
      this.startInteractiveNavigation(managed, PLATFORM_URLS[platform]);
    } else if (this.activeManagedView() !== managed) {
      this.attachInteractive(managed);
    }
    if (this.window.isMinimized()) this.window.restore();
    this.window.show();
    this.window.focus();
    this.attentionRequired = null;
    return this.platformStatus(platform);
  }

  resize(): void {
    const managed = this.activeManagedView();
    if (managed) this.restoreManagedView(managed);
  }

  hideActivePlatform(): DesktopStatus {
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 平台任务正在执行，请先最小化窗口，任务完成后再返回工作台');
    const managed = this.activeManagedView();
    if (managed) this.detachInteractive(managed);
    this.activePlatform = null;
    // Discard any other unfinished view; it must never appear over a different
    // workspace module after the user has left the platform.
    for (const pending of [...this.views.values()]) {
      if (pending.platform !== managed?.platform && pending.host === 'interactive' && pending.loading) {
        pending.cancelled = true;
        this.closeInteractiveView(pending);
      }
    }
    return this.status();
  }

  goBack(): DesktopStatus {
    const managed = this.activeManagedView();
    if (!managed) return this.status();
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 平台任务正在执行，暂时不能后退');
    if (!managed.view.webContents.navigationHistory.canGoBack()) return this.status();
    managed.view.webContents.navigationHistory.goBack();
    return this.status();
  }

  goForward(): DesktopStatus {
    const managed = this.activeManagedView();
    if (!managed) return this.status();
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 平台任务正在执行，暂时不能前进');
    if (!managed.view.webContents.navigationHistory.canGoForward()) return this.status();
    managed.view.webContents.navigationHistory.goForward();
    return this.status();
  }

  reloadActivePlatform(): DesktopStatus {
    const managed = this.activeManagedView();
    if (!managed) return this.status();
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 平台任务正在执行，暂时不能刷新');
    managed.view.webContents.reload();
    return this.status();
  }

  async reopenActivePlatform(): Promise<DesktopStatus> {
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 任务执行中，不能重新打开平台');
    const managed = this.activeManagedView();
    if (!managed) return this.status();
    const platform = managed.platform;
    if (platform === 'netease') await withEvidenceTimeout(this.captureRendererStorage(managed.view.webContents), 1_000).catch(() => undefined);
    await managed.partition.flushStorageData();
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 任务执行中，不能重新打开平台');
    if (this.activeManagedView() !== managed) return this.status();
    if (managed === this.background) await this.closeBackground();
    else this.closeInteractiveView(managed);
    await this.open(platform);
    return this.status();
  }

  zoomActivePlatform(action: 'out' | 'in' | 'reset'): DesktopStatus {
    if (!['out', 'in', 'reset'].includes(action)) throw new Error('INVALID_ZOOM_ACTION');
    if (this.isBusy()) throw new Error('PUBLISHER_BUSY: 平台任务正在执行，暂时不能调整缩放');
    const managed = this.activeManagedView();
    if (!managed) return this.status();
    const contents = managed.view.webContents;
    const factor = action === 'reset' ? 1 : Math.round((contents.getZoomFactor() + (action === 'out' ? -0.1 : 0.1)) * 10) / 10;
    contents.setZoomFactor(Math.max(0.5, Math.min(1.5, factor)));
    return this.status();
  }

  setUiOverlayOpen(open: boolean): void {
    this.uiOverlayOpen = open;
    const managed = this.activeManagedView();
    if (!managed) return;
    managed.view.setVisible(!open);
    if (!open) this.resizeInteractiveView(managed);
  }

  async fillDraft(platform: Platform, document: ArticleDocument, coverPath: string, options: PlatformOptions = {}): Promise<unknown> {
    const projectId = this.ensureProject();
    if (platform === 'wechat') {
      return this.runWechatOperation(projectId, (adapter) => adapter.fillDraft({
        projectId, coverPath, expectedAppId: options.wechat?.expectedAppId,
        document: options.wechat?.title ? { ...document, title: options.wechat.title } : document,
        options: { author: options.wechat?.author },
      }));
    }
    return await this.runExclusive(async () => (await this.fillDraftInternal(platform, document, coverPath, options)).fill);
  }

  /** API tasks share the existing project/busy lock without starting a browser editor. */
  async runWechatOperation<T>(projectId: string, operation: (adapter: WechatAdapter) => Promise<T>): Promise<T> {
    this.ensureProject(projectId);
    return this.runExclusive(async () => {
      this.ensureProject(projectId);
      if (!this.wechat) throw new Error('WECHAT_NOT_AVAILABLE: 微信公众号模块尚未初始化');
      this.executingPlatform = 'wechat';
      this.onBusyChanged(true);
      return operation(this.wechat);
    }, false);
  }

  private async fillDraftInternal(platform: Exclude<Platform, 'wechat'>, document: ArticleDocument, coverPath: string, options: PlatformOptions = {}) {
    assertDistributionInput([platform], document.tags, coverPath);
    // The previous implementation deliberately kept minimized jobs in the
    // hidden BackgroundExecutionHost. That prevents coordinate, clipboard and
    // file-input operations from reaching several Windows editors. Restore the
    // main window first, then promote the platform view into it for filling.
    this.revealPlatformAutomationWindow();
    const keepVisible = shouldForegroundPlatformAutomation()
      || (this.window.isVisible() && !this.window.isMinimized());
    // NetEase Draft.js crashes when an existing document containing atomic
    // image blocks is replaced across blocks. A fresh WebContents keeps the
    // project session/login but gives every job a clean editor instance.
    if (platform === 'netease') await this.resetPlatformViewForFreshDraft(platform);
    const managed = await this.openBackground(platform, platform === 'douyin');
    if (platform === 'netease') await this.restoreRendererStorage(managed.view.webContents);
    // A Windows editor must be attached to the visible main window. On other
    // platforms we retain the background path when the user has hidden GEO
    // Publisher, as it does not require foreground native input there.
    if (keepVisible) {
      this.revealPlatformAutomationWindow();
      if (platform === 'douyin') this.showRunningPlatform(managed);
      else await this.promoteBackground(platform);
      this.executingPlatform = platform;
      managed.view.webContents.focus();
    }
    const rendered = renderArticleDocument(platform === 'douyin' && options.douyin?.contentType === 'image_text' ? { ...document, blocks: document.blocks.filter(block => block.type !== 'image') } : document, platform);
    try {
      const result = platform === 'douyin'
        ? await fillDouyinDraft(managed.view.webContents, document, coverPath, options.douyin, this.douyinContext?.(this.ensureProject()), PLATFORM_URLS.douyin)
        : platform === 'lieju'
        ? await fillLiejuDraft(managed.view.webContents, document, coverPath, options.lieju)
        : platform === 'baijia'
        ? await fillBaijiaDraft(managed.view.webContents, document.title, rendered.html, coverPath, options.baijia)
        : platform === 'toutiao'
          ? await fillToutiaoDraft(managed.view.webContents, document.title, rendered.html, coverPath)
          : platform === 'zhihu'
            ? await fillZhihuDraft(managed.view.webContents, document.title, rendered.html, document.tags, coverPath)
            : platform === 'penguin'
              ? await fillPenguinDraft(managed.view.webContents, document.title, rendered.html, normalizeArticleTags(document.tags), coverPath)
              : platform === 'sohu'
                ? await fillSohuDraft(managed.view.webContents, document.title, rendered.html, coverPath)
                : await fillNeteaseDraft(managed.view.webContents, document.title, rendered.html, coverPath);
      if (platform === 'lieju') {
        // Retain the exact page (including the captcha and in-memory files) for
        // manual submission, even if another platform is opened afterwards.
        await this.promoteBackground(platform);
        this.recordAttention({ platform, code: 'MANUAL_SUBMISSION_REQUIRED', message: result.message, url: managed.view.webContents.getURL() });
      }
      assertRequiredFillFields(platform, result);
      const fill = await this.captureFillEvidence(managed, { ...result, structure: rendered.structuralExpectations });
      return { managed, fill };
    } catch (error) {
      const details = await this.captureFailureDetails(managed, 'fill-failure');
      const enrichedError = this.attachErrorDetails(error, details);
      const attention = platform === 'lieju' && /^LIEJU_/.test(error instanceof Error ? error.message : String(error))
        ? null : await this.promoteForAttention(managed, error);
      if (attention) {
        const wrapped = new AttentionRequiredError(attention, originalErrorCode(enrichedError));
        throw this.attachErrorDetails(wrapped, enrichedError.details);
      }
      throw enrichedError;
    }
  }

  async publishDraft(platform: Platform, document: ArticleDocument, coverPath: string, options: PlatformOptions = {}): Promise<unknown> {
    this.ensureProject();
    if (platform === 'lieju') throw new Error('LIEJU_MANUAL_ONLY: 列举网仅支持自动填充，验证和提交发布由用户手动完成');
    if (platform === 'wechat') throw new Error('WECHAT_DRAFT_ONLY: 微信公众号目前仅支持保存草稿');
    return await this.runExclusive(async () => {
      const operationDeadline = Date.now() + OPERATION_TIMEOUT_MS;
      const { fill, managed } = await this.fillDraftInternal(platform, document, coverPath, options);
      assertRequiredFillFields(platform, fill);
      if (managed.cancelled || managed.view.webContents.isDestroyed()) throw new Error(`PUBLISH_VIEW_MISSING: ${platform} 发布页面不存在`);
      try {
        let receiptScreenshot: string | null | undefined;
        const result = platform === 'douyin'
          ? await publishDouyinDraft(managed.view.webContents, document.title, PLATFORM_URLS.douyin, async (lookup) => {
            if (managed.cancelled) return;
            const deadline = Math.min(Date.now() + DOUYIN_PUBLISH_RECHECK_MS, operationDeadline - 8_000);
            return this.readDouyinReceipt(lookup, deadline, async (receiptView) => {
              receiptScreenshot = await this.captureEvidence(receiptView, 'publish-success').catch(() => null);
            });
          })
          : await publishFilledDraft(managed.view.webContents, platform, document.title, renderArticleDocument(document, platform).html);
        const screenshotPath = receiptScreenshot === undefined
          ? await this.captureEvidence(managed, `publish-${result.status}`).catch(() => null)
          : receiptScreenshot;
        if (result.status === 'action_required') await this.promoteForVisibleAttention(managed, result);
        if (result.status === 'success' && this.background === managed) {
          if (platform === 'douyin') await this.closeBackground().catch(() => undefined);
          else await this.closeBackground();
        }
        return { fill, ...withPublishEvidence(result, screenshotPath) };
      } catch (error) {
        const details = await this.captureFailureDetails(managed, 'publish-failure');
        const enrichedError = this.attachErrorDetails(error, details);
        const attention = await this.promoteForAttention(managed, enrichedError);
        if (attention) {
          const wrapped = new AttentionRequiredError(attention, originalErrorCode(enrichedError));
          Object.assign(wrapped.details as unknown as Record<string, unknown>, details);
          throw wrapped;
        }
        throw enrichedError;
      }
    });
  }

  async recheckDouyin(projectId: string, lookup: DouyinWorkLookup, waitMs = 22_000) {
    return this.runExclusive(async () => {
      this.ensureProject(projectId);
      this.executingPlatform = 'douyin';
      const deadline = Date.now() + waitMs;
      const entry = PLATFORM_URLS.douyin;
      const active = this.activeManagedView();
      if (active?.platform === 'douyin') {
        const contents = active.view.webContents;
        const current = new URL(contents.getURL() || 'about:blank');
        if (current.origin === new URL(entry).origin && current.pathname === douyinManagementPath) {
          const state = await readDouyinWork(contents, entry, lookup).catch(() => undefined);
          if (state?.receipts.length === 1) {
            const work = state.receipts[0]!;
            if (work.state !== 'submitted') return work;
            return await waitForDouyinWork(contents, entry, lookup, deadline) ?? work;
          }
        }
      }
      return this.readDouyinReceipt(lookup, deadline);
    }, false);
  }

  private async readDouyinReceipt(lookup: DouyinWorkLookup, deadline: number, captureReceipt?: (managed: ManagedView) => Promise<void>) {
    if (deadline <= Date.now()) return;
    const managed = await this.createView('douyin', 'background');
    const contents = managed.view.webContents;
    this.attachBackground(managed);
    const timeout = setTimeout(() => {
      if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
    }, Math.max(0, deadline - Date.now()) + 2_000);
    try {
      await this.executionHost.prepare(contents);
      const work = await recheckDouyinWork(contents, PLATFORM_URLS.douyin, lookup, deadline);
      if (work && captureReceipt) await captureReceipt(managed);
      return work;
    } finally {
      clearTimeout(timeout);
      managed.cancelled = true;
      this.removeCookieSubscription(managed);
      this.executionHost.detach(managed.view);
      if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      if (this.background?.host === 'background') this.attachBackground(this.background);
    }
  }

  // Inspect recent submissions without navigating the editor or changing its draft.
  async inspectManagement(platform: 'penguin' | 'toutiao') {
    return this.runExclusive(async () => {
      this.ensureProject();
      const managed = await this.createView(platform, 'background');
      const contents = managed.view.webContents;
      const url = platform === 'penguin' ? PENGUIN_ARTICLES_URL : TOUTIAO_ARTICLES_URL;
      this.attachBackground(managed);
      const timeout = setTimeout(() => {
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      }, 60_000);
      try {
        await this.executionHost.prepare(contents);
        await contents.loadURL(url);
        let text = '', previous = '';
        for (let attempt = 0; attempt < 40; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 500));
          const current = new URL(contents.getURL());
          if (current.origin !== new URL(url).origin || current.pathname.replace(/\/$/, '') !== new URL(url).pathname) {
            throw new Error('未进入作品管理页，请检查平台登录状态');
          }
          text = await contents.executeJavaScript("document.body.innerText.slice(0, 5000)");
          if (platform === 'toutiao' && /状态[：:]\s*已发布/.test(text) && !/状态[：:]\s*全部/.test(text)) {
            await contents.executeJavaScript(`(() => {
              const visible = [...document.querySelectorAll('div,span,li')].filter(e => e.getClientRects().length);
              const options = visible.find(e => e.innerText.replace(/\\s/g,'') === '全部已发布审核中未通过仅我可见');
              const all = options && [...options.querySelectorAll('*')].find(e => e.innerText?.trim() === '全部');
              const filter = visible.reverse().find(e => e.innerText.replace(/\\s/g,'') === '状态：已发布');
              (all || filter)?.click();
            })()`);
            continue;
          }
          if (attempt >= 5 && previous === text && /共\s*\d+\s*条内容|暂无内容|没有符合条件|未发现符合条件/.test(text)) break;
          previous = text;
        }
        if (!/共\s*\d+\s*条内容|暂无内容|没有符合条件|未发现符合条件/.test(text)) {
          throw new Error('未能确认作品管理列表加载完成');
        }
        return { platform, projectId: this.projectId, url, textStart: text };
      } finally {
        clearTimeout(timeout);
        managed.cancelled = true;
        this.removeCookieSubscription(managed);
        this.executionHost.detach(managed.view);
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
        if (this.background?.host === 'background') this.attachBackground(this.background);
      }
    });
  }

  async inspect(platform: Platform): Promise<PlatformStatus & { textStart: string; controls: unknown[]; editables: unknown[]; buttons: unknown[]; dialogs: unknown[]; storageEntryCount: number; attentionRequired: AttentionRequired | null }> {
    this.ensureProject();
    return await this.runExclusive(() => this.inspectInternal(platform));
  }

  private async inspectInternal(platform: Platform): Promise<PlatformStatus & { textStart: string; controls: unknown[]; editables: unknown[]; buttons: unknown[]; dialogs: unknown[]; storageEntryCount: number; attentionRequired: AttentionRequired | null }> {
    const managed = await this.openBackground(platform);
    const details = await managed.view.webContents.executeJavaScript(`(() => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const visible = (element) => element instanceof HTMLElement && (() => {
        const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      })();
      const controls = [...document.querySelectorAll('label,[role="checkbox"],[role="radio"]')].filter(visible).filter((element) => element.matches('[role="checkbox"],[role="radio"]') || element.querySelector('input[type="checkbox"],input[type="radio"]')).slice(0, 80).map((element) => {
        const input = element.matches('input') ? element : element.querySelector('input[type="checkbox"],input[type="radio"]');
        return { type: input?.getAttribute('type') || element.getAttribute('role'), value: input?.getAttribute('value'), checked: input instanceof HTMLInputElement ? input.checked : element.getAttribute('aria-checked') === 'true', text: normalize(element.textContent).slice(0, 80), className: String(element.className || '').slice(0, 160), inputClassName: String(input?.className || '').slice(0, 160), inputId: input?.getAttribute('id') };
      });
      return {
        textStart: normalize(document.body?.innerText).slice(0, 800), controls,
        editables: [...document.querySelectorAll('input,textarea,[contenteditable="true"],[role="textbox"],iframe')].filter((element) => element instanceof HTMLIFrameElement || visible(element)).slice(0, 80).map((element) => {
          const rect = element instanceof HTMLElement ? element.getBoundingClientRect() : { width: 0, height: 0 };
          return { tag: element.tagName, type: element.getAttribute('type'), placeholder: element.getAttribute('placeholder') || element.getAttribute('data-placeholder') || element.getAttribute('aria-label'), className: String(element.className || '').slice(0, 180), contenteditable: element.getAttribute('contenteditable'), width: Math.round(rect.width), height: Math.round(rect.height), text: normalize(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : element.textContent).slice(0, 100), outerHTML: element.outerHTML.slice(0, 1000), parentOuterHTML: element.parentElement?.parentElement?.parentElement?.outerHTML?.slice(0, 3000) || '' };
        }),
        buttons: [...document.querySelectorAll('button,[role="button"]')].filter(visible).slice(0, 100).map((element) => ({ text: normalize(element.textContent).slice(0, 80), className: String(element.className || '').slice(0, 180), ariaLabel: element.getAttribute('aria-label'), title: element.getAttribute('title'), dataAttrs: [...element.attributes].filter((attribute) => attribute.name.startsWith('data-')).slice(0, 8).map((attribute) => [attribute.name, attribute.value]), outerHTML: element.outerHTML.slice(0, 1200), disabled: element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true' })),
        dialogs: [...document.querySelectorAll('[role="dialog"],[class*="message"],[class*="Message"],[class*="modal"],[class*="Modal"]')].filter(visible).slice(0, 20).map((element) => ({ text: normalize(element.textContent).slice(0, 300), className: String(element.className || '').slice(0, 200), outerHTML: element.outerHTML.slice(0, 2000) })),
        coverControls: [...document.querySelectorAll('label,span,p,div')].filter(visible).filter((element) => /^(?:添加封面|封面|本地上传)$/.test(normalize([...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join('')))).slice(0, 10).map((element) => ({ text: normalize(element.textContent), outerHTML: element.parentElement?.outerHTML.slice(0, 5000) || '', ancestorHTML: element.parentElement?.parentElement?.outerHTML.slice(0, 8000) || '' })),
        // Diagnostics must never return cookie-like or session data to a CLI/agent log.
        // Storage count preserves a basic page-health signal without exposing names or values.
        storageEntryCount: Object.keys(localStorage).length,
      };
    })()`);
    const attention = await detectVisibleAttention(managed.view.webContents, platform);
    if (attention) this.recordAttention(attention);
    return { ...this.platformStatus(platform), ...details, attentionRequired: attention };
  }

  status(): DesktopStatus {
    const activeContents = this.activeManagedView()?.view.webContents;
    return {
      version: this.version,
      pid: process.pid,
      ready: true,
      busy: this.isBusy(),
      activePlatform: this.activePlatform,
      activePlatformZoomFactor: activeContents?.getZoomFactor() ?? 1,
      activePlatformCanGoBack: activeContents?.navigationHistory.canGoBack() ?? false,
      activePlatformCanGoForward: activeContents?.navigationHistory.canGoForward() ?? false,
      executingPlatform: this.executingPlatform,
      windowState: this.window.isMinimized() ? 'minimized' : this.window.isVisible() ? 'visible' : 'hidden',
      currentProject: null,
      attentionRequired: this.attentionRequired,
      platforms: PLATFORMS.map((platform) => this.platformStatus(platform)),
    };
  }

  isBusy(): boolean {
    return this.pendingOperations > 0;
  }

  async flushStorage(): Promise<void> {
    const managed = [...this.views.values(), ...(this.background ? [this.background] : [])];
    const projectId = this.projectId;
    if (!projectId) return;
    await Promise.all(managed.map(async ({ platform, partition, view }) => {
      await partition.flushStorageData();
      await snapshotPlatformCookies(partition, projectId, platform);
      if (platform === 'netease') await this.captureRendererStorage(view.webContents);
    }));
  }

  dispose(): void {
    for (const managed of [...this.views.values(), ...(this.background ? [this.background] : [])]) {
      managed.cancelled = true;
      this.removeCookieSubscription(managed);
    }
    this.executionHost.destroy();
  }

  private async createView(platform: Platform, host: ViewHost): Promise<ManagedView> {
    const projectId = this.ensureProject();
    const useMinimalBrowserEnvironment = platform === 'douyin' || platform === 'toutiao' || platform === 'netease' || platform === 'wechat';
    const view = new WebContentsView({
      webPreferences: {
        partition: platformPartitionName(projectId, platform),
        contextIsolation: platform === 'douyin' || platform === 'wechat',
        sandbox: platform === 'douyin' || platform === 'wechat',
        nodeIntegration: false,
        backgroundThrottling: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        enableWebSQL: false,
        preload: useMinimalBrowserEnvironment ? undefined : join(__dirname, '..', 'stealth-preload.cjs'),
      },
    });
    const partition = session.fromPartition(platformPartitionName(projectId, platform));
    if (useMinimalBrowserEnvironment) setupStealthUserAgent(partition);
    else setupStealthSession(partition);
    await restorePlatformCookies(partition, projectId, platform);
    const managed: ManagedView = {
      platform,
      view,
      partition,
      host,
      loading: false,
      cancelled: false,
      lastUsedAt: Date.now(),
      cookieSnapshotTimer: null,
      cookieChangeListener: null,
      pageHealth: { state: 'loading', message: '正在连接平台…' },
      navigationStartedAt: Date.now(),
      navigationGeneration: 0,
      domReady: false,
      healthProbePending: false,
      healthTimer: null,
      recoveryTimer: null,
      recoveryAttempts: 0,
    };
    this.configurePlatformPopups(managed, view.webContents, useMinimalBrowserEnvironment);
    view.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || managed.host !== 'interactive' || this.activePlatform !== platform || this.isBusy()) return;
      const modifiers = input.modifiers || [];
      const zoomModifier = process.platform === 'darwin' ? input.meta : input.control;
      if (zoomModifier && !input.alt && ['-', '_', '+', '=', '0'].includes(input.key)) {
        event.preventDefault();
        const action = input.key === '0' ? 'reset' : ['-', '_'].includes(input.key) ? 'out' : 'in';
        const status = this.zoomActivePlatform(action);
        if (!this.window.isDestroyed()) this.window.webContents.send('geo:status-changed', status);
      } else if (modifiers.includes('alt') && input.key === 'Left' && view.webContents.navigationHistory.canGoBack()) {
        event.preventDefault();
        view.webContents.navigationHistory.goBack();
      } else if (modifiers.includes('alt') && input.key === 'Right' && view.webContents.navigationHistory.canGoForward()) {
        event.preventDefault();
        view.webContents.navigationHistory.goForward();
      } else if (modifiers.includes('control') && input.key.toLowerCase() === 'r') {
        event.preventDefault();
        view.webContents.reload();
      }
    });
    const notifyNavigationChanged = () => {
      if (!managed.cancelled && this.activeManagedView() === managed && !this.window.isDestroyed()) {
        this.onBusyChanged(this.isBusy());
      }
    };
    view.webContents.on('did-navigate', notifyNavigationChanged);
    view.webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame) notifyNavigationChanged();
    });
    view.webContents.on('did-start-loading', () => { managed.loading = true; });
    view.webContents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      managed.navigationGeneration += 1;
      managed.navigationStartedAt = Date.now();
      managed.domReady = false;
      if (managed.recoveryTimer) clearTimeout(managed.recoveryTimer);
      managed.recoveryTimer = null;
      this.setPageHealth(managed, { state: 'loading', message: '正在连接平台…' });
    });
    view.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3 || managed.cancelled) return;
      this.setPageHealth(managed, { state: 'error', message: `平台页面加载失败（${code}），请检查网络后刷新或重新打开。` });
    });
    view.webContents.on('unresponsive', () => {
      this.setPageHealth(managed, { state: 'error', message: '平台页面暂时没有响应，可重新打开；未保存内容可能丢失。' });
    });
    view.webContents.on('responsive', () => {
      this.setPageHealth(managed, { state: 'loading', message: '平台已恢复响应，正在检查页面…' });
      this.checkPageHealth(managed);
    });
    // Publisher pages routinely emit third-party console warnings. Forward
    // them only during explicit adapter debugging; a desktop app must not
    // depend on the terminal that happened to launch it remaining attached.
    if (process.env.GEO_PUBLISHER_DEBUG_CONSOLE === '1') {
      view.webContents.on('console-message', (_event, level, message) => { if (level >= 2) diagnosticError(`[${platform}] renderer: ${message}`, false); });
    }
    view.webContents.on('render-process-gone', (_event, details) => {
      diagnosticError(`[${platform}] renderer process gone: ${details.reason}`);
      const retained = this.background === managed || this.views.get(platform) === managed;
      managed.loading = false;
      managed.domReady = false;
      managed.navigationGeneration += 1;
      if (!retained || managed.cancelled) return;
      this.setPageHealth(managed, { state: 'error', message: '平台网页进程已退出，可重新打开；若任务已经提交，请先人工核对结果。' });
      // Never reload during a publishing operation: it may already have sent
      // its final request. Only recover an idle visible page once.
      if (!this.isBusy() && managed.host === 'interactive' && this.activePlatform === platform && managed.recoveryAttempts < 1) {
        managed.recoveryAttempts += 1;
        managed.recoveryTimer = setTimeout(() => {
          managed.recoveryTimer = null;
          if (managed.cancelled || this.isBusy() || this.views.get(platform) !== managed || view.webContents.isDestroyed()) return;
          this.startInteractiveNavigation(managed, view.webContents.getURL() || PLATFORM_URLS[platform]);
        }, 800);
      }
    });
    view.webContents.on('dom-ready', () => {
      managed.domReady = true;
      if (managed.pageHealth.state !== 'error') {
        this.setPageHealth(managed, { state: 'loading', message: '正在加载平台内容，请稍候…' });
      }
      this.restoreManagedView(managed);
      this.checkPageHealth(managed);
      // User-origin CSS also wins over a platform's overflow-x:hidden!important.
      // A fresh navigation drops inserted CSS, so install it for each document.
      void view.webContents.insertCSS(PLATFORM_SCROLLBAR_CSS, { cssOrigin: 'user' })
        .then(() => view.webContents.executeJavaScript(`(${installPlatformHorizontalScrollbar.toString()})(${JSON.stringify(PLATFORM_HORIZONTAL_SCROLLBAR_THEME)})`))
        .catch((error) => {
          if (!view.webContents.isDestroyed()) diagnosticError(`[${platform}] scrollbar styling failed: ${String(error)}`);
        });
    });
    view.webContents.on('did-stop-loading', () => {
      managed.loading = false;
      this.restoreManagedView(managed);
      this.checkPageHealth(managed);
      void partition.flushStorageData();
      void snapshotPlatformCookies(partition, projectId, platform).catch(() => undefined);
    });
    // Sohu changes several short-lived cookies during captcha and SMS login.
    // Snapshotting synchronously for every cookie event can contend with the
    // login request and make Sohu return its generic "unknown error". NetEase
    // needs the login cookies copied quickly because its page replaces the
    // login view during the redirect, so use a shorter debounce there.
    const cookieSnapshotDelay = platform === 'sohu' ? 2_000 : 250;
    const cookieChangeListener = () => {
      if (managed.cookieSnapshotTimer) clearTimeout(managed.cookieSnapshotTimer);
      managed.cookieSnapshotTimer = setTimeout(() => {
        managed.cookieSnapshotTimer = null;
        void partition.flushStorageData();
        void snapshotPlatformCookies(partition, projectId, platform).catch(() => undefined);
      }, cookieSnapshotDelay);
    };
    managed.cookieChangeListener = cookieChangeListener;
    partition.cookies.on('changed', cookieChangeListener);
    if (!useMinimalBrowserEnvironment) setupStealthInjection(view.webContents);
    managed.healthTimer = setInterval(() => this.checkPageHealth(managed), 2_000);
    managed.healthTimer.unref();
    return managed;
  }

  private configurePlatformPopups(managed: ManagedView, opener: WebContents, useMinimalBrowserEnvironment: boolean): void {
    opener.setWindowOpenHandler(({ url }) => {
      if (managed.cancelled || this.window.isDestroyed() || !/^(?:https?:\/\/|about:blank$)/i.test(url)) {
        return { action: 'deny' };
      }
      // WeChat registration opens about:blank synchronously, then assigns the
      // QR URL after an API request. It needs a real WindowProxy and its opener;
      // loading the URL in the platform view destroys that handshake. Native
      // child windows also preserve named targets, referrers and form POSTs.
      return {
        action: 'allow',
        outlivesOpener: false,
        overrideBrowserWindowOptions: {
          parent: this.window,
          width: 760,
          height: 720,
          autoHideMenuBar: true,
          show: managed.host === 'interactive' && this.activePlatform === managed.platform
            && this.window.isVisible() && !this.window.isMinimized() && !this.isBusy(),
          webPreferences: {
            session: managed.partition,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
          },
        },
      };
    });
    opener.on('did-create-window', (popup) => {
      popup.setMenuBarVisibility(false);
      this.configurePlatformPopups(managed, popup.webContents, useMinimalBrowserEnvironment);
      if (!useMinimalBrowserEnvironment) setupStealthInjection(popup.webContents);
    });
  }

  private async openBackground(platform: Platform, freshEditor = false): Promise<ManagedView> {
    if (this.background && (freshEditor || this.background.platform !== platform)) await this.closeBackground();
    if (!this.background) {
      // A failed Douyin task can leave an editor that blocks navigation away.
      // Start each fill in a new view in the same project session.
      const interactive = freshEditor ? undefined : this.views.get(platform);
      if (interactive) {
        if (this.activePlatform === platform) {
          this.window.contentView.removeChildView(interactive.view);
          this.activePlatform = null;
        }
        this.views.delete(platform);
        this.background = interactive;
        this.attachBackground(interactive);
      } else {
        this.background = await this.createView(platform, 'background');
        this.attachBackground(this.background);
        if (!freshEditor) await this.loadUrl(this.background, PLATFORM_URLS[platform]);
      }
    } else if (this.activeManagedView() !== this.background) {
      this.attachBackground(this.background);
    }
    await this.executionHost.prepare(this.background.view.webContents);
    this.executingPlatform = platform;
    return this.background;
  }

  private attachInteractive(managed: ManagedView): void {
    const active = this.activeManagedView();
    if (active && active !== managed) this.detachInteractive(active);
    this.window.contentView.addChildView(managed.view);
    managed.host = 'interactive';
    managed.lastUsedAt = Date.now();
    managed.view.webContents.setBackgroundThrottling(false);
    managed.view.setVisible(!this.uiOverlayOpen);
    this.resizeInteractiveView(managed);
    this.activePlatform = managed.platform;
  }

  private detachInteractive(managed: ManagedView): void {
    managed.lastUsedAt = Date.now();
    this.window.contentView.removeChildView(managed.view);
    if (managed === this.background) {
      this.attachBackground(managed);
    } else {
      managed.view.setVisible(false);
      managed.view.webContents.setBackgroundThrottling(true);
    }
  }

  private showRunningPlatform(managed: ManagedView): void {
    if (this.activeManagedView() === managed) return;
    this.executionHost.detach(managed.view);
    this.attachInteractive(managed);
  }

  private attachBackground(managed: ManagedView): void {
    managed.host = 'background';
    managed.lastUsedAt = Date.now();
    this.executionHost.attach(managed.view);
  }

  private async promoteBackground(platform: Platform): Promise<void> {
    const managed = this.background;
    if (!managed || managed.platform !== platform) return;
    const existing = this.views.get(platform);
    if (existing) {
      if (existing.platform === 'netease') await this.captureRendererStorage(existing.view.webContents);
      this.closeInteractiveView(existing);
    }
    await this.evictIdleInteractiveView(platform);
    this.executionHost.detach(managed.view);
    this.background = null;
    this.executingPlatform = null;
    this.views.set(platform, managed);
    this.attachInteractive(managed);
  }

  private async closeBackground(): Promise<void> {
    const managed = this.background;
    if (!managed) return;
    managed.cancelled = true;
    if (managed.platform === 'netease') await this.captureRendererStorage(managed.view.webContents);
    this.removeCookieSubscription(managed);
    this.executionHost.detach(managed.view);
    const wasActive = this.activeManagedView() === managed;
    if (wasActive) {
      this.window.contentView.removeChildView(managed.view);
      this.activePlatform = null;
    }
    this.background = null;
    this.executingPlatform = null;
    const previous = wasActive && managed.platform === 'douyin' ? this.views.get('douyin') : undefined;
    if (previous) this.attachInteractive(previous);
    try {
      await managed.partition.flushStorageData();
      if (this.projectId) await snapshotPlatformCookies(managed.partition, this.projectId, managed.platform).catch(() => undefined);
    } finally {
      if (!managed.view.webContents.isDestroyed()) managed.view.webContents.close({ waitForBeforeUnload: false });
    }
  }

  private async resetPlatformViewForFreshDraft(platform: Platform): Promise<void> {
    const background = this.background?.platform === platform ? this.background : null;
    if (platform === 'netease' && background) await this.captureRendererStorage(background.view.webContents);
    if (background) await this.closeBackground();
    const interactive = this.views.get(platform);
    if (!interactive) return;
    if (platform === 'netease') await this.captureRendererStorage(interactive.view.webContents);
    await interactive.partition.flushStorageData();
    if (this.projectId) {
      await snapshotPlatformCookies(interactive.partition, this.projectId, platform).catch(() => undefined);
    }
    this.closeInteractiveView(interactive);
  }

  private async captureRendererStorage(webContents: WebContents): Promise<void> {
    try {
      const snapshot = await webContents.executeJavaScript(`(() => {
        const read = (storage) => Object.fromEntries(Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter((key) => key !== null).map((key) => [key, storage.getItem(key) || '']));
        return { localStorage: read(localStorage), sessionStorage: read(sessionStorage) };
      })()`);
      if (snapshot && typeof snapshot === 'object') {
        const value = snapshot as RendererStorageSnapshot;
        this.rendererStorageSnapshots.set('netease', value);
        if (this.projectId) await snapshotPlatformRendererStorage(this.projectId, 'netease', value).catch(() => undefined);
      }
    } catch {
      // A navigation in progress can invalidate the renderer. Cookie
      // persistence remains the fallback for the next view.
    }
  }

  private async restoreRendererStorage(webContents: WebContents): Promise<void> {
    let snapshot = this.rendererStorageSnapshots.get('netease');
    if (!snapshot && this.projectId) {
      snapshot = await restorePlatformRendererStorage(this.projectId, 'netease') ?? undefined;
      if (snapshot) this.rendererStorageSnapshots.set('netease', snapshot);
    }
    if (!snapshot || (Object.keys(snapshot.localStorage).length === 0 && Object.keys(snapshot.sessionStorage).length === 0)) return;
    try {
      await webContents.executeJavaScript(`(() => {
        const snapshot = ${JSON.stringify(snapshot)};
        const write = (storage, values) => Object.entries(values || {}).forEach(([key, value]) => { try { storage.setItem(key, String(value)); } catch {} });
        write(localStorage, snapshot.localStorage); write(sessionStorage, snapshot.sessionStorage);
        return true;
      })()`);
      // Let the editor bootstrap read the restored values before readiness is
      // checked. Same-origin reload keeps sessionStorage for this view.
      webContents.reload();
      await new Promise((resolve) => setTimeout(resolve, 900));
    } catch {
      // The normal cookie-backed session can still proceed if storage restore
      // is rejected by a page navigation.
    }
  }

  private async abortTimedOutBackgroundOperation(): Promise<{ platform: Platform | null; url: string | null; screenshotPath: string | null }> {
    const managed = this.background;
    const details = {
      platform: managed?.platform ?? null,
      url: managed?.view.webContents.getURL() ?? null,
      screenshotPath: managed ? await this.captureTimedOutEvidence(managed) : null,
    };
    await this.closeBackground();
    return details;
  }

  private async captureTimedOutEvidence(managed: ManagedView): Promise<string | null> {
    let timeout: NodeJS.Timeout | undefined;
    const evidence = this.captureEvidence(managed, 'operation-timeout').catch(() => null);
    const fallback = new Promise<null>((resolve) => { timeout = setTimeout(() => resolve(null), 1_500); });
    try {
      return await Promise.race([evidence, fallback]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private closeInteractiveView(managed: ManagedView): void {
    managed.cancelled = true;
    this.removeCookieSubscription(managed);
    if (this.activeManagedView() === managed) {
      this.window.contentView.removeChildView(managed.view);
      this.activePlatform = null;
    }
    this.views.delete(managed.platform);
    if (!managed.view.webContents.isDestroyed()) managed.view.webContents.close({ waitForBeforeUnload: false });
  }

  private removeCookieSubscription(managed: ManagedView): void {
    if (managed.healthTimer) clearInterval(managed.healthTimer);
    if (managed.recoveryTimer) clearTimeout(managed.recoveryTimer);
    managed.healthTimer = null;
    managed.recoveryTimer = null;
    if (managed.cookieSnapshotTimer) clearTimeout(managed.cookieSnapshotTimer);
    managed.cookieSnapshotTimer = null;
    if (managed.cookieChangeListener) {
      managed.partition.cookies.removeListener('changed', managed.cookieChangeListener);
      managed.cookieChangeListener = null;
    }
  }

  private async evictIdleInteractiveView(requestedPlatform: Platform): Promise<void> {
    if (this.views.size < MAX_RESIDENT_INTERACTIVE_VIEWS) return;
    const candidate = pickEvictionCandidate([...this.views.values()].filter(({ platform }) => platform !== 'lieju').map(({ platform, lastUsedAt }) => ({ platform, lastUsedAt })), this.activePlatform, requestedPlatform);
    if (!candidate) return;
    const managed = this.views.get(candidate);
    if (managed) {
      if (managed.platform === 'netease') await this.captureRendererStorage(managed.view.webContents);
      this.closeInteractiveView(managed);
    }
  }

  private async promoteForAttention(managed: ManagedView, error: unknown): Promise<AttentionRequired | null> {
    const attention = attentionFromError(managed.platform, error, managed.view.webContents.getURL()) || await detectVisibleAttention(managed.view.webContents, managed.platform);
    if (attention) this.recordAttention(attention);
    return attention;
  }

  private async promoteForVisibleAttention(managed: ManagedView, result: PublishResult): Promise<void> {
    const attention = await detectVisibleAttention(managed.view.webContents, managed.platform);
    if (attention) this.recordAttention(attention);
    else if (/验证码|验证|登录失效|重新登录|账号异常|风控/.test(result.message)) {
      this.recordAttention({ platform: managed.platform, code: 'RISK_CONTROL_REQUIRED', message: `RISK_CONTROL_REQUIRED: ${result.message}`, url: result.url });
    }
  }

  private recordAttention(attention: AttentionRequired): void {
    // Background jobs must never activate the app. WorkBuddy receives the
    // structured error immediately; the user can later open the platform
    // page from Lingxi Workspace to complete any required login or verification.
    this.attentionRequired = attention;
    this.onAttentionRequired(attention);
  }

  private async captureFillEvidence(managed: ManagedView, result: any): Promise<unknown> {
    if (managed.platform === 'baijia') {
      const settingsScreenshotPath = await this.captureEvidence(managed, 'fill-settings');
      await managed.view.webContents.executeJavaScript(`(() => {
        const title = document.querySelector('[data-testid="news-title-input"] [contenteditable="true"],.FeEditorApp-_9ddb7e475b559749-editor[contenteditable="true"]');
        if (!(title instanceof HTMLElement)) return false;
        title.scrollIntoView({ block: 'start', inline: 'nearest' });
        window.scrollBy({ top: -100, behavior: 'instant' });
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { ...result, screenshotPath: await this.captureEvidence(managed, 'fill-content'), settingsScreenshotPath };
    }
    if (managed.platform === 'sohu') {
      const settingsScreenshotPath = await this.captureEvidence(managed, 'fill-settings');
      await managed.view.webContents.executeJavaScript(`(() => { const editor = document.querySelector('.ql-editor[contenteditable="true"]'); if (!(editor instanceof HTMLElement)) return false; editor.scrollIntoView({ block: 'center', inline: 'nearest' }); return true; })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { ...result, screenshotPath: await this.captureEvidence(managed, 'fill-content'), settingsScreenshotPath };
    }
    if (managed.platform === 'toutiao') {
      const settingsScreenshotPath = await this.captureEvidence(managed, 'fill-settings');
      await managed.view.webContents.executeJavaScript(`(() => {
        const visible = (element) => element instanceof HTMLElement && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
        const title = [...document.querySelectorAll('textarea[placeholder*="标题"],input[placeholder*="标题"]')].find(visible);
        if (!(title instanceof HTMLElement)) return false;
        title.scrollIntoView({ block: 'start', inline: 'nearest' });
        window.scrollBy({ top: -100, behavior: 'instant' });
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const contentScreenshotPath = await this.captureEvidence(managed, 'fill-content');
      await managed.view.webContents.executeJavaScript(`(() => {
        const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const visible = (element) => element instanceof HTMLElement && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
        const single = [...document.querySelectorAll('label,[role="radio"],.byte-radio,.semi-radio')].filter(visible).find((element) => normalize(element.textContent) === '单图');
        let root = single instanceof HTMLElement ? single.parentElement : null;
        for (let depth = 0; root && depth < 12; depth += 1) { const text = normalize(root.textContent); if (text.includes('展示封面') && text.includes('无封面')) break; root = root.parentElement; }
        if (!(root instanceof HTMLElement)) return false; root.scrollIntoView({ block: 'center', inline: 'nearest' }); return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { ...result, screenshotPath: contentScreenshotPath, coverScreenshotPath: await this.captureEvidence(managed, 'fill-cover'), settingsScreenshotPath };
    }
    if (managed.platform === 'zhihu') {
      const settingsScreenshotPath = await this.captureEvidence(managed, 'fill-settings');
      await managed.view.webContents.executeJavaScript(`(() => {
        const title = document.querySelector('textarea[placeholder*="请输入标题"]');
        const editor = document.querySelector('.public-DraftEditor-content[contenteditable="true"]');
        const target = title instanceof HTMLElement ? title : editor;
        if (!(target instanceof HTMLElement)) return false;
        target.scrollIntoView({ block: 'start', inline: 'nearest' });
        window.scrollBy({ top: -120, behavior: 'instant' });
        return true;
      })()`);
      // Close any toolbar popover left open by block formatting so the
      // evidence image reflects the actual article instead of covering it.
      managed.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      managed.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { ...result, screenshotPath: await this.captureEvidence(managed, 'fill-content'), settingsScreenshotPath };
    }
    if (managed.platform === 'penguin') {
      const settingsScreenshotPath = await this.captureEvidence(managed, 'fill-settings');
      await managed.view.webContents.executeJavaScript(`(() => {
        const visible = (element) => element instanceof HTMLElement && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
        const title = [...document.querySelectorAll('input,textarea,[contenteditable="true"]')]
          .filter(visible).find((element) => String(element.getAttribute('placeholder') || element.getAttribute('data-placeholder') || '').includes('标题'));
        if (!(title instanceof HTMLElement)) return false;
        title.scrollIntoView({ block: 'start', inline: 'nearest' });
        window.scrollBy({ top: -100, behavior: 'instant' });
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { ...result, screenshotPath: await this.captureEvidence(managed, 'fill-content'), settingsScreenshotPath };
    }
    if (managed.platform === 'netease') {
      const settingsScreenshotPath = await this.captureEvidence(managed, 'fill-settings');
      await managed.view.webContents.executeJavaScript(`(() => {
        const title = document.querySelector('textarea.netease-textarea,textarea[placeholder*="标题"]');
        if (!(title instanceof HTMLElement)) return false;
        title.scrollIntoView({ block: 'start', inline: 'nearest' });
        window.scrollBy({ top: -100, behavior: 'instant' });
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { ...result, screenshotPath: await this.captureEvidence(managed, 'fill-content'), settingsScreenshotPath };
    }
    return { ...result, screenshotPath: await this.captureEvidence(managed, 'fill') };
  }

  private platformStatus(platform: Platform): PlatformStatus {
    const interactive = this.views.get(platform);
    const background = this.background?.platform === platform;
    const created = Boolean(interactive || background);
    const attached = this.activePlatform === platform;
    const managed = background && (this.executingPlatform === platform || this.activeManagedView() === this.background)
      ? this.background
      : interactive || (background ? this.background : undefined);
    return {
      platform, created, attached, runtimeState: platformRuntimeState(created, attached, background), loginState: 'not_checked',
      statusNote: 'active 表示显示在主窗口；background 表示后台任务页，二者都不能用于判断登录状态。',
      loading: managed?.loading ?? false, url: managed?.view.webContents.getURL() ?? '', title: managed?.view.webContents.getTitle() ?? '',
      pageState: managed?.pageHealth.state,
      pageMessage: managed?.pageHealth.message,
    };
  }

  private activeManagedView(): ManagedView | null {
    if (!this.activePlatform) return null;
    if (this.background?.host === 'interactive' && this.background.platform === this.activePlatform) return this.background;
    return this.views.get(this.activePlatform) || null;
  }

  private setPageHealth(managed: ManagedView, health: PlatformPageHealth): void {
    if (managed.cancelled || (managed.pageHealth.state === health.state && managed.pageHealth.message === health.message)) return;
    managed.pageHealth = health;
    if (health.state === 'error') diagnosticError(`[${managed.platform}] ${health.message}`);
    if (this.activeManagedView() === managed && !this.window.isDestroyed()) {
      this.onBusyChanged(this.isBusy());
    }
  }

  private checkPageHealth(managed: ManagedView): void {
    if (managed.cancelled || this.activeManagedView() !== managed
      || this.isBusy() || managed.view.webContents.isDestroyed() || managed.pageHealth.state === 'error') return;
    const elapsed = Date.now() - managed.navigationStartedAt;
    if ((managed.pageHealth.state === 'loading' || (managed.pageHealth.state === 'slow'
      && /平台响应较慢|平台仍未就绪/.test(managed.pageHealth.message))) && elapsed >= 10_000) {
      this.setPageHealth(managed, {
        state: 'slow',
        message: elapsed >= 30_000
          ? '平台仍未就绪，可继续等待或刷新；一直空白时可重新打开。'
          : '平台响应较慢，页面仍在加载，请稍候…',
      });
    }
    if (!managed.domReady || managed.healthProbePending) return;
    const generation = managed.navigationGeneration;
    managed.healthProbePending = true;
    // Query the current frame directly: WebContents.executeJavaScript can
    // wait for the entire document to load, including unrelated slow frames.
    // Never queue multiple probes behind a stalled renderer.
    void Promise.resolve()
      .then(() => managed.view.webContents.mainFrame.executeJavaScript(`(${readPlatformPageHealth.toString()})()`))
      .then((value) => {
        const health = value as PlatformPageHealth;
        if (generation !== managed.navigationGeneration || managed.cancelled || this.isBusy()
          || managed.pageHealth.state === 'error') return;
        if (health.state === 'loading' && Date.now() - managed.navigationStartedAt >= 10_000) return;
        this.setPageHealth(managed, health);
      })
      .catch(() => undefined)
      .finally(() => { managed.healthProbePending = false; });
  }

  private startInteractiveNavigation(managed: ManagedView, url: string): void {
    void this.loadUrl(managed, url).catch(() => {
      if (!managed.cancelled && !managed.view.webContents.isDestroyed()) {
        this.setPageHealth(managed, { state: 'error', message: '平台连接失败，请检查网络后刷新或重新打开。' });
      }
    });
  }

  private async loadUrl(managed: ManagedView, url: string): Promise<void> {
    if (managed.loading) return;
    managed.loading = true;
    try {
      await managed.view.webContents.loadURL(url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/ERR_ABORTED \(-3\)/.test(message)) throw error;
    } finally {
      managed.loading = !managed.view.webContents.isDestroyed() && managed.view.webContents.isLoading();
      this.restoreManagedView(managed);
    }
  }

  private restoreManagedView(managed: ManagedView): void {
    if (managed.cancelled || managed.view.webContents?.isDestroyed()) return;
    if (managed.host === 'background' && this.background === managed) this.executionHost.restore(managed.view);
    if (this.activeManagedView() === managed) {
      managed.view.setVisible(!this.uiOverlayOpen);
      this.resizeInteractiveView(managed);
    }
  }

  private resizeInteractiveView(managed: ManagedView): void {
    // Windows can report 0x0 during minimize. Keep the last usable bounds,
    // including when a page finishes loading or an app dialog closes then.
    if (this.window.isDestroyed() || this.window.isMinimized()) return;
    const [width = 0, height = 0] = this.window.getContentSize();
    if (!(width > 0 && height > 0)) return;
    const sidebarWidth = width <= 1080 ? 218 : 248;
    const toolbarHeight = 78 + PLATFORM_NOTICE_HEIGHT;
    managed.view.setBounds({
      x: sidebarWidth,
      y: toolbarHeight,
      width: Math.max(320, width - sidebarWidth),
      height: Math.max(240, height - toolbarHeight),
    });
  }

  private async captureEvidence(managed: ManagedView, stage: string): Promise<string | null> {
    const directory = join(evidenceDirectory(this.projectId ?? undefined), new Date().toISOString().slice(0, 10));
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${Date.now()}-${managed.platform}-${stage}.png`);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const image = await withEvidenceTimeout(managed.view.webContents.capturePage());
        await writeFile(path, image.toPNG());
        return path;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

    // Hidden BrowserWindow surfaces can reject capturePage. CDP captures the
    // renderer without requiring a foreground display surface.
    const debuggerApi = managed.view.webContents.debugger;
    const attachedHere = !debuggerApi.isAttached();
    try {
      if (attachedHere) debuggerApi.attach('1.3');
      const response = await withEvidenceTimeout(debuggerApi.sendCommand('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: true,
      })) as { data?: string };
      if (response.data) {
        await writeFile(path, Buffer.from(response.data, 'base64'));
        return path;
      }
    } catch (error) {
      lastError = error;
    } finally {
      if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
    }

    // Evidence is diagnostic only; it must never prevent a valid publish.
    void lastError;
    return null;
  }

  private async captureFailureDetails(managed: ManagedView, stage: string): Promise<Record<string, unknown>> {
    const screenshotPath = await this.captureEvidence(managed, stage);
    return {
      platform: managed.platform,
      url: managed.view.webContents.getURL(),
      pageTitle: managed.view.webContents.getTitle(),
      ...(screenshotPath ? { screenshotPath } : {}),
    };
  }

  private attachErrorDetails(error: unknown, details: Record<string, unknown>): Error & { details: Record<string, unknown> } {
    const target = error instanceof Error ? error : new Error(String(error));
    const current = target as Error & { details?: unknown };
    const existing = current.details && typeof current.details === 'object' ? current.details as Record<string, unknown> : {};
    return Object.assign(target, { details: { ...existing, ...details } });
  }

  private async runExclusive<T>(operation: () => Promise<T>, browserDeadline = true): Promise<T> {
    this.pendingOperations += 1;
    this.onBusyChanged(true);
    const previous = this.operationTail;
    let release: () => void = () => {};
    this.operationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const task = operation();
    try {
      // Closing the hidden WebContents stops a stalled renderer from acting
      // after the CLI caller has already received its timeout result.
      // Official API requests carry their own deadlines. A browser timeout
      // cannot cancel an API write, so keep the project locked until it settles.
      return browserDeadline
        ? await withOperationDeadline(task, OPERATION_TIMEOUT_MS, () => this.abortTimedOutBackgroundOperation())
        : await task;
    } finally {
      this.pendingOperations -= 1;
      this.executingPlatform = null;
      this.onBusyChanged(this.pendingOperations > 0);
      release();
    }
  }
}
