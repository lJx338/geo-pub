import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeImage, type WebContents } from 'electron';
import { readBodyImageFile, type BodyImageSlot } from './body-image-file.js';
export { prepareBodyImageSlots as preparePenguinBodyImages } from './body-image-file.js';

type CommittedImage = { src: string; prefix: string };
type ModelNode = { type: { name: string }; isText: boolean; text?: string; attrs: { info?: { src?: string } } };
type ModelDocument = { descendants: (visit: (node: ModelNode) => void) => void };
type Step = 'read' | 'position' | 'open' | 'file' | 'confirm' | 'remove' | 'close';

function bodyImagePage(action: Step, marker = '') {
  const body = document.querySelector<HTMLElement>('.ProseMirror[contenteditable="true"]');
  const doc = (body as (HTMLElement & { pmViewDesc?: { node?: ModelDocument } }) | null)?.pmViewDesc?.node;
  const normalize = (value: string) => value.replace(/[\s\u200b-\u200d\ufeff]/g, '');
  const visible = (element: Element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const remote = (value: string) => {
    const url = URL.parse(value, location.href);
    return url?.protocol === 'https:' && url.hostname.endsWith('.gtimg.com') ? url.href : '';
  };
  let text = '';
  const images: CommittedImage[] = [];
  doc?.descendants(node => {
    if (node.isText) text += node.text || '';
    if (node.type.name === 'imagePlugin') images.push({ src: remote(node.attrs.info?.src || ''), prefix: normalize(text) });
  });
  const markerOffset = marker ? text.indexOf(marker) : -1;
  const result = { modelReady: Boolean(doc), dialogOpen: false, selected: false, selector: '', confirmed: '',
    prefix: markerOffset === -1 ? '' : normalize(text.slice(0, markerOffset)), markerPresent: markerOffset !== -1, images, error: '' };
  const dialog = [...document.querySelectorAll<HTMLElement>('.omui-dialog-wrapper.open')].find(element =>
    visible(element) && element.innerText.includes('免费正版图库') && !element.innerText.includes('文内图片'));
  result.dialogOpen = Boolean(dialog);
  if (action === 'close' && dialog) dialog.querySelector<HTMLElement>('.omui-dialog-close')?.click();
  if (!body || !doc) return result;

  if (action === 'position' || action === 'remove' || action === 'open') {
    const slots = [...body.querySelectorAll('p')].filter(element => element.textContent?.trim() === marker);
    if (slots.length !== 1) return result;
    const slot = slots[0]!;
    const selection = window.getSelection();
    if (action !== 'open' || selection?.toString() !== marker) {
      slot.scrollIntoView({ block: 'center' });
      body.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(slot);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    result.selected = selection?.toString() === marker;
    if (action === 'remove' && result.selected) document.execCommand('delete');
    if (action === 'open') {
      const buttons = [...document.querySelectorAll<HTMLElement>('exeditor-toolbar-button[data-toolbar-item-of="imagePlugin"][label="插入图片"]')].filter(visible);
      if (dialog) result.error = '上一次的企鹅号正文图片窗口仍然打开';
      else if (buttons.length !== 1) result.error = '未找到唯一的企鹅号正文插图按钮';
      else if (result.selected) buttons[0]!.click();
    }
  }
  if (action === 'file' && dialog) {
    const fields = [...dialog.querySelectorAll<HTMLInputElement>('input[type="file"][multiple][accept*="image/"]')].filter(input => !input.disabled);
    if (fields.length === 1) {
      document.querySelectorAll('[data-geo-penguin-body-file]').forEach(element => element.removeAttribute('data-geo-penguin-body-file'));
      fields[0]!.setAttribute('data-geo-penguin-body-file', '');
      result.selector = '[data-geo-penguin-body-file]';
    }
  }
  if (action === 'confirm' && dialog) {
    if (/上传失败|图片格式不支持|图片大小超过/.test(dialog.innerText)) result.error = '企鹅号正文图片上传失败';
    const thumbnails = [...dialog.querySelectorAll<HTMLImageElement>('.omui-upload-image-item-thumb')];
    const thumbnail = thumbnails.length === 1 ? thumbnails[0] : undefined;
    const uploaded = thumbnail?.complete && thumbnail.naturalWidth ? remote(thumbnail.src) : '';
    const confirm = [...dialog.querySelectorAll<HTMLButtonElement>('.omui-dialog-footer button')].find(button =>
      visible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.textContent?.trim() === '确认');
    if (!result.error && uploaded && confirm) {
      confirm.click();
      result.confirmed = uploaded;
    }
  }
  return result;
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const step = (webContents: WebContents, action: Step, marker = ''): Promise<ReturnType<typeof bodyImagePage>> =>
  webContents.executeJavaScript(`(${bodyImagePage.toString()})(${JSON.stringify(action)},${JSON.stringify(marker)})`);

async function waitFor(webContents: WebContents, action: Step, marker: string, done: (result: Awaited<ReturnType<typeof step>>) => boolean, error: string, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await step(webContents, action, marker);
    if (result.error) throw new Error(result.error);
    if (done(result)) return result;
    await wait(250);
  } while (Date.now() < deadline);
  throw new Error(error);
}

export async function closePenguinBodyImageDialog(webContents: WebContents) {
  if (!(await step(webContents, 'close')).dialogOpen) return;
  await waitFor(webContents, 'read', '', result => !result.dialogOpen, '企鹅号正文图片窗口未关闭');
}

export async function uploadPenguinBodyImages(webContents: WebContents, slots: BodyImageSlot[]) {
  if (!slots.length) return [];
  const directory = await mkdtemp(join(tmpdir(), 'geo-penguin-body-'));
  const api = webContents.debugger;
  const own = !api.isAttached();
  const uploaded: CommittedImage[] = [];
  try {
    if (own) api.attach('1.3');
    for (const { marker, source } of slots) {
      const original = await readBodyImageFile(source);
      const bytes = original.extension === 'webp' ? nativeImage.createFromBuffer(original.bytes).toPNG() : original.bytes;
      const path = join(directory, `image-${uploaded.length + 1}.${original.extension === 'webp' ? 'png' : original.extension}`);
      if (!bytes.length) throw new Error('正文图片无法转换为企鹅号支持的格式');
      await writeFile(path, bytes, { mode: 0o600 });
      const position = await step(webContents, 'position', marker);
      if (!position.markerPresent || !position.selected) throw new Error('未定位到正文指定插图位置');
      await wait(150);
      const opened = await step(webContents, 'open', marker);
      if (opened.error || !opened.selected) throw new Error(opened.error || '未打开企鹅号正文图片工具');
      const { selector } = await waitFor(webContents, 'file', marker, result => Boolean(result.selector), '未找到本地图片上传控件');
      const { root } = await api.sendCommand('DOM.getDocument');
      const { nodeId } = await api.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (!nodeId) throw new Error('正文图片上传控件已失效');
      await api.sendCommand('DOM.setFileInputFiles', { nodeId, files: [path] });
      const { confirmed } = await waitFor(webContents, 'confirm', marker, result => Boolean(result.confirmed), '未确认正文图片上传完成', 45_000);
      const image = { src: confirmed, prefix: position.prefix };
      const committed = (result: Awaited<ReturnType<typeof step>>) => {
        const current = result.images.at(-1);
        return !result.dialogOpen && result.images.length === uploaded.length + 1 && current?.src === image.src
          && current.prefix.replace(marker, '') === image.prefix
          && uploaded.every((previous, index) => result.images[index]?.src === previous.src && result.images[index]?.prefix === previous.prefix);
      };
      const state = await waitFor(webContents, 'read', marker, committed, '未读到指定位置的新图片');
      if (state.markerPresent) {
        await step(webContents, 'remove', marker);
        await waitFor(webContents, 'read', marker, result => committed(result) && !result.markerPresent, '未移除正文插图占位');
      }
      uploaded.push(image);
    }
    return uploaded;
  } catch (error) {
    await closePenguinBodyImageDialog(webContents).catch(() => undefined);
    for (const { marker } of slots) await step(webContents, 'remove', marker).catch(() => undefined);
    throw new Error(`PENGUIN_BODY_IMAGE_UPLOAD_FAILED: 第 ${uploaded.length + 1}/${slots.length} 张正文图片：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    if (own && api.isAttached()) api.detach();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function verifyPenguinBodyImages(webContents: WebContents, expected: CommittedImage[]) {
  if (!expected.length) return 0;
  const state = await step(webContents, 'read');
  if (state.images.length !== expected.length || !expected.every((image, index) =>
    state.images[index]?.src === image.src && state.images[index]?.prefix === image.prefix)) {
    throw new Error(`PENGUIN_BODY_IMAGE_VERIFY_FAILED: 企鹅号正文未完整保留 ${expected.length} 张已上传图片，已停止发布`);
  }
  return expected.length;
}
