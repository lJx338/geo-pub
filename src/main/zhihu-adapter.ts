import type { WebContents } from 'electron';
import { fillZhihuTopics, type ZhihuTopicsResult } from './zhihu-topics.js';
import { fillArticleCover, type ArticleCoverResult } from './article-cover.js';
import { closeZhihuBodyImageDialog, insertZhihuBodyImage, verifyZhihuBodyImages, zhihuDraftBodyText } from './zhihu-body-images.js';

const PUBLISH_URL = 'https://zhuanlan.zhihu.com/write';
const TITLE_SELECTOR = 'textarea[placeholder*="请输入标题"]';
const BODY_SELECTOR = '.public-DraftEditor-content[contenteditable="true"][role="textbox"],.public-DraftEditor-content[contenteditable="true"]';

export interface ZhihuDraftFillResult extends ZhihuTopicsResult, ArticleCoverResult {
  titleFilled: boolean;
  bodyFilled: boolean;
  title: string;
  bodyTextLength: number;
  bodyExpectedLength: number;
  draftWordCount: number;
  draftStateVerified: boolean;
  draftVerificationSource: ZhihuDraftVerificationSource;
  formatVerification: FormatVerification;
  bodyImagesUploaded: number;
  publishSettingsOpened: boolean;
  aiDeclarationFound: boolean;
  aiDeclarationSelected: boolean;
  publishButtonDetected: boolean;
  url: string;
}

type FormatVerification = {
  expected: FormatCounts;
  actual: FormatCounts;
  preserved: boolean;
  degradedBlocks: string[];
};

type FormatCounts = { headings: number; lists: number; quotes: number; dividers: number; images: number };
export type ZhihuDraftVerificationSource = 'word_count' | 'stable_editor' | 'none';

export function verifyZhihuDraftState(input: {
  titleFilled: boolean;
  bodyFilled: boolean;
  stableSamples: number;
  wordCount: number;
  expectedTextLength: number;
}): { verified: boolean; source: ZhihuDraftVerificationSource } {
  if (!input.titleFilled || !input.bodyFilled) return { verified: false, source: 'none' };
  const wordCountThreshold = Math.max(1, Math.floor(input.expectedTextLength * 0.6));
  if (input.wordCount >= wordCountThreshold) return { verified: true, source: 'word_count' };
  if (input.stableSamples >= 3) return { verified: true, source: 'stable_editor' };
  return { verified: false, source: 'none' };
}
type ZhihuInputBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string; level: 2 | 3 }
  | { type: 'list'; items: string[]; ordered: boolean }
  | { type: 'quote'; text: string }
  | { type: 'image'; source: string }
  | { type: 'divider' };

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

export function normalizeZhihuEditorText(value: unknown): string {
  return String(value || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function withDebugger<T>(webContents: WebContents, task: () => Promise<T>): Promise<T> {
  const debuggerApi = webContents.debugger;
  const attachedHere = !debuggerApi.isAttached();
  if (attachedHere) debuggerApi.attach('1.3');
  try {
    return await task();
  } finally {
    if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
  }
}

async function cdpClick(webContents: WebContents, point: { x: number; y: number }): Promise<void> {
  await withDebugger(webContents, async () => {
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  });
}

async function cdpEscape(webContents: WebContents): Promise<void> {
  await withDebugger(webContents, async () => {
    await webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  });
}

export async function ensureZhihuEditorInputFocus(webContents: WebContents): Promise<void> {
  const inspectCaret = `(() => {
    const normalize = ${normalizeZhihuEditorText.toString()};
    const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
    if (!(body instanceof HTMLElement) || !body.isContentEditable) return { ready: false, restore: false };
    const selection = window.getSelection();
    const inEditor = Boolean(selection?.anchorNode && selection.focusNode
      && body.contains(selection.anchorNode) && body.contains(selection.focusNode) && selection.isCollapsed);
    const focused = document.activeElement === body || body.contains(document.activeElement);
    let atEnd = false;
    if (inEditor) {
      const blocks = body.querySelectorAll('[data-block="true"]');
      let endBlock = blocks[blocks.length - 1];
      if (!endBlock) {
        endBlock = body.lastElementChild || body;
        while (endBlock.lastElementChild && endBlock.lastElementChild.tagName !== 'BR') endBlock = endBlock.lastElementChild;
        if (endBlock.tagName === 'HR') endBlock = body;
      }
      const remaining = document.createRange();
      remaining.selectNodeContents(body);
      remaining.setStart(selection.focusNode, selection.focusOffset);
      atEnd = endBlock.contains(selection.focusNode) && !normalize(remaining.toString());
    }
    if (!focused) body.focus({ preventScroll: true });
    return { ready: document.activeElement === body || body.contains(document.activeElement), restore: !focused || !inEditor || !atEnd };
  })()`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const state = await webContents.executeJavaScript(inspectCaret);
    if (state.ready) {
      if (!state.restore) return;
      // Draft.js needs a Chromium selection change, not just a DOM Range.
      // This fill appends blocks to an empty editor; resume at its end so a
      // recovered caret cannot overwrite or reorder earlier paragraphs.
      await withDebugger(webContents, async () => {
        const key = process.platform === 'darwin' ? 'ArrowDown' : 'End';
        const modifiers = process.platform === 'darwin' ? 4 : 2;
        const windowsVirtualKeyCode = process.platform === 'darwin' ? 40 : 35;
        await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode, modifiers, commands: ['moveToEndOfDocument'],
        });
        await webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode, modifiers });
      });
      const restored = await webContents.executeJavaScript(inspectCaret);
      if (restored.ready && !restored.restore) return;
    }
    await delay(120);
  }
  throw new Error('ZHIHU_EDITOR_FOCUS_LOST: 无法恢复知乎正文输入光标，已停止以避免覆盖已填写内容');
}

