import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { WebContents } from 'electron';
import { normalizeArticleTags, renderArticleDocument, type ArticleDocument } from '../shared/article-document.js';
import { douyinDescription, douyinPhotoIssue } from '../shared/douyin.js';
import type { PlatformOptions } from '../shared/platform-settings.js';
import { douyinPage, type DouyinPageInput, type DouyinPhotoTopicLink, type DouyinPublishBlock } from './douyin-page.js';
import type { PublishResult } from './publish-adapter.js';
import { douyinManagementPath, douyinWorkLabels, waitForDouyinWork, type DouyinWorkLookup, type DouyinWorkReceipt } from './douyin-management.js';

export interface DouyinContext {
  companyName: string;
  serviceArea: string;
  materialPath(id: string): Promise<string>;
  recentMusic?(): Promise<string[]>;
}
type VerifiedDraft = Pick<ReturnType<typeof douyinPage>, 'text' | 'layout' | 'topics' | 'photoTopicLinks' | 'pictures' | 'cover' | 'declaration' | 'bodyImages'> & {
  musicSelection: string | null;
  contentType: Settings['contentType'];
};
const verifiedDrafts = new WeakMap<WebContents, VerifiedDraft>();
type Settings = NonNullable<PlatformOptions['douyin']>;
type Page = (input: Omit<DouyinPageInput, 'origin'>) => Promise<ReturnType<typeof douyinPage>>;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const compact = (v: string) => v.replace(/[\s\u200b\ufeff]/g, '');
const douyinPublishBlockMessages: Record<DouyinPublishBlock, string> = {
  editor: '暂未识别到已填充的抖音编辑器',
  title: '点击前核对到抖音编辑器的标题已变更',
  body: '点击前核对到抖音编辑器的正文已变更',
  layout: '点击前发现抖音文章的小标题、清单或引用排版已变更',
  topics: '点击前未能复核抖音话题，请检查编辑器中已选的话题',
  images: '点击前未能复核正文配图或图文图片顺序',
  cover: '点击前未能复核已应用的封面',
  declaration: '点击前未能复核已选的内容声明',
  music: '抖音作品发布前必须确认配乐。请在分发设置填写具体曲名或风格关键词，再检查所选配乐。',
  dialog: '抖音编辑器仍有弹窗，发布按钮暂不可用',
  notice: '编辑器已显示提交提示，请核对原作品的发布状态',
  platform_error: '抖音编辑器提示存在需要处理的问题',
  button_missing: '未识别到抖音编辑器的发布按钮',
  button_disabled: '抖音发布按钮仍处于禁用状态',
  button_ambiguous: '页面出现多个发布按钮，无法确认应点击的按钮',
};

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

async function poll<T>(probe: () => Promise<T | undefined>, timeout: number): Promise<T | undefined> {
  const end = Date.now() + timeout;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(200);
  } while (Date.now() < end);
}

