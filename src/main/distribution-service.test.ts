import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ArticleDocument } from '../shared/article-document.js';
import type { Platform } from '../shared/protocol.js';
import { publishingDefaultsSchema, type PlatformOptions } from '../shared/platform-settings.js';
import { ContentStore } from './content-store.js';
import { DistributionService } from './distribution-service.js';

const projectId = '11111111-1111-4111-8111-111111111111';
const document: ArticleDocument = {
  title: '企业如何判断内容发布流程是否稳定？',
  blocks: [{ type: 'paragraph', text: '先检查输入，再执行填充，最后核对发布结果。' }],
  tags: ['#内容发布'],
};

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'geo-distribution-'));
  const content = new ContentStore(directory);
  const article = await content.save(projectId, { kind: 'article', title: document.title, status: 'ready', payload: { document, quality: { passed: true } } });
  const calls: Array<{ mode: string; platform: Platform }> = [];
  const executor = {
    ensureProject: (value?: string) => { if (value !== projectId) throw new Error('PROJECT_CONTEXT_CHANGED'); return projectId; },
    fillDraft: async (platform: Platform): Promise<unknown> => { calls.push({ mode: 'fill', platform }); return { stage: 'filled', screenshotPath: `/tmp/${platform}.png` }; },
    publishDraft: async (platform: Platform): Promise<unknown> => { calls.push({ mode: 'publish', platform }); return { status: 'success', stage: 'reconciled', message: '发布成功' }; },
  };
  return { content, article, calls, executor };
}

