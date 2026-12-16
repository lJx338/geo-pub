import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { readBodyImageFile } from './body-image-file.js';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type BodyImage = { url: string; prefix: string };

export function zhihuDraftBodyText(root: Element, before?: Node) {
  const leaves = [...root.querySelectorAll('[data-text="true"]')].filter(node => !node.closest('figure,[contenteditable="false"]'));
  if (leaves.length) return leaves.filter(node => !before || Boolean(node.compareDocumentPosition(before) & Node.DOCUMENT_POSITION_FOLLOWING))
    .map(node => node.textContent).join('\n');
  if (before) {
    const prefix = document.createRange();
    prefix.selectNodeContents(root);
    prefix.setEndBefore(before);
    return prefix.toString();
  }
  return (root as HTMLElement).innerText || root.textContent || '';
}

function imagePage(readText: typeof zhihuDraftBodyText, bodySelector: string, action: 'read' | 'open' | 'file' | 'insert' | 'close') {
  const body = document.querySelector(bodySelector);
  const compact = (text: string) => text.replace(/[\u200b-\u200d\ufeff\s\-•·]/g, '');
  const text = body ? compact(readText(body)) : '';
  const images = body ? [...body.querySelectorAll('img')].map(image => {
    const source = URL.parse(image.getAttribute('data-original-src') || image.src, location.href);
    // New uploads may remain on Zhihu's private image host until publication.
    if (!image.complete || !image.naturalWidth || !source || source.protocol !== 'https:'
      || !(source.hostname === 'pic-private.zhihu.com' || source.hostname.endsWith('.zhimg.com'))) return null;
    return { url: source.href, prefix: compact(readText(body, image)) };
  }) : [];
  const toolbar = document.querySelector<HTMLButtonElement>('button.ToolbarButton[aria-label="图片"]');
  const dialog = [...document.querySelectorAll<HTMLElement>('.Modal,[role="dialog"]')].find(element =>
    element.getClientRects().length && ['上传图片', '个人素材'].every(label =>
      [...element.querySelectorAll('button')].some(button => button.textContent?.trim() === label)));
  const ready = Boolean(body && toolbar && !toolbar.disabled && toolbar.getClientRects().length);
  const selector = '[data-geo-zhihu-body-file]';
  const uploadStatus = dialog?.innerText || '';
  const failed = /上传失败/.test(uploadStatus);
  let inserted = false;
  if (action === 'open' && ready && !dialog) toolbar?.click();
  if (action === 'close' && dialog) dialog.querySelector<HTMLButtonElement>('button.Modal-closeButton[aria-label="关闭"]')?.click();
  if (action === 'insert' && dialog && !failed && /已上传\s*1\s*张图片/.test(uploadStatus)) {
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')].filter(button =>
      button.textContent?.trim() === '插入图片' && !button.disabled && button.getAttribute('aria-disabled') !== 'true'
        && button.getClientRects().length);
    if (buttons.length === 1) {
      buttons[0]!.click();
      inserted = true;
    }
  }
  if (action === 'file' && dialog) {
    const fields = [...dialog.querySelectorAll<HTMLInputElement>('input[type="file"][accept="image/*"]')].filter(input => !input.disabled);
    if (fields.length === 1) {
      document.querySelectorAll(selector).forEach(input => input.removeAttribute('data-geo-zhihu-body-file'));
      fields[0]!.setAttribute('data-geo-zhihu-body-file', '');
      return { ready, selector, images, text, dialog: true, failed, inserted };
    }
  }
  return { ready, selector: '', images, text, dialog: Boolean(dialog), failed, inserted };
}

function inspectImages(webContents: WebContents, bodySelector: string, action: Parameters<typeof imagePage>[2] = 'read') {
  return webContents.executeJavaScript(`(${imagePage.toString()})(${zhihuDraftBodyText.toString()},${JSON.stringify(bodySelector)},${JSON.stringify(action)})`) as Promise<ReturnType<typeof imagePage>>;
}

export async function closeZhihuBodyImageDialog(webContents: WebContents, bodySelector: string) {
  if (!(await inspectImages(webContents, bodySelector, 'close')).dialog) return;
  for (let attempt = 0; attempt < 8; attempt++) {
    await wait(100);
    if (!(await inspectImages(webContents, bodySelector)).dialog) return;
  }
  throw new Error('ZHIHU_BODY_IMAGE_DIALOG_OPEN: 未能关闭知乎正文图片窗口');
}

async function selectImageFile(webContents: WebContents, bodySelector: string, path: string) {
  const debuggerApi = webContents.debugger;
  if (!(await inspectImages(webContents, bodySelector, 'open')).ready) throw new Error('未找到知乎正文图片工具');
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { selector } = await inspectImages(webContents, bodySelector, 'file');
    if (selector) {
      const { root } = await debuggerApi.sendCommand('DOM.getDocument');
      const { nodeId } = await debuggerApi.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (nodeId) {
        await debuggerApi.sendCommand('DOM.setFileInputFiles', { nodeId, files: [path] });
        return;
      }
    }
    await wait(100);
  }
  throw new Error('知乎图片窗口缺少唯一的本地上传控件');
}

