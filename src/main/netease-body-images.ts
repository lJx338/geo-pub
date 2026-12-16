import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeImage, type WebContents } from 'electron';
import { readBodyImageFile, type BodyImageSlot } from './body-image-file.js';

type Image = { source: string; prefix: string };
type Action = 'read' | 'position' | 'caret' | 'select' | 'open' | 'file' | 'confirm' | 'close';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// NetEase retries one timed-out network request in the same picker. Leave
// time for both 120-second attempts and for the uploaded item to render.
const NATIVE_UPLOAD_TIMEOUT_MS = 120_000;
const UPLOAD_CONFIRM_TIMEOUT_MS = 2 * NATIVE_UPLOAD_TIMEOUT_MS + 10_000;
const UPLOAD_CONFIRM_TIMEOUT_MESSAGE = '网易号未确认图片已上传完成，已等待平台的上传重试';
const NETEASE_BODY_IMAGE_WIDTH = 1125;

export function neteaseBodyText(body: HTMLElement) {
  return [...body.querySelectorAll('[data-text="true"]')].filter(node => !node.closest('.rich-editor-image-container'))
    .map(node => node.textContent || '').join('\n');
}

function picturePage(action: Action, marker: string) {
  const editor = document.querySelector<HTMLElement>('.public-DraftEditor-content[contenteditable="true"]');
  const compact = (value: string) => value.replace(/[\s\u200b-\u200d\ufeff]/g, '');
  const visible = (element: Element) => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
  const source = (image: HTMLImageElement) => {
    const url = URL.parse(image.currentSrc || image.src, location.href);
    return url && /^(http|https):$/.test(url.protocol) && /(?:^|\.)(?:126\.net|127\.net|163\.com|126\.com|netease\.com)$/.test(url.hostname) ? url.href : '';
  };
  const leaves = [...(editor?.querySelectorAll('[data-text="true"]') || [])].filter(node => !node.closest('.rich-editor-image-container'));
  const textBefore = (after: Node) => compact(leaves.filter(leaf => leaf.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING)
    .map(leaf => leaf.textContent).join(''));
  const slot = marker ? leaves.find(leaf => leaf.textContent?.trim() === marker) : undefined;
  const modal = [...document.querySelectorAll<HTMLElement>('.ne-modal.picture-adder')].find(visible);
  const images = [...(editor?.querySelectorAll<HTMLImageElement>('.rich-editor-image-container img[src]') || [])]
    .map(image => ({ source: source(image), prefix: textBefore(image) }));
  const result = { images, prefix: slot ? textBefore(slot) : '', markerPresent: Boolean(slot), selected: false,
    point: null as { x: number; y: number } | null, dialog: Boolean(modal), selector: '', confirmed: false, error: '' };
  if (action === 'close' && modal) modal.querySelector<HTMLButtonElement>('button.ne-modal-close')?.click();
  if (!editor) return result;
  if (action === 'read' && slot) {
    const selection = window.getSelection();
    result.selected = Boolean(selection?.anchorNode && selection.focusNode && slot.contains(selection.anchorNode)
      && slot.contains(selection.focusNode) && selection.toString() === marker);
  }
  if ((action === 'position' || action === 'caret' || action === 'select') && slot) {
    slot.scrollIntoView({ block: 'center', inline: 'nearest' });
    editor.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(slot.firstChild ?? slot);
    const box = range.getClientRects()[0];
    if (action === 'position' && box) {
      const x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2);
      if (slot.contains(document.elementFromPoint(x, y))) result.point = { x, y };
    }
    if (action === 'caret' || action === 'select') {
      if (action === 'caret') range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      result.selected = action === 'caret'
        ? Boolean(selection?.anchorNode && slot.contains(selection.anchorNode) && selection.isCollapsed)
        : selection?.toString() === marker;
    }
  }
  if (action === 'open' && !modal) {
    const selection = window.getSelection();
    const inSlot = !marker || Boolean(slot && selection?.anchorNode && selection.focusNode && slot.contains(selection.anchorNode) && slot.contains(selection.focusNode));
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button.rich-editor-panel-item')].filter(button =>
      visible(button) && !button.disabled && button.querySelector('img[src*="icon_image"]'));
    if (!inSlot) result.error = '网易号正文插图光标已移动';
    else if (buttons.length !== 1) result.error = '未找到唯一的网易号正文图片工具';
    else {
      buttons[0]!.click();
      result.selected = true;
    }
  }
  if (action === 'file' && modal) {
    const fields = [...modal.querySelectorAll<HTMLInputElement>('input[type="file"][name="pic"][accept*="image/"]')].filter(input => !input.disabled);
    if (fields.length === 1) {
      document.querySelectorAll('[data-geo-netease-body-file]').forEach(field => field.removeAttribute('data-geo-netease-body-file'));
      fields[0]!.setAttribute('data-geo-netease-body-file', '');
      result.selector = '[data-geo-netease-body-file]';
    }
  }
  if (action === 'confirm' && modal) {
    const failedUpload = modal.querySelector<HTMLElement>('.picture-item-status.error');
    if (failedUpload || /上传失败|不支持该格式|超出大小限制/.test(modal.innerText)) {
      result.error = failedUpload?.innerText.trim() || '网易号提示图片上传失败';
    }
    const buttons = [...modal.querySelectorAll<HTMLButtonElement>('.ne-modal-footer button.s-confirm-btn')].filter(button =>
      visible(button) && !button.disabled && /^确定\(1\)$/.test(button.innerText.replace(/\s+/g, '')));
    const thumbnail = modal.querySelector<HTMLImageElement>('.picture-item img[src]');
    if (!result.error && thumbnail && source(thumbnail) && buttons.length === 1) {
      buttons[0]!.click();
      result.confirmed = true;
    }
  }
  return result;
}

