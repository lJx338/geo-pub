import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { WebContents } from 'electron';
import { normalizeArticleTags, renderArticleDocument, type ArticleDocument } from '../shared/article-document.js';
import { douyinDescription, douyinPhotoIssue } from '../shared/douyin.js';
import type { PlatformOptions } from '../shared/platform-settings.js';
import { douyinPage, type DouyinPageInput } from './douyin-page.js';
import type { PublishResult } from './publish-adapter.js';
import { douyinManagementPath, douyinWorkLabels, waitForDouyinWork, type DouyinWorkReceipt } from './douyin-management.js';

export interface DouyinContext {
  companyName: string;
  serviceArea: string;
  industry: string;
  materialPath(id: string): Promise<string>;
}
type VerifiedDraft = Pick<ReturnType<typeof douyinPage>, 'text' | 'pictures' | 'cover' | 'declaration' | 'bodyImages'> & {
  musicSelection: string | null;
  contentType: Settings['contentType'];
};
const verifiedDrafts = new WeakMap<WebContents, VerifiedDraft>();
type Settings = NonNullable<PlatformOptions['douyin']>;
type Page = (input: Omit<DouyinPageInput, 'origin'>) => Promise<ReturnType<typeof douyinPage>>;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const compact = (v: string) => v.replace(/[\s\u200b\ufeff]/g, '');

function platformPage(contents: WebContents, entry: string): Page {
  const origin = new URL(entry).origin;
  return async input => {
    const result = await contents.executeJavaScript('(' + douyinPage.toString() + ')(' + JSON.stringify({ ...input, origin }) + ')', true) as ReturnType<typeof douyinPage>;
    if (result.reason === 'login') throw new Error('DOUYIN_LOGIN_REQUIRED: 请在当前客户的抖音创作者中心扫码登录');
    if (result.reason === 'verification') throw new Error('DOUYIN_VERIFICATION_REQUIRED: 请在抖音页面完成验证');
    if (result.reason === 'permission') throw new Error('DOUYIN_PERMISSION_REQUIRED: 当前账号没有开通该发布权限');
    if (result.reason === 'origin') throw new Error('DOUYIN_PAGE_CHANGED: 当前页面已离开抖音编辑器');
    return result;
  };
}

async function until<T>(probe: () => Promise<T | undefined>, timeout: number, message: string): Promise<T> {
  const end = Date.now() + timeout;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(200);
  } while (Date.now() < end);
  throw new Error(message);
}

