import type { WebContents } from 'electron';
import { contentMatchesExpected } from './content-verification.js';
import { resumeVisibleDraft } from './editor-draft.js';
import { fillArticleCover, type ArticleCoverResult } from './article-cover.js';
import { renderArticleDocument, type ArticleDocument } from '../shared/article-document.js';
import { ensureSohuBodyImageEditor, prepareSohuBody, uploadSohuBodyImages, verifySohuBodyImages } from './sohu-body-images.js';

const PUBLISH_URL = 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addarticle?contentStatus=1';

export interface SohuDraftFillResult extends ArticleCoverResult {
  titleFilled: boolean;
  bodyFilled: boolean;
  bodyVerificationSource: 'editor' | 'page' | 'none';
  title: string;
  bodyTextLength: number;
  formatVerification: {
    expected: { headings: number; lists: number; quotes: number; dividers: number; images: number };
    actual: { headings: number; lists: number; quotes: number; dividers: number; images: number };
    preserved: boolean;
    degradedBlocks: string[];
  };
  summaryClicked: boolean;
  summaryGenerated: boolean;
  summaryUnavailable: boolean;
  aiContentFound: boolean;
  aiContentSelected: boolean;
  bodyImagesUploaded: number;
  publishButtonDetected: boolean;
  url: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

const SOHU_AI_DECLARATION_LABEL = '含有AI生成内容';

function aiDeclarationStateScript(scroll = false): string {
  return `(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => { const rect = element.getBoundingClientRect(); const style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'; })();
    const text = [...document.querySelectorAll('label.el-radio')].filter(visible).find((element) => normalize(element.textContent) === ${JSON.stringify(SOHU_AI_DECLARATION_LABEL)});
    const root = text;
    if (!(root instanceof HTMLElement)) return { found: false, selected: false, point: null, label: '' };
    const input = root.matches('input[type="radio"]') ? root : root.querySelector('input[type="radio"]');
    const selected = (input instanceof HTMLInputElement && input.checked) || root.getAttribute('aria-checked') === 'true' || /(?:^|\\s)(?:is-checked|checked|selected|active)(?:\\s|$)/.test(String(root.className || ''));
    if (${scroll}) root.scrollIntoView({ block: 'center', inline: 'nearest' });
    const target = root.querySelector('.el-radio__inner') || root;
    const rect = target.getBoundingClientRect();
    return { found: true, selected, point: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }, label: normalize(text?.textContent) };
  })()`;
}

export function buildSohuAiDeclarationStateScriptForTest(scroll = false): string {
  return aiDeclarationStateScript(scroll);
}

async function clickPoint(webContents: WebContents, point: { x: number; y: number }): Promise<void> {
  const x = Math.round(point.x);
  const y = Math.round(point.y);
  webContents.sendInputEvent({ type: 'mouseMove', x, y });
  await delay(120);
  webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

/**
 * Sohu serves more than one editor tree. Keep discovery, writing and reading
 * in one script so a Vue/Quill/iframe variation cannot produce a false failure.
 */
function contentScript(title: string, html: string, write: boolean): string {
  return `(async () => {
    const normalize = (value) => String(value || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
    const contentMatchesExpected = ${contentMatchesExpected.toString()};
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const documents = [];
    const collect = (current, depth = 0) => {
      if (!current || documents.includes(current) || depth > 2) return;
      documents.push(current);
      for (const frame of current.querySelectorAll('iframe')) {
        try { if (frame.contentDocument) collect(frame.contentDocument, depth + 1); } catch {}
      }
      // Some Sohu deployments mount the editor inside a shadow root. Walk
      // open roots so the same title/body discovery works across deployments.
      for (const host of current.querySelectorAll('*')) {
        try { if (host.shadowRoot) collect(host.shadowRoot, depth + 1); } catch {}
      }
    };
    collect(document);
    const isElement = (element) => Boolean(element && typeof element.getBoundingClientRect === 'function' && element.ownerDocument);
    const isInput = (element) => isElement(element) && element.tagName === 'INPUT';
    const isTextarea = (element) => isElement(element) && element.tagName === 'TEXTAREA';
    const visible = (element) => isElement(element) && (() => {
      const rect = element.getBoundingClientRect();
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const meta = (element) => normalize([element?.getAttribute?.('placeholder'), element?.getAttribute?.('data-placeholder'), element?.getAttribute?.('aria-label'), element?.getAttribute?.('title'), element?.className].join(' '));
    const candidates = documents.flatMap((current) => [...current.querySelectorAll('input,textarea,[contenteditable="true"],[role="textbox"],.ql-editor,.ProseMirror,.article-editor,[data-editor]')]).filter(visible);
    for (const current of documents.slice(1)) if (isElement(current.body) && visible(current.body) && !candidates.includes(current.body)) candidates.push(current.body);
    const titleElement = candidates.map((element) => ({ element, score: (meta(element).includes('标题') ? 500 : 0) + (isInput(element) || isTextarea(element) ? 100 : 0) }))
      .sort((left, right) => right.score - left.score)[0]?.element || null;
    const holder = document.createElement('div'); holder.innerHTML = ${JSON.stringify(html)};
    const expectedBody = normalize(holder.innerText || holder.textContent || '');
    const countStructure = (root) => ({ headings: root.querySelectorAll('h2,h3').length, lists: root.querySelectorAll('ul,ol').length, quotes: root.querySelectorAll('blockquote').length, dividers: root.querySelectorAll('hr').length, images: root.querySelectorAll('img').length });
    const expectedStructure = countStructure(holder);
    const readValues = (element) => {
      const values = isInput(element) || isTextarea(element) ? [element.value] : [element.innerText, element.textContent];
      const container = element.closest?.('.ql-container'); const view = element.ownerDocument?.defaultView || window;
      let quill = element.__quill || container?.__quill;
      try { quill ||= view.Quill?.find?.(element) || view.Quill?.find?.(container); } catch {}
      try { if (typeof quill?.getText === 'function') values.push(quill.getText()); } catch {}
      return values.map(normalize).filter(Boolean);
    };
    const bodyCandidates = candidates.filter((element) => element !== titleElement).map((element) => {
      const values = readValues(element);
      const explicitEditor = element.matches('.ql-editor,.ProseMirror,.article-editor,[data-editor],[data-placeholder*="正文"]') || Boolean(element.closest?.('.ql-container,.article-editor')) || element.ownerDocument !== document;
      const score = (explicitEditor ? 600 : 0) + (meta(element).includes('正文') ? 350 : 0) + (meta(element).toLowerCase().includes('editor') ? 150 : 0) + (element.getBoundingClientRect().height > 160 ? 120 : 0) + (values.some((value) => contentMatchesExpected(value, expectedBody)) ? 1000 : 0);
      return { element, values, score };
    }).sort((left, right) => right.score - left.score);
    const bodyElement = bodyCandidates[0]?.element || null;
    const dispatchChanges = (element, value, inputType = 'insertReplacementText') => {
      const view = element.ownerDocument?.defaultView || window;
      try { element.dispatchEvent(new view.InputEvent('input', { bubbles: true, inputType, data: value })); } catch { element.dispatchEvent(new view.Event('input', { bubbles: true })); }
      element.dispatchEvent(new view.Event('change', { bubbles: true })); element.dispatchEvent(new view.Event('blur', { bubbles: true }));
    };
    const setValue = (element, value) => {
      const view = element.ownerDocument?.defaultView || window;
      const prototype = isTextarea(element) ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) setter.call(element, value); else element.value = value;
      dispatchChanges(element, value);
    };
    if (${write}) {
      if (isInput(titleElement) || isTextarea(titleElement)) setValue(titleElement, ${JSON.stringify(title)});
      else if (isElement(titleElement)) { titleElement.replaceChildren(titleElement.ownerDocument.createTextNode(${JSON.stringify(title)})); dispatchChanges(titleElement, ${JSON.stringify(title)}); }
      if (isInput(bodyElement) || isTextarea(bodyElement)) setValue(bodyElement, expectedBody);
      else if (isElement(bodyElement)) {
        bodyElement.scrollIntoView({ block: 'center', inline: 'nearest' }); bodyElement.focus({ preventScroll: true });
        const container = bodyElement.closest?.('.ql-container'); const view = bodyElement.ownerDocument?.defaultView || window;
        let quill = bodyElement.__quill || container?.__quill; try { quill ||= view.Quill?.find?.(bodyElement) || view.Quill?.find?.(container); } catch {}
        let editorApiWrote = false;
        try { if (typeof quill?.clipboard?.dangerouslyPasteHTML === 'function') { quill.setText?.(''); quill.clipboard.dangerouslyPasteHTML(0, ${JSON.stringify(html)}, 'api'); editorApiWrote = true; } } catch {}
        if (!editorApiWrote) {
          const root = bodyElement.closest?.('.article-container') || bodyElement.closest?.('.container-section')?.parentElement;
          const articleComponent = root?.__vue__; const editorComponent = bodyElement.parentElement?.parentElement?.__vue__;
          try {
            if (typeof articleComponent?.setEditorContent === 'function') { articleComponent.setEditorContent(${JSON.stringify(html)}); articleComponent.content = ${JSON.stringify(html)}; editorApiWrote = true; }
            else if (typeof editorComponent?.setHTML === 'function') { editorComponent.setHTML(${JSON.stringify(html)}); editorApiWrote = true; }
          } catch {}
        }
        await pause(180);
        if (!readValues(bodyElement).some((value) => contentMatchesExpected(value, expectedBody))) bodyElement.innerHTML = ${JSON.stringify(html)};
        dispatchChanges(bodyElement, expectedBody, 'insertFromPaste');
      }
      await pause(350);
    }
    const actualTitle = normalize(isInput(titleElement) || isTextarea(titleElement) ? titleElement.value : titleElement?.textContent);
    const actualBodies = bodyCandidates.flatMap(({ element }) => readValues(element));
    const pageBodies = documents.map((current) => normalize(current.body?.innerText || current.body?.textContent || ''));
    const editorMatch = actualBodies.some((body) => contentMatchesExpected(body, expectedBody));
    const pageMatch = pageBodies.some((body) => contentMatchesExpected(body, expectedBody));
    const bodyVerificationSource = editorMatch ? 'editor' : pageMatch ? 'page' : 'none';
    const actualBody = [...actualBodies].sort((left, right) => right.length - left.length)[0] || '';
    const actualStructure = isElement(bodyElement) ? countStructure(bodyElement) : { headings: 0, lists: 0, quotes: 0, dividers: 0, images: 0 };
    const labels = { headings: '小标题', lists: '列表', quotes: '引用', dividers: '分隔线', images: '正文图片' };
    const degradedBlocks = Object.keys(expectedStructure).filter((key) => actualStructure[key] < expectedStructure[key]).map((key) => labels[key]);
    if (bodyVerificationSource !== 'editor' && degradedBlocks.length === 0 && Object.values(expectedStructure).some(Boolean)) degradedBlocks.push('编辑器结构无法确认');
    return { titleFilled: actualTitle === normalize(${JSON.stringify(title)}), bodyFilled: bodyVerificationSource === 'editor', bodyVerificationSource, title: actualTitle, bodyTextLength: actualBody.length, formatVerification: { expected: expectedStructure, actual: actualStructure, preserved: degradedBlocks.length === 0, degradedBlocks }, editorFound: Boolean(titleElement && bodyElement), documentCount: documents.length, bodyCandidateCount: bodyCandidates.length };
  })()`;
}

export function buildSohuContentScriptForTest(title: string, html: string, write = false): string {
  return contentScript(title, html, write);
}

export async function ensureSohuEditor(webContents: WebContents, timeoutMs = 120_000): Promise<void> {
  if (!webContents.getURL().includes('/contentManagement/news/addarticle')) await webContents.loadURL(PUBLISH_URL);
  const deadline = Date.now() + timeoutMs;
  let streak = 0;
  let resumeAttempted = false;
  let entryAttempts = 0;
  let directNavigationAttempted = false;
  let nextEntryAttemptAt = 0;
  while (Date.now() < deadline) {
    let state: { ready: boolean; loginBlocked: boolean; unknownLoginError: boolean; accountNotApproved: boolean; blocking: boolean };
    try {
      state = await webContents.executeJavaScript(`(() => {
      const visible = (element) => Boolean(element && typeof element.getBoundingClientRect === 'function' && (() => { const rect = element.getBoundingClientRect(); const view = element.ownerDocument?.defaultView || window; const style = view.getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'; })());
      const text = String(document.body?.innerText || '');
      const blocking = [...document.querySelectorAll('[role="dialog"],.tcaptcha-transform,.verify-box')].filter(visible).some((element) => /验证码|安全验证|拖动下方滑块完成拼图|风险验证/.test(String(element.textContent || '')));
      const unknownLoginError = /发生未知错误/.test(text) && /(?:mobilenum|手机号|手机验证码|登录\/注册)/i.test(text + ' ' + location.href);
      const accountNotApproved = /(?:申请的搜狐号|搜狐号).{0,30}(?:未通过审核|审核未通过)|重新选择注册类型|修改注册信息/.test(text);
      // The Sohu publish editor is in the main document. Avoid traversing its
      // cross-origin captcha iframe here; some Chromium builds reject that
      // access while the captcha is still initializing and abort the whole
      // readiness script.
       const editables = [...document.querySelectorAll('input,textarea,[contenteditable="true"],[role="textbox"]')].filter(visible);
       const loginBlocked = /请登录后继续|登录后发布|扫码登录|重新登录|登录\/注册|账号登录|手机号登录|短信验证码/.test(text) || /login|passport/i.test(location.href);
       return { ready: editables.length >= 2, loginBlocked, unknownLoginError, accountNotApproved, blocking };
      })()`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Sohu sometimes aborts a readiness probe while its Vue editor is
      // repainting. The content script performs the authoritative editor
      // discovery and verification, so let it make the final decision on the
      // already loaded publish URL.
      if (webContents.getURL().includes('/contentManagement/news/addarticle')) {
        state = { ready: true, loginBlocked: false, unknownLoginError: false, accountNotApproved: false, blocking: false };
      } else {
        throw new Error(`SOHU_EDITOR_STATE_SCRIPT_FAILED: ${message}`);
      }
    }
    if (state.loginBlocked) throw new Error('SOHU_LOGIN_REQUIRED: 请在桌面端完成搜狐号登录');
    if (state.unknownLoginError) throw new Error('SOHU_LOGIN_UNKNOWN_ERROR: 搜狐登录接口返回“发生未知错误”，请重新完成图形验证码和短信验证码；若仍失败，请先在搜狐号处理账号审核状态');
    if (state.blocking) throw new Error('SOHU_VERIFICATION_REQUIRED: 搜狐号显示了可见验证码或安全验证');
    if (state.accountNotApproved) throw new Error('SOHU_ACCOUNT_NOT_APPROVED: 当前搜狐号未通过审核，请在搜狐号修改注册信息或重新选择注册类型后再填充');
    streak = state.ready ? streak + 1 : 0;
    if (streak >= 3 && !resumeAttempted) {
      resumeAttempted = true;
      let resumed: boolean;
      try {
        resumed = await resumeVisibleDraft(webContents);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`SOHU_DRAFT_RESUME_FAILED: ${message}`);
      }
      if (resumed) {
        // 恢复已有草稿会替换搜狐的 Vue/Quill 编辑器实例，等待新实例稳定后再写入。
        streak = 0;
        await delay(1_500);
        continue;
      }
    }
    if (streak >= 3) return;

    const currentUrl = webContents.getURL();
    if (!currentUrl.includes('/contentManagement/news/addarticle') && Date.now() >= nextEntryAttemptAt) {
      const point = await webContents.executeJavaScript(`(() => {
        const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const visible = (element) => element instanceof HTMLElement && (() => { const rect = element.getBoundingClientRect(); const style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none'; })();
        const target = [...document.querySelectorAll('button,a,[role="button"],li')].filter(visible).find((element) => normalize(element.textContent) === '发布内容');
        if (!(target instanceof HTMLElement)) return null;
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`).catch(() => null);
      if (point && entryAttempts < 3) {
        await clickPoint(webContents, point);
        entryAttempts += 1;
        nextEntryAttemptAt = Date.now() + 3_000;
        await delay(900);
        continue;
      }
      if (!directNavigationAttempted) {
        directNavigationAttempted = true;
        try {
          await webContents.loadURL(PUBLISH_URL);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/ERR_ABORTED \(-3\)/.test(message)) throw error;
        }
        await delay(700);
        continue;
      }
    }
    await delay(700);
  }
  throw new Error('SOHU_EDITOR_NOT_READY: 搜狐号编辑器 120 秒内未就绪');
}

async function fillContent(webContents: WebContents, title: string, html: string): Promise<{ titleFilled: boolean; bodyFilled: boolean; bodyVerificationSource: 'editor' | 'page' | 'none'; title: string; bodyTextLength: number; formatVerification: SohuDraftFillResult['formatVerification'] }> {
  await webContents.executeJavaScript(contentScript(title, html, true));
  await delay(900);
  let result = await webContents.executeJavaScript(contentScript(title, html, false));
  for (let attempt = 0; attempt < 15 && (!result.titleFilled || !result.bodyFilled || !result.formatVerification.preserved); attempt += 1) {
    await delay(600 + Math.min(attempt, 6) * 150);
    result = await webContents.executeJavaScript(contentScript(title, html, false));
  }
  // The Vue editor can replace its DOM after the first mount. Give it one
  // bounded readiness pass before reporting both fields as missing.
  if (!result.titleFilled && !result.bodyFilled) {
    await delay(1_000);
    await ensureSohuEditor(webContents, 20_000);
    await webContents.executeJavaScript(contentScript(title, html, true));
    await delay(900);
    result = await webContents.executeJavaScript(contentScript(title, html, false));
  }
  return result;
}

async function sohuFillDiagnostics(webContents: WebContents): Promise<Record<string, unknown>> {
  try {
    return await webContents.executeJavaScript(`(() => {
      const visible = (element) => element instanceof HTMLElement && (() => { const rect = element.getBoundingClientRect(); const style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'; })();
      const text = String(document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
      const fields = [...document.querySelectorAll('input,textarea,[contenteditable="true"],[role="textbox"]')].filter(visible);
      const editors = [...document.querySelectorAll('.ql-editor,.ProseMirror,.article-editor,[data-editor],[contenteditable="true"]')].filter(visible);
      return {
        platform: 'sohu', url: location.href, pageTitle: document.title,
        visibleFieldCount: fields.length, editorCandidateCount: editors.length,
        loginVisible: /请登录后继续|登录后发布|扫码登录|重新登录|登录\\/注册|账号登录|手机号登录|短信验证码/.test(text),
      };
    })()`);
  } catch {
    return { platform: 'sohu', url: webContents.getURL() };
  }
}

async function applyOptionalSettings(webContents: WebContents): Promise<{ summaryClicked: boolean; summaryGenerated: boolean; summaryUnavailable: boolean; aiContentFound: boolean; aiContentSelected: boolean }> {
  let ai = await webContents.executeJavaScript(aiDeclarationStateScript(true));
  for (let attempt = 0; ai.found && !ai.selected && attempt < 3; attempt += 1) {
    await delay(350 + attempt * 250);
    ai = await webContents.executeJavaScript(aiDeclarationStateScript(true));
    if (ai.selected) break;
    if (ai.point) await clickPoint(webContents, ai.point);
    await delay(700 + attempt * 300);
    ai = await webContents.executeJavaScript(aiDeclarationStateScript(false));
  }
  return { summaryClicked: false, summaryGenerated: false, summaryUnavailable: false, aiContentFound: ai.found, aiContentSelected: ai.selected };
}

export async function fillSohuDraft(webContents: WebContents, document: ArticleDocument, coverPath = ''): Promise<SohuDraftFillResult> {
  const { title } = document;
  const rendered = renderArticleDocument(document, 'sohu');
  const prepared = prepareSohuBody(document);
  const initialHtml = prepared.images.length ? renderArticleDocument(prepared.document, 'sohu').html : rendered.html;
  try {
    await ensureSohuEditor(webContents);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^[A-Z][A-Z0-9_]+:/.test(message)) throw error;
    throw new Error(`SOHU_EDITOR_STAGE_FAILED: ${message}`);
  }
  let content: Awaited<ReturnType<typeof fillContent>>;
  if (prepared.images.length) await ensureSohuBodyImageEditor(webContents);
  try {
    content = await fillContent(webContents, title, initialHtml);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`SOHU_CONTENT_SCRIPT_FAILED: ${message}`);
  }
  if (!content.titleFilled || !content.bodyFilled) {
    const error = new Error(`SOHU_CONTENT_FILL_FAILED: title=${content.titleFilled}, body=${content.bodyFilled}`) as Error & { details?: Record<string, unknown> };
    error.details = await sohuFillDiagnostics(webContents);
    throw error;
  }
  if (!content.formatVerification.preserved) throw new Error(`SOHU_FORMAT_DEGRADED: 搜狐号编辑器未保留${content.formatVerification.degradedBlocks.join('、')}`);
  const uploaded = await uploadSohuBodyImages(webContents, prepared.images);
  await delay(1_000);
  const beforeSettings = await webContents.executeJavaScript(contentScript(title, rendered.html, false));
  if (!beforeSettings.titleFilled || !beforeSettings.bodyFilled) throw new Error(`SOHU_CONTENT_NOT_STABLE_BEFORE_SETTINGS: title=${beforeSettings.titleFilled}, body=${beforeSettings.bodyFilled}`);
  if (!beforeSettings.formatVerification.preserved) throw new Error(`SOHU_FORMAT_DEGRADED: 搜狐号编辑器未保留${beforeSettings.formatVerification.degradedBlocks.join('、')}`);
  const optional = await applyOptionalSettings(webContents);
  const cover = await fillArticleCover(webContents, 'sohu', coverPath);
  const stableContent = await webContents.executeJavaScript(contentScript(title, rendered.html, false));
  if (!stableContent.titleFilled || !stableContent.bodyFilled) throw new Error(`SOHU_CONTENT_NOT_STABLE: title=${stableContent.titleFilled}, body=${stableContent.bodyFilled}`);
  if (!stableContent.formatVerification.preserved) throw new Error(`SOHU_FORMAT_DEGRADED: 搜狐号编辑器未保留${stableContent.formatVerification.degradedBlocks.join('、')}`);
  const finalState = await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim(); const visible = (element) => element instanceof HTMLElement && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
    const publishButtonDetected = [...document.querySelectorAll('li.publish-report-btn,li[report-attr],button,[role="button"]')].filter(visible).some((element) => { const text = normalize(element.textContent); return text === '发布' && !text.includes('定时发布') && !element.hasAttribute('disabled'); });
    const ai = [...document.querySelectorAll('label.el-radio')].filter(visible).find((element) => normalize(element.textContent) === ${JSON.stringify(SOHU_AI_DECLARATION_LABEL)}); if (ai instanceof HTMLElement) ai.scrollIntoView({ block: 'center' });
    return { publishButtonDetected, url: location.href };
  })()`);
  await delay(500);
  await verifySohuBodyImages(webContents, prepared.images, uploaded, rendered.structuralExpectations.images);
  return { ...content, ...stableContent, ...optional, ...cover, ...finalState, bodyImagesUploaded: uploaded.length };
}