const step = (webContents: WebContents, action: Action, marker = ''): Promise<ReturnType<typeof picturePage>> =>
  webContents.executeJavaScript(`(${picturePage.toString()})(${JSON.stringify(action)},${JSON.stringify(marker)})`);

async function waitFor(webContents: WebContents, action: Action, marker: string, done: (state: Awaited<ReturnType<typeof step>>) => boolean, message: string, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  do {
    const state = await step(webContents, action, marker);
    if (state.error) throw new Error(state.error);
    if (done(state)) return state;
    await wait(300);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function selectImageFile(webContents: WebContents, path: string, marker: string) {
  const api = webContents.debugger;
  const opened = await step(webContents, 'open', marker);
  if (!opened.selected) throw new Error(opened.error || '无法打开网易号正文图片工具');
  const { selector } = await waitFor(webContents, 'file', marker, state => Boolean(state.selector), '未找到唯一的网易号图片上传控件');
  const { root } = await api.sendCommand('DOM.getDocument', { depth: 0 });
  const { nodeId } = await api.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error('正文图片上传控件已失效');
  await api.sendCommand('DOM.setFileInputFiles', { files: [path], nodeId });
}

async function chooseImage(webContents: WebContents, path: string, marker: string, canRetry: boolean) {
  const confirm = () => waitFor(webContents, 'confirm', marker, state => state.confirmed,
    UPLOAD_CONFIRM_TIMEOUT_MESSAGE, UPLOAD_CONFIRM_TIMEOUT_MS);
  const before = (await step(webContents, 'read', marker)).images.length;
  await selectImageFile(webContents, path, marker);
  const started = Date.now();
  try {
    await confirm();
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const elapsed = Date.now() - started;
    const timedOut = elapsed >= 2 * NATIVE_UPLOAD_TIMEOUT_MS - 1_000
      && (/^上传失败\s*请重试$/.test(message) || message === UPLOAD_CONFIRM_TIMEOUT_MESSAGE);
    if (!canRetry || !timedOut) throw error;
    const state = await step(webContents, 'read', marker);
    if (!state.dialog || state.images.length !== before || (marker && !state.markerPresent)) throw error;
  }
  // A fresh native picker gets one extra attempt after the platform exhausts
  // its network retry. Earlier images are kept and no publish action is sent.
  await step(webContents, 'close');
  await waitFor(webContents, 'read', marker, state => !state.dialog, '网易号图片上传窗口未关闭，无法重试');
  await wait(350);
  if (marker && !(await step(webContents, 'caret', marker)).selected) throw new Error('重试前未在原插图位置建立光标');
  await wait(150);
  await selectImageFile(webContents, path, marker);
  await confirm();
  return true;
}

async function eraseMarker(webContents: WebContents, marker: string) {
  const api = webContents.debugger;
  // The closing picker can restore focus after an initial selection. Recheck
  // the exact marker before deleting and retry if Draft.js ignores the input.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await step(webContents, 'read', marker)).markerPresent) return;
    webContents.focus();
    if (!(await step(webContents, 'select', marker)).selected) continue;
    await wait(150);
    if (!(await step(webContents, 'read', marker)).selected) continue;
    await api.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, commands: ['deleteBackward'] });
    await api.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await wait(300);
  }
}