async function imageHash(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || !info.size || info.size > 50 * 1024 * 1024) throw new Error('DOUYIN_IMAGE_SIZE: 每张图片须大于 0 且不超过 50 MB');
  const file = await open(path, 'r');
  const header = Buffer.alloc(12);
  try { await file.read(header, 0, 12, 0); } finally { await file.close(); }
  const extension = extname(path).toLowerCase();
  const valid = (['.jpg', '.jpeg'].includes(extension) && header.readUIntBE(0, 3) === 0xffd8ff)
    || (extension === '.png' && header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
    || (extension === '.webp' && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP');
  if (!valid) throw new Error('DOUYIN_IMAGE_FORMAT: 请使用 JPG、JPEG、PNG 或 WebP 图片');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function douyinGallery(doc: ArticleDocument, cover: string, context?: DouyinContext) {
  const issue = douyinPhotoIssue(doc);
  if (issue) throw new Error('DOUYIN_PHOTO_INVALID: ' + issue);
  const coverHash = await imageHash(cover);
  const paths = [cover];
  const hashes = new Set([coverHash]);
  for (const block of doc.blocks) {
    if (block.type !== 'image') continue;
    if (!context || !block.materialId) throw new Error('DOUYIN_MATERIAL_REQUIRED: 请从当前客户的素材库选择图片');
    const path = await context.materialPath(block.materialId);
    const hash = await imageHash(path);
    if (hash === coverHash) continue;
    if (hashes.has(hash)) throw new Error('DOUYIN_DUPLICATE_IMAGE: 图文稿中有重复配图');
    hashes.add(hash);
    paths.push(path);
  }
  if (paths.length > 35) throw new Error('DOUYIN_IMAGE_LIMIT: 含封面最多 35 张图');
  return paths;
}

async function upload(contents: WebContents, origin: string, path: string) {
  const api = contents.debugger;
  const own = !api.isAttached();
  if (own) api.attach('1.3');
  try {
    const { result } = await api.sendCommand('Runtime.evaluate', { expression: 'location.origin === ' + JSON.stringify(origin) + ' && document.querySelector("[data-geo-douyin-file]")' });
    if (!result.objectId) throw new Error('DOUYIN_UPLOAD_MISSING: 上传控件不可用');
    try { await api.sendCommand('DOM.setFileInputFiles', { objectId: result.objectId, files: [path] }); }
    finally { await api.sendCommand('Runtime.releaseObject', { objectId: result.objectId }).catch(() => undefined); }
  } finally { if (own && api.isAttached()) api.detach(); }
}

// The article editor creates a detached file input when its cover card is clicked.
async function uploadEditorImage(contents: WebContents, page: Page, origin: string, path: string, type: Settings['contentType']) {
  if ((await page({ action: 'file', type })).ok) return upload(contents, origin, path);
  const api = contents.debugger;
  const own = !api.isAttached();
  if (own) api.attach('1.3');
  let node: number | undefined;
  const listener = (_event: Electron.Event, method: string, params: { backendNodeId?: number }) => {
    if (method === 'Page.fileChooserOpened') node = params.backendNodeId;
  };
  api.on('message', listener);
  try {
    await api.sendCommand('Page.enable');
    await api.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
    if (!(await page({ action: type === 'article' ? 'openCover' : 'addPhoto', type })).ok) throw new Error('DOUYIN_COVER_MISSING: 找不到文章封面上传入口');
    await until(async () => {
      if (new URL(contents.getURL()).origin !== origin) throw new Error('DOUYIN_PAGE_CHANGED: 封面页面已变化');
      if (node) {
        await api.sendCommand('DOM.setFileInputFiles', { backendNodeId: node, files: [path] });
        return true;
      }
      if ((await page({ action: 'file', type })).ok) {
        await upload(contents, origin, path);
        return true;
      }
    }, 5000, 'DOUYIN_COVER_MISSING: 未打开文章封面选择器');
  } finally {
    api.off('message', listener);
    if (api.isAttached()) {
      await api.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
      if (own) api.detach();
    }
  }
}

export function selectDouyinOption(kind: 'location' | 'music', options: string[], query: string, area = '') {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const matches = options.filter(s => words.every(w => s.includes(w)));
  if (kind === 'music') return matches[0];
  const exactName = matches.filter(s => s.split(/\n/)[0]?.trim() === query.trim());
  const districts = area.split(/[\s,，、/]+/).filter(Boolean);
  if (!districts.length) return exactName.length === 1 ? exactName[0] : undefined;
  const local = exactName.filter(s => districts.some(d => s.includes(d)));
  return local.length === 1 ? local[0] : undefined;
}

type OptionSelection = { name: string; skipped?: never } | { name?: never; skipped: string };

async function setOption(page: Page, kind: 'music' | 'location', query: string, area = ''): Promise<OptionSelection> {
  if (!query) return { skipped: '缺少匹配资料' };
  if (kind === 'music' && !(await page({ action: 'openMusic', kind })).ok) return { skipped: '没有配乐入口' };
  try {
    const search = await until(async () => (await page({ action: kind === 'music' ? 'searchMusic' : 'searchLocation', kind, query })).ok || undefined, 1500, '未找到搜索框').catch(() => false);
    if (!search) return { skipped: '没有搜索框' };
    const choice = await until(async () => selectDouyinOption(kind, (await page({ action: 'options', kind })).options, query, area), kind === 'music' ? 8000 : 3000, '没有可信匹配').catch(() => undefined);
    if (!choice || !(await page({ action: 'choose', kind, choice })).ok) return { skipped: '没有可信匹配' };
    const name = choice.split('\n')[0]!.trim();
    await until(async () => (await page({ action: 'state', kind })).applied.includes(name) || undefined, 3000, 'DOUYIN_OPTION_UNCONFIRMED: 未确认' + name + '已应用');
    return { name };
  } finally { await page({ action: 'dismiss', kind }); }
}

function describeOption(selection?: OptionSelection): string | undefined {
  return selection && (selection.name ?? `已跳过：${selection.skipped}`);
}

export async function fillDouyinDraft(contents: WebContents, doc: ArticleDocument, coverPath: string, settings: Settings | undefined, context: DouyinContext | undefined, entry: string) {
  if (!settings) throw new Error('DOUYIN_TYPE_REQUIRED: 请选择图文或文章');
  verifiedDrafts.delete(contents);
  const type = settings.contentType;
  const paths = type === 'image_text' ? await douyinGallery(doc, coverPath, context) : [];
  if (type === 'article') await imageHash(coverPath);
  const page = platformPage(contents, entry);
  // Each task enters the official upload hub afresh in the same customer session.
  await contents.loadURL(entry);
  const origin = new URL(entry).origin;
  await until(async () => (await page({ action: 'tab', type })).ok || undefined, 30000, 'DOUYIN_ENTRY_UNAVAILABLE: 找不到发布入口，请检查账号权限');
  const snapshot = () => page({ action: 'state', type, kind: 'music' });
  const getFile = () => page({ action: 'file', type });
  let expectedPictures: string[] = [];
  if (type === 'image_text') {
    for (const path of paths) {
      if (!expectedPictures.length) await until(async () => (await getFile()).ok || undefined, 6000, 'DOUYIN_UPLOAD_MISSING: 未找到图文图片上传框');
      if ((await snapshot()).pictures.length !== expectedPictures.length) throw new Error('DOUYIN_GALLERY_CHANGED: 图片列表内容不符');
      await uploadEditorImage(contents, page, origin, path, type);
      const next = await until(async () => {
        const s = await snapshot();
        if (s.error) throw new Error('DOUYIN_UPLOAD_FAILED: ' + s.error);
        return s.pictures.length === expectedPictures.length + 1 && expectedPictures.every((src, i) => src === s.pictures[i]) ? s.pictures : undefined;
      }, 15000, 'DOUYIN_UPLOAD_FAILED: 未确认图片已按顺序加入');
      expectedPictures = next;
    }
  }
  let enteredArticle = false;
  await until(async () => {
    if ((await snapshot()).ok) return true;
    if (type === 'article' && !enteredArticle) enteredArticle = (await page({ action: 'startArticle' })).ok;
  }, 15000, 'DOUYIN_EDITOR_UNAVAILABLE: 未找到对应编辑器，请查看账号权限和页面');
  const rendered = type === 'article' ? renderArticleDocument(doc, 'douyin') : undefined;
  const discloseInArticle = type === 'article' && settings.aiGenerated && !(await snapshot()).declaration;
  const disclosure = discloseInArticle ? '本文内容由 AI 生成。' : '';
  if (disclosure && rendered) {
    rendered.html += '<p>' + disclosure + '</p>';
    rendered.text += '\n\n' + disclosure;
  }
  const body = rendered?.text ?? douyinDescription(doc);
  if (type === 'article' && ([...doc.title].length > 30 || [...body].length > 20000))
    throw new Error('DOUYIN_ARTICLE_LIMIT: 文章标题最多 30 字，正文最多 20000 字');
  if (!(await page({ action: 'write', type, title: doc.title, text: body, html: rendered?.html })).ok) throw new Error('DOUYIN_WRITE_FAILED: 标题或正文未写入');
  if (type === 'article') {
    const previousCover = (await snapshot()).cover;
    await uploadEditorImage(contents, page, origin, coverPath, type);
    let confirmed = false;
    await until(async () => {
      if (!confirmed) confirmed = (await page({ action: 'confirmCover', type })).ok;
      const cover = (await snapshot()).cover;
      return cover && cover !== previousCover ? cover : undefined;
    }, 35000, 'DOUYIN_COVER_NOT_APPLIED: 文章封面尚未应用');
  }
  if (settings.aiGenerated && !discloseInArticle && !(await snapshot()).declaration.match(/内容由\s*AI\s*生成/i)) {
    if (!(await page({ action: 'declaration' })).ok) throw new Error('DOUYIN_DECLARATION_REQUIRED: 未找到 AI 内容声明入口');
    await until(async () => (await page({ action: 'selectAI' })).ok || undefined, 3000, 'DOUYIN_DECLARATION_REQUIRED: 未找到 AI 内容声明');
    if (!(await page({ action: 'confirmAI' })).ok) throw new Error('DOUYIN_DECLARATION_REQUIRED: AI 声明未保存');
  }
  const musicQuery = settings.musicQuery?.trim() || context?.industry.split(/[，、。；]/)[0]?.trim().slice(0, 30) || '';
  const music = await setOption(page, 'music', musicQuery);
  const location = type === 'image_text' ? await setOption(page, 'location', context?.companyName || '', context?.serviceArea) : undefined;
  const expectedText = rendered ? doc.blocks.flatMap(block => {
    if (block.type === 'image') return block.caption || '';
    if (block.type === 'list') return block.items;
    return block.type === 'divider' ? '' : block.text;
  }).join('') + normalizeArticleTags(doc.tags).map(t => '#' + t).join('') + disclosure : body;
  const verified = await until(async () => {
    const s = await snapshot();
    if (s.error) throw new Error('DOUYIN_VALIDATION_FAILED: ' + s.error);
    const galleryMatches = type === 'article' || (expectedPictures.length === s.pictures.length
      && expectedPictures.every((v, i) => v === s.pictures[i]) && s.cover === expectedPictures[0]);
    if (s.title === doc.title && compact(s.text) === compact(expectedText) && galleryMatches && s.cover
      && s.bodyImages === (rendered?.structuralExpectations.images ?? 0)
      && (!music.name || s.applied.includes(music.name))
      && (!settings.aiGenerated || discloseInArticle || /内容由\s*AI\s*生成/i.test(s.declaration))) return s;
  }, 6000, 'DOUYIN_READBACK_FAILED: 标题、正文、图片顺序、封面、配乐或声明与稿件不符');
  const { text, pictures, cover, declaration, bodyImages } = verified;
  const musicSelection = music.name ? verified.applied : null;
  verifiedDrafts.set(contents, { text, pictures, cover, declaration, bodyImages, musicSelection, contentType: type });
  return { status: 'filled', message: '抖音编辑器已填充并核对', contentType: type, coverUploaded: true, coverStatus: 'applied', verified: true, imageCount: paths.length, music: describeOption(music), location: describeOption(location) };
}

export async function publishDouyinDraft(contents: WebContents, title: string, entry: string): Promise<PublishResult & { douyinWork?: DouyinWorkReceipt }> {
  const page = platformPage(contents, entry);
  let primaryClicked = false, confirmationClicked = false;
  const result = (status: PublishResult['status'], stage: string, message: string): PublishResult => ({
    status, stage, message, platform: 'douyin', title, url: contents.isDestroyed() ? '' : contents.getURL(), pageText: '', primaryClicked, confirmationClicked,
  });
  const verified = verifiedDrafts.get(contents);
  verifiedDrafts.delete(contents);
  const baseline = await page({ action: 'state', kind: 'music' });
  if (!verified || baseline.notice || baseline.title !== title) return result('action_required', 'editor_changed', '编辑器已变化，请核对作品');
  if (!verified.musicSelection || baseline.applied !== verified.musicSelection) {
    return {
      ...result('action_required', 'music_required', '抖音作品发布前必须确认配乐。请在分发设置填写具体曲名或风格关键词，再检查所选配乐。'),
      errorCode: 'DOUYIN_MUSIC_REQUIRED',
    };
  }
  const submittedAt = Date.now();
  try {
    primaryClicked = true;
    if (!(await page({ action: 'publish', title, verified, kind: 'music' })).ok) {
      primaryClicked = false;
      return result('action_required', 'publish_blocked', '请检查发布按钮和页面必填项');
    }
  } catch { /* The renderer can navigate immediately after receiving the click. */ }
  const managementUrl = new URL(douyinManagementPath, entry).href;
  const end = Date.now() + 15000;
  const lookup = { title, contentType: verified.contentType, from: submittedAt, to: end + 1 };
  const verifiedResult = (work: DouyinWorkReceipt) => ({ ...result('success', 'management_verified', douyinWorkLabels[work.state]), douyinWork: work });
  while (!contents.isDestroyed() && Date.now() < end) {
    await sleep(250);
    try {
      if (contents.getURL().startsWith(managementUrl)) {
        const work = await waitForDouyinWork(contents, entry, lookup, end);
        if (work) return verifiedResult(work);
        break;
      }
      const s = await page({ action: 'state' });
      if (s.notice) {
        const state = /审核/.test(s.notice) ? 'in_review' : 'submitted';
        const submission = { ...result('success', 'submitted', s.notice), douyinWork: { state, submittedAt: new Date(submittedAt).toISOString() } } as const;
        if (state === 'in_review') return submission;
        const work = await waitForDouyinWork(contents, entry, lookup, end, true).catch(() => undefined);
        return work ? verifiedResult(work) : submission;
      }
      if (s.error) return result(/请填写|请上传|字数超出|格式不符合/.test(s.error) ? 'action_required' : 'result_uncertain', 'publish_blocked', s.error);
      if (s.confirmation && !confirmationClicked) {
        confirmationClicked = true;
        await page({ action: 'confirmPublish' });
      }
    } catch { /* Keep reading through a navigation. Never repeat the submission click. */ }
  }
  return result('result_uncertain', 'result_check', '已触发发布，尚未核实平台回执，请在作品管理中核对');
}