function sameImage(actual: BodyImage | null | undefined, expected: BodyImage) {
  if (!actual || actual.prefix !== expected.prefix) return false;
  const id = (value: string) => new URL(value).pathname.match(/\/v2-[\da-f]{32}(?=[_.~]|$)/i)?.[0] || value;
  return id(actual.url) === id(expected.url);
}

async function observeUpload(webContents: WebContents) {
  const api = webContents.debugger;
  const requests = new Map<string, string>();
  const results = new Map<string, string>();
  const listener = (_event: Electron.Event, method: string, event: {
    requestId?: string; request?: { url: string; method: string }; response?: { status: number }; errorText?: string;
  }) => {
    if (!event.requestId) return;
    if (method === 'Network.requestWillBeSent' && event.request) {
      const url = URL.parse(event.request.url);
      if (url && /\.(?:zhihu\.com|zhimg\.com)$/.test(url.hostname) && /image|upload|pic/i.test(url.hostname + url.pathname)
        && /^(?:POST|PUT|OPTIONS)$/.test(event.request.method)) requests.set(event.requestId, `${event.request.method} ${url.hostname}`);
    }
    const name = requests.get(event.requestId);
    if (!name) return;
    if (method === 'Network.responseReceived' && event.response) results.set(event.requestId, `${name} HTTP ${event.response.status}`);
    if (method === 'Network.loadingFailed' && event.errorText) results.set(event.requestId, `${name} ${event.errorText}`);
  };
  await api.sendCommand('Network.enable');
  api.on('message', listener);
  return {
    summary: () => [...new Set(results.values())].slice(-4).join('，'),
    stop: async () => {
      api.off('message', listener);
      if (api.isAttached()) await api.sendCommand('Network.disable').catch(() => undefined);
    },
  };
}

export async function insertZhihuBodyImage(webContents: WebContents, bodySelector: string, source: string, previous: BodyImage[], total: number) {
  const directory = await mkdtemp(join(tmpdir(), 'geo-zhihu-body-'));
  let upload: Awaited<ReturnType<typeof observeUpload>> | undefined;
  try {
    const { bytes, extension } = await readBodyImageFile(source);
    const path = join(directory, `image-${previous.length + 1}.${extension}`);
    await writeFile(path, bytes, { mode: 0o600 });
    const before = await inspectImages(webContents, bodySelector);
    upload = await observeUpload(webContents);
    await selectImageFile(webContents, bodySelector, path);
    const deadline = Date.now() + 40_000;
    let clickedInsert = false;
    let observed = '';
    while (Date.now() < deadline) {
      const { images, dialog, failed, inserted } = await inspectImages(webContents, bodySelector, clickedInsert ? 'read' : 'insert');
      if (failed) {
        const summary = upload.summary();
        throw new Error(`知乎图片上传窗口提示上传失败${summary ? `（${summary}）` : ''}`);
      }
      clickedInsert ||= inserted;
      const last = images[images.length - 1];
      if (!dialog && images.length === previous.length + 1 && last?.prefix === before.text
        && previous.every((image, index) => sameImage(images[index], image))) return last;
      if (clickedInsert && !dialog) observed = `读到 ${images.filter(Boolean).length}/${images.length} 张，当前位置正文长度 ${last?.prefix.length ?? '未知'}/${before.text.length}，已确认的前序图片 ${previous.filter((image, index) => sameImage(images[index], image)).length}/${previous.length}`;
      await wait(300);
    }
    throw new Error(clickedInsert ? `未确认上传后的图片出现在正文指定位置${observed ? `（${observed}）` : ''}` : '未确认知乎图片上传完成');
  } catch (error) {
    throw new Error(`ZHIHU_BODY_IMAGE_UPLOAD_FAILED: 第 ${previous.length + 1}/${total} 张正文图片：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    await upload?.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function verifyZhihuBodyImages(webContents: WebContents, bodySelector: string, expected: BodyImage[]) {
  if (!expected.length) return 0;
  const { images } = await inspectImages(webContents, bodySelector);
  if (images.length !== expected.length || !expected.every((image, index) => sameImage(images[index], image))) {
    throw new Error(`ZHIHU_BODY_IMAGE_VERIFY_FAILED: 知乎正文未完整保留 ${expected.length} 张已上传的插图，已停止发布`);
  }
  return images.length;
}

export async function readZhihuBodyImageCount(webContents: WebContents, bodySelector: string) {
  const { images } = await inspectImages(webContents, bodySelector);
  return images.filter(Boolean).length;
}
