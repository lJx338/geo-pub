import { access, readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { createHash } from 'node:crypto';
import type { WebContents } from 'electron';

type CoverPlatform = 'zhihu' | 'penguin' | 'sohu';
export interface ArticleCoverResult { coverUploaded: boolean; coverStatus: 'skipped' | 'applied' }
const applied = new WeakMap<WebContents, { url: string; hash: string; signature: string }>();

// Only controls inside the article cover section and its image picker are
// eligible. A body image, upload thumbnail or an unrelated confirmation does
// not prove that the cover was applied.
function coverPage(platform: CoverPlatform, action: 'read' | 'open' | 'local' | 'confirm' | 'select' | 'single' | 'file' | 'close' | 'remove') {
  const text = (element: Element) => (element.textContent || '').replace(/\s+/g, ' ').trim();
  const visible = (element: Element) => {
    const r = element.getBoundingClientRect(), s = getComputedStyle(element);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const all = (root: ParentNode, selector = '*') => [...root.querySelectorAll(selector)];
  const labelText = platform === 'zhihu' ? '添加封面' : '封面';
  const label = all(document).find(e => visible(e) && (text(e) === labelText ||
    [...e.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join('').trim() === labelText));
  let section: Element | null = platform === 'penguin' ? document.querySelector('[class*="articleCoverWrap"]') : label?.parentElement || null;
  for (let depth = 0; section && depth < 5; depth++, section = section.parentElement) {
    if (section === document.body || section.querySelector('[contenteditable="true"],textarea')) { section = null; break; }
    if (section.querySelector('input[type="file"],img,.pic-cover,.cover-button') || /添加文章封面|上传图片|更换封面|编辑封面/.test(text(section)) || platform === 'penguin') break;
  }
  const knownDialogs = all(document, '[role="dialog"],.Modal,.el-dialog');
  const pickerContainers = all(document, 'div,section').filter(e => visible(e) &&
    /本地上传/.test(text(e)) && /确认|确定|上传图片/.test(text(e)) && !e.querySelector('[contenteditable="true"],textarea'));
  const dialogs = [...new Set([...knownDialogs, ...pickerContainers])].filter(e => visible(e) &&
    /封面|裁剪|截取|剪裁|本地上传/.test(text(e)) && !/确认发布|发布文章|提交审核/.test(text(e)));
  const inner = dialogs.sort((a, b) => text(a).length - text(b).length)[0];
  const picker = platform === 'penguin' ? inner?.closest('.omui-dialog-wrapper.open,[role="dialog"]') || inner : inner;
  const sohuCoverPicker = platform === 'sohu' && picker?.closest('.win-mask,.mp-dialog,.el-dialog,[role="dialog"]');
  // Sohu's crop window has no dialog role and is separate from the library picker.
  const crop = platform === 'sohu' ? all(document, 'button.positive-button.sure-btn').filter(visible).flatMap(confirm => {
    if (text(confirm) !== '确定') return [];
    for (let parent = confirm.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.querySelector('[contenteditable="true"],textarea')) break;
      const cancel = all(parent, 'button.negative-button.cancel-btn').find(e => visible(e) && text(e) === '取消');
      if (cancel && all(parent).some(e => visible(e) && text(e) === '裁剪封面')) return [{ root: parent, confirm, cancel }];
    }
    return [];
  })[0] : undefined;
  const dialog = crop?.root || (sohuCoverPicker && /正文图片|封面/.test(text(sohuCoverPicker)) ? sohuCoverPicker : picker);
  // Sohu keeps all tabs mounted. Only the active tab contributes a selection.
  const selectedCount = platform === 'sohu' && dialog instanceof HTMLElement && dialog.innerText.match(/已选择\s*(\d+)\s*张/);
  const images = (root: Element | undefined | null) => root ? all(root, 'img').filter((e): e is HTMLImageElement =>
    e instanceof HTMLImageElement && visible(e) && e.complete && e.naturalWidth >= 100 && e.naturalHeight >= 60) : [];
  const signature = section ? images(section).map(e => e.currentSrc || e.src).concat(all(section).filter(visible).flatMap(e => {
    const r = e.getBoundingClientRect(), bg = getComputedStyle(e).backgroundImage;
    return r.width >= 80 && r.height >= 50 && bg !== 'none' && /url\(/.test(bg) ? [bg] : [];
  })).filter(src => platform !== 'penguin' || !src.includes('bg_default_pic.png')).sort().join('|') : '';
  const error = all(document, '[role="alert"],.el-message,.Toast,.omui-message').filter(visible).map(text)
    .find(value => /上传失败|图片.*(?:过小|过大|超过|不支持|失败)|格式.*(?:不支持|错误)|文件.*(?:过大|超过)/.test(value)) || '';
  const result = { found: Boolean(section), signature, dialog: Boolean(dialog), crop: Boolean(crop), error, selector: '', confirmClipped: false, point: null as { x: number; y: number } | null };
  const clickable = (element: Element | null | undefined): element is HTMLElement => element instanceof HTMLElement
    && visible(element) && !element.closest(':disabled,[aria-disabled="true"],.disable-button,.is--disabled,[inert]');
  const point = (element?: Element | null) => {
    if (!(element instanceof HTMLElement) || !visible(element) || element.matches(':disabled,[aria-disabled="true"],.disable-button,.is--disabled')) return null;
    if (platform === 'sohu' && !clickable(element)) return null;
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = element.getBoundingClientRect();
    if (platform === 'zhihu') {
      const p = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      const hit = document.elementFromPoint(p.x, p.y);
      return hit && element.contains(hit) ? p : null;
    }
    const viewport = document.documentElement;
    const left = Math.max(0, r.left), right = Math.min(viewport.clientWidth, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(viewport.clientHeight, r.bottom);
    if (right <= left || bottom <= top) return null;
    // A fixed picker can extend below a short viewport even after scrolling.
    // Hit-test the part of the button that is actually on screen.
    for (const yFraction of [0.5, 0.25, 0.75]) for (const xFraction of [0.5, 0.25, 0.75]) {
      const p = { x: left + (right - left) * xFraction, y: top + (bottom - top) * yFraction };
      if (element.contains(document.elementFromPoint(p.x, p.y))) return p;
    }
    return null;
  };
  const exact = (root: ParentNode | undefined | null, pattern: RegExp) => root ? all(root).filter(e => visible(e) && pattern.test(text(e)))
    .sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height)[0] : undefined;
  if (action === 'single' && section) {
    const single = all(section, 'label').find(e => text(e) === '单图');
    if (single && !(single.querySelector('input') as HTMLInputElement | null)?.checked) result.point = point(single);
  }
  if (action === 'open' && section) {
    const add = platform === 'penguin' ? section.querySelector('button[class*="addCoverBtn"]') : undefined;
    result.point = point(exact(section, /^(?:更换封面|更换|重新上传|替换|修改封面|编辑封面)$/) || add ||
      exact(section, /^(?:\+?\s*添加文章封面|[\s\S]*上传图片)$/) || section.querySelector('.pic-cover') || images(section)[0]);
  }
  if (action === 'local' && dialog) result.point = point(exact(dialog, /^本地上传$/));
  if (action === 'close' && platform === 'sohu' && dialog) {
    const close = crop?.cancel || (dialog === sohuCoverPicker ? all(dialog, 'button,[role="button"],.close-btn,.el-dialog__close,.mp-icon-close').find(element =>
      clickable(element) && (/^(?:取消|关闭|×|✕)$/.test(text(element))
        || /关闭|取消/.test(element.getAttribute('aria-label') || element.getAttribute('title') || '')
        || element.matches('.close-btn,.el-dialog__close,.mp-icon-close'))) : undefined);
    result.point = point(close);
  }
  if (action === 'remove' && platform === 'sohu' && section && !dialog) {
    result.point = point(section.querySelector('.pic-cover .mp-icon-close'));
  }
  if (action === 'file' && !crop) {
    const root = dialog || section;
    const inputs = root ? all(root, 'input[type="file"]').filter(e => {
      const input = e as HTMLInputElement;
      if (input.disabled || (input.accept && !/image|jpg|jpeg|png/i.test(input.accept))) return false;
      // File inputs themselves can be display:none; their tab must be visible.
      let parent = input.parentElement;
      while (parent && parent !== root) { if (getComputedStyle(parent).display === 'none' || getComputedStyle(parent).visibility === 'hidden') return false; parent = parent.parentElement; }
      return true;
    }) : [];
    if (inputs.length === 1) {
      all(document, '[data-geo-article-cover-file]').forEach(e => e.removeAttribute('data-geo-article-cover-file'));
      inputs[0]!.setAttribute('data-geo-article-cover-file', 'true');
      result.selector = '[data-geo-article-cover-file="true"]';
    }
  }
  if (action === 'confirm' && dialog) {
    // Wait for a decoded image, and never click a disabled upload confirmation.
    if (platform === 'zhihu') {
      if (images(dialog).length || dialog.querySelector('canvas')) result.point = point(exact(dialog, /^(?:确定|确认|完成|保存)$/));
      return result;
    }
    const selected = !selectedCount || Number(selectedCount[1]) > 0;
    if (crop || (selected && (images(dialog).length || dialog.querySelector('canvas')))) {
      const pattern = /^(?:确定|确认|完成|保存)$/;
      const footer = all(dialog, '.positive-button').find(element => clickable(element) && pattern.test(text(element)));
      const label = crop?.confirm || footer || exact(dialog, pattern);
      const button = label?.closest('button,[role="button"],.positive-button,.disable-button') || label;
      if (clickable(button)) {
        result.point = point(button);
        const rect = button.getBoundingClientRect();
        result.confirmClipped = !result.point && (rect.top < 0 || rect.bottom > document.documentElement.clientHeight);
      }
    }
  }
  if (action === 'select' && !crop && dialog) {
    const selectionText = platform === 'sohu' && dialog instanceof HTMLElement ? dialog.innerText : text(dialog);
    if (/已选择\s*[1-9]|已选\s*[1-9]/.test(selectionText)) return result;
    const uploaded = images(dialog);
    if (uploaded.length === 1) result.point = point(uploaded[0]);
  }
  return result;
}

export async function fillArticleCover(webContents: WebContents, platform: CoverPlatform, coverPath = ''): Promise<ArticleCoverResult> {
  if (!coverPath.trim()) throw new Error('COVER_REQUIRED: 必须选择封面图片');
  const filePath = resolve(coverPath);
  await access(filePath);
  if (!['.png', '.jpg', '.jpeg'].includes(extname(filePath).toLowerCase())) throw new Error(`${platform.toUpperCase()}_COVER_FORMAT_UNSUPPORTED: 封面请使用 PNG、JPG 或 JPEG`);
  const hash = createHash('sha256').update(await readFile(filePath)).digest('hex');
  const inspect = (action: Parameters<typeof coverPage>[1]) => webContents.executeJavaScript(`(${coverPage.toString()})(${JSON.stringify(platform)},${JSON.stringify(action)})`) as Promise<ReturnType<typeof coverPage>>;
  const pause = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));
  const debuggerApi = webContents.debugger, owned = !debuggerApi.isAttached();
  if (owned) debuggerApi.attach('1.3');
  const originalZoom = platform !== 'zhihu' ? webContents.getZoomFactor() : 1;
  let zoom = originalZoom;
  const click = async (p: { x: number; y: number } | null) => {
    if (!p) return false;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await debuggerApi.sendCommand('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    await pause(); return true;
  };
  const dismissSohuDialogs = async (state: Awaited<ReturnType<typeof inspect>>) => {
    for (let dismissed = 0; state.dialog && dismissed < 2; dismissed++) {
      const wasCrop = state.crop;
      if (!await click((await inspect('close')).point)) break;
      for (let attempt = 0; attempt < 8; attempt++) {
        state = await inspect('read');
        if (!state.dialog || state.crop !== wasCrop) break;
        await pause();
      }
    }
    if (state.dialog) throw new Error('无法关闭上一次的搜狐封面选择或裁剪窗口');
    return state;
  };
  const findInput = async () => {
    let input = await inspect('file');
    if (!input.selector && !input.crop) {
      if (!input.dialog) await click((await inspect('open')).point);
      await click((await inspect('local')).point);
      for (let attempt = 0; attempt < 20; attempt++) {
        input = await inspect('file');
        if (input.selector || input.crop) break;
        await pause();
      }
    }
    return input;
  };
  try {
    let before = await inspect('read');
    const previous = applied.get(webContents);
    if (previous?.hash === hash && previous.url === webContents.getURL() && before.signature === previous.signature && !before.dialog) return { coverUploaded: true, coverStatus: 'applied' };
    if (!before.found) throw new Error('未找到文章封面区域');
    // An open Sohu picker can contain a previous selection with no file input.
    // Dismiss it before applying the current request's image.
    if (platform === 'sohu' && before.dialog) before = await dismissSohuDialogs(before);
    await click((await inspect('single')).point);
    let input = await findInput();
    if (platform === 'sohu' && input.crop && before.signature) {
      // Editing an existing cover can open a crop of that image without an uploader.
      before = await dismissSohuDialogs(input);
      if (!await click((await inspect('remove')).point)) throw new Error('未找到搜狐原封面的移除控件');
      for (let attempt = 0; attempt < 8; attempt++) {
        before = await inspect('read');
        if (!before.signature && !before.dialog) break;
        await pause();
      }
      if (before.signature || before.dialog) throw new Error('未确认搜狐原封面已移除');
      input = await findInput();
    }
    if (!input.selector) throw new Error('未找到唯一的封面上传控件');
    const dom = await debuggerApi.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
    const node = await debuggerApi.sendCommand('DOM.querySelector', { nodeId: dom.root.nodeId, selector: input.selector });
    if (!node.nodeId) throw new Error('封面上传控件已失效');
    await debuggerApi.sendCommand('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [filePath] });
    let selected = false, confirmations = 0, cropConfirmations = 0, stable = 0, signature = '';
    let lastDialogWasCrop = false;
    for (let attempt = 0; attempt < 90; attempt++) {
      await pause();
      const state = await inspect('read');
      if (state.error) throw new Error(state.error);
      if (!state.dialog && state.signature && state.signature !== before.signature) {
        stable = state.signature === signature ? stable + 1 : 1; signature = state.signature;
        if (stable >= 3) {
          applied.set(webContents, { hash, url: webContents.getURL(), signature });
          return { coverUploaded: true, coverStatus: 'applied' };
        }
      } else stable = 0;
      lastDialogWasCrop = state.crop;
      if (state.dialog && (state.crop ? cropConfirmations : confirmations) < 3) {
        const confirmation = await inspect('confirm');
        if (await click(confirmation.point)) {
          if (confirmation.crop) cropConfirmations++;
          else confirmations++;
          await pause(1000);
        }
        else if (platform !== 'zhihu' && confirmation.confirmClipped && zoom > 0.5) {
          zoom = Math.max(0.5, zoom * 0.85);
          webContents.setZoomFactor(zoom);
          await pause();
        }
        else if (!selected && await click((await inspect('select')).point)) selected = true;
      }
    }
    if (lastDialogWasCrop) throw new Error('未确认搜狐封面裁剪已完成');
    throw new Error('上传后未确认新封面应用到文章，已停止继续发布');
  } catch (error) {
    throw new Error(`${platform.toUpperCase()}_COVER_NOT_APPLIED: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (zoom !== originalZoom && !webContents.isDestroyed()) webContents.setZoomFactor(originalZoom);
    if (owned && debuggerApi.isAttached()) debuggerApi.detach();
  }
}
