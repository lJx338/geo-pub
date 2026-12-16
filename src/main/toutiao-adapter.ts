import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import type { WebContents } from 'electron';
import { resumeVisibleDraft } from './editor-draft.js';
import type { ToutiaoContentCheck, ToutiaoContentDiagnostic } from './toutiao-content-diagnostics.js';

const PUBLISH_URL = 'https://mp.toutiao.com/profile_v4/graphic/publish';
const TITLE_SELECTOR = 'textarea[placeholder*="标题"],input[placeholder*="标题"]';
const BODY_SELECTOR = '.ProseMirror[contenteditable="true"],.ql-editor[contenteditable="true"],[data-editor="content"] [contenteditable="true"]';
const editorLookup = `
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0
      && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const findVisible = (selector) => [...document.querySelectorAll(selector)].find(visible);
  const title = findVisible(${JSON.stringify(TITLE_SELECTOR)});
  const body = findVisible(${JSON.stringify(BODY_SELECTOR)});
`;

// Read source characters from rendered editor nodes. innerText can apply CSS
// text-transform, while textContent includes hidden text and editor widgets.
const bodyInspection = `
  const normalize = (value) => value.replace(/\\s+/g, ' ').trim();
  const compact = (value) => value.normalize('NFC').replace(/[\\s\\u200b-\\u200d\\ufeff]/g, '');
  const readBody = (root) => {
    const structure = { headings: 0, lists: 0, quotes: 0, dividers: 0, images: 0 };
    const blockTypes = { H1: 'headings', H2: 'headings', H3: 'headings', UL: 'lists', OL: 'lists', BLOCKQUOTE: 'quotes', HR: 'dividers', IMG: 'images' };
    const rendered = Boolean(root?.isConnected);
    const parts = [];
    if (root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const element = node instanceof Element ? node : node.parentElement;
          if (node instanceof Element && node.matches('.ProseMirror-widget,script,style,template')) return NodeFilter.FILTER_REJECT;
          if (!rendered) return NodeFilter.FILTER_ACCEPT;
          // The photo toolbar contributes “编辑搜图” per image. Keep the caption and article text.
          if (node instanceof Element && node.matches('.pgc-image .editor-image-menu')) return NodeFilter.FILTER_REJECT;
          const style = getComputedStyle(element);
          if (style.display === 'none' || style.contentVisibility === 'hidden' || style.opacity === '0') return NodeFilter.FILTER_REJECT;
          return style.visibility === 'visible' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      });
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeType === Node.TEXT_NODE) parts.push(node.data);
        else if (Object.hasOwn(blockTypes, node.tagName)) structure[blockTypes[node.tagName]]++;
      }
    }
    const text = parts.join('');
    return { structure, compactText: compact(text), length: normalize(text).length };
  };
`;
// Keep large covers responsive in Toutiao's upload drawer. This is an
// operational limit for the desktop adapter; the platform may accept larger
// files, but they are much more likely to outlive the upload confirmation
// window on a slow connection.
export const TOUTIAO_MAX_COVER_BYTES = 2 * 1024 * 1024;
const TOUTIAO_MAX_COVER_DIMENSION = 5_000;
const TOUTIAO_COVER_UPLOAD_TIMEOUT_MS = 90_000;
const TOUTIAO_COVER_CONFIRM_TIMEOUT_MS = 20_000;

export function toutiaoCoverUploadNeedsNormalization(byteLength: number): boolean {
  return byteLength > TOUTIAO_MAX_COVER_BYTES;
}