async function until<T>(probe: () => Promise<T | undefined>, timeout: number, message: string | (() => string)): Promise<T> {
  const value = await poll(probe, timeout);
  if (value !== undefined) return value;
  throw new Error(typeof message === 'string' ? message : message());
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

const manufacturingMusicQuery = '适合发制造业图文，同时有节奏感的卡点音乐';
const musicTitle = (label: string) => label.split('\n')[0]!.trim();

function selectRhythmMusic(options: string[], recent: readonly string[]) {
  const song = (label: string) => musicTitle(label).normalize('NFKC')
    .replace(/\s*\((剪辑版|主题)\)\s*$/u, '').replace(/\s+/g, '').toLowerCase();
  const used = recent.map(song);
  const beat = (label: string) => /卡点|踩点|鼓点|快闪/.test(musicTitle(label));
  const score = (label: string) =>
    Number(beat(label)) + 2 * Number(/图文|制造业|工厂|工业|产线|科技|机械/.test(musicTitle(label)));
  const candidates = options.filter(label => (beat(label) || /节奏|律动|动感/.test(musicTitle(label)))
    && !/暗黑|恐怖|伤感|失恋/.test(musicTitle(label)))
    .sort((a, b) => score(b) - score(a));
  return candidates.find(label => !used.includes(song(label)))
    ?? candidates.sort((a, b) => used.indexOf(song(b)) - used.indexOf(song(a)))[0];
}

async function setOption(page: Page, kind: 'music' | 'location', query: string, area = '', recentMusic?: readonly string[]): Promise<OptionSelection> {
  if (!query) return { skipped: '缺少匹配资料' };
  if (kind === 'music' && !(await page({ action: 'openMusic', kind })).ok) return { skipped: '没有配乐入口' };
  try {
    for (const phrase of recentMusic ? [query, '图文卡点音乐'] : [query]) {
      const search = await poll(async () => (await page({ action: kind === 'music' ? 'searchMusic' : 'searchLocation', kind, query: phrase })).ok || undefined, 1500);
      if (!search) return { skipped: '没有搜索框' };
      const choice = await poll(async () => {
        const { options } = await page({ action: 'options', kind });
        return recentMusic ? selectRhythmMusic(options, recentMusic) : selectDouyinOption(kind, options, phrase, area);
      }, kind === 'music' ? 8000 : 3000);
      if (!choice || !(await page({ action: 'choose', kind, choice })).ok) continue;
      const name = musicTitle(choice);
      await until(async () => (await page({ action: 'state', kind })).applied.includes(name) || undefined, 3000, 'DOUYIN_OPTION_UNCONFIRMED: 未确认' + name + '已应用');
      return { name };
    }
    return { skipped: '没有可信匹配' };
  } finally { await page({ action: 'dismiss', kind }); }
}

function describeOption(selection?: OptionSelection): string | undefined {
  return selection && (selection.name ?? `已跳过：${selection.skipped}`);
}

async function setDouyinArticleTopics(page: Page, topics: string[]) {
  const type = 'article';
  const selected: string[] = [];
  const snapshot = () => page({ action: 'state', type });
  const matches = (actual: string[], expected: string[]) => JSON.stringify(actual) === JSON.stringify(expected);
  const act = (action: 'openTopics' | 'searchTopic' | 'chooseTopic', timeout: number, query?: string) =>
    poll(async () => (await page({ action, type, query })).ok || undefined, timeout);
  if (!topics.length || !(await act('openTopics', 3000))) return selected;
  for (const query of topics) {
    if (await act('searchTopic', 3000, query) && await act('chooseTopic', 6000, query)) {
      const expected = [...selected, query];
      const confirmed = await poll(async () => {
        const state = await snapshot();
        return matches(state.pendingTopics, expected) || undefined;
      }, 3000);
      if (confirmed) {
        selected.push(query);
        continue;
      }
    }
    if (!matches((await snapshot()).pendingTopics, selected)) {
      throw new Error(`DOUYIN_TOPIC_UNCONFIRMED: 未能复核文章已选话题 #${query}`);
    }
  }
  if (!(await page({ action: selected.length ? 'confirmTopics' : 'closeTopics', type })).ok) {
    throw new Error('DOUYIN_TOPIC_UNCONFIRMED: 未能完成文章话题设置');
  }
  await until(async () => {
    const state = await snapshot();
    return (!state.topicDialogOpen && matches(state.topics, selected)) || undefined;
  }, 3000, 'DOUYIN_TOPIC_UNCONFIRMED: 未能核对已添加的抖音话题');
  return selected;
}

async function setDouyinPhotoTopics(page: Page, title: string, body: string, topics: string[]) {
  const type = 'image_text';
  const selected: DouyinPhotoTopicLink[] = [];
  const snapshot = () => page({ action: 'state', type });
  const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected);
  const matches = (state: Awaited<ReturnType<Page>>, expected: DouyinPhotoTopicLink[]) =>
    same(state.topics, expected.map(topic => topic.name)) && same(state.photoTopicLinks, expected)
    && compact(state.text) === compact(body + state.topicText);
  const matchesDraft = (expected: DouyinPhotoTopicLink[]) =>
    async () => matches(await snapshot(), expected) || undefined;
  const add = async (name: string, previous: DouyinPhotoTopicLink[]) => {
    if (!(await page({ action: 'focusTopicEnd', type })).ok) return;
    if (!await poll(async () => (await page({ action: 'openTopics', type })).ok || undefined, 3000)) return;
    if (!await poll(async () => (await page({ action: 'searchTopic', type, query: name })).ok || undefined, 3000)) return;
    const id = await poll(async () => (await page({ action: 'chooseTopic', type, query: name })).chosenTopicId || undefined, 6000);
    if (!id) return;
    const topic = { name, id };
    const expected = [...previous, topic];
    if (!await poll(async () => same((await snapshot()).topics, expected.map(topic => topic.name)) || undefined, 3000)) return;
    if (await poll(matchesDraft(expected), 1000)) return topic;
    if ((await page({ action: 'commitPhotoTopics', type })).ok
      && await poll(matchesDraft(expected), 4000)) return topic;
  };
  if (topics.length) await until(matchesDraft([]), 6000, 'DOUYIN_READBACK_FAILED: 添加话题前未能复核图文正文');
  for (const name of topics) {
    const topic = await add(name, selected);
    if (topic) {
      selected.push(topic);
      continue;
    }
    const state = await snapshot();
    if (matches(state, selected)) continue;
    const cleanupError = `DOUYIN_TOPIC_UNCONFIRMED: 未能清理图文中的未确认话题 #${name}`;
    // Rebuild from the original prose after a failed search or a chip without
    // an annotation. Editing the DOM suffix can leave it in EditorKit's model.
    if (!(await page({ action: 'clearPhotoDescription', type })).ok) throw new Error(cleanupError);
    await until(async () => {
      const empty = await snapshot();
      return (!compact(empty.text) && !empty.topics.length && !empty.photoTopicLinks.length) || undefined;
    }, 3000, cleanupError);
    if (!(await page({ action: 'write', type, title, text: body })).ok) throw new Error(cleanupError);
    await until(matchesDraft([]), 3000, cleanupError);
    const restored: DouyinPhotoTopicLink[] = [];
    for (const previous of selected) {
      const kept = await add(previous.name, restored);
      if (kept?.id !== previous.id) throw new Error(cleanupError);
      restored.push(kept);
    }
  }
  return selected;
}