describe('desktop distribution service', () => {
  it('uses the configured Douyin format and lets the current distribution override it', async () => {
    const { article, executor, content } = await setup();
    const savedOptions = { contentType: 'article', aiGenerated: false, musicQuery: '轻音乐' } as const;
    await content.save(projectId, { id: article.id, kind: 'article', payload: { ...article.payload, platformOptions: { douyin: savedOptions } } });
    const defaults = publishingDefaultsSchema.parse({ douyin: { contentType: 'image_text' } });
    const fillOptions: Array<PlatformOptions['douyin']> = [];
    const service = new DistributionService(content, {
      ...executor,
      fillDraft: async (_platform, _document, _coverPath, options) => {
        fillOptions.push(options?.douyin);
        return { status: 'filled' };
      },
    }, undefined, () => defaults);
    const input = { projectId, articleId: article.id, platforms: ['douyin'] as Platform[], mode: 'fill' as const, coverPath: '/tmp/cover.png' };
    const override = { contentType: 'article', aiGenerated: true } as const;
    const first = await service.run(input);
    const second = await service.run({ ...input, platformOptions: { douyin: override } });
    const third = await service.run(input);
    expect([first, second, third].map(result => result.records[0]?.payload.contentType)).toEqual(['image_text', 'article', 'image_text']);
    const expectedDefault = { contentType: 'image_text', aiGenerated: false };
    expect(fillOptions).toEqual([expectedDefault, override, expectedDefault]);
    expect((await content.list(projectId, 'article'))[0]?.payload.platformOptions).toEqual({ douyin: savedOptions });
    const legacy = await new DistributionService(content, executor).run(input);
    expect(legacy.records[0]?.payload.contentType).toBe('article');
  });

  it('rotates music for older saved Douyin packages and honors an explicit manual selection', async () => {
    const { executor, content } = await setup();
    const saved = { contentType: 'article', aiGenerated: true, musicQuery: '太清 TaiQing' } as const;
    await content.save(projectId, { kind: 'article', platform: 'douyin', title: document.title, status: 'ready',
      payload: { document, platformOptions: { douyin: saved } } });
    const received: Array<PlatformOptions['douyin']> = [];
    const service = new DistributionService(content, {
      ...executor,
      fillDraft: async (_platform, _document, _coverPath, options) => {
        received.push(options?.douyin);
        return { status: 'filled' };
      },
    });
    const input = { projectId, platform: 'douyin', document, coverPath: '/tmp/cover.png', mode: 'fill' } as const;
    await service.runDirect({ ...input, platformOptions: { douyin: saved } });
    await service.runDirect({ ...input, platformOptions: { douyin: { ...saved, musicMode: 'manual' } } });
    expect(received).toEqual([{ ...saved, musicMode: 'auto' }, { ...saved, musicMode: 'manual' }]);
  });

  it('shares Douyin submission history between CLI and desktop, per format and revision', async () => {
    const {article, executor, content} = await setup();
    const service = new DistributionService(content, executor);
    const direct = {projectId, platform: 'douyin', document, mode: 'publish', coverPath: '/tmp/cover.png',
      platformOptions: {douyin: {contentType: 'article', aiGenerated: true}}} as const;
    executor.publishDraft = async () => ({ status: 'result_uncertain' });
    const attempts = await Promise.allSettled([service.runDirect(direct), service.runDirect(direct)]);
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    const desktop = {projectId, articleId: article.id, platforms: ['douyin'] as Platform[], mode: 'publish' as const,
      coverPath: direct.coverPath, confirmPublish: true, platformOptions: direct.platformOptions};
    await expect(service.run(desktop)).rejects.toThrow('DISTRIBUTION_ALREADY_FINALIZED');
    const photo = await service.run({...desktop, platformOptions:{douyin:{contentType:'image_text',aiGenerated:true}}});
    expect(photo.records[0]?.payload.contentType).toBe('image_text');
    await expect(service.runDirect({...direct,document:{...document,title:'修订后的作品'}})).resolves.toMatchObject({status:'result_uncertain'});
  });

  it('repairs the original Douyin record after a verified work match without publishing again', async () => {
    const { article, content, executor } = await setup();
    let submissions = 0;
    const platformOptions = { douyin: { contentType: 'article', aiGenerated: true } } as const;
    await content.save(projectId, { id: article.id, kind: 'article', platform: 'douyin', payload: { ...article.payload, platformOptions } });
    executor.publishDraft = async () => {
      submissions += 1;
      return { status: 'action_required', primaryClicked: false, message: '请检查发布按钮和页面必填项' };
    };
    const service = new DistributionService(content, executor);
    const request = { projectId, platform: 'douyin', document, mode: 'publish', coverPath: '/tmp/cover.png', platformOptions } as const;
    await service.runDirect(request);
    const [original] = await content.list(projectId, 'distribution');
    expect(original?.status).toBe('action_required');
    expect(await service.recheckDouyin(projectId, original!.id, async () => undefined)).toMatchObject({ matched: false, record: { status: 'action_required' } });
    const verified = await service.recheckDouyin(projectId, original!.id, async lookup => {
      expect(lookup).toMatchObject({ title: document.title, contentType: 'article' });
      return { state: 'published', submittedAt: new Date(lookup.from).toISOString() };
    });
    expect(verified).toMatchObject({ matched: true, record: { id: original!.id, status: 'success', payload: {
      initialOutcome: { status: 'action_required' }, evidence: { message: '已发布', stage: 'management_verified' },
    } } });
    expect((await content.list(projectId, 'article'))[0]?.status).toBe('published');
    await expect(service.runDirect(request)).rejects.toThrow('DISTRIBUTION_ALREADY_FINALIZED');
    expect(submissions).toBe(1);
  });

  it('records the confirmed Douyin platform state on automatic publication', async () => {
    const { article, content, executor } = await setup();
    const douyinWork = { state: 'published', submittedAt: '2026-12-01T02:32:00.000Z' };
    executor.publishDraft = async () => ({ status: 'success', stage: 'management_verified', message: '已发布', douyinWork });
    const service = new DistributionService(content, executor);
    const input = { projectId, articleId: article.id, platforms: ['douyin'] as Platform[], mode: 'publish' as const,
      coverPath: '/tmp/cover.png', confirmPublish: true, platformOptions: { douyin: { contentType: 'article' as const, aiGenerated: true } } };
    await service.run(input);
    expect((await content.list(projectId, 'distribution'))[0]).toMatchObject({
      status: 'success', payload: { evidence: { douyinWork, message: '已发布' } },
    });
  });

  it('updates a pending Douyin submission automatically when a later lookup finds the same work', async () => {
    const { article, content, executor, calls } = await setup();
    const previousPublish = executor.publishDraft;
    executor.publishDraft = async (platform) => {
      await previousPublish(platform);
      return { status: 'result_uncertain', stage: 'result_check', primaryClicked: true, confirmationClicked: false };
    };
    const service = new DistributionService(content, executor);
    const { records: [original] } = await service.run({ projectId, articleId: article.id, platforms: ['douyin'], mode: 'publish',
      coverPath: '/tmp/cover.png', confirmPublish: true, platformOptions: { douyin: { contentType: 'article', aiGenerated: true } } });
    expect(original?.status).toBe('result_uncertain');
    await service.recheckPendingDouyin(projectId, async () => undefined);
    expect((await content.list(projectId, 'distribution'))[0]?.status).toBe('result_uncertain');

    await service.recheckPendingDouyin(projectId, async lookup => {
      expect(lookup).toMatchObject({ title: document.title, contentType: 'article' });
      return { state: 'in_review', submittedAt: new Date(lookup.from).toISOString() };
    });
    const records = await content.list(projectId, 'distribution');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: original?.id, status: 'success', payload: {
      initialOutcome: { status: 'result_uncertain' }, evidence: { primaryClicked: true, message: '已提交审核', douyinWork: { state: 'in_review' } },
    } });
    expect((await content.list(projectId, 'article'))[0]?.status).toBe('published');
    expect(calls).toEqual([{ mode: 'publish', platform: 'douyin' }]);
  });

  it.each(['fill', 'publish'] as const)('rejects empty Zhihu topics before %s in desktop and direct CLI execution', async mode => {
    const { article, executor, content, calls } = await setup();
    const emptyTopics = { ...document, tags: ['#'] };
    await content.save(projectId, { id: article.id, kind: 'article', payload: { ...article.payload, document: emptyTopics } });
    const service = new DistributionService(content, executor);
    await expect(service.run({ projectId, articleId: article.id, platforms: ['zhihu'], mode, coverPath: '/tmp/cover.jpg', confirmPublish: true })).rejects.toThrow('ZHIHU_TOPICS_REQUIRED');
    await expect(service.runDirect({ projectId, platform: 'zhihu', document: emptyTopics, mode, coverPath: '/tmp/cover.jpg' })).rejects.toThrow('ZHIHU_TOPICS_REQUIRED');
    expect(calls).toEqual([]);
  });

  it.each(['zhihu', 'penguin', 'sohu'] as const)('rejects direct CLI %s without a cover before invoking the adapter', async platform => {
    const { executor, content, calls } = await setup();
    await expect(new DistributionService(content, executor).runDirect({ projectId, platform, document, mode: 'fill', coverPath: '' })).rejects.toThrow('COVER_REQUIRED');
    expect(calls).toEqual([]);
  });

  it.each(['fill', 'publish'] as const)('retains native topic and cover results in %s diagnostics', async mode => {
    const { article, executor, content } = await setup();
    const topics = { coverUploaded: true, coverStatus: 'applied', topicsRequested: ['CNC铣削', '未匹配'], topicsApplied: ['CNC加工'], topicsUnmatched: ['未匹配'], topicsVerified: false, topicWarnings: ['未获得可确认的候选'], topicFailures: [{ requested: '未匹配', code: 'NO_MATCH', message: '未获得可确认的候选' }], topicSelections: [{ requested: 'CNC铣削', selected: 'CNC加工', match: 'related', query: 'CNC', reason: '正文讨论加工工艺' }] };
    executor.fillDraft = async () => topics;
    executor.publishDraft = async () => ({ status: 'success', fill: topics });
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu'], mode, coverPath: '/tmp/cover.jpg', confirmPublish: mode === 'publish' });
    expect(result.records[0]?.payload.evidence).toMatchObject(topics);
  });

  it('keeps fill-only execution serial when one platform is slow', async () => {
    const { article, executor, content, calls } = await setup();
    const order: string[] = [];
    executor.fillDraft = async (platform: Platform): Promise<unknown> => {
      order.push(`${platform}:start`);
      await new Promise((resolve) => setTimeout(resolve, platform === 'zhihu' ? 45 : 5));
      order.push(`${platform}:end`);
      calls.push({ mode: 'fill', platform });
      return { stage: 'filled', networkDelayMs: platform === 'zhihu' ? 45 : 5 };
    };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'fill', coverPath: '/tmp/cover.jpg', confirmPublish: false });
    expect(result.records.map((record) => record.status)).toEqual(['filled', 'filled']);
    expect(order).toEqual(['zhihu:start', 'zhihu:end', 'sohu:start', 'sohu:end']);
    expect(calls.every((call) => call.mode === 'fill')).toBe(true);
  });

  it('retains Toutiao control checks in the distribution record', async () => {
    const { article, executor, content } = await setup();
    const toutiaoChecks = [{ phase: 'inspect', adDetection: 'semantic', adDialogVisible: true,
      adButtonCount: 1, adReadyButtonCount: 0, reason: 'ad_button_unavailable' }];
    executor.publishDraft = async () => ({ status: 'action_required', stage: 'toutiao_ad_confirm', toutiaoChecks });
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id,
      platforms: ['toutiao'], mode: 'publish', coverPath: '/tmp/cover.jpg', confirmPublish: true });
    expect(result.records[0]).toMatchObject({ status: 'action_required', payload: { evidence: { toutiaoChecks } } });
  });

  it('retries one transient fill failure without starting any publish action', async () => {
    const { article, executor, content, calls } = await setup();
    let attempts = 0;
    executor.fillDraft = async (platform: Platform): Promise<unknown> => {
      calls.push({ mode: 'fill', platform });
      if (platform === 'zhihu' && attempts++ === 0) throw new Error('NETWORK_SLOW: simulated renderer timeout');
      return { stage: 'filled' };
    };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'fill', coverPath: '/tmp/cover.jpg', confirmPublish: false });
    expect(result.records.map((record) => record.status)).toEqual(['filled', 'filled']);
    expect(calls.filter((call) => call.platform === 'zhihu')).toHaveLength(2);
    expect(calls.some((call) => call.mode === 'publish')).toBe(false);
  });

  it('fills selected platforms serially and records each result', async () => {
    const { content, article, calls, executor } = await setup();
    const saved: string[] = [];
    const service = new DistributionService(content, executor, (record) => saved.push(`${record.platform}:${record.status}`));
    const result = await service.run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'fill', coverPath: '/tmp/cover.jpg', confirmPublish: false });
    expect(calls).toEqual([{ mode: 'fill', platform: 'zhihu' }, { mode: 'fill', platform: 'sohu' }]);
    expect(result.records.map((record) => record.status)).toEqual(['filled', 'filled']);
    expect(saved).toEqual(['zhihu:running', 'zhihu:filled', 'sohu:running', 'sohu:filled']);
  });

  it.each(['baijia', 'toutiao', 'netease', 'zhihu', 'penguin', 'sohu'] as const)('requires a cover before running %s', async platform => {
    const { article, calls, executor, content } = await setup();
    const service = new DistributionService(content, executor);
    await expect(service.run({ projectId, articleId: article.id, platforms: [platform], mode: 'fill', coverPath: '', confirmPublish: false })).rejects.toThrow('COVER_REQUIRED');
    expect(calls).toEqual([]);
  });

  it('uses project defaults unless a single distribution explicitly overrides them', async () => {
    const { article, executor, content } = await setup();
    const received: PlatformOptions[] = [];
    executor.fillDraft = async (_platform: Platform, _document?: ArticleDocument, _coverPath?: string, options?: PlatformOptions): Promise<unknown> => {
      received.push(options || {});
      return { stage: 'filled' };
    };
    const defaults = () => ({ baijia: { smartCreation: ['autoPodcast' as const], declarations: ['aiGenerated' as const], sourceDate: '', sourceLocation: '' } });
    const service = new DistributionService(content, executor, undefined, defaults);
    await service.run({ projectId, articleId: article.id, platforms: ['baijia'], mode: 'fill', coverPath: '/tmp/cover.png', confirmPublish: false });
    await service.run({ projectId, articleId: article.id, platforms: ['baijia'], mode: 'fill', coverPath: '/tmp/cover.png', confirmPublish: false, platformOptions: { baijia: { declarations: [] } } });
    expect(received).toEqual([
      { baijia: { smartCreation: ['autoPodcast'], declarations: ['aiGenerated'], sourceDate: '', sourceLocation: '' } },
      { baijia: { smartCreation: ['autoPodcast'], declarations: [], sourceDate: '', sourceLocation: '' } },
    ]);
  });

  it('continues with the next platform after one platform fails', async () => {
    const { article, calls, executor, content } = await setup();
    executor.fillDraft = async (platform: Platform): Promise<unknown> => {
      calls.push({ mode: 'fill', platform });
      if (platform === 'zhihu') throw new Error('LOGIN_REQUIRED: 请先登录');
      return { stage: 'filled' };
    };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'fill', coverPath: '/tmp/cover.jpg', confirmPublish: false });
    expect(result.records.map((record) => record.status)).toEqual(['failed', 'filled']);
    expect(result.records[0]!.payload.error).toMatchObject({ code: 'LOGIN_REQUIRED' });
  });

  it('retains safe error details for per-platform diagnosis', async () => {
    const { article, executor, content } = await setup();
    executor.fillDraft = async () => {
      const error = new Error('PLATFORM_OPERATION_TIMEOUT: page did not finish');
      (error as Error & { details?: unknown }).details = { platform: 'baijia', url: 'https://example.test/edit', screenshotPath: 'C:/evidence.png', secret: 'must-not-copy' };
      throw error;
    };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['baijia'], mode: 'fill', coverPath: 'C:/cover.png', confirmPublish: false });
    expect(result.records[0]?.payload.error).toMatchObject({
      code: 'PLATFORM_OPERATION_TIMEOUT',
      details: { platform: 'baijia', url: 'https://example.test/edit', screenshotPath: 'C:/evidence.png' },
    });
    expect(JSON.stringify(result.records[0]?.payload.error)).not.toContain('must-not-copy');
  });

  it('blocks a duplicate publish after success', async () => {
    const { article, executor, content } = await setup();
    const service = new DistributionService(content, executor);
    const first = await service.run({ projectId, articleId: article.id, platforms: ['zhihu'], mode: 'publish', coverPath: '/tmp/cover.jpg', confirmPublish: true });
    expect(first.records[0]?.payload.targetPlatforms).toEqual(['zhihu']);
    const completed = (await content.list(projectId, 'article')).find((item) => item.id === article.id);
    expect(completed).toMatchObject({ status: 'published', payload: { distribution: { successfulPlatforms: ['zhihu'], lastTargetPlatforms: ['zhihu'] } } });
    await expect(service.run({ projectId, articleId: article.id, platforms: ['zhihu'], mode: 'publish', coverPath: '/tmp/cover.jpg', confirmPublish: true })).rejects.toThrow('DISTRIBUTION_ALREADY_FINALIZED');
  });

  it('retries only the unfinished platform after a partial publish', async () => {
    const { article, executor, content, calls } = await setup();
    executor.publishDraft = async (platform: Platform): Promise<unknown> => {
      calls.push({ mode: 'publish', platform });
      return platform === 'zhihu'
        ? { status: 'success', stage: 'reconciled' }
        : { status: 'action_required', stage: 'manual' };
    };
    await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'publish', coverPath: '/tmp/cover.jpg', confirmPublish: true });
    calls.length = 0;
    executor.publishDraft = async (platform: Platform): Promise<unknown> => { calls.push({ mode: 'publish', platform }); return { status: 'success', stage: 'reconciled' }; };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'publish', coverPath: '/tmp/cover.jpg', confirmPublish: true });
    expect(calls).toEqual([{ mode: 'publish', platform: 'sohu' }]);
    expect(result.records.map((record) => record.platform)).toEqual(['sohu']);
  });

  it('keeps the article available when any selected publish target fails', async () => {
    const { article, calls, executor, content } = await setup();
    executor.publishDraft = async (platform: Platform): Promise<unknown> => {
      calls.push({ mode: 'publish', platform });
      if (platform === 'zhihu') throw new Error('LOGIN_REQUIRED: 请先登录');
      return { status: 'success', stage: 'reconciled' };
    };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['zhihu', 'sohu'], mode: 'publish', coverPath: '/tmp/cover.jpg', confirmPublish: true });
    expect(result.records.map((record) => record.status)).toEqual(['failed', 'success']);
    const current = (await content.list(projectId, 'article')).find((item) => item.id === article.id);
    expect(current?.status).toBe('ready');
  });

  it('records a direct CLI fill and links the matching content-center article', async () => {
    const { article, executor, content } = await setup();
    const saved: string[] = [];
    const result = await new DistributionService(content, executor, (record) => saved.push(`${record.kind}:${record.status}`))
      .runDirect({ projectId, platform: 'zhihu', document, coverPath: '/tmp/cover.jpg', mode: 'fill' });
    expect(result).toMatchObject({ stage: 'filled' });
    const [record] = await content.list(projectId, 'distribution');
    expect(record).toMatchObject({ title: document.title, platform: 'zhihu', status: 'filled' });
    expect(record?.payload).toMatchObject({ articleId: article.id, mode: 'fill', source: 'cli' });
    expect(saved).toEqual(['distribution:running', 'distribution:filled']);
  });

  it('records a direct CLI publish and marks a matching article published', async () => {
    const { article, executor, content } = await setup();
    const result = await new DistributionService(content, executor)
      .runDirect({ projectId, platform: 'zhihu', document, coverPath: '/tmp/cover.jpg', mode: 'publish' });
    expect(result).toMatchObject({ status: 'success' });
    const [record] = await content.list(projectId, 'distribution');
    expect(record?.status).toBe('success');
    const current = (await content.list(projectId, 'article')).find((item) => item.id === article.id);
    expect(current).toMatchObject({ status: 'published', payload: { distribution: { successfulPlatforms: ['zhihu'] } } });
  });

  it('keeps CLI and desktop success consistent when the success screenshot is missing', async () => {
    const { executor, content } = await setup();
    const published = {
      status: 'success', stage: 'success', message: '已提交成功；成功截图缺失',
      url: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page',
      pageText: '测试文章 已发布', screenshotPath: null, screenshotStatus: 'unavailable',
    };
    executor.publishDraft = async () => published;
    const result = await new DistributionService(content, executor)
      .runDirect({ projectId, platform: 'sohu', document, coverPath: '/tmp/cover.jpg', mode: 'publish' });
    expect(result).toEqual(published);
    const [record] = await content.list(projectId, 'distribution');
    expect(record).toMatchObject({ status: 'success', payload: { evidence: {
      message: published.message, url: published.url, pageText: published.pageText,
      screenshotPath: null, screenshotStatus: 'unavailable',
    } } });
  });

  it('records direct CLI failures before preserving the original error', async () => {
    const { executor, content } = await setup();
    executor.fillDraft = async () => { throw new Error('LOGIN_REQUIRED: 请先登录'); };
    await expect(new DistributionService(content, executor)
      .runDirect({ projectId, platform: 'zhihu', document, coverPath: '/tmp/cover.jpg', mode: 'fill' }))
      .rejects.toThrow('LOGIN_REQUIRED');
    const [record] = await content.list(projectId, 'distribution');
    expect(record).toMatchObject({ status: 'failed', payload: { source: 'cli', error: { code: 'LOGIN_REQUIRED' } } });
  });

  it('records an unmatched CLI document and uncertain publish result', async () => {
    const { executor, content } = await setup();
    executor.publishDraft = async () => ({ status: 'result_uncertain', stage: 'result_check' });
    const otherDocument: ArticleDocument = { ...document, title: '一篇未保存到内容中心的文章' };
    await new DistributionService(content, executor)
      .runDirect({ projectId, platform: 'sohu', document: otherDocument, coverPath: '/tmp/cover.jpg', mode: 'publish' });
    const [record] = await content.list(projectId, 'distribution');
    expect(record?.status).toBe('result_uncertain');
    expect(record?.payload.articleId).toBeUndefined();
  });
});