export async function waitForEditorCommit(webContents: WebContents, expectedText = '', timeoutMs = 12_000): Promise<void> {
  const expected = normalizeZhihuEditorText(expectedText).replace(/[\s\-•·]/g, '');
  const deadline = Date.now() + timeoutMs;
  let previous = '';
  let stableSamples = 0;
  while (Date.now() < deadline) {
    const state = await webContents.executeJavaScript(`(() => {
      const normalize = ${normalizeZhihuEditorText.toString()};
      const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
      if (!(body instanceof HTMLElement)) return { ready: false, focused: false, selectionInEditor: false, text: '' };
      const active = document.activeElement;
      const selection = window.getSelection();
      const selectionInEditor = Boolean(selection?.anchorNode && selection.focusNode
        && body.contains(selection.anchorNode) && body.contains(selection.focusNode) && selection.isCollapsed);
      return {
        ready: true,
        focused: active === body || body.contains(active),
        selectionInEditor,
        text: normalize(body.innerText || body.textContent || '').replace(/[\\s\\-•·]/g, ''),
      };
    })()`);
    // A toolbar can retain focus after the editor has committed the text.
    // Restore the caret without replaying input or duplicating the paragraph.
    if (state.ready && (!state.focused || !state.selectionInEditor)) {
      await ensureZhihuEditorInputFocus(webContents);
      stableSamples = 0;
      previous = state.text;
      await delay(120);
      continue;
    }
    const hasExpectedText = !expected || String(state.text).includes(expected);
    stableSamples = state.focused && state.selectionInEditor && hasExpectedText && state.text === previous ? stableSamples + 1 : 0;
    if (stableSamples >= 2) return;
    previous = state.text;
    await delay(120);
  }
  throw new Error('ZHIHU_EDITOR_COMMIT_TIMEOUT: 知乎正文未确认完整写入，已停止以避免发布不完整内容');
}

async function waitForEditorEmpty(webContents: WebContents, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let stableSamples = 0;
  while (Date.now() < deadline) {
    const empty = await webContents.executeJavaScript(`(() => {
      const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
      return body instanceof HTMLElement && !body.querySelector('img,hr,video,audio,iframe')
        && !String(body.innerText || body.textContent || '').replace(/[\\u200b-\\u200d\\ufeff]/g, '').trim();
    })()`);
    stableSamples = empty ? stableSamples + 1 : 0;
    if (stableSamples >= 3) return;
    await delay(120);
  }
  throw new Error('ZHIHU_CLEAR_FAILED: 旧正文未清空，已停止以避免内容追加');
}