export async function fillDouyinDraft(contents: WebContents, doc: ArticleDocument, coverPath: string, settings: Settings | undefined, context: DouyinContext | undefined, entry: string) {
  if (!settings) throw new Error('DOUYIN_TYPE_REQUIRED: 请选择图文或文章');
  verifiedDrafts.delete(contents);
  const type = settings.contentType;
  const paths = type === 'image_text' ? await douyinGallery(doc, coverPath, context) : [];
  if (type === 'article') await imageHash(coverPath);
  const page = platformPage(contents, entry);
  const entryUrl = new URL(entry);
  const loadEntry = async () => {
    try {
      await contents.loadURL(entry);
    } catch (error) {
      if (!(error instanceof Error) || !/^ERR_ABORTED \(-3\)/.test(error.message)) throw error;
      throw new Error('DOUYIN_ENTRY_NAVIGATION_ABORTED: 打开抖音发布入口时导航被取消（ERR_ABORTED -3）', { cause: error });
    }
  };
  const entryUnavailable = 'DOUYIN_ENTRY_UNAVAILABLE: 抖音发布页未加载出所选格式的入口';
  const chooseFormat = () => until(async () => (await page({ action: 'tab', type })).ok || undefined, 30_000, entryUnavailable);
  await loadEntry();
  try {
    await chooseFormat();
  } catch (error) {
    if (!(error instanceof Error) || error.message !== entryUnavailable || contents.isDestroyed()) throw error;
    const current = new URL(contents.getURL() || 'about:blank');
    // A stalled landing page can be refreshed before anything has been filled.
    if (current.origin !== entryUrl.origin || current.pathname !== entryUrl.pathname) throw error;
    await loadEntry();
    await chooseFormat();
  }
  const origin = entryUrl.origin;
  const snapshot = () => page({ action: 'state', type, kind: 'music' });
  const getFile = () => page({ action: 'file', type });
  let expectedPictures: string[] = [];
  if (type === 'image_text') {
    for (const path of paths) {
      if (!expectedPictures.length) await until(async () => (await getFile()).ok || undefined, 6000, 'DOUYIN_UPLOAD_MISSING: 未找到图文图片上传框');
      if ((await snapshot()).pictures.length !== expectedPictures.length) throw new Error('DOUYIN_GALLERY_CHANGED: 图片列表内容不符');
      const index = expectedPictures.length + 1;
      try {
        await uploadEditorImage(contents, page, origin, path, type);
      } catch (error) {
        if (error instanceof Error && /^DOUYIN_[A-Z_]+:/.test(error.message)) throw error;
        throw new Error(`DOUYIN_UPLOAD_FAILED: 未能把第 ${index}/${paths.length} 张图交给抖音编辑器`, { cause: error });
      }
      let visibleThumbnails = 0;
      let verifiedPictures = 0;
      expectedPictures = await until(async () => {
        const state = await snapshot();
        if (state.error) throw new Error(`DOUYIN_UPLOAD_FAILED: 第 ${index}/${paths.length} 张图，抖音页面提示：${state.error}`);
        visibleThumbnails = state.pictureSlots;
        verifiedPictures = state.pictures.length;
        if (verifiedPictures === index && expectedPictures.every((src, i) => src === state.pictures[i])) return state.pictures;
      }, 45_000, () => `DOUYIN_UPLOAD_FAILED: 第 ${index}/${paths.length} 张图已交给编辑器，校验超时（可见缩略图候选 ${visibleThumbnails}，已读到图片 ${verifiedPictures}）`);
    }
  }
  let enteredArticle = false;
  await until(async () => {
    if ((await snapshot()).ok) return true;
    if (type === 'article' && !enteredArticle) enteredArticle = (await page({ action: 'startArticle' })).ok;
  }, 15000, 'DOUYIN_EDITOR_UNAVAILABLE: 未找到对应编辑器，请查看账号权限和页面');
  const topics = normalizeArticleTags(doc.tags);
  const bodyDocument = { ...doc, tags: [] };
  const rendered = type === 'article' ? renderArticleDocument(bodyDocument, 'douyin') : undefined;
  const discloseInArticle = type === 'article' && settings.aiGenerated && !(await snapshot()).declaration;
  const disclosure = discloseInArticle ? '本文内容由 AI 生成。' : '';
  if (disclosure && rendered) {
    rendered.html += '<p>' + disclosure + '</p>';
    rendered.text += '\n\n' + disclosure;
  }
  const body = rendered?.text ?? douyinDescription(bodyDocument);
  if (type === 'article' && ([...doc.title].length > 30 || [...body].length > 20000))
    throw new Error('DOUYIN_ARTICLE_LIMIT: 文章标题最多 30 字，正文最多 20000 字');
  if (!(await page({ action: 'write', type, title: doc.title, text: body, html: rendered?.html })).ok) throw new Error('DOUYIN_WRITE_FAILED: 标题或正文未写入');
  if (type === 'article') {
    const previousCover = (await snapshot()).cover;
    await uploadEditorImage(contents, page, origin, coverPath, type);
    let lastConfirmation = 0;
    await until(async () => {
      const state = await page({ action: 'coverState', type });
      // The cropper can stay open after an early confirmation while its image is loading.
      // Retry only while that same editor is still visible, with time for the upload to finish.
      if (state.coverEditing && Date.now() - lastConfirmation >= 20_000
        && (await page({ action: 'confirmCover', type })).ok) lastConfirmation = Date.now();
      return !state.coverEditing && state.cover && state.cover !== previousCover ? state.cover : undefined;
    }, 80_000, 'DOUYIN_COVER_NOT_APPLIED: 文章封面尚未应用');
  }
  if (settings.aiGenerated && !discloseInArticle && !(await snapshot()).declaration.match(/内容由\s*AI\s*生成/i)) {
    if (!(await page({ action: 'declaration' })).ok) throw new Error('DOUYIN_DECLARATION_REQUIRED: 未找到 AI 内容声明入口');
    await until(async () => (await page({ action: 'selectAI' })).ok || undefined, 3000, 'DOUYIN_DECLARATION_REQUIRED: 未找到 AI 内容声明');
    if (!(await page({ action: 'confirmAI' })).ok) throw new Error('DOUYIN_DECLARATION_REQUIRED: AI 声明未保存');
  }
  const manualMusicQuery = settings.musicMode === 'auto' ? '' : settings.musicQuery?.trim();
  const music = manualMusicQuery ? await setOption(page, 'music', manualMusicQuery)
    : await setOption(page, 'music', manufacturingMusicQuery, '', await context?.recentMusic?.() ?? []);
  const location = type === 'image_text' ? await setOption(page, 'location', context?.companyName || '', context?.serviceArea) : undefined;
  const photoTopicLinks = type === 'image_text' ? await setDouyinPhotoTopics(page, doc.title, body, topics) : [];
  const topicsApplied = type === 'image_text' ? photoTopicLinks.map(topic => topic.name) : await setDouyinArticleTopics(page, topics);
  const topicsUnmatched = topics.filter(topic => !topicsApplied.includes(topic));
  const expectedLayout = rendered?.structuralExpectations;
  const expectedText = rendered ? doc.blocks.flatMap(block => {
    if (block.type === 'image') return block.caption || '';
    if (block.type === 'list') return block.items;
    return block.type === 'divider' ? '' : block.text;
  }).join('') + disclosure : body;
  let mismatches: string[] = [];
  const verified = await until(async () => {
    const s = await snapshot();
    if (s.error) throw new Error('DOUYIN_VALIDATION_FAILED: ' + s.error);
    // Report only the last snapshot's differing fields and counts, never the draft itself.
    mismatches = [];
    const checkCount = (label: string, expected: number, actual: number) => {
      if (expected !== actual) mismatches.push(`${label}（预期 ${expected}，读到 ${actual}）`);
    };
    if (s.title !== doc.title) mismatches.push('标题');
    const expected = compact(expectedText + s.topicText);
    const actual = compact(s.text);
    if (actual !== expected) {
      if (actual.length === expected.length) mismatches.push('正文内容');
      else checkCount('正文字符数', expected.length, actual.length);
    }
    if (expectedLayout) {
      checkCount('小标题数', expectedLayout.headings, s.layout.headings);
      checkCount('列表数', expectedLayout.lists, s.layout.lists);
      checkCount('引用数', expectedLayout.quotes, s.layout.quotes);
    }
    checkCount('正文图片数', expectedLayout?.images ?? 0, s.bodyImages);
    if (type === 'image_text' && JSON.stringify(s.pictures) !== JSON.stringify(expectedPictures)) mismatches.push('图文图片或顺序');
    if (!s.cover || (type === 'image_text' && s.cover !== expectedPictures[0])) mismatches.push('封面');
    if (JSON.stringify(s.topics) !== JSON.stringify(topicsApplied)
      || JSON.stringify(s.photoTopicLinks) !== JSON.stringify(photoTopicLinks)) mismatches.push('话题');
    if (music.name && !s.applied.includes(music.name)) mismatches.push('配乐');
    if (settings.aiGenerated && !discloseInArticle && !/内容由\s*AI\s*生成/i.test(s.declaration)) mismatches.push('AI 声明');
    if (!mismatches.length) return s;
  }, 6000, () => `DOUYIN_READBACK_FAILED: 以下项目与稿件不符：${mismatches.join('、')}`);
  const { text, layout, pictures, cover, declaration, bodyImages } = verified;
  const musicSelection = music.name ? verified.applied : null;
  verifiedDrafts.set(contents, { text, layout, topics: topicsApplied, photoTopicLinks, pictures, cover, declaration, bodyImages, musicSelection, contentType: type });
  return { status: 'filled', message: '抖音编辑器已填充并核对', contentType: type, coverUploaded: true, coverStatus: 'applied', verified: true, imageCount: paths.length, topicsApplied, topicsUnmatched, music: describeOption(music), location: describeOption(location) };
}