describe('Lieju manual handoff', () => {
  it('records pending_manual and never marks the article published', async () => {
    const { content, article, executor, calls } = await setup();
    executor.fillDraft = async (platform: Platform) => { calls.push({ mode: 'fill', platform }); return { status: 'pending_manual', stage: 'manual_handoff', message: '请手动验证并提交', primaryClicked: false }; };
    const result = await new DistributionService(content, executor).run({ projectId, articleId: article.id, platforms: ['lieju'], mode: 'fill' });
    expect(result.records[0]?.status).toBe('pending_manual');
    expect(calls).toEqual([{ mode: 'fill', platform: 'lieju' }]);
    expect((await content.list(projectId, 'article'))[0]?.status).toBe('ready');
  });
  it('blocks direct publication and does not retry partial filling', async () => {
    const { content, article, executor, calls } = await setup();
    const service = new DistributionService(content, executor);
    await expect(service.runDirect({ projectId, platform: 'lieju', document, coverPath: '', mode: 'publish' })).rejects.toThrow('LIEJU_MANUAL_ONLY');
    expect(calls).toEqual([]);
    executor.fillDraft = async (platform: Platform) => { calls.push({ mode: 'fill', platform }); throw new Error('TIMEOUT: partial fill'); };
    const result = await service.run({ projectId, articleId: article.id, platforms: ['lieju'], mode: 'fill' });
    expect(calls).toHaveLength(1);
    expect(result.records[0]?.status).toBe('failed');
  });
});
