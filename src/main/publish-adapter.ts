import { readPenguinContent } from './penguin-adapter.js';
import { ensureSohuDeclaration, readSohuDeclaration } from './sohu-adapter.js';
import type { WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import type { Platform as AnyPlatform } from '../shared/protocol.js';
import { clickZhihuPublishControl, type ZhihuPublishClick } from './zhihu-publish-controls.js';
import { clickToutiaoPublishControl, inspectToutiaoPublishControls, type ToutiaoPublishControls } from './toutiao-publish-controls.js';
import { describeToutiaoContentMismatch, verifyToutiaoContent } from './toutiao-adapter.js';
import type { ToutiaoContentDiagnostic } from './toutiao-content-diagnostics.js';

// WeChat uses the official draft API and never enters browser publication.
type Platform = Exclude<AnyPlatform, 'wechat' | 'lieju' | 'douyin'>;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface PublishResult {
  status: 'success' | 'action_required' | 'result_uncertain';
  platform: Platform | 'douyin';
  title: string;
  stage: string;
  errorCode?: string;
  message: string;
  url: string;
  pageText: string;
  primaryClicked: boolean;
  confirmationClicked: boolean;
  adDialogObserved?: boolean;
  adConfirmationClicked?: boolean;
  adDialogClosed?: boolean;
  previewObserved?: boolean;
  toutiaoChecks?: Array<Omit<ToutiaoPublishControls, 'point'> & { phase: 'inspect' | 'ad' | 'confirmation'; clicked?: boolean }>;
  toutiaoContent?: ToutiaoContentDiagnostic;
}

/** Screenshot capture is independent of the platform's publishing result. */
export function withPublishEvidence(result: PublishResult, screenshotPath: string | null) {
  return {
    ...result,
    screenshotPath,
    screenshotStatus: screenshotPath ? 'captured' as const : 'unavailable' as const,
    message: !screenshotPath && result.status === 'success'
      ? `${result.message}；成功截图未保存，但不影响已确认的提交结果，请勿重复发布`
      : result.message,
  };
}

interface PageState { url: string; text: string; pageTitle: string }

interface DraftContentState { title: string; body: string }

const normalizeContent = (value: string): string => value.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
const compactContent = (value: string): string => normalizeContent(value).replace(/[\s\u200b-\u200d\ufeff]/g, '');
const compactTitle = (value: string): string => compactContent(value).toLocaleLowerCase();
export const TOUTIAO_ARTICLES_URL = 'https://mp.toutiao.com/profile_v4/manage/content/all';
export const PENGUIN_ARTICLES_URL = 'https://om.qq.com/main/management/articleManage';

export function draftContentMatches(expectedTitle: string, expectedBody: string, actual: DraftContentState): boolean {
  const normalizedExpectedBody = compactContent(expectedBody);
  const normalizedActualBody = compactContent(actual.body.replace(/点击输入图片描述[（(]最多30字[）)]/g, ''));
  if (normalizeContent(actual.title) !== normalizeContent(expectedTitle) || normalizedExpectedBody.length === 0) return false;
  // Platforms often append editor placeholders or normalize line boundaries
  // after the adapter writes. Do not reject a complete draft just because the
  // DOM contains harmless trailing/spacing content.
  return normalizedActualBody === normalizedExpectedBody
    || normalizedActualBody.includes(normalizedExpectedBody);
}

export function isNeteasePreflightRunning(text: string): boolean {
  return /正在.{0,12}发文前检测|发文前检测中|正在检测|正在为您进行发文前检测/.test(text);
}

export function isNeteasePreflightComplete(text: string): boolean {
  return /发文前检测(?:已)?完成|检测完成|诊断通过/.test(text);
}

export function shouldContinueNeteaseAfterPreflight(
  state: Pick<PageState, 'text'>,
  preflightObserved: boolean,
  secondPublishClicked: boolean,
  publishButtonAvailable: boolean,
): boolean {
  return preflightObserved
    && !secondPublishClicked
    && publishButtonAvailable
    && !isNeteasePreflightRunning(state.text);
}

const primaryConfig: Record<Platform, { selector?: string; texts: string[]; excludes: string[] }> = {
  baijia: { texts: ['发布'], excludes: ['定时发布'] },
  toutiao: { texts: ['预览并发布'], excludes: ['定时发布'] },
  zhihu: { texts: ['发布'], excludes: [] },
  penguin: { texts: ['发布', '提交审核', '发表'], excludes: ['定时发布'] },
  sohu: { selector: 'li.publish-report-btn', texts: ['发布'], excludes: ['定时发布', '存草稿'] },
  netease: { selector: 'button.primary_button', texts: ['发布', '发布文章', '提交审核'], excludes: ['定时发布', '预览'] },
};

const confirmTexts: Record<Platform, string[]> = {
  baijia: ['确认发布', '确定发布', '确定', '确认'],
  toutiao: ['确认发布'],
  zhihu: ['发布', '确认发布'],
  penguin: ['确认发布', '确定发布'],
  sohu: ['确认发布', '确定发布', '确定', '确认'],
  netease: ['继续发布', '确认发布', '确定发布', '确认提交', '确定', '确认'],
};

async function pageState(webContents: WebContents): Promise<PageState> {
  return await webContents.executeJavaScript(`(() => ({
    url: location.href,
    pageTitle: document.title,
    text: String(document.body?.innerText || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 12000),
  }))()`);
}

function isTransientPageReadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Execution context was destroyed|Render frame was disposed|frame was detached|Object has been destroyed|ERR_ABORTED|navigation|target closed/i.test(message);
}

