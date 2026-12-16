import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import type { ArticleBlock, ArticleDocument } from '../shared/article-document.js';

type LocalImage = { marker: string; source: string; index: number; alt?: string };

export function prepareSohuBody(document: ArticleDocument) {
  const images: LocalImage[] = [];
  const prefix = `GEO配图${randomUUID().replaceAll('-', '')}`;
  const blocks = document.blocks.flatMap((block, index): ArticleBlock[] => {
    if (block.type !== 'image' || !block.src?.startsWith('data:')) return [block];
    const marker = `${prefix}第${index + 1}处`;
    images.push({ marker, source: block.src, index, alt: block.alt });
    const slot: ArticleBlock = { type: 'paragraph', text: marker };
    return block.caption ? [slot, { type: 'paragraph', text: block.caption }] : [slot];
  });
  return { document: { ...document, blocks }, images };
}

type QuillLine = { domNode: Node };
type Quill = {
  root: HTMLElement;
  getLines(index?: number, length?: number): QuillLine[];
  getIndex(line: QuillLine): number;
  getSelection(): { index: number; length: number } | null;
  setSelection(index: number, length: number, source: 'user'): void;
  deleteText(index: number, length: number, source: 'user'): void;
};
type Action = 'open' | 'file' | 'confirm' | 'verify' | 'read' | 'cleanup';
type Step = { action: Action; marker?: string; index?: number; markers?: string[]; alt?: string };
type StepResult = { index?: number; file?: boolean; confirmed?: boolean; url?: string; urls?: string[]; markersRemain?: boolean; error?: string };