export interface DraftFillResult {
  titleFilled: boolean;
  bodyFilled: boolean;
  title: string;
  bodyTextLength: number;
  formatVerification: {
    expected: { headings: number; lists: number; quotes: number; dividers: number; images: number };
    actual: { headings: number; lists: number; quotes: number; dividers: number; images: number };
    preserved: boolean;
    degradedBlocks: string[];
  };
  coverUploaded: boolean;
  noAdsSelected: boolean | null;
  aiDeclarationSelected: boolean;
  draftSaveState: 'saved' | 'saving' | 'failed' | 'unknown';
  previewButtonDetected: boolean;
  url: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function prepareToutiaoCoverUpload(
  webContents: WebContents,
  filePath: string,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  const absolutePath = resolve(filePath);
  await access(absolutePath);
  const source = await readFile(absolutePath);
  if (!toutiaoCoverUploadNeedsNormalization(source.length)) return { filePath: absolutePath, cleanup: async () => undefined };

  const extension = extname(absolutePath).toLowerCase();
  const mime = extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg';
  const directory = await mkdtemp(join(tmpdir(), 'geo-publisher-toutiao-cover-'));
  const convertedPath = join(directory, 'cover.jpg');
  try {
    const jpegBase64 = await webContents.executeJavaScript(`(async () => {
      const encoded = ${JSON.stringify(source.toString('base64'))};
      const binary = atob(encoded);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: ${JSON.stringify(mime)} }));
      try {
        const scale = Math.min(1, ${TOUTIAO_MAX_COVER_DIMENSION} / bitmap.width, ${TOUTIAO_MAX_COVER_DIMENSION} / bitmap.height);
        let width = Math.max(1, Math.floor(bitmap.width * scale));
        let height = Math.max(1, Math.floor(bitmap.height * scale));
        let quality = 0.86;
        let dataUrl = '';
        const encodedBytes = (value) => Math.ceil(Math.max(0, value.length - value.indexOf(',') - 1) * 3 / 4);
        for (let pass = 0; pass < 14; pass += 1) {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext('2d');
          if (!context) throw new Error('canvas context unavailable');
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, width, height);
          context.drawImage(bitmap, 0, 0, width, height);
          dataUrl = canvas.toDataURL('image/jpeg', quality);
          if (!dataUrl.startsWith('data:image/jpeg;base64,')) throw new Error('JPEG encoding failed');
          if (encodedBytes(dataUrl) <= ${TOUTIAO_MAX_COVER_BYTES}) break;
          if (quality > 0.5) quality = Math.max(0.5, quality - 0.1);
          else { width = Math.max(640, Math.floor(width * 0.85)); height = Math.max(640, Math.floor(height * 0.85)); }
        }
        if (!dataUrl || encodedBytes(dataUrl) > ${TOUTIAO_MAX_COVER_BYTES}) throw new Error('封面压缩后仍超过2MB');
        return dataUrl.slice('data:image/jpeg;base64,'.length);
      } finally {
        bitmap.close();
      }
    })()`);
    const jpeg = Buffer.from(String(jpegBase64), 'base64');
    if (jpeg.length < 3 || jpeg.subarray(0, 3).toString('hex') !== 'ffd8ff' || jpeg.length > TOUTIAO_MAX_COVER_BYTES) {
      throw new Error('invalid JPEG');
    }
    await writeFile(convertedPath, jpeg, { mode: 0o600 });
    return { filePath: convertedPath, cleanup: async () => { await rm(directory, { recursive: true, force: true }); } };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(`TOUTIAO_COVER_NORMALIZATION_FAILED: 封面压缩失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function collapseAssistant(webContents: WebContents): Promise<void> {
  await webContents.executeJavaScript(`(async () => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const header = [...document.querySelectorAll('body *')]
      .filter((element) => visible(element) && normalize(element.textContent) === '头条创作助手')
      .sort((left, right) => {
        const a = left.getBoundingClientRect();
        const b = right.getBoundingClientRect();
        return a.width * a.height - b.width * b.height;
      })[0];
    if (!(header instanceof HTMLElement)) return false;
    let panel = header;
    for (let depth = 0; depth < 8 && panel.parentElement; depth += 1) {
      const parent = panel.parentElement;
      const rect = parent.getBoundingClientRect();
      if (visible(parent) && rect.width >= 240 && rect.width < window.innerWidth * 0.8
        && normalize(parent.textContent).includes('创作助手')) panel = parent;
    }
    const panelRect = panel.getBoundingClientRect();
    const control = [...panel.querySelectorAll('button,[role="button"]')].filter(visible).find((element) => {
      const label = normalize(element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent);
      if (/收起|折叠|关闭|隐藏/.test(label)) return true;
      const rect = element.getBoundingClientRect();
      return rect.width <= 72 && rect.height <= 72 && rect.right >= panelRect.right - 96 && rect.top <= panelRect.top + 96;
    });
    if (!(control instanceof HTMLElement)) return false;
    control.click();
    await new Promise((resolve) => setTimeout(resolve, 450));
    return true;
  })()`).catch(() => false);
}

async function ensureNoAds(webContents: WebContents): Promise<boolean | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await webContents.executeJavaScript(`(() => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const labels = [...document.querySelectorAll('label.article-ad-radio,label')]
        .filter((label) => normalize(label.textContent) === '不投放广告')
        .filter((label) => label.querySelector('input[type="radio"][value="2"]'));
      const label = labels[0];
      if (!(label instanceof HTMLElement)) return { found: false, selected: false, x: 0, y: 0 };
      const input = label.querySelector('input[type="radio"][value="2"]');
      const group = label.closest('[role="radiogroup"],.byte-radio-group,.article-ad-radio-group') || label.parentElement;
      const selectedLabels = group ? [...group.querySelectorAll('label')].filter((candidate) => Boolean(
        candidate.querySelector(':scope > span > .byte-radio-inner.checked')
        || candidate.classList.contains('checked')
        || candidate.getAttribute('aria-checked') === 'true'
      )) : [];
      const selected = selectedLabels.length === 1
        ? selectedLabels[0] === label
        : Boolean(input instanceof HTMLInputElement && input.checked
          && !group?.querySelector('input[type="radio"][value="3"]:checked'));
      label.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (!selected && input instanceof HTMLElement) input.click();
      const rect = label.getBoundingClientRect();
      return { found: true, selected, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    if (!result.found) return null;
    if (result.selected) {
      await delay(700);
      const stable = await webContents.executeJavaScript(`(() => {
        const label = [...document.querySelectorAll('label.article-ad-radio,label')]
          .find((candidate) => String(candidate.textContent || '').replace(/\\s+/g, ' ').trim() === '不投放广告'
            && candidate.querySelector('input[type="radio"][value="2"]'));
        const input = label?.querySelector('input[type="radio"][value="2"]');
        return input instanceof HTMLInputElement && input.checked;
      })()`);
      if (stable) return true;
      continue;
    }
    webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(result.x), y: Math.round(result.y), button: 'left', clickCount: 1 });
    webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(result.x), y: Math.round(result.y), button: 'left', clickCount: 1 });
    await delay(500 + attempt * 250);
  }
  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const label = [...document.querySelectorAll('label.article-ad-radio,label')]
      .find((candidate) => normalize(candidate.textContent) === '不投放广告'
        && candidate.querySelector('input[type="radio"][value="2"]'));
    if (!(label instanceof HTMLElement)) return false;
    const input = label.querySelector('input[type="radio"][value="2"]');
    const group = label.closest('[role="radiogroup"],.byte-radio-group,.article-ad-radio-group') || label.parentElement;
    const selectedLabels = group ? [...group.querySelectorAll('label')].filter((candidate) => Boolean(
      candidate.querySelector(':scope > span > .byte-radio-inner.checked')
      || candidate.classList.contains('checked')
      || candidate.getAttribute('aria-checked') === 'true'
    )) : [];
    return selectedLabels.length === 1
      ? selectedLabels[0] === label
      : Boolean(input instanceof HTMLInputElement && input.checked
        && !group?.querySelector('input[type="radio"][value="3"]:checked'));
  })()`);
}

async function ensureAiDeclaration(webContents: WebContents): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await webContents.executeJavaScript(`(() => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
      const visible = (element) => element instanceof HTMLElement && (() => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      })();
      const label = [...document.querySelectorAll('label,[role="checkbox"]')]
        .filter(visible)
        .find((candidate) => normalize(candidate.textContent) === '引用AI');
      if (!(label instanceof HTMLElement)) return { found: false, selected: false };
      const forId = label.getAttribute('for');
      let checkbox = forId ? document.getElementById(forId) : label.querySelector('input[type="checkbox"]');
      let scope = label.parentElement;
      for (let depth = 0; !(checkbox instanceof HTMLInputElement) && scope && depth < 5; depth += 1) {
        const inputs = [...scope.querySelectorAll('input[type="checkbox"]')].filter(visible);
        if (inputs.length === 1) checkbox = inputs[0];
        scope = scope.parentElement;
      }
      const visualScope = checkbox instanceof HTMLElement
        ? checkbox.closest('label,[role="checkbox"],[class*="checkbox"]')
        : label.closest('[role="checkbox"],[class*="checkbox"]');
      const selected = checkbox instanceof HTMLInputElement
        ? checkbox.checked
        : label.getAttribute('aria-checked') === 'true'
          || visualScope?.getAttribute('aria-checked') === 'true'
          || Boolean(visualScope?.querySelector('.checked,[class*="checked"]'));
      if (!selected) {
        label.scrollIntoView({ block: 'center', inline: 'nearest' });
        if (checkbox instanceof HTMLElement) checkbox.click();
        else label.click();
      }
      return { found: true, selected };
    })()`);
    if (!result.found) return false;
    if (result.selected) {
      await delay(700);
      const stable = await webContents.executeJavaScript(`(() => {
        const label = [...document.querySelectorAll('label,[role="checkbox"]')]
          .find((candidate) => String(candidate.textContent || '').replace(/\\s+/g, '').trim() === '引用AI');
        const input = label?.querySelector('input[type="checkbox"]');
        return input instanceof HTMLInputElement && input.checked;
      })()`);
      if (stable) return true;
      continue;
    }
    await delay(500 + attempt * 250);
  }
  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const label = [...document.querySelectorAll('label,[role="checkbox"]')]
      .filter(visible).find((candidate) => normalize(candidate.textContent) === '引用AI');
    if (!(label instanceof HTMLElement)) return false;
    const forId = label.getAttribute('for');
    let input = forId ? document.getElementById(forId) : label.querySelector('input[type="checkbox"]');
    let scope = label.parentElement;
    for (let depth = 0; !(input instanceof HTMLInputElement) && scope && depth < 5; depth += 1) {
      const inputs = [...scope.querySelectorAll('input[type="checkbox"]')].filter(visible);
      if (inputs.length === 1) input = inputs[0];
      scope = scope.parentElement;
    }
    const visualScope = input instanceof HTMLElement
      ? input.closest('label,[role="checkbox"],[class*="checkbox"]')
      : label.closest('[role="checkbox"],[class*="checkbox"]');
    return input instanceof HTMLInputElement
      ? input.checked
      : label.getAttribute('aria-checked') === 'true'
        || visualScope?.getAttribute('aria-checked') === 'true'
        || Boolean(visualScope?.querySelector('.checked,[class*="checked"]'));
  })()`);
}