async function pageStateWithRetry(webContents: WebContents): Promise<PageState> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await pageState(webContents);
    } catch (error) {
      lastError = error;
      if (!isTransientPageReadError(error) || attempt === 3) throw error;
      await delay(500 + attempt * 500);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function verifyDraftContent(
  webContents: WebContents,
  platform: 'baijia' | 'netease' | 'zhihu',
  title: string,
  html: string,
): Promise<{ matches: boolean; actual: DraftContentState; expectedBodyLength: number }> {
  const content = await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
    const parser = document.createElement('div'); parser.innerHTML = ${JSON.stringify(html)};
    const expectedBody = normalize(parser.innerText || parser.textContent || '');
    const platform = ${JSON.stringify(platform)};
    let title = '';
    let body = '';
    if (platform === 'netease' || platform === 'zhihu') {
      const titleElement = document.querySelector('textarea.netease-textarea,textarea[placeholder*="标题"]');
      const bodyElement = document.querySelector('.public-DraftEditor-content[contenteditable="true"]');
      title = titleElement instanceof HTMLTextAreaElement ? titleElement.value : '';
      body = bodyElement instanceof HTMLElement ? bodyElement.innerText || bodyElement.textContent || '' : '';
    } else if (platform === 'baijia') {
      const visible = (element) => element instanceof HTMLElement && (() => { const rect = element.getBoundingClientRect(); const style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'; })();
      const titleElement = [...document.querySelectorAll('[contenteditable="true"],input,textarea')]
        .filter(visible).filter((element) => !String(element.getAttribute('placeholder') || '').includes('关键词'))
        .sort((left, right) => Number(String(right.getAttribute('placeholder') || '').includes('标题')) - Number(String(left.getAttribute('placeholder') || '').includes('标题')))[0];
      title = titleElement instanceof HTMLInputElement || titleElement instanceof HTMLTextAreaElement
        ? titleElement.value : titleElement instanceof HTMLElement ? titleElement.innerText || titleElement.textContent || '' : '';
      const editor = window.UE_V2?.instants?.ueditorInstant0;
      const iframe = [...document.querySelectorAll('iframe')].find((element) => element instanceof HTMLIFrameElement && visible(element) && element.contentDocument?.body);
      body = typeof editor?.getContentTxt === 'function' ? editor.getContentTxt() : iframe instanceof HTMLIFrameElement ? iframe.contentDocument?.body?.innerText || iframe.contentDocument?.body?.textContent || '' : '';
    }
    return { title: normalize(title), body: normalize(body), expectedBody, expectedBodyLength: expectedBody.length };
  })()`);
  return { matches: draftContentMatches(title, content.expectedBody, content), actual: content, expectedBodyLength: content.expectedBodyLength };
}

async function clickVisible(
  webContents: WebContents,
  texts: string[],
  excludes: string[] = [],
  selector = 'button,[role="button"],li',
  dialogOnly = false,
  beforeMouseDown?: () => Promise<boolean>,
): Promise<boolean> {
  const point = await webContents.executeJavaScript(`(() => {
    const normalize=(value)=>String(value||'').replace(/\\s+/g,' ').trim();
    const visible=(element)=>element instanceof HTMLElement&&(()=>{const rect=element.getBoundingClientRect();const style=getComputedStyle(element);return rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden'&&style.pointerEvents!=='none';})();
    const texts=${JSON.stringify(texts)};
    const excludes=${JSON.stringify(excludes)};
    const candidates=[...document.querySelectorAll(${JSON.stringify(selector)})].filter((element)=>{
      if(!visible(element)||element.hasAttribute('disabled')||element.getAttribute('aria-disabled')==='true')return false;
      if(${dialogOnly}&&!element.closest('[role="dialog"],[class*="modal"],[class*="Modal"],[class*="dialog"],[class*="Dialog"]'))return false;
      const text=normalize(element.textContent);
      return texts.includes(text)&&!excludes.some((value)=>text.includes(value));
    }).sort((left,right)=>{const a=left.getBoundingClientRect();const b=right.getBoundingClientRect();return(a.width*a.height)-(b.width*b.height);});
    const element=candidates[0];
    if(!(element instanceof HTMLElement))return null;
    element.scrollIntoView({block:'center',inline:'nearest'});
    const rect=element.getBoundingClientRect();
    return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
  })()`);
  if (!point) return false;
  await delay(350);
  webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(point.x), y: Math.round(point.y) });
  await delay(120);
  if (beforeMouseDown && !await beforeMouseDown()) return false;
  webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 });
  webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 });
  return true;
}

async function clickVisibleDom(
  webContents: WebContents,
  texts: string[],
  excludes: string[] = [],
  selector = 'button,[role="button"],li',
  dialogOnly = false,
): Promise<boolean> {
  return await webContents.executeJavaScript(`(() => {
    const normalize=(value)=>String(value||'').replace(/\\s+/g,' ').trim();
    const visible=(element)=>element instanceof HTMLElement&&(()=>{const rect=element.getBoundingClientRect();const style=getComputedStyle(element);return rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden'&&style.pointerEvents!=='none';})();
    const texts=${JSON.stringify(texts)};
    const excludes=${JSON.stringify(excludes)};
    const candidates=[...document.querySelectorAll(${JSON.stringify(selector)})].filter((element)=>{
      if(!visible(element)||element.hasAttribute('disabled')||element.getAttribute('aria-disabled')==='true')return false;
      if(${dialogOnly}&&!element.closest('[role="dialog"],[class*="modal"],[class*="Modal"],[class*="dialog"],[class*="Dialog"]'))return false;
      const text=normalize(element.textContent);
      return texts.includes(text)&&!excludes.some((value)=>text.includes(value));
    }).sort((left,right)=>{const a=left.getBoundingClientRect();const b=right.getBoundingClientRect();return(a.width*a.height)-(b.width*b.height);});
    const element=candidates[0];
    if(!(element instanceof HTMLElement))return false;
    element.scrollIntoView({block:'center',inline:'nearest'});
    element.click();
    return true;
  })()`);
}

async function hasVisibleButton(webContents: WebContents, text: string | string[]): Promise<boolean> {
  const texts = Array.isArray(text) ? text : [text];
  return await webContents.executeJavaScript(`(() => { const normalize=(value)=>String(value||'').replace(/\\s+/g,' ').trim(); const texts=${JSON.stringify(texts)}; return [...document.querySelectorAll('button,[role="button"]')].some((element)=>{if(!(element instanceof HTMLElement)||!texts.includes(normalize(element.textContent))||element.hasAttribute('disabled')||element.getAttribute('aria-disabled')==='true')return false;const rect=element.getBoundingClientRect();const style=getComputedStyle(element);return rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden'&&style.pointerEvents!=='none';}); })()`);
}

async function publishToutiaoAfterPrimary(webContents: WebContents, title: string): Promise<PublishResult> {
  const sessionId = randomUUID();
  let state = await pageStateWithRetry(webContents);
  let adDialogObserved = false;
  let adConfirmationClicked = false;
  let adDialogClosed = false;
  let previewObserved = false;
  let confirmationClicked = false;
  let adClickPending = false;
  let previewSamples = 0;
  const toutiaoChecks: NonNullable<PublishResult['toutiaoChecks']> = [];
  const remember = (phase: 'inspect' | 'ad' | 'confirmation', controls: ToutiaoPublishControls & { clicked?: boolean }) => {
    const { point: _point, ...check } = controls;
    toutiaoChecks.push({ ...check, phase });
    if (toutiaoChecks.length > 64) toutiaoChecks.shift();
  };
  const result = (status: PublishResult['status'], stage: string, message: string): PublishResult => ({
    status, platform: 'toutiao', title, stage, message, url: state.url, pageText: state.text.slice(0, 1000),
    primaryClicked: true, confirmationClicked, adDialogObserved, adConfirmationClicked, adDialogClosed, previewObserved, toutiaoChecks,
  });

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await delay(attempt === 0 ? 1200 : 800);
    state = await pageStateWithRetry(webContents);
    if (isPublishSuccess('toutiao', state, title)) return result('success', 'success', '文章已提交并在作品管理页确认');
    const controls = await inspectToutiaoPublishControls(webContents, sessionId);
    remember('inspect', controls);
    if (controls.adDialogVisible) {
      adDialogObserved = true;
      adDialogClosed = false;
      previewSamples = 0;
      if (!adClickPending && controls.adReadyButtonCount === 1 && controls.adButtonCount === 1) {
        const click = await clickToutiaoPublishControl(webContents, 'ad', sessionId);
        remember('ad', click);
        adClickPending = click.clicked;
        adConfirmationClicked ||= click.clicked;
      }
      // Wait through disabled/loading buttons and slow closure. Once native
      // input was sent, do not keep clicking the same confirmation episode.
      continue;
    }
    adClickPending = false;
    // Failure to find a dialog alone is not evidence that the flow advanced.
    adDialogClosed = controls.previewVisible;
    previewObserved ||= controls.previewVisible;
    if (!controls.previewVisible || !controls.confirmationAvailable) {
      previewSamples = 0;
      const blocked = await blocker(webContents, state);
      if (blocked) return result('action_required', 'publish_blocked', `平台阻止发布：${blocked}`);
      continue;
    }
    // Require a stable, exposed phone preview after the ad dialog has closed.
    // The click helper checks this again immediately before native dispatch.
    if (++previewSamples < 2) continue;
    try {
      const click = await clickToutiaoPublishControl(webContents, 'confirmation', sessionId);
      remember('confirmation', click);
      confirmationClicked = click.clicked;
    } catch {
      // Dispatch may have reached Chromium even when its acknowledgement was
      // lost. Do not repeat a potentially successful final submission.
      return result('result_uncertain', 'toutiao_confirm_publish', 'TOUTIAO_CONFIRM_CLICK_UNCERTAIN: 确认发布点击回执异常，保留当前页面，请核对文章，禁止自动重发');
    }
    if (confirmationClicked) break;
    previewSamples = 0;
  }

  if (!confirmationClicked) {
    state = await pageStateWithRetry(webContents);
    const controls = await inspectToutiaoPublishControls(webContents, sessionId);
    remember('inspect', controls);
    if (controls.adDialogVisible) {
      adDialogObserved = true;
      adDialogClosed = false;
      return result('action_required', 'toutiao_ad_confirm', 'TOUTIAO_AD_CONFIRM_FAILED: “不投放广告”弹窗未能完成确认，已停止发布并保留当前页面');
    }
    return result('action_required', 'toutiao_preview', 'TOUTIAO_PREVIEW_NOT_READY: 未确认预览面板已显示且“确认发布”按钮可点击，已停止发布并保留当前页面');
  }

  // The final confirmation is dispatched at most once. Its presence or
  // disappearance is not itself evidence that the platform accepted the post.
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(1000);
    state = await pageStateWithRetry(webContents);
    if (isPublishSuccess('toutiao', state, title)) return result('success', 'success', '文章已提交并在作品管理页确认');
    const controls = await inspectToutiaoPublishControls(webContents, sessionId);
    remember('inspect', controls);
    if (controls.adDialogVisible) {
      adDialogObserved = true;
      adDialogClosed = false;
      return result('result_uncertain', 'toutiao_ad_confirm', 'TOUTIAO_AD_CONFIRM_AFTER_SUBMIT: 确认发布后仍出现广告确认弹窗，已保留当前页面，禁止自动重发');
    }
    const blocked = await blocker(webContents, state);
    if (blocked) return result('action_required', 'publish_blocked', `平台阻止发布：${blocked}`);
  }
  const remaining = await inspectToutiaoPublishControls(webContents, sessionId);
  remember('inspect', remaining);
  if (remaining.adDialogVisible || remaining.previewVisible) {
    adDialogClosed = !remaining.adDialogVisible;
    return result('result_uncertain', 'toutiao_confirm_publish', 'TOUTIAO_CONFIRM_PUBLISH_PENDING: 点击确认发布后仍停留在弹窗或预览面板，已保留当前页面，禁止自动重发');
  }
  const reconciliation = await reconcileToutiaoPublishedArticle(webContents, title);
  state = reconciliation.match ?? reconciliation.last ?? state;
  if (reconciliation.match) return result('success', 'management_reconcile', '已在头条作品管理页核验发布结果');
  return result('result_uncertain', 'result_check', '已复核头条作品管理页，但暂未找到匹配文章，停止自动重试');
}

interface ReconciliationResult {
  match: PageState | null;
  last: PageState | null;
}

async function reconcileToutiaoPublishedArticle(webContents: WebContents, title: string): Promise<ReconciliationResult> {
  let last: PageState | null = null;
  try {
    const current = await pageStateWithRetry(webContents);
    last = current;
    if (isPublishSuccess('toutiao', current, title)) return { match: current, last };

    if (!isToutiaoManagementPage(current)) {
      await webContents.loadURL(TOUTIAO_ARTICLES_URL);
    } else {
      webContents.reload();
    }
  } catch (error) {
    if (!isTransientPageReadError(error)) return { match: null, last };
  }

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await delay(attempt === 0 ? 1500 : 1000);
    try {
      const state = await pageStateWithRetry(webContents);
      last = state;
      if (isPublishSuccess('toutiao', state, title)) return { match: state, last };
    } catch (error) {
      if (!isTransientPageReadError(error)) return { match: null, last };
    }
  }
  return { match: null, last };
}

function isPenguinManagementPage(state: PageState): boolean {
  // The sidebar on the video asset page also contains “内容管理”.
  return /^https:\/\/om\.qq\.com\/(?:main\/management\/articleManage|article\/articleManage|main\/contentManage)\/?(?:[?#]|$)/i.test(state.url);
}

async function penguinImageDeclarationOpen(webContents: WebContents): Promise<boolean> {
  return webContents.executeJavaScript(`(() => {
    const dialogs = document.querySelectorAll('.omui-dialog-wrapper.open,[role="dialog"],[aria-modal="true"]');
    return [...dialogs].some(dialog => dialog.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      && !dialog.closest('[contenteditable=true]')
      && /AI生成声明/.test(dialog.innerText.replace(/\\s+/g, ''))
      && (dialog.querySelector('#ai_declaration_part_image') || dialog.innerText.includes('图片素材')));
  })()`);
}

// A similarly named test post or another row's review status cannot confirm this submission.
async function hasPenguinReceipt(webContents: WebContents, state: PageState, title: string): Promise<boolean> {
  if (!isPenguinManagementPage(state)) return false;
  return webContents.executeJavaScript(`(() => {
    if (location.href !== ${JSON.stringify(state.url)}) return false;
    const compact = text => text.replace(/\\s+/g, '');
    const expected = compact(${JSON.stringify(title)});
    const matches = [...document.querySelectorAll('a,span,div,p,td,h2,h3,h4')].filter(node =>
      node.getClientRects().length && compact(node.innerText) === expected
      && ![...node.children].some(child => compact(child.innerText || '') === expected));
    if (matches.length !== 1) return false;
    let row = matches[0].parentElement;
    for (let depth = 0; row && depth < 6; depth++, row = row.parentElement) {
      if (row.matches('main,body') || row.querySelectorAll('article,tr,[role="row"],[class*="article-title"]').length > 1) break;
      const statuses = row.innerText.split('\\n').map(s => s.trim()).filter(s => /^(已发布|加工中|处理中|发布中|审核中|待审核|未通过|发布失败|草稿)$/.test(s));
      if (statuses.length) return statuses.length === 1 && !/未通过|失败|草稿/.test(statuses[0]);
      if (row.matches('article,tr,li,[role="row"]')) break;
    }
    return false;
  })()`);
}

async function reconcilePenguinPublishedArticle(webContents: WebContents, title: string): Promise<ReconciliationResult> {
  let last: PageState | null = null;
  try {
    const current = await pageStateWithRetry(webContents);
    last = current;
    if (await hasPenguinReceipt(webContents, current, title)) return { match: current, last };

    if (!isPenguinManagementPage(current)) {
      await webContents.loadURL(PENGUIN_ARTICLES_URL);
    } else {
      webContents.reload();
    }
  } catch (error) {
    if (!isTransientPageReadError(error)) return { match: null, last };
  }

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await delay(attempt === 0 ? 1500 : 1000);
    try {
      const state = await pageStateWithRetry(webContents);
      last = state;
      if (await hasPenguinReceipt(webContents, state, title)) return { match: state, last };
    } catch (error) {
      if (!isTransientPageReadError(error)) return { match: null, last };
    }
  }
  return { match: null, last };
}

export function isPublishSuccess(platform: Platform, state: PageState, title: string): boolean {
  const hasTitle = compactTitle(state.text).includes(compactTitle(title));
  // Penguin's content-management list briefly labels a newly accepted article
  // “加工中” before it becomes “审核中” or “已发布”. It is an authoritative
  // post-submit state when the exact title is present on that management page.
  const positive = /发布成功|提交成功|审核中|待审核|已发布|发布中|加工中|处理中/.test(state.text);
  if (platform === 'zhihu') {
    try {
      const url = new URL(state.url);
      return url.hostname === 'zhuanlan.zhihu.com' && /^\/p\/\d+\/?$/.test(url.pathname);
    } catch { return false; }
  }
  if (platform === 'toutiao') {
    return isToutiaoManagementPage(state) && hasTitle && positive;
  }
  if (platform === 'baijia') return (!/publish|editor/.test(state.url) && hasTitle && positive) || /文章发布成功|发布成功|提交成功/.test(state.text);
  if (platform === 'penguin') return isPenguinManagementPage(state) && hasTitle && positive;
  if (platform === 'sohu') return !state.url.includes('addarticle') && hasTitle && positive;
  return !state.url.includes('article-publish') && hasTitle && positive;
}

export function isToutiaoManagementPage(state: Pick<PageState, 'url'>): boolean {
  return !state.url.includes('/graphic/publish')
    && /\/profile_v4\/(?:manage|content|graphic\/articles|articles)(?:[/?#]|$)/.test(state.url);
}

async function blocker(webContents: WebContents, state: PageState): Promise<string | null> {
  if (/(?:login|passport|signin)/i.test(state.url)) return '登录失效';

  const quota = [
    /今日[^。]{0,24}(?:次数已用完|达到上限|不能再发|剩余\s*0)/,
    /发布[^。]{0,24}(?:次数已用完|达到上限|超过上限)/,
  ].map((pattern) => state.text.match(pattern)?.[0]).find(Boolean);
  if (quota) return quota;

  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const pattern = /验证码|安全验证|滑块验证|扫码验证|账号异常|登录失效|请重新登录|标题不能为空|正文不能为空|请选择封面|请上传封面|请(?:先)?(?:选择|勾选)(?:创作声明|必选声明)|内容不符合规范|发布失败|提交失败/;
    const selectors = [
      '[role="dialog"]', '[role="alert"]', '[role="status"]',
      '[class*="toast"]', '[class*="Toast"]', '[class*="message"]', '[class*="Message"]',
      '[class*="notice"]', '[class*="Notice"]', '[class*="error"]', '[class*="Error"]'
    ].join(',');
    const candidate = [...document.querySelectorAll(selectors)].filter(visible).find((element) => {
      if (element.closest('[contenteditable="true"],.ProseMirror,.ql-editor,.public-DraftEditor-content')) return false;
      const text = normalize(element.textContent);
      return text.length > 0 && text.length <= 300 && pattern.test(text);
    });
    return candidate ? normalize(candidate.textContent).slice(0, 160) : null;
  })()`);
}

export async function publishFilledDraft(webContents: WebContents, platform: Platform, title: string, html = ''): Promise<PublishResult> {
  let contentMismatch: string | undefined;
  let toutiaoContent: ToutiaoContentDiagnostic | undefined;
  if (html && platform === 'toutiao') {
    const verification = await verifyToutiaoContent(webContents, title, html);
    if (!verification.check.titleFilled || !verification.check.bodyFilled || !verification.formatVerification.preserved) {
      contentMismatch = describeToutiaoContentMismatch(verification);
      toutiaoContent = { stage: 'before_publish', checks: [{ method: 'read', writePath: null, ...verification.check }] };
    }
  } else if (html && platform === 'penguin') {
    const verification = await readPenguinContent(webContents, title, html);
    if (!verification.titleFilled || verification.bodyVerificationSource !== 'editor' || !verification.formatVerification.preserved) {
      contentMismatch = '企鹅号标题、正文或正文图片数量与稿件不一致';
    }
  } else if (html && (platform === 'baijia' || platform === 'netease' || platform === 'zhihu')) {
    const verification = await verifyDraftContent(webContents, platform, title, html);
    if (!verification.matches) contentMismatch = `标题=${normalizeContent(verification.actual.title) === normalizeContent(title)}，正文长度=${verification.actual.body.length}/${verification.expectedBodyLength}`;
  }
  if (contentMismatch) {
    const state = await pageStateWithRetry(webContents);
    return {
      status: 'action_required', platform, title, stage: 'draft_verify',
      message: `DRAFT_CONTENT_NOT_STABLE: 发布前页面内容校验失败（${contentMismatch}），已停止发布`,
      ...(toutiaoContent ? { toutiaoContent, errorCode: 'DRAFT_CONTENT_NOT_STABLE' } : {}),
      url: state.url, pageText: state.text.slice(0, 1000), primaryClicked: false, confirmationClicked: false,
    };
  }
  if (platform === 'zhihu') return await publishZhihuDraft(webContents, title);
  const pendingImages = (state: PageState, primaryClicked: boolean, confirmationClicked: boolean): PublishResult => ({
    status: 'action_required', platform, title, stage: 'ai_declaration', errorCode: 'PENGUIN_IMAGE_DECLARATION_REQUIRED',
    message: '请在企鹅号“AI生成声明”弹窗中按实际来源勾选图片并提交。已保留当前页面，请勿重复发起发布。',
    url: state.url, pageText: state.text.slice(0, 1000), primaryClicked, confirmationClicked,
  });
  if (platform === 'penguin' && await penguinImageDeclarationOpen(webContents)) {
    return pendingImages(await pageStateWithRetry(webContents), false, false);
  }
  let beforeMouseDown: (() => Promise<boolean>) | undefined;
  let declarationIssue = '';
  if (platform === 'sohu') {
    const declaration = await ensureSohuDeclaration(webContents);
    if (!declaration.selected) {
      declarationIssue = declaration.found ? '未能选中该选项' : '无法定位唯一的可见选项';
    }
    // Scrolling back to the publish button may trigger another form render.
    beforeMouseDown = async () => {
      if ((await readSohuDeclaration(webContents)).selected) return true;
      declarationIssue = '发布前选中状态已失效';
      return false;
    };
  }
  const config = primaryConfig[platform];
  const primaryClicked = !declarationIssue && (platform === 'toutiao'
    ? await clickVisibleDom(webContents, config.texts, config.excludes, config.selector || 'button,[role="button"],li')
      || await clickVisible(webContents, config.texts, config.excludes, config.selector || 'button,[role="button"],li')
    : await clickVisible(webContents, config.texts, config.excludes, config.selector || 'button,[role="button"],li', false, beforeMouseDown));
  if (!primaryClicked) {
    const state = await pageStateWithRetry(webContents);
    if (declarationIssue) {
      return {
        status: 'action_required', platform, title, stage: 'ai_declaration', errorCode: 'SOHU_AI_DECLARATION_REQUIRED',
        message: `搜狐号创作声明检查失败，${declarationIssue}。尚未点击发布，请确认已勾选「含有AI生成内容」后再发布。`,
        url: state.url, pageText: state.text.slice(0, 1000), primaryClicked: false, confirmationClicked: false,
      };
    }
    return { status: 'action_required', platform, title, stage: 'publish_click', message: '未能定位或点击主发布按钮', url: state.url, pageText: state.text.slice(0, 1000), primaryClicked: false, confirmationClicked: false };
  }

  if (platform === 'toutiao') return await publishToutiaoAfterPrimary(webContents, title);

  let confirmationClicked = false;
  let neteasePreflightObserved = false;
  let neteaseSecondPublishClicked = false;
  let state = await pageStateWithRetry(webContents);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await delay(attempt === 0 ? 1500 : 1000);
    state = await pageStateWithRetry(webContents);
    if (platform === 'penguin' && await penguinImageDeclarationOpen(webContents)) {
      return pendingImages(state, primaryClicked, confirmationClicked);
    }
    if (platform === 'penguin' ? await hasPenguinReceipt(webContents, state, title) : isPublishSuccess(platform, state, title)) {
      return { status: 'success', platform, title, stage: 'success', message: '文章已提交并在发布结果页确认', url: state.url, pageText: state.text.slice(0, 1000), primaryClicked, confirmationClicked };
    }
    const blocked = await blocker(webContents, state);
    if (blocked) {
      return { status: 'action_required', platform, title, stage: 'publish_blocked', message: `平台阻止发布：${blocked}`, url: state.url, pageText: state.text.slice(0, 1000), primaryClicked, confirmationClicked };
    }
    if (platform === 'netease') {
      if (isNeteasePreflightRunning(state.text)) {
        neteasePreflightObserved = true;
        continue;
      }
      if (isNeteasePreflightComplete(state.text)) neteasePreflightObserved = true;
      const publishButtonAvailable = await hasVisibleButton(webContents, ['发布', '发布文章', '提交审核']);
      if (shouldContinueNeteaseAfterPreflight(
        state,
        neteasePreflightObserved,
        neteaseSecondPublishClicked,
        publishButtonAvailable,
      )) {
        neteaseSecondPublishClicked = await clickVisible(
          webContents,
          ['发布', '发布文章', '提交审核'],
          ['取消', '定时发布', '预览'],
          'button.primary_button,button,[role="button"]',
        );
        if (neteaseSecondPublishClicked) continue;
      }
      if (!confirmationClicked && /确认发布|确定发布|确认提交/.test(state.text)) {
        confirmationClicked = await clickVisible(
          webContents,
          ['确认发布', '确定发布', '确认提交'],
          ['取消'],
          'button,[role="button"]',
          true,
        );
      }
      continue;
    }
    if (!confirmationClicked) {
      confirmationClicked = await clickVisible(webContents, confirmTexts[platform], ['取消'], 'button,[role="button"],div,span', true);
      if (confirmationClicked) continue;
    }
  }
  const message = platform === 'netease'
    ? `网易号发布结果未确认（检测已观察=${neteasePreflightObserved}，第二阶段点击=${neteaseSecondPublishClicked}），已停止操作，禁止自动重发`
    : '点击发布后未检测到明确成功结果，已停止操作，禁止自动重发';
  if (platform === 'penguin') {
    if (await penguinImageDeclarationOpen(webContents)) return pendingImages(state, primaryClicked, confirmationClicked);
    const reconciliation = await reconcilePenguinPublishedArticle(webContents, title);
    if (reconciliation.match) {
      return { status: 'success', platform, title, stage: 'management_reconcile', message: '已在企鹅号作品管理页核验发布结果', url: reconciliation.match.url, pageText: reconciliation.match.text.slice(0, 1000), primaryClicked, confirmationClicked };
    }
    const evidenceState = reconciliation.last ?? state;
    const detail = isPenguinManagementPage(evidenceState) ? '企鹅号文章管理页未找到匹配回执' : '未能打开企鹅号文章管理页';
    return { status: 'result_uncertain', platform, title, stage: 'result_check', message: detail + '，请人工核对，禁止自动重发', url: evidenceState.url, pageText: evidenceState.text.slice(0, 1000), primaryClicked, confirmationClicked };
  }
  return { status: 'result_uncertain', platform, title, stage: 'result_check', message, url: state.url, pageText: state.text.slice(0, 1000), primaryClicked, confirmationClicked };
}

async function publishZhihuDraft(webContents: WebContents, title: string): Promise<PublishResult> {
  const sessionId = randomUUID();
  let primaryClicked = false;
  let confirmationClicked = false;
  let unknownClick: 'primary' | 'confirmation' | null = null;
  let confirmationReason: ZhihuPublishClick['reason'] = 'missing';
  const clickReasons: Record<ZhihuPublishClick['reason'], string> = {
    clicked: '按钮已触发', missing: '未找到可操作的新按钮', ambiguous: '存在多个候选按钮',
    covered: '按钮被其他页面元素遮挡', already_clicked: '按钮已触发，不重复点击',
    no_session: '页面已刷新，无法确认后续发布步骤',
  };
  let state = await pageStateWithRetry(webContents);
  const result = (status: PublishResult['status'], stage: string, message: string): PublishResult => ({
    status, platform: 'zhihu', title, stage, message, url: state.url,
    pageText: state.text.slice(0, 1000), primaryClicked, confirmationClicked,
  });
  const click = (phase: 'primary' | 'confirmation'): Promise<ZhihuPublishClick> => webContents.executeJavaScript(
    `(${clickZhihuPublishControl.toString()})(${JSON.stringify(sessionId)}, ${JSON.stringify(phase)})`, true,
  );
  const blocked = await blocker(webContents, state);
  if (blocked) return result('action_required', 'publish_blocked', `平台阻止发布：${blocked}`);
  try {
    const primary = await click('primary');
    if (!primary.clicked) {
      return result('action_required', 'publish_click', `ZHIHU_PUBLISH_CLICK_BLOCKED: 发布按钮未点击：${clickReasons[primary.reason]}，请检查页面`);
    }
    primaryClicked = true;
  } catch {
    // The renderer may navigate after activation but before returning its
    // acknowledgement. Never retry a click whose delivery is unknown.
    unknownClick = 'primary';
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await delay(attempt === 0 ? 1500 : 1000);
    try {
      state = await pageStateWithRetry(webContents);
      if (isPublishSuccess('zhihu', state, title)) return result('success', 'success', '文章已提交并在发布结果页确认');
      const blocked = await blocker(webContents, state);
      if (blocked) return result('action_required', 'publish_blocked', `平台阻止发布：${blocked}`);
      if (!confirmationClicked && !unknownClick) {
        try {
          const confirmation = await click('confirmation');
          confirmationReason = confirmation.reason;
          confirmationClicked = confirmation.clicked;
        } catch {
          unknownClick = 'confirmation';
        }
      }
    } catch {
      return result('result_uncertain', 'result_check', '知乎发布后页面读取或确认回执丢失，请核对原文章，禁止自动重发');
    }
  }
  if (unknownClick) return result('result_uncertain', 'result_check', `知乎${unknownClick === 'primary' ? '主发布' : '二次确认'}点击回执丢失，未确认发布结果，请核对原文章，禁止自动重发`);
  return result('result_uncertain', 'result_check', confirmationClicked
    ? '知乎主发布和二次确认按钮均已触发，但未确认发布结果，请核对原文章，禁止自动重发'
    : `知乎主发布按钮已触发，但未确认发布结果；后续确认：${clickReasons[confirmationReason]}，请核对原草稿及发布设置，禁止自动重发`);
}