export async function publishDouyinDraft(
  contents: WebContents, title: string, entry: string,
  recheck: (lookup: DouyinWorkLookup) => Promise<DouyinWorkReceipt | undefined>,
): Promise<PublishResult & { douyinWork?: DouyinWorkReceipt }> {
  const page = platformPage(contents, entry);
  let primaryClicked = false, confirmationClicked = false;
  const result = (status: PublishResult['status'], stage: string, message: string): PublishResult => ({
    status, stage, message, platform: 'douyin', title, url: contents.isDestroyed() ? '' : contents.getURL(), pageText: '', primaryClicked, confirmationClicked,
  });
  const verified = verifiedDrafts.get(contents);
  verifiedDrafts.delete(contents);
  if (!verified) return result('action_required', 'editor_changed', douyinPublishBlockMessages.editor);
  if (!verified.musicSelection) {
    return { ...result('action_required', 'music_required', douyinPublishBlockMessages.music), errorCode: 'DOUYIN_MUSIC_REQUIRED' };
  }
  const readyDeadline = Date.now() + 8_000;
  let submittedAt = Date.now();
  let blocked: Awaited<ReturnType<Page>> | undefined;
  while (Date.now() < readyDeadline) {
    submittedAt = Date.now();
    try {
      const attempt = await page({ action: 'publish', title, verified, type: verified.contentType, kind: 'music' });
      if (attempt.ok) {
        primaryClicked = true;
        break;
      }
      blocked = attempt;
      if (blocked.publishBlock === 'notice') break;
    } catch (error) {
      if (error instanceof Error && /^DOUYIN_(?:(?:LOGIN|PERMISSION|VERIFICATION)_REQUIRED|PAGE_CHANGED):/.test(error.message)) throw error;
      // Navigation can detach the frame after a successful click. Only retry
      // when the renderer explicitly reported that it did not click.
      primaryClicked = true;
      break;
    }
    await sleep(200);
  }
  if (!primaryClicked) {
    const reason = blocked?.publishBlock ?? 'editor';
    const message = reason === 'platform_error' && blocked?.error ? blocked.error : douyinPublishBlockMessages[reason];
    return reason === 'music'
      ? { ...result('action_required', 'music_required', message), errorCode: 'DOUYIN_MUSIC_REQUIRED' }
      : { ...result('action_required', 'publish_blocked', message), errorCode: `DOUYIN_PUBLISH_${reason.toUpperCase()}` };
  }
  const managementUrl = new URL(douyinManagementPath, entry).href;
  const end = Date.now() + 15000;
  const lookup = { title, contentType: verified.contentType, topics: verified.topics, from: submittedAt, to: submittedAt + 3 * 60_000 };
  const verifiedResult = (work: DouyinWorkReceipt) => ({ ...result('success', 'management_verified', douyinWorkLabels[work.state]), douyinWork: work });
  let uncertain = result('result_uncertain', 'result_check', '已触发抖音提交，平台回执待确认');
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
      if (s.error) {
        if (/请填写|请上传|字数超出|格式不符合/.test(s.error)) return result('action_required', 'publish_blocked', s.error);
        uncertain = result('result_uncertain', 'publish_blocked', s.error);
        break;
      }
      if (s.confirmation && !confirmationClicked) {
        confirmationClicked = true;
        if (!(await page({ action: 'confirmPublish' })).ok) confirmationClicked = false;
      }
    } catch { /* Keep reading through a navigation. Never repeat the submission click. */ }
  }
  const work = await recheck(lookup).catch(() => undefined);
  if (work) return { ...verifiedResult(work), url: managementUrl };
  return { ...uncertain, url: contents.isDestroyed() ? uncertain.url : contents.getURL(), confirmationClicked };
}