async function hasCoverAsset(webContents: WebContents): Promise<boolean> {
  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const single = [...document.querySelectorAll('label,[role="radio"],.byte-radio,.semi-radio')]
      .filter(visible).find((element) => normalize(element.textContent) === '单图');
    let root = single instanceof HTMLElement ? single.parentElement : null;
    for (let depth = 0; root && depth < 12; depth += 1) {
      const text = normalize(root.textContent);
      if (text.includes('展示封面') && text.includes('无封面')
        && (root.querySelector('.article-cover-add') || (text.includes('编辑') && text.includes('替换')))) break;
      root = root.parentElement;
    }
    if (!root) return false;
    const text = normalize(root.textContent);
    if (text.includes('编辑') && text.includes('替换')) return true;
    return [...root.querySelectorAll('img')].some((image) => {
      const source = String(image.currentSrc || image.src || '');
      return visible(image) && /^(https?:|blob:|data:image\\/)/i.test(source);
    });
  })()`);
}

async function setFileInput(webContents: WebContents, selector: string, filePath: string): Promise<void> {
  const debuggerApi = webContents.debugger;
  const attachedHere = !debuggerApi.isAttached();
  if (attachedHere) debuggerApi.attach('1.3');
  try {
    const documentNode = await debuggerApi.sendCommand('DOM.getDocument', { depth: -1, pierce: true }) as { root: { nodeId: number } };
    const query = await debuggerApi.sendCommand('DOM.querySelector', {
      nodeId: documentNode.root.nodeId,
      selector,
    }) as { nodeId: number };
    if (!query.nodeId) throw new Error('TOUTIAO_COVER_FILE_INPUT_NOT_FOUND');
    await debuggerApi.sendCommand('DOM.setFileInputFiles', { files: [filePath], nodeId: query.nodeId });
    // Electron's CDP command sets the FileList, but some Toutiao builds only
    // start their upload request after the framework receives its normal DOM
    // events. Dispatch both events on the exact input that received the file.
    await webContents.executeJavaScript(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      // Toutiao can replace the input immediately after CDP selects the file.
      // In that case its FileList is no longer readable even though the image
      // has already entered the upload drawer.
      if (!(input instanceof HTMLInputElement)) return false;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  } finally {
    if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
  }
}

async function confirmCoverDialog(webContents: WebContents): Promise<boolean> {
  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    // This is the actual confirmation control on Toutiao's image drawer.
    // Its stable data-e2e attribute avoids confusing it with other dialogs.
    const exact = document.querySelector('[data-e2e="imageUploadConfirm-btn"]');
    if (visible(exact) && !exact.hasAttribute('disabled') && exact.getAttribute('aria-disabled') !== 'true') {
      exact.click();
      return true;
    }
    const buttons = [...document.querySelectorAll('button,[role="button"]')]
      .filter(visible)
      .filter((element) => ['确定', '完成', '使用'].includes(normalize(element.textContent)))
      .filter((element) => !element.hasAttribute('disabled') && element.getAttribute('aria-disabled') !== 'true');
    const button = buttons.find((element) => {
      let parent = element.parentElement;
      for (let depth = 0; parent && parent !== document.body && depth < 18; depth += 1, parent = parent.parentElement) {
        const text = normalize(parent.textContent);
        if (text.includes('上传图片') && (text.includes('本地上传') || text.includes('已上传'))) return true;
      }
      return false;
    });
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  })()`);
}

