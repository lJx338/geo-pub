import { randomUUID } from 'node:crypto';
import type { ArticleBlock, ArticleDocument } from '../shared/article-document.js';

export function baijiaBodyWithImageSlots(document: ArticleDocument) {
  const images: Array<{ marker: string; filename: string; bytes: Buffer; alt?: string }> = [];
  const prefix = `GEO配图${randomUUID().replaceAll('-', '')}`;
  const blocks = document.blocks.flatMap((block, index): ArticleBlock[] => {
    if (block.type !== 'image') return [block];
    const [, mime, data] = block.src?.match(/^data:image\/(jpeg|png|webp|gif);base64,([a-z0-9+/]+={0,2})$/i) ?? [];
    if (!mime || !data) return [block];
    const format = mime.toLowerCase();
    const marker = `${prefix}第${index + 1}处`;
    images.push({ marker, filename: `image-${index + 1}.${format === 'jpeg' ? 'jpg' : format}`, bytes: Buffer.from(data, 'base64'), alt: block.alt });
    const slot: ArticleBlock = { type: 'paragraph', text: marker };
    return block.caption ? [slot, { type: 'paragraph', text: block.caption }] : [slot];
  });
  return { document: { ...document, blocks }, images };
}

type EditorRange = { setStart(node: Node, offset: number): EditorRange; collapse(toStart: boolean): EditorRange; select(): void };
type Editor = {
  body?: HTMLElement;
  selection?: { getRange(): EditorRange };
  getContent?(): string;
  getContentTxt?(): string;
  fireEvent?(name: string): void;
};
type UploadState = { marker: string; previous: Set<HTMLImageElement> };

// Serialized into the platform page by the adapter. Keep all DOM helpers inside this function.
export function baijiaBodyImageStep(action: 'open' | 'file' | 'confirm' | 'verify' | 'cancel' | 'finish' | 'cleanup', marker = '', alt = '', markers: string[] = []) {
  const page = window as Window & {
    UE_V2?: { instants?: { ueditorInstant0?: Editor } };
    geoBaijiaBodyUpload?: UploadState;
  };
  const editor = page.UE_V2?.instants?.ueditorInstant0;
  const body = editor?.body;
  const visible = (node: Element) => node.getBoundingClientRect().width > 0 && getComputedStyle(node).visibility !== 'hidden';
  const dialog = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(node =>
    visible(node) && [...node.querySelectorAll('[role="tab"]')].some(tab => tab.textContent?.trim() === '本地图片'));
  const imageSelector = 'img[src]';
  const locateSlot = (text: string) => [...(body?.children ?? [])].find(node =>
    node.textContent?.replace(/[\u200b-\u200d\ufeff]/g, '').trim() === text);
  const emptyCaption = (node: Element | null) => node?.classList.contains('bjh-image-caption')
    && node.textContent?.trim() === node.getAttribute('data-bjh-caption-text');
  const matchesButton = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(button =>
    button.textContent?.trim() === text && visible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true');

  if (action === 'cleanup') {
    if (dialog) matchesButton(dialog, '取消')?.click();
    for (const text of markers) locateSlot(text)?.remove();
    editor?.fireEvent?.('contentchange');
    delete page.geoBaijiaBodyUpload;
    return {};
  }
  if (action === 'cancel') {
    if (dialog) {
      matchesButton(dialog, '取消')?.click();
      return {};
    }
    delete page.geoBaijiaBodyUpload;
    return { ok: true };
  }
  if (action === 'file') {
    if (!dialog) return {};
    const local = [...dialog.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent?.trim() === '本地图片');
    if (local?.getAttribute('aria-selected') === 'false') {
      local.click();
      return {};
    }
    const field = dialog.querySelector<HTMLInputElement>('input[type="file"][accept*="image"]');
    if (!field) return {};
    field.setAttribute('data-geo-baijia-body-file', marker);
    return { selector: `[data-geo-baijia-body-file="${marker}"]` };
  }
  if (action === 'confirm') {
    if (!dialog) return {};
    const failure = [...dialog.querySelectorAll<HTMLElement>('[role="alert"], [class*="error"], [class*="fail"]')]
      .filter(visible).map(node => node.innerText.trim()).find(text => /失败|不支持|过大|超过/.test(text));
    if (failure) return { error: failure.slice(0, 180) };
    const confirm = matchesButton(dialog, '确认');
    if (!confirm) return {};
    confirm.click();
    return { ok: true };
  }

  if (!body || !editor) return { error: '正文编辑区不可用' };
  if (action === 'finish') {
    const output = document.createElement('div');
    output.innerHTML = editor.getContent?.() ?? body.innerHTML;
    return { images: output.querySelectorAll(imageSelector).length, text: (editor.getContentTxt?.() ?? body.innerText).trim().length,
      markersRemain: markers.some(text => output.textContent?.includes(text)) };
  }
  const slot = locateSlot(marker);
  if (!slot) return { error: '未找到正文插图位置' };
  if (action === 'open') {
    const trigger = document.querySelector<HTMLElement>('#ueditor .edui-for-insertimage .edui-button-body');
    const range = editor.selection?.getRange();
    if (!trigger || !visible(trigger) || !range || dialog) return { error: '正文插图工具栏不可用' };
    page.geoBaijiaBodyUpload = { marker, previous: new Set(body.querySelectorAll(imageSelector)) };
    slot.scrollIntoView({ block: 'center' });
    range.setStart(slot, 0).collapse(true).select();
    trigger.click();
    return { ok: true };
  }

  const upload = page.geoBaijiaBodyUpload;
  if (!upload || upload.marker !== marker) return { error: '正文插图状态已变更' };
  const added = [...body.querySelectorAll<HTMLImageElement>(imageSelector)].filter(image => !upload.previous.has(image));
  if (dialog || added.length === 0) return {};
  const [image] = added;
  if (!image || added.length !== 1) return { error: '实际插入的图片数量有误' };
  const previous = slot.previousElementSibling;
  const imageBlock = [slot, emptyCaption(previous) ? previous?.previousElementSibling : previous, slot.nextElementSibling]
    .find(node => node?.contains(image));
  if (!imageBlock) return { error: '上传的图片不在正文指定位置' };
  if (!/^https?:\/\//i.test(image.getAttribute('src') || '') || image.naturalWidth === 0) return {};
  const caption = imageBlock.nextElementSibling;
  if (emptyCaption(caption)) caption?.remove();
  if (imageBlock === slot) {
    const walker = body.ownerDocument.createTreeWalker(slot, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeValue?.includes(marker)) node.nodeValue = node.nodeValue.replace(marker, '');
    }
  } else {
    slot.remove();
  }
  if (alt) image.alt = alt;
  editor.fireEvent?.('contentchange');
  delete page.geoBaijiaBodyUpload;
  return { ok: true };
}