// Use Chromium editing commands so Draft.js receives native input events.
// Never send Backspace until the selection is confined to the complete body.
export async function clearZhihuEditor(webContents: WebContents): Promise<void> {
  await withDebugger(webContents, async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const point = await webContents.executeJavaScript(`(() => {
        window.getSelection()?.removeAllRanges();
        const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
        if (!(body instanceof HTMLElement) || !body.isContentEditable) return null;
        body.scrollIntoView({ block: 'start', inline: 'nearest' });
        const rect = body.getBoundingClientRect();
        const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
        const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
        if (right - left < 4 || bottom - top < 4) return null;
        // Long articles can extend far outside the viewport; hit-test only
        // visible points and reject toolbars, assistants and overlay dialogs.
        for (const fy of [0.25, 0.5, 0.75]) {
          for (const fx of [0.25, 0.5, 0.75]) {
            const x = left + (right - left) * fx, y = top + (bottom - top) * fy;
            const hit = document.elementFromPoint(x, y);
            if (hit instanceof HTMLElement && body.contains(hit) && hit.isContentEditable
              && hit.closest('[contenteditable="true"]') === body) return { x, y };
          }
        }
        return null;
      })()`);
      if (point) {
        await cdpClick(webContents, point);
        const focused = await webContents.executeJavaScript(`(() => {
          const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
          if (!(body instanceof HTMLElement)) return false;
          body.focus({ preventScroll: true });
          const selection = window.getSelection();
          return (document.activeElement === body || body.contains(document.activeElement))
            && Boolean(selection?.anchorNode && selection.focusNode
              && body.contains(selection.anchorNode) && body.contains(selection.focusNode));
        })()`);
        if (focused) {
          const modifiers = process.platform === 'darwin' ? 4 : 2;
          await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
            type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers, commands: ['selectAll'],
          });
          await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers,
          });
          const safe = await webContents.executeJavaScript(`(() => {
            const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
            const selection = window.getSelection();
            if (!(body instanceof HTMLElement) || !body.isContentEditable
              || !(document.activeElement === body || body.contains(document.activeElement))
              || !selection || selection.rangeCount !== 1
              || !body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) return false;
            const range = selection.getRangeAt(0);
            const before = document.createRange(); before.selectNodeContents(body);
            before.setEnd(range.startContainer, range.startOffset);
            const after = document.createRange(); after.selectNodeContents(body);
            after.setStart(range.endContainer, range.endOffset);
            const hasContent = (fragment) => Boolean(String(fragment.textContent || '').replace(/[\\u200b-\\u200d\\ufeff]/g, '').trim()
              || fragment.querySelector('img,hr,video,audio,iframe,[contenteditable="false"]'));
            return !hasContent(before.cloneContents()) && !hasContent(after.cloneContents());
          })()`);
          if (safe) {
            await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
              type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, commands: ['deleteBackward'],
            });
            await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
              type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
            });
            await waitForEditorEmpty(webContents);
            return;
          }
        }
      }
      await webContents.executeJavaScript('window.getSelection()?.removeAllRanges()');
      await delay(120);
    }
    throw new Error('ZHIHU_CLEAR_FAILED: 无法确认选区完整位于正文编辑器内，已停止删除和填充');
  });
}