type ToutiaoCoverUploadState = {
  open: boolean;
  uploading: boolean;
  hasUploadedItem: boolean;
  confirmEnabled: boolean;
  fileName: string;
};

async function inspectToutiaoCoverUpload(webContents: WebContents): Promise<ToutiaoCoverUploadState> {
  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const localUpload = [...document.querySelectorAll('button,[role="button"]')]
      .filter(visible).find((element) => normalize(element.textContent) === '本地上传');
    let root = localUpload instanceof HTMLElement ? localUpload.parentElement : null;
    for (let depth = 0; root && depth < 18; depth += 1, root = root.parentElement) {
      const text = normalize(root.textContent);
      if (text.includes('上传图片') && (text.includes('本地上传') || text.includes('已上传'))) break;
    }
    const open = root instanceof HTMLElement;
    if (!open) return { open: false, uploading: false, hasUploadedItem: false, confirmEnabled: false, fileName: '' };
    const text = normalize(root.textContent);
    const exact = root.querySelector('[data-e2e="imageUploadConfirm-btn"]');
    const fallback = [...root.querySelectorAll('button,[role="button"]')]
      .filter(visible)
      .find((element) => ['确定', '完成', '使用'].includes(normalize(element.textContent)));
    const confirm = exact instanceof HTMLElement && visible(exact) ? exact : fallback;
    const confirmEnabled = confirm instanceof HTMLElement
      && !confirm.hasAttribute('disabled')
      && confirm.getAttribute('aria-disabled') !== 'true';
    const progressNodes = [...root.querySelectorAll('[role="progressbar"],[class*="progress"],[class*="Progress"]')];
    const activeProgress = progressNodes.some((node) => {
      const value = Number(node.getAttribute('aria-valuenow') ?? NaN);
      if (Number.isFinite(value)) return value < 100;
      const parentWidth = node.getBoundingClientRect().width;
      if (parentWidth <= 0) return false;
      return [...node.querySelectorAll('*')].some((child) => {
        const width = child.getBoundingClientRect().width;
        return width > 0 && width < parentWidth - 1;
      });
    });
    const uploading = activeProgress || /上传中|处理中|正在上传|解析中/.test(text);
    const hasUploadedItem = root.querySelectorAll('img').length > 0 || /已上传\\s*\\d+\\s*张/.test(text);
    const fileInput = root.querySelector('input[type="file"]');
    const fileName = fileInput instanceof HTMLInputElement && fileInput.files?.length ? fileInput.files[0].name : '';
    return { open: true, uploading, hasUploadedItem, confirmEnabled, fileName };
  })()`);
}

async function isToutiaoCoverUploadDialogOpen(webContents: WebContents): Promise<boolean> {
  return (await inspectToutiaoCoverUpload(webContents)).open;
}

async function closeToutiaoCoverUploadDialog(webContents: WebContents): Promise<boolean> {
  return await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = (element) => element instanceof HTMLElement && (() => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })();
    const localUpload = [...document.querySelectorAll('button,[role="button"]')]
      .filter(visible).find((element) => normalize(element.textContent) === '本地上传');
    let root = localUpload instanceof HTMLElement ? localUpload.parentElement : null;
    for (let depth = 0; root && depth < 18; depth += 1, root = root.parentElement) {
      const text = normalize(root.textContent);
      if (text.includes('上传图片') && (text.includes('本地上传') || text.includes('已上传'))) break;
    }
    if (!(root instanceof HTMLElement)) return false;
    const close = [...root.querySelectorAll('button,[role="button"]')]
      .filter(visible)
      .find((element) => /^(取消|关闭|×|✕)$/.test(normalize(element.textContent))
        || /关闭|取消/.test(String(element.getAttribute('aria-label') || element.getAttribute('title') || '')));
    if (!(close instanceof HTMLElement)) return false;
    close.click();
    return true;
  })()`);
}