function prepareUploadFile(file: Awaited<ReturnType<typeof readBodyImageFile>>) {
  if (file.extension === 'webp') {
    return { bytes: nativeImage.createFromBuffer(file.bytes).toPNG(), extension: 'png' };
  }
  if (file.extension === 'jpg' && file.bytes.length > 512 * 1024) {
    const photo = nativeImage.createFromBuffer(file.bytes);
    if (photo.getSize().width > NETEASE_BODY_IMAGE_WIDTH) {
      // NetEase already scales these large photos on its CDN. Scale the
      // temporary upload copy first to reduce transfer time on slow links.
      const bytes = photo.resize({ width: NETEASE_BODY_IMAGE_WIDTH, quality: 'best' }).toJPEG(90);
      if (bytes.length && bytes.length < file.bytes.length) return { bytes, extension: 'jpg' };
    }
  }
  return file;
}

export async function uploadNeteaseBodyImages(webContents: WebContents, slots: BodyImageSlot[], coverPath: string) {
  const directory = slots.length ? await mkdtemp(join(tmpdir(), 'geo-netease-body-')) : undefined;
  const api = webContents.debugger;
  const ownsDebugger = !api.isAttached();
  const uploaded: Image[] = [];
  let retried = false;
  try {
    if (ownsDebugger) api.attach('1.3');
    if (!slots.length) {
      // Auto-cover requires one image even for the legacy text-only workflow.
      await access(coverPath);
      await chooseImage(webContents, coverPath, '', true);
      const { images } = await waitFor(webContents, 'read', '', state => !state.dialog && state.images.length === 1 && Boolean(state.images[0]?.source), '未读到用于自动封面的正文图片', 12_000);
      return images;
    }
    for (const { marker, source } of slots) {
      const { bytes, extension } = prepareUploadFile(await readBodyImageFile(source));
      if (!bytes.length) throw new Error('正文图片无法转换为网易号支持的格式');
      const path = join(directory!, `image-${uploaded.length + 1}.${extension}`);
      await writeFile(path, bytes, { mode: 0o600 });
      const position = await step(webContents, 'position', marker);
      if (!position.point) throw new Error('未定位到正文指定插图位置');
      for (const type of ['mousePressed', 'mouseReleased']) await api.sendCommand('Input.dispatchMouseEvent', {
        type, ...position.point, button: 'left', clickCount: 1,
      });
      if (!(await step(webContents, 'caret', marker)).selected) throw new Error('未在插图位置建立网易号编辑器光标');
      await wait(150);
      retried = (await chooseImage(webContents, path, marker, !retried)) || retried;
      const matchesPosition = (state: Awaited<ReturnType<typeof step>>) => {
        const image = state.images.at(-1);
        return !state.dialog && state.images.length === uploaded.length + 1 && Boolean(image?.source)
          && image?.prefix.replace(marker, '') === position.prefix
          && uploaded.every((previous, index) => state.images[index]?.source === previous.source && state.images[index]?.prefix === previous.prefix);
      };
      let state = await waitFor(webContents, 'read', marker, matchesPosition, '未在正文指定位置读到上传后的图片', 14_000);
      if (state.markerPresent) {
        await eraseMarker(webContents, marker);
        state = await waitFor(webContents, 'read', marker, current => matchesPosition(current) && !current.markerPresent, '正文插图位置标记未移除');
      }
      uploaded.push(state.images.at(-1)!);
    }
    return uploaded;
  } catch (error) {
    await step(webContents, 'close').catch(() => undefined);
    for (const { marker } of slots) await eraseMarker(webContents, marker).catch(() => undefined);
    const position = slots.length ? `第 ${uploaded.length + 1}/${slots.length} 张正文图片：` : '';
    throw new Error(`NETEASE_BODY_IMAGE_FAILED: ${position}${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    if (ownsDebugger && api.isAttached()) api.detach();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export async function verifyNeteaseBodyImages(webContents: WebContents, expected: Image[]) {
  const { images } = await step(webContents, 'read');
  if (images.length !== expected.length || expected.some((photo, index) => photo.source !== images[index]?.source || photo.prefix !== images[index]?.prefix)) {
    throw new Error(`NETEASE_BODY_IMAGE_VERIFY_FAILED: 网易号未完整保留 ${expected.length} 张已上传图片，已停止发布`);
  }
  return images.length;
}

export async function readNeteaseBodyImageCount(webContents: WebContents) {
  const { images } = await step(webContents, 'read');
  return images.filter(image => image.source).length;
}