// Runs in the Sohu editor. The toolbar's own callback commits an uploaded image to Quill.
function sohuBodyImageStep({ action, marker = '', index = 0, markers = [], alt }: Step): StepResult {
  const fileSelector = '[data-geo-sohu-body-file]';
  const visible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const editorRoots = [...document.querySelectorAll<HTMLElement>('#editor .ql-editor,.ql-editor[data-placeholder*="正文"]')].filter(visible);
  const root = editorRoots.length === 1 ? editorRoots[0] : undefined;
  const container = root?.closest<HTMLElement & { __quill?: Quill }>('.ql-container');
  let quill = container?.__quill;
  for (let parent = container?.parentElement; root && parent && !quill; parent = parent.parentElement) {
    const model = (parent as HTMLElement & { __vue__?: { quill?: Quill } }).__vue__?.quill;
    if (model?.root === root) quill = model;
  }
  const picker = [...document.querySelectorAll<HTMLElement>('.win-mask .local-upload')].find(visible);
  const findSlot = (text: string) => {
    const lines = quill?.getLines().filter(line => line.domNode.textContent?.trim() === text) ?? [];
    return lines.length === 1 ? lines[0] : undefined;
  };
  const imageUrl = (image: HTMLImageElement) => image.src;
  if (action === 'cleanup') {
    picker?.querySelector<HTMLElement>('.bottom-buttons .negative-button')?.click();
    document.querySelectorAll(fileSelector).forEach(field => field.removeAttribute('data-geo-sohu-body-file'));
    if (quill) for (const text of markers) {
      const line = findSlot(text);
      if (line) quill.deleteText(quill.getIndex(line), text.length + 1, 'user');
    }
    return {};
  }
  if (!quill) return { error: `未找到唯一的搜狐正文编辑器（可见正文 ${editorRoots.length} 个，找到编辑器容器 ${Boolean(container)}）` };
  if (action === 'read') {
    return {
      urls: [...quill.root.querySelectorAll<HTMLImageElement>('img[src]')].map(imageUrl),
      markersRemain: markers.some(value => quill.root.textContent?.includes(value)),
    };
  }
  if (action === 'file') {
    const field = picker?.querySelector<HTMLInputElement>('input#new-file[type="file"]');
    if (!field || field.disabled) return {};
    document.querySelectorAll(fileSelector).forEach(input => input.removeAttribute('data-geo-sohu-body-file'));
    field.setAttribute('data-geo-sohu-body-file', '');
    return { file: true };
  }
  if (action === 'confirm') {
    const error = [...(picker?.querySelectorAll<HTMLElement>('.error-bar') ?? [])].find(visible)?.textContent?.trim();
    if (error) return { error };
    const button = picker?.querySelector<HTMLElement>('.bottom-buttons .positive-button');
    if (!button || !visible(button) || button.matches(':disabled,[aria-disabled="true"]')
      || button.textContent?.trim() !== '确定' || picker?.querySelector('.uploading')) return {};
    button.click();
    return { confirmed: true };
  }

  const slot = findSlot(marker);
  if (!slot) return { error: '正文中的插图位置已变更' };
  const slotIndex = quill.getIndex(slot);
  if (action === 'open') {
    const toolbarScope = container?.closest('.editor-main') ?? container?.parentElement;
    const toolbar = toolbarScope?.querySelector<HTMLButtonElement>('.ql-toolbar button.ql-image');
    if (picker || !toolbar || !visible(toolbar) || toolbar.disabled) return { error: '正文插图工具栏不可用' };
    quill.setSelection(slotIndex, 0, 'user');
    if (quill.getSelection()?.index !== slotIndex) return { error: '无法定位正文中的插图位置' };
    toolbar.click();
    return { index: slotIndex };
  }

  if (picker || slotIndex <= index) return {};
  // The editor can wrap a native image in its own caption controls after inserting it.
  const pictures = new Set(quill.getLines(index, slotIndex - index).flatMap(({ domNode }) =>
    domNode instanceof HTMLImageElement ? [domNode] : domNode instanceof Element ? [...domNode.querySelectorAll<HTMLImageElement>('img[src]')] : []));
  if (pictures.size > 1) return { error: '上传的图片没有插入到指定位置' };
  const [picture] = pictures;
  if (!picture) return {};
  const url = imageUrl(picture);
  if (!/^https?:\/\//i.test(url) || !picture.complete || !picture.naturalWidth) return {};
  if (alt) picture.alt = alt;
  quill.deleteText(slotIndex, marker.length + 1, 'user');
  return { url };
}

const step = (webContents: WebContents, input: Step): Promise<StepResult> =>
  webContents.executeJavaScript(`(${sohuBodyImageStep.toString()})(${JSON.stringify(input)})`);

export async function ensureSohuBodyImageEditor(webContents: WebContents) {
  const state = await step(webContents, { action: 'read' });
  if (state.error) throw new Error(`SOHU_BODY_IMAGE_EDITOR_UNAVAILABLE: ${state.error}`);
}

async function waitForStep(webContents: WebContents, input: Step, field: 'file' | 'confirmed' | 'url', timeout: number) {
  const deadline = Date.now() + timeout;
  do {
    const result = await step(webContents, input);
    if (result.error) throw new Error(result.error);
    if (result[field]) return result;
    await new Promise(resolve => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  throw new Error({ file: '未找到本地上传控件', confirmed: '上传未完成或未出现可用的确定按钮', url: '未读到指定位置的新图片' }[field]);
}

async function imageFile(webContents: WebContents, source: string) {
  const match = /^data:image\/(jpeg|png|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(source);
  if (!match?.[1] || !match[2]) throw new Error('素材图片格式不受支持');
  const format = match[1].toLowerCase();
  if (format !== 'webp') return { extension: format === 'jpeg' ? 'jpg' : format, bytes: Buffer.from(match[2], 'base64') };
  const png: string = await webContents.executeJavaScript(`(async () => {
    const image = new Image(); image.src = ${JSON.stringify(source)};
    await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    canvas.getContext('2d').drawImage(image, 0, 0);
    return canvas.toDataURL('image/png').split(',')[1];
  })()`);
  if (!png) throw new Error('WebP 素材转为搜狐支持的 PNG 失败');
  return { extension: 'png', bytes: Buffer.from(png, 'base64') };
}

async function setUploadFile(webContents: WebContents, path: string) {
  const debuggerApi = webContents.debugger;
  const owned = !debuggerApi.isAttached();
  if (owned) debuggerApi.attach('1.3');
  try {
    const { root } = await debuggerApi.sendCommand('DOM.getDocument');
    const { nodeId } = await debuggerApi.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-geo-sohu-body-file]' });
    if (!nodeId) throw new Error('正文上传控件已失效');
    await debuggerApi.sendCommand('DOM.setFileInputFiles', { nodeId, files: [path] });
  } finally {
    if (owned && debuggerApi.isAttached()) debuggerApi.detach();
  }
}

export async function uploadSohuBodyImages(webContents: WebContents, images: LocalImage[]) {
  if (!images.length) return [];
  const directory = await mkdtemp(join(tmpdir(), 'geo-sohu-body-'));
  const uploaded: string[] = [];
  try {
    for (const [position, { index, marker, source, alt }] of images.entries()) {
      try {
        const { extension, bytes } = await imageFile(webContents, source);
        const path = join(directory, `image-${index + 1}.${extension}`);
        await writeFile(path, bytes, { mode: 0o600 });
        const opened = await step(webContents, { action: 'open', marker });
        if (opened.index === undefined) throw new Error(opened.error || '无法打开正文图片上传控件');
        await waitForStep(webContents, { action: 'file' }, 'file', 8_000);
        await setUploadFile(webContents, path);
        await waitForStep(webContents, { action: 'confirm' }, 'confirmed', 45_000);
        const result = await waitForStep(webContents, { action: 'verify', marker, index: opened.index, alt }, 'url', 10_000);
        uploaded.push(result.url!);
      } catch (error) {
        throw new Error(`SOHU_BODY_IMAGE_UPLOAD_FAILED: 第 ${position + 1}/${images.length} 张正文图片：${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    return uploaded;
  } catch (error) {
    await step(webContents, { action: 'cleanup', markers: images.map(image => image.marker) }).catch(() => undefined);
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function verifySohuBodyImages(webContents: WebContents, images: LocalImage[], uploaded: string[], totalImages: number) {
  if (!images.length) return;
  const state = await step(webContents, { action: 'read', markers: images.map(image => image.marker) });
  let matched = 0;
  for (const url of state.urls ?? []) if (url === uploaded[matched]) matched++;
  if (state.error || state.markersRemain || state.urls?.length !== totalImages || matched !== images.length) {
    throw new Error(`SOHU_FORMAT_DEGRADED: 搜狐号正文插图回读不完整，预期 ${totalImages} 张，读到 ${state.urls?.length ?? 0} 张，确认本地上传 ${matched}/${images.length} 张`);
  }
}