async function locateToutiaoCoverFileInput(webContents: WebContents): Promise<string> {
  return await webContents.executeJavaScript(`(() => {
    const marker = 'data-geo-desktop-cover-file';
    document.querySelectorAll('[' + marker + ']').forEach((element) => element.removeAttribute(marker));
    const visible = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
    const local = [...document.querySelectorAll('button,[role="button"]')].find(e => visible(e) && e.innerText.trim() === '本地上传');
    if (!local) {
      const tab = [...document.querySelectorAll('[role="tab"],li,span,div')].reverse().find(e => visible(e) &&
        e.innerText.trim() === '上传图片' && e.closest('[role="dialog"],[class*="modal" i],[class*="drawer" i],[class*="tab" i]'));
      tab?.click();
      return '';
    }
    let target;
    for (let root = local; root && root !== document.body; root = root.parentElement) {
      if (root.querySelector('[contenteditable="true"],.ProseMirror')) break;
      const files = [...root.querySelectorAll('input[type="file"]')].filter(e => !e.disabled && (!e.accept || /image|jpg|jpeg|png/i.test(e.accept)));
      if (files.length) {
        if (files.length === 1) target = files[0];
        break;
      }
    }
    if (!(target instanceof HTMLInputElement)) return '';
    target.setAttribute(marker, 'true');
    return '[' + marker + '="true"]';
  })()`);
}

async function waitForToutiaoCoverConfirmation(
  webContents: WebContents,
  expectedFileName: string,
): Promise<boolean> {
  const uploadDeadline = Date.now() + TOUTIAO_COVER_UPLOAD_TIMEOUT_MS;
  while (Date.now() < uploadDeadline) {
    const state = await inspectToutiaoCoverUpload(webContents);
    if (!state.open) return await hasCoverAsset(webContents);
    if (expectedFileName && state.fileName && state.fileName !== expectedFileName) return false;
    if (!state.uploading && state.confirmEnabled) {
      const clicked = await confirmCoverDialog(webContents);
      if (clicked) {
        const confirmDeadline = Date.now() + TOUTIAO_COVER_CONFIRM_TIMEOUT_MS;
        while (Date.now() < confirmDeadline) {
          await delay(500);
          const closed = !(await inspectToutiaoCoverUpload(webContents)).open;
          if (closed && await hasCoverAsset(webContents)) return true;
        }
        return false;
      }
    }
    await delay(500);
  }
  return false;
}