async function clickEditorControl(webContents: WebContents, labels: string[], scope: 'toolbar' | 'menu' = 'toolbar'): Promise<boolean> {
  const point = await webContents.executeJavaScript(`(() => {
    const labels = ${JSON.stringify(labels)};
    const normalize = ${normalizeZhihuEditorText.toString()};
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none'
        && style.visibility !== 'hidden' && style.pointerEvents !== 'none';
    })();
    const menuOnly = ${JSON.stringify(scope)} === 'menu';
    const candidates = [...document.querySelectorAll('button,[role="button"],[role="menuitem"],[role="option"],li,div,span')]
      .filter(visible).map((element) => ({ element, text: normalize(element.textContent), rect: element.getBoundingClientRect() }))
      .filter(({ element, text }) => labels.includes(text)
        && (!menuOnly || Boolean(element.closest('[role="menu"],[role="listbox"],[class*="Menu"],[class*="menu"],[class*="Popover"],[class*="popover"]'))))
      .sort((left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height);
    const target = candidates[0];
    if (!target) return null;
    target.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = target.element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  if (!point) return false;
  await cdpClick(webContents, { x: Math.round(point.x), y: Math.round(point.y) });
  await delay(120);
  return true;
}

async function setHeadingLevel(webContents: WebContents, level: 2 | 3): Promise<boolean> {
  if (!await clickEditorControl(webContents, ['标题'])) return false;
  const labels = level === 2
    ? ['二级标题', '标题 2', '标题2', 'H2', '标题二']
    : ['三级标题', '标题 3', '标题3', 'H3', '标题三'];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await clickEditorControl(webContents, labels, 'menu')) return true;
    await delay(120);
  }
  return false;
}

async function setListStyle(webContents: WebContents, ordered: boolean): Promise<boolean> {
  if (!await clickEditorControl(webContents, ['列表'])) return false;
  const labels = ordered ? ['有序列表', '编号列表'] : ['无序列表', '项目列表'];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await clickEditorControl(webContents, labels, 'menu')) return true;
    await delay(120);
  }
  return false;
}

async function closeFormattingMenu(webContents: WebContents): Promise<void> {
  await cdpEscape(webContents);
  await delay(80);
}

export async function ensureZhihuEditor(webContents: WebContents, timeoutMs = 120_000): Promise<void> {
  if (!/^https:\/\/zhuanlan\.zhihu\.com\/(?:write|p\/\d+\/edit)(?:[/?#]|$)/.test(webContents.getURL())) {
    await webContents.loadURL(PUBLISH_URL);
  }
  const deadline = Date.now() + timeoutMs;
  let readyStreak = 0;
  while (Date.now() < deadline) {
    const state = await webContents.executeJavaScript(`(() => {
      const visible = (element) => element instanceof HTMLElement && (() => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none'
          && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
      })();
      const text = String(document.body?.innerText || '');
      const blockingDialog = [...document.querySelectorAll('[role="dialog"],.Modal-wrapper,.Modal-content')]
        .filter(visible).find((element) => /草稿加载中|草稿正在加载|正在加载草稿/.test(String(element.textContent || '')));
      const confirm = blockingDialog ? [...blockingDialog.querySelectorAll('button,[role="button"]')]
        .filter(visible).find((element) => String(element.textContent || '').replace(/\\s+/g, '') === '确定') : null;
      if (confirm instanceof HTMLElement) {
        confirm.click();
        return { ready: false, loginBlocked: false, dismissed: true };
      }
      const title = document.querySelector(${JSON.stringify(TITLE_SELECTOR)});
      const body = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
      return {
        ready: !blockingDialog && title instanceof HTMLTextAreaElement && !title.disabled && !title.readOnly
          && visible(title) && body instanceof HTMLElement && body.isContentEditable && visible(body),
        loginBlocked: /登录知乎|请先登录|扫码登录|验证码|安全验证|验证身份|账号异常/.test(text),
        dismissed: false,
      };
    })()`);
    if (state.loginBlocked) throw new Error('ZHIHU_LOGIN_REQUIRED: 请在桌面端完成知乎登录或验证');
    if (state.dismissed) {
      readyStreak = 0;
      await delay(1000);
      continue;
    }
    readyStreak = state.ready ? readyStreak + 1 : 0;
    if (readyStreak >= 5) return;
    await delay(700);
  }
  throw new Error('ZHIHU_EDITOR_NOT_READY: 知乎编辑器 120 秒内未就绪');
}

async function fillContent(webContents: WebContents, title: string, html: string): Promise<{
  titleFilled: boolean;
  bodyFilled: boolean;
  title: string;
  bodyTextLength: number;
  bodyExpectedLength: number;
  draftWordCount: number;
  draftStateVerified: boolean;
  draftVerificationSource: ZhihuDraftVerificationSource;
  formatVerification: FormatVerification;
  images: Awaited<ReturnType<typeof insertZhihuBodyImage>>[];
}> {
  const prepared = await webContents.executeJavaScript(`(() => {
    const normalize = ${normalizeZhihuEditorText.toString()};
    const compact = (value) => normalize(value).replace(/[\\s\\-•·]/g, '');
    const requestedTitle = ${JSON.stringify(title)};
    const sourceHtml = ${JSON.stringify(html)};
    const parser = document.createElement('div');
    parser.innerHTML = sourceHtml;
    const requestedBody = normalize(parser.innerText || parser.textContent || '');
    const count = (root) => ({
      headings: root.querySelectorAll('h2,h3').length,
      lists: root.querySelectorAll('ul,ol').length,
      quotes: root.querySelectorAll('blockquote').length,
      dividers: root.querySelectorAll('hr').length,
      images: root.querySelectorAll('img').length,
    });
    const expected = count(parser);
    const blocks = [...parser.children].flatMap((element) => {
      const tag = element.tagName.toLowerCase();
      const text = normalize(element.innerText || element.textContent || '');
      const images = [...element.querySelectorAll('img[src]')].map(image => ({ type: 'image', source: image.getAttribute('src') }));
      if (images.length) return images;
      if (tag === 'p') return text ? [{ type: 'paragraph', text }] : [];
      if (tag === 'h2' || tag === 'h3') return text ? [{ type: 'heading', text, level: Number(tag.slice(1)) }] : [];
      if (tag === 'ul' || tag === 'ol') return [{ type: 'list', ordered: tag === 'ol', items: [...element.querySelectorAll(':scope > li')].map((item) => normalize(item.innerText || item.textContent || '')).filter(Boolean) }];
      if (tag === 'blockquote') return text ? [{ type: 'quote', text }] : [];
      if (tag === 'hr') return [{ type: 'divider' }];
      return text ? [{ type: 'paragraph', text }] : [];
    });
    const titleElement = document.querySelector(${JSON.stringify(TITLE_SELECTOR)});
    const bodyElement = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
    if (!(titleElement instanceof HTMLTextAreaElement) || !(bodyElement instanceof HTMLElement)) {
      return { ready: false, expected, requestedBody, blocks, point: null };
    }

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(titleElement, requestedTitle);
    else titleElement.value = requestedTitle;
    titleElement.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: requestedTitle }));
    titleElement.dispatchEvent(new Event('change', { bubbles: true }));

    return { ready: true, expected, requestedBody, blocks };
  })()`);
  if (!prepared.ready) {
    return { titleFilled: false, bodyFilled: false, title: '', bodyTextLength: 0, bodyExpectedLength: prepared.requestedBody?.length || 0, draftWordCount: 0, draftStateVerified: false, draftVerificationSource: 'none', images: [], formatVerification: { expected: prepared.expected || { headings: 0, lists: 0, quotes: 0, dividers: 0, images: 0 }, actual: { headings: 0, lists: 0, quotes: 0, dividers: 0, images: 0 }, preserved: false, degradedBlocks: ['编辑器'] } };
  }

  const debuggerApi = webContents.debugger;
  const attachedHere = !debuggerApi.isAttached();
  const images: Awaited<ReturnType<typeof insertZhihuBodyImage>>[] = [];
  try {
    if (attachedHere) debuggerApi.attach('1.3');
    await closeZhihuBodyImageDialog(webContents, BODY_SELECTOR);
    await clearZhihuEditor(webContents);
    const enter = async () => {
      await ensureZhihuEditorInputFocus(webContents);
      await debuggerApi.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await debuggerApi.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await waitForEditorCommit(webContents);
    };
    const insert = async (text: string) => {
      await ensureZhihuEditorInputFocus(webContents);
      await debuggerApi.sendCommand('Input.insertText', { text });
      await waitForEditorCommit(webContents, text);
    };
    const blocks = prepared.blocks as ZhihuInputBlock[];
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!block) continue;
      try {
        await ensureZhihuEditorInputFocus(webContents);
        if (block.type === 'heading') {
          if (!await setHeadingLevel(webContents, block.level)) await closeFormattingMenu(webContents);
          await insert(block.text);
          await enter();
        } else if (block.type === 'list') {
          if (!await setListStyle(webContents, block.ordered)) await closeFormattingMenu(webContents);
          for (const item of block.items) {
            await insert(item);
            await enter();
          }
          await enter();
        } else if (block.type === 'quote') {
          const quoteEnabled = await clickEditorControl(webContents, ['引用']);
          await insert(block.text);
          await enter();
          if (quoteEnabled) await clickEditorControl(webContents, ['引用']);
        } else if (block.type === 'divider') {
          if (!await clickEditorControl(webContents, ['分割线', '分隔线'])) await insert('---');
          await enter();
        } else if (block.type === 'image') {
          images.push(await insertZhihuBodyImage(webContents, BODY_SELECTOR, block.source, images, prepared.expected.images));
          await ensureZhihuEditorInputFocus(webContents);
        } else {
          await insert(block.text);
          if (index < blocks.length - 1) await enter();
        }
      } catch (error) {
        if (error instanceof Error && /^ZHIHU_EDITOR_(?:COMMIT_TIMEOUT|FOCUS_LOST):/.test(error.message)) {
          const labels = { paragraph: '段落', heading: '小标题', list: '列表', quote: '引用', divider: '分隔线', image: '图片' };
          error.message = error.message.replace(/^([^:]+):\s*/, `$1: 正文第 ${index + 1} 块（${labels[block.type]}）：`);
        }
        throw error;
      }
    }
    await delay(1_800);
  } finally {
    if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
  }

  let result: any = null;
  let stableStreak = 0;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    await delay(500 + attempt * 150);
    result = await webContents.executeJavaScript(`(() => {
      const normalize = ${normalizeZhihuEditorText.toString()};
      const readText = ${zhihuDraftBodyText.toString()};
      const compact = (value) => normalize(value).replace(/[\\s\\-•·]/g, '');
      const requestedTitle = ${JSON.stringify(title)};
      const requestedBody = ${JSON.stringify(prepared.requestedBody)};
      const count = (root) => ({ headings: root.querySelectorAll('h2,h3').length, lists: root.querySelectorAll('ul,ol').length, quotes: root.querySelectorAll('blockquote').length, dividers: root.querySelectorAll('hr').length, images: root.querySelectorAll('img').length });
      const expected = ${JSON.stringify(prepared.expected)};
      const titleElement = document.querySelector(${JSON.stringify(TITLE_SELECTOR)});
      const bodyElement = document.querySelector(${JSON.stringify(BODY_SELECTOR)});
      const actualTitle = titleElement instanceof HTMLTextAreaElement ? normalize(titleElement.value) : '';
      const actualBody = bodyElement instanceof HTMLElement ? normalize(readText(bodyElement)) : '';
      const actual = bodyElement instanceof HTMLElement ? count(bodyElement) : { headings: 0, lists: 0, quotes: 0, dividers: 0, images: 0 };
      const pageText = normalize(document.body?.innerText || '');
      const wordCount = Number(pageText.match(/字数[：:]\\s*(\\d+)/)?.[1] || 0);
      const expectedCompactLength = compact(requestedBody).length;
      const draftStateVerified = wordCount >= Math.max(1, Math.floor(expectedCompactLength * 0.6));
      const labels = { headings: '小标题', lists: '列表', quotes: '引用', dividers: '分隔线', images: '正文图片' };
      const degradedBlocks = Object.keys(expected).filter((key) => actual[key] < expected[key]).map((key) => labels[key]);
      return {
        titleFilled: actualTitle === normalize(requestedTitle),
        bodyFilled: compact(actualBody) === compact(requestedBody),
        title: actualTitle,
        bodyTextLength: actualBody.length,
        bodyExpectedLength: requestedBody.length,
        draftWordCount: wordCount,
        draftStateVerified,
        draftVerificationSource: draftStateVerified ? 'word_count' : 'none',
        formatVerification: { expected, actual, preserved: degradedBlocks.length === 0, degradedBlocks },
      };
    })()`);
    stableStreak = result.titleFilled && result.bodyFilled ? stableStreak + 1 : 0;
    if (stableStreak >= 3) {
      const verification = verifyZhihuDraftState({
        titleFilled: result.titleFilled,
        bodyFilled: result.bodyFilled,
        stableSamples: stableStreak,
        wordCount: result.draftWordCount,
        expectedTextLength: result.bodyExpectedLength,
      });
      return { ...result, images, draftStateVerified: verification.verified, draftVerificationSource: verification.source };
    }
  }
  result.bodyFilled = false;
  result.draftStateVerified = false;
  result.draftVerificationSource = 'none';
  return { ...result, images };
}

async function openPublishSettings(webContents: WebContents): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const state = await webContents.executeJavaScript(`(() => {
      const normalize = ${normalizeZhihuEditorText.toString()};
      const visible = (element) => element instanceof HTMLElement && (() => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      })();
      const declarationVisible = [...document.querySelectorAll('body *')]
        .filter(visible).some((element) => normalize(element.textContent) === '创作声明');
      if (declarationVisible) return { opened: true, target: null };
      const button = [...document.querySelectorAll('button,[role="button"]')]
        .filter(visible).find((element) => normalize(element.textContent) === '发布设置');
      if (!(button instanceof HTMLElement)) return { opened: false, target: null };
      button.scrollIntoView({ block: 'center', inline: 'nearest' });
      const rect = button.getBoundingClientRect();
      return { opened: false, target: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } };
    })()`);
    if (state.opened) return true;
    if (state.target) {
      await cdpClick(webContents, { x: Math.round(state.target.x), y: Math.round(state.target.y) });
    }
    await delay(600 + attempt * 250);
  }
  return await webContents.executeJavaScript(`String(document.body?.innerText || '').includes('创作声明')`);
}

async function ensureAiDeclaration(webContents: WebContents): Promise<{ found: boolean; selected: boolean }> {
  const readCurrentSelection = async (): Promise<{ found: boolean; selected: boolean }> => await webContents.executeJavaScript(`(() => {
    const normalize = ${normalizeZhihuEditorText.toString()};
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const label = [...document.querySelectorAll('body *')]
      .filter(visible).find((element) => normalize(element.textContent) === '创作声明');
    if (!(label instanceof HTMLElement)) return { found: false, selected: false };
    const labelRect = label.getBoundingClientRect();
    let container = label.parentElement;
    for (let depth = 0; container && depth < 6; depth += 1, container = container.parentElement) {
      const value = [...container.querySelectorAll('button,[role="button"],[role="combobox"],input,div')]
        .filter(visible)
        .filter((element) => element !== label && !element.contains(label))
        .map((element) => ({ element, text: normalize(element.textContent), rect: element.getBoundingClientRect() }))
        .filter(({ text }) => text === '无声明' || (text.length <= 32 && /(?:AI|人工智能)/i.test(text)
          && /(?:辅助创作|创作内容|生成内容|AI创作)/i.test(text)))
        .filter(({ rect }) => rect.width > 40 && rect.height > 18
          && rect.left >= labelRect.right - 20
          && rect.top <= labelRect.bottom + 40 && rect.bottom >= labelRect.top - 40)
        .sort((left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height)[0];
      if (!value) continue;
      return { found: true, selected: value.text.length <= 32 && /(?:AI|人工智能)/i.test(value.text)
        && /(?:辅助创作|创作内容|生成内容|AI创作)/i.test(value.text)
        && !/(?:不包含|未使用|无AI|非AI)/i.test(value.text) };
    }
    return { found: false, selected: false };
  })()`);

  const current = await readCurrentSelection();
  if (current.selected) return current;
  const control = await webContents.executeJavaScript(`(() => {
    const normalize = ${normalizeZhihuEditorText.toString()};
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const label = [...document.querySelectorAll('body *')]
      .filter(visible).find((element) => normalize(element.textContent) === '创作声明');
    if (!(label instanceof HTMLElement)) return { found: false, selected: false, target: null };
    const labelRect = label.getBoundingClientRect();
    let container = label.parentElement;
    for (let depth = 0; container && depth < 6; depth += 1, container = container.parentElement) {
      const value = [...container.querySelectorAll('button,[role="button"],[role="combobox"],input,div')]
        .filter(visible)
        .filter((element) => element !== label && !element.contains(label))
        .map((element) => ({ element, text: normalize(element.textContent), rect: element.getBoundingClientRect() }))
        .filter(({ text }) => text === '无声明' || (text.length <= 32 && /(?:AI|人工智能)/i.test(text)
          && /(?:辅助创作|创作内容|生成内容|AI创作)/i.test(text)))
        .filter(({ rect }) => rect.width > 40 && rect.height > 18
          && rect.left >= labelRect.right - 20
          && rect.top <= labelRect.bottom + 40 && rect.bottom >= labelRect.top - 40)
        .sort((left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height)[0];
      if (!value) continue;
      const selected = value.text.length <= 32 && /(?:AI|人工智能)/i.test(value.text)
        && /(?:辅助创作|创作内容|生成内容|AI创作)/i.test(value.text)
        && !/(?:不包含|未使用|无AI|非AI)/i.test(value.text);
      value.element.scrollIntoView({ block: 'center', inline: 'nearest' });
      const rect = value.element.getBoundingClientRect();
      return { found: true, selected, target: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } };
    }
    return { found: false, selected: false, target: null };
  })()`);
  if (!control.found) return { found: false, selected: false };
  if (control.selected) return { found: true, selected: true };
  if (control.target) {
    await cdpClick(webContents, { x: Math.round(control.target.x), y: Math.round(control.target.y) });
    await delay(700);
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const state = await webContents.executeJavaScript(`(() => {
      const normalize = ${normalizeZhihuEditorText.toString()};
      const visible = (element) => element instanceof HTMLElement && (() => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none'
          && style.visibility !== 'hidden' && style.pointerEvents !== 'none';
      })();
      const positive = (value) => /(?:AI|人工智能)/i.test(value)
        && /(?:辅助创作|创作内容|生成内容|AI创作)/i.test(value)
        && !/(?:不包含|未使用|无AI|非AI)/i.test(value);
      const candidates = [...document.querySelectorAll('label,[role="radio"],[role="option"],[role="menuitem"],button,[role="button"],li')]
        .filter(visible).filter((element) => positive(normalize(element.textContent)));
      const target = candidates.sort((left, right) => {
        const a = left.getBoundingClientRect(); const b = right.getBoundingClientRect();
        return a.width * a.height - b.width * b.height;
      })[0];
      if (!(target instanceof HTMLElement)) return { found: false, selected: false, target: null };
      const input = target.matches('input') ? target : target.querySelector('input[type="radio"],input[type="checkbox"]');
      const selected = (input instanceof HTMLInputElement && input.checked)
        || target.getAttribute('aria-checked') === 'true'
        || /checked|selected|active/i.test(String(target.className || ''));
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
      const rect = target.getBoundingClientRect();
      return { found: true, selected, target: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } };
    })()`);
    if (!state.found) return { found: false, selected: false };
    if (state.selected) return { found: true, selected: true };
    if (state.target) {
      await cdpClick(webContents, { x: Math.round(state.target.x), y: Math.round(state.target.y) });
    }
    await delay(700 + attempt * 250);
    const verified = await readCurrentSelection();
    if (verified.selected) return verified;
  }
  return await readCurrentSelection();
}

export async function fillZhihuDraft(
  webContents: WebContents,
  title: string,
  html: string,
  tags: readonly string[] = [],
  coverPath = '',
): Promise<ZhihuDraftFillResult> {
  await ensureZhihuEditor(webContents);
  const { images, ...content } = await fillContent(webContents, title, html);
  if (!content.titleFilled || !content.bodyFilled) {
    throw new Error(`ZHIHU_CONTENT_FILL_FAILED: title=${content.titleFilled}, body=${content.bodyFilled}, expectedLength=${content.bodyExpectedLength}, actualLength=${content.bodyTextLength}, draftWordCount=${content.draftWordCount}`);
  }
  // Creating the server-side draft can finish after the editor DOM has
  // accepted the content. Zhihu may show its loading notice during that
  // transition; settle it before changing settings or activating publish.
  await ensureZhihuEditor(webContents);
  const publishSettingsOpened = await openPublishSettings(webContents);
  if (publishSettingsOpened) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const wordCount = await webContents.executeJavaScript(`(() => {
        const text = String(document.body?.innerText || '').replace(/\\s+/g, ' ');
        return Number(text.match(/字数[：:]\\s*(\\d+)/)?.[1] || 0);
      })()`);
      content.draftWordCount = wordCount;
      const verification = verifyZhihuDraftState({
        titleFilled: content.titleFilled,
        bodyFilled: content.bodyFilled,
        stableSamples: 3,
        wordCount,
        expectedTextLength: content.bodyExpectedLength,
      });
      content.draftStateVerified = verification.verified;
      content.draftVerificationSource = verification.source;
      if (content.draftStateVerified) break;
      await delay(500 + attempt * 150);
    }
  }
  if (!content.draftStateVerified) {
    throw new Error(`ZHIHU_DRAFT_STATE_MISMATCH: 页面正文看似完整，但知乎内部只识别到 ${content.draftWordCount} 字，已停止发布`);
  }
  let declaration = { found: false, selected: false };
  if (publishSettingsOpened) declaration = await ensureAiDeclaration(webContents);
  const topics = await fillZhihuTopics(webContents, tags, `${title}\n${html}`);
  const cover = await fillArticleCover(webContents, 'zhihu', coverPath);
  const finalState = await webContents.executeJavaScript(`(() => {
    const normalize = ${normalizeZhihuEditorText.toString()};
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const publish = [...document.querySelectorAll('button,[role="button"]')]
      .filter(visible).some((element) => normalize(element.textContent) === '发布' && !element.hasAttribute('disabled'));
    const declarationLabel = [...document.querySelectorAll('body *')]
      .filter(visible).find((element) => normalize(element.textContent) === '创作声明');
    if (declarationLabel instanceof HTMLElement) declarationLabel.scrollIntoView({ block: 'center', inline: 'nearest' });
    return { publishButtonDetected: publish, url: location.href };
  })()`);
  // 知乎声明下拉框会在 React 状态提交后再绘制，等待稳定后再由调用方采集证据截图。
  await delay(1_500);
  const bodyImagesUploaded = await verifyZhihuBodyImages(webContents, BODY_SELECTOR, images);
  if (bodyImagesUploaded !== content.formatVerification.expected.images) {
    throw new Error('ZHIHU_BODY_IMAGE_VERIFY_FAILED: 知乎正文插图数量和原稿不符，已停止发布');
  }
  return {
    ...content,
    bodyImagesUploaded,
    ...topics,
    ...cover,
    publishSettingsOpened,
    aiDeclarationFound: declaration.found,
    aiDeclarationSelected: declaration.selected,
    ...finalState,
  };
}