async function uploadCoverOnce(webContents: WebContents, coverPath: string): Promise<boolean> {
  const absolutePath = resolve(coverPath);
  await access(absolutePath);
  if (await hasCoverAsset(webContents)) return true;

  let state = await inspectToutiaoCoverUpload(webContents);
  if (state.open && (state.uploading || state.hasUploadedItem)) {
    const existingApplied = await waitForToutiaoCoverConfirmation(webContents, basename(absolutePath));
    if (existingApplied) return true;
    await closeToutiaoCoverUploadDialog(webContents);
    await delay(800);
    state = await inspectToutiaoCoverUpload(webContents);
    if (state.open) throw new Error('TOUTIAO_COVER_UPLOAD_BUSY: 上一次头条封面上传仍在进行，已阻止重复上传');
  }

  if (!state.open) {
    try {
      await collapseAssistant(webContents);
    } catch (error) {
      throw new Error(`collapse_assistant: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await webContents.executeJavaScript(`(() => {
        const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const single = [...document.querySelectorAll('label,[role="radio"],.byte-radio,.semi-radio')]
          .find((element) => normalize(element.textContent) === '单图');
        if (single instanceof HTMLElement) single.click();
        return Boolean(single);
      })()`);
    } catch (error) {
      throw new Error(`select_single: ${error instanceof Error ? error.message : String(error)}`);
    }
    await delay(700);
    let opened: boolean;
    try {
      opened = await webContents.executeJavaScript(`(() => {
        const visible = (element) => element instanceof HTMLElement && (() => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        })();
        const entry = [...document.querySelectorAll('.article-cover-add')].find(visible);
        if (!(entry instanceof HTMLElement)) return false;
        entry.scrollIntoView({ block: 'center', inline: 'center' });
        entry.click();
        return true;
      })()`);
    } catch (error) {
      throw new Error(`open_cover_dialog: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!opened) return false;
  }

  let selector = '';
  for (let attempt = 0; attempt < 30 && !selector; attempt += 1) {
    try {
      selector = await locateToutiaoCoverFileInput(webContents);
    } catch (error) {
      throw new Error(`locate_file_input: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!selector) await delay(300);
  }
  if (!selector) return false;
  try {
    await setFileInput(webContents, selector, absolutePath);
  } catch (error) {
    throw new Error(`set_file_input: ${error instanceof Error ? error.message : String(error)}`);
  }
  const applied = await waitForToutiaoCoverConfirmation(webContents, basename(absolutePath));
  if (applied) return true;
  await closeToutiaoCoverUploadDialog(webContents);
  await delay(800);
  if (await isToutiaoCoverUploadDialogOpen(webContents)) {
    throw new Error('TOUTIAO_COVER_UPLOAD_TIMEOUT: 封面上传或确认超时，已停止继续操作');
  }
  return await hasCoverAsset(webContents);
}

const activeToutiaoCoverUploads = new WeakMap<WebContents, Promise<boolean>>();

async function uploadCover(webContents: WebContents, coverPath: string): Promise<boolean> {
  const active = activeToutiaoCoverUploads.get(webContents);
  if (active) return await active;
  const task = uploadCoverOnce(webContents, coverPath);
  activeToutiaoCoverUploads.set(webContents, task);
  try {
    return await task;
  } finally {
    if (activeToutiaoCoverUploads.get(webContents) === task) activeToutiaoCoverUploads.delete(webContents);
  }
}

export async function ensureToutiaoEditor(webContents: WebContents, timeoutMs = 120_000): Promise<void> {
  // A works-management page shares the platform origin, but has no editor.
  // Preserve an open editor (including its draft query); navigate other pages
  // directly to the writing page before applying the existing draft recovery.
  if (!/^https:\/\/mp\.toutiao\.com\/profile_v4\/graphic\/publish\/?(?:[?#]|$)/.test(webContents.getURL())) {
    await webContents.loadURL(PUBLISH_URL);
  }
  const deadline = Date.now() + timeoutMs;
  let draftChecked = false;
  while (Date.now() < deadline) {
    if (!draftChecked) {
      draftChecked = true;
      if (await resumeVisibleDraft(webContents)) {
        await delay(800);
        continue;
      }
    }
    const ready = await webContents.executeJavaScript(`(() => { ${editorLookup} return Boolean(title && body); })()`);
    if (ready) return;
    await delay(500);
  }
  throw new Error('TOUTIAO_EDITOR_NOT_READY: 编辑器未加载完成，请检查当前页面后重试');
}

async function writeToutiaoContent(
  webContents: WebContents,
  title: string,
  html: string,
  method: 'insert' | 'paste',
): Promise<NonNullable<ToutiaoContentCheck['writePath']>> {
  return await webContents.executeJavaScript(`(() => {
    ${editorLookup}
    ${bodyInspection}
    if (!(title instanceof HTMLInputElement || title instanceof HTMLTextAreaElement) || !(body instanceof HTMLElement)) return 'editor_missing';
    const requestedTitle = ${JSON.stringify(title)};
    const requestedHtml = ${JSON.stringify(html)};
    const descriptor = Object.getOwnPropertyDescriptor(
      title instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      'value',
    );
    descriptor?.set?.call(title, requestedTitle);
    title.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: requestedTitle }));
    title.dispatchEvent(new Event('change', { bubbles: true }));

    body.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(body);
    selection?.removeAllRanges();
    selection?.addRange(range);
    if (${JSON.stringify(method)} === 'paste') {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/html', requestedHtml);
      const handled = !body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
      if (handled) return 'editor_paste';
    }

    const parser = document.createElement('div');
    parser.innerHTML = requestedHtml;
    let inserted = false;
    try { inserted = document.execCommand('insertHTML', false, requestedHtml); } catch { inserted = false; }
    const replacedDom = !inserted || readBody(body).compactText !== readBody(parser).compactText;
    if (replacedDom) {
      body.replaceChildren();
      body.insertAdjacentHTML('afterbegin', requestedHtml);
    }
    body.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: null }));
    body.dispatchEvent(new Event('change', { bubbles: true }));
    body.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    return replacedDom ? 'replace_dom' : 'insert_html';
  })()`);
}

type ToutiaoContentVerification = Pick<DraftFillResult, 'title' | 'bodyTextLength' | 'formatVerification' | 'url'> & {
  check: Omit<ToutiaoContentCheck, 'method' | 'writePath'>;
};

export async function verifyToutiaoContent(
  webContents: WebContents,
  title: string,
  html: string,
): Promise<ToutiaoContentVerification> {
  return await webContents.executeJavaScript(`(() => {
    ${editorLookup}
    ${bodyInspection}
    const parser = document.createElement('div');
    parser.innerHTML = ${JSON.stringify(html)};
    const expected = readBody(parser);
    const actual = readBody(body);
    const actualTitle = title instanceof HTMLInputElement || title instanceof HTMLTextAreaElement ? normalize(title.value) : '';
    const labels = { headings: '小标题', lists: '列表', quotes: '引用', dividers: '分隔线', images: '正文图片' };
    const degradedBlocks = Object.keys(expected.structure).filter((key) => actual.structure[key] < expected.structure[key]).map((key) => labels[key]);
    const expectedText = expected.compactText;
    const actualText = actual.compactText;
    let mismatchAt = null;
    let expectedSpanLength = 0;
    let actualSpanLength = 0;
    if (expectedText !== actualText) {
      let offset = 0;
      while (expectedText[offset] === actualText[offset]) offset++;
      let expectedEnd = expectedText.length;
      let actualEnd = actualText.length;
      while (expectedEnd > offset && actualEnd > offset && expectedText[expectedEnd - 1] === actualText[actualEnd - 1]) {
        expectedEnd--;
        actualEnd--;
      }
      mismatchAt = offset + 1;
      expectedSpanLength = expectedEnd - offset;
      actualSpanLength = actualEnd - offset;
    }
    let difference = 'match';
    if (!body) difference = 'editor_missing';
    else if (!expectedText.length) difference = 'empty_source';
    else if (mismatchAt !== null) {
      difference = expectedSpanLength === 0 ? 'extra_text' : actualSpanLength === 0 ? 'missing_text' : 'changed_text';
    }
    return {
      title: actualTitle,
      bodyTextLength: actual.length,
      check: {
        titleFound: Boolean(title), editorFound: Boolean(body),
        titleFilled: Boolean(title) && actualTitle === normalize(${JSON.stringify(title)}),
        bodyFilled: difference === 'match', difference,
        expectedLength: expectedText.length, actualLength: actualText.length,
        mismatchAt, expectedSpanLength, actualSpanLength,
        expectedBlocks: expected.structure, actualBlocks: actual.structure,
      },
      formatVerification: { expected: expected.structure, actual: actual.structure, preserved: degradedBlocks.length === 0, degradedBlocks },
      url: location.href,
    };
  })()`);
}

export function describeToutiaoContentMismatch(content: ToutiaoContentVerification): string {
  const { titleFilled, bodyFilled, expectedLength, actualLength, mismatchAt, difference } = content.check;
  const location = mismatchAt === null ? '' : `, mismatchAt=${mismatchAt}`;
  const format = content.formatVerification.preserved ? '' : `, 未保留${content.formatVerification.degradedBlocks.join('、')}`;
  return `title=${titleFilled}, body=${bodyFilled}, expectedLength=${expectedLength}, actualLength=${actualLength}${location}, difference=${difference}${format}`;
}

async function recoverToutiaoContent(
  webContents: WebContents,
  title: string,
  html: string,
  stage: Exclude<ToutiaoContentDiagnostic['stage'], 'before_publish'>,
  initialWrite: ToutiaoContentCheck['writePath'] = null,
): Promise<ToutiaoContentVerification> {
  let content = await verifyToutiaoContent(webContents, title, html);
  const checks: ToutiaoContentCheck[] = [{ method: initialWrite ? 'insert' : 'read', writePath: initialWrite, ...content.check }];
  for (const method of ['paste', 'insert'] as const) {
    if (content.check.titleFilled && content.check.bodyFilled && content.formatVerification.preserved) break;
    const writePath = await writeToutiaoContent(webContents, title, html, method);
    await delay(method === 'paste' ? 1_500 : 2_000);
    content = await verifyToutiaoContent(webContents, title, html);
    checks.push({ method, writePath, ...content.check });
  }
  const diagnostic: ToutiaoContentDiagnostic = { stage, checks };
  if (!content.check.titleFilled || !content.check.bodyFilled) {
    const code = stage === 'initial_fill' ? 'TOUTIAO_CONTENT_FILL_FAILED' : 'TOUTIAO_CONTENT_NOT_STABLE';
    throw Object.assign(new Error(`${code}: ${describeToutiaoContentMismatch(content)}`), { details: { toutiaoContent: diagnostic } });
  }
  if (!content.formatVerification.preserved) {
    throw Object.assign(new Error(`TOUTIAO_FORMAT_DEGRADED: 头条号编辑器未保留${content.formatVerification.degradedBlocks.join('、')}`), { details: { toutiaoContent: diagnostic } });
  }
  return content;
}

export async function fillToutiaoDraft(
  webContents: WebContents,
  title: string,
  html: string,
  coverPath: string,
): Promise<DraftFillResult> {
  await ensureToutiaoEditor(webContents);
  const initialWrite = await writeToutiaoContent(webContents, title, html, 'insert');
  await delay(1_200);
  await recoverToutiaoContent(webContents, title, html, 'initial_fill', initialWrite);
  let noAdsSelected: boolean | null;
  try {
    noAdsSelected = await ensureNoAds(webContents);
  } catch (error) {
    throw new Error(`TOUTIAO_NO_ADS_STAGE: ${error instanceof Error ? error.message : String(error)}`);
  }
  let aiDeclarationSelected: boolean;
  try {
    aiDeclarationSelected = await ensureAiDeclaration(webContents);
  } catch (error) {
    throw new Error(`TOUTIAO_AI_DECLARATION_STAGE: ${error instanceof Error ? error.message : String(error)}`);
  }
  let coverUploaded: boolean;
  try {
    coverUploaded = await uploadCover(webContents, coverPath);
  } catch (error) {
    throw new Error(`TOUTIAO_COVER_STAGE: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!coverUploaded) throw new Error('TOUTIAO_COVER_NOT_APPLIED: 封面上传后未确认应用状态');
  await delay(1200);
  const finalNoAdsSelected = await ensureNoAds(webContents);
  const finalAiDeclarationSelected = await ensureAiDeclaration(webContents);
  let draftSaveState: DraftFillResult['draftSaveState'] = 'unknown';
  for (let attempt = 0; attempt < 12; attempt += 1) {
    draftSaveState = await webContents.executeJavaScript(`(() => { const text=String(document.body?.innerText||'').replace(/\\s+/g,' '); if(/保存失败/.test(text))return 'failed'; if(/(?:草稿)?已保存|保存成功/.test(text))return 'saved'; if(/保存中|正在保存/.test(text))return 'saving'; return 'unknown'; })()`);
    if (draftSaveState === 'saved' || draftSaveState === 'failed') break;
    await delay(500);
  }
  const { check, ...stableContent } = await recoverToutiaoContent(webContents, title, html, 'after_save_check');
  const finalState = await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    return {
      previewButtonDetected: [...document.querySelectorAll('button,[role="button"]')]
        .some((element) => normalize(element.textContent).includes('预览并发布')),
      url: location.href,
    };
  })()`);
  await webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
    const label = [...document.querySelectorAll('label')]
      .find((candidate) => normalize(candidate.textContent) === '引用AI');
    if (label instanceof HTMLElement) label.scrollIntoView({ block: 'center', inline: 'nearest' });
    return Boolean(label);
  })()`);
  await delay(500);
  return {
    ...stableContent,
    titleFilled: check.titleFilled,
    bodyFilled: check.bodyFilled,
    coverUploaded,
    noAdsSelected: finalNoAdsSelected ?? noAdsSelected,
    aiDeclarationSelected: finalAiDeclarationSelected || aiDeclarationSelected,
    draftSaveState,
    previewButtonDetected: finalState.previewButtonDetected,
    url: finalState.url,
  } as DraftFillResult;
}
