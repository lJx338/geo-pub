import { assertDistributionInput } from '../shared/distribution-requirements.js';
import { createHash } from 'node:crypto';
import { articleDocumentSchema, type ArticleDocument } from '../shared/article-document.js';
import { desktopDistributionRequestSchema, type DesktopDistributionRequest, type Platform } from '../shared/protocol.js';
import { ContentStore, type ContentInput, type ContentItem } from './content-store.js';
import { platformOptionsSchema, resolveBaijiaSettings, resolveDouyinDistributionOptions, resolveLiejuSettings, type PlatformOptions, type PublishingDefaults } from '../shared/platform-settings.js';
import { writeDistributionDiagnostic } from './diagnostic-bundle.js';
import { douyinWorkLabels, type DouyinWorkLookup, type DouyinWorkReceipt } from './douyin-management.js';
import { douyinRecheckWindowMs, shouldAutoRecheckDouyin } from '../shared/distribution-diagnostics.js';

type DistributionExecutor = {
  ensureProject(projectId?: string): string;
  fillDraft(platform: Platform, document: ArticleDocument, coverPath: string, options?: PlatformOptions): Promise<unknown>;
  publishDraft(platform: Platform, document: ArticleDocument, coverPath: string, options?: PlatformOptions): Promise<unknown>;
};

type DistributionStatus = 'running' | 'filled' | 'success' | 'failed' | 'action_required' | 'result_uncertain' | 'pending_manual';

type DirectDistributionRequest = {
  projectId: string;
  platform: Platform;
  document: ArticleDocument;
  coverPath: string;
  mode: 'fill' | 'publish';
  platformOptions?: PlatformOptions;
};


const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryableFillError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /NETWORK_SLOW|TIMEOUT|EVIDENCE_CAPTURE_TIMEOUT|NETEASE_(?:CLEAR|TEXT_RESET|TEXT_FILL)_FAILED|Execution context was destroyed|Render frame was disposed|frame was detached|ERR_ABORTED|target closed/i.test(message);
}

function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.match(/^([A-Z][A-Z0-9_]+):/)?.[1] || 'DISTRIBUTION_FAILED';
}

function douyinErrorStatus(platform: Platform, mode: string, error: unknown): DistributionStatus {
  if (platform !== 'douyin') return 'failed';
  if (mode === 'publish' && errorCode(error) === 'PLATFORM_OPERATION_TIMEOUT') return 'result_uncertain';
  return /LOGIN_REQUIRED|VERIFICATION_REQUIRED|PERMISSION_REQUIRED|ENTRY_UNAVAILABLE|ATTENTION_REQUIRED/.test(String(error)) ? 'action_required' : 'failed';
}

function errorDetails(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object' || !('details' in error)) return undefined;
  const details = (error as { details?: unknown }).details;
  if (!details || typeof details !== 'object') return undefined;
  const value = details as Record<string, unknown>;
  const selected = Object.fromEntries(['platform', 'url', 'screenshotPath', 'originalCode', 'pageTitle', 'visibleFieldCount', 'editorCandidateCount', 'loginVisible', 'topicsRequested', 'topicsRemaining', 'topicsApplied', 'topicsUnmatched', 'topicWarnings', 'topicFailures', 'coverUploaded', 'coverStatus']
    .filter((key) => value[key] !== undefined && value[key] !== null)
    .map((key) => [key, value[key]]));
  return Object.keys(selected).length > 0 ? selected : undefined;
}

function resultStatus(mode: 'fill' | 'publish', result: unknown, platform: Platform): DistributionStatus {
  if (platform === 'lieju') {
    return mode === 'fill' && result && typeof result === 'object' && (result as { status?: string }).status === 'pending_manual' ? 'pending_manual' : 'action_required';
  }
  if (platform === 'wechat') {
    const value = result && typeof result === 'object' ? result as Record<string, unknown> : {};
    if (mode === 'fill' && value.status === 'filled' && value.saved === true && value.verified === true && typeof value.mediaId === 'string' && value.mediaId) return 'filled';
    if (value.status === 'action_required') return 'action_required';
    return 'result_uncertain';
  }
  if (mode === 'fill') return 'filled';
  if (result && typeof result === 'object') {
    const status = (result as { status?: unknown }).status;
    if (status === 'success' || status === 'action_required' || status === 'result_uncertain') return status;
  }
  return 'result_uncertain';
}

function resultEvidence(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') return {};
  const value = result as Record<string, unknown>;
  const fill = value.fill && typeof value.fill === 'object' ? value.fill as Record<string, unknown> : value;
  const fillEvidence = Object.fromEntries(['contentType', 'music', 'location', 'imageCount', 'topicsRequested', 'topicsApplied', 'topicsUnmatched', 'topicsVerified', 'topicWarnings', 'topicFailures', 'topicSelections', 'coverUploaded', 'coverStatus']
    .filter(key => fill[key] !== undefined).map(key => [key, fill[key]]));
  return { ...fillEvidence, ...Object.fromEntries(['stage', 'message', 'errorCode', 'url', 'pageText', 'screenshotStatus', 'screenshotPath', 'settingsScreenshotPath', 'coverScreenshotPath', 'primaryClicked', 'confirmationClicked', 'operationKey', 'mediaId', 'saved', 'verified', 'reused', 'adDialogObserved', 'adConfirmationClicked', 'adDialogClosed', 'previewObserved', 'toutiaoChecks', 'toutiaoContent', 'douyinWork']
    .filter((key) => value[key] !== undefined)
    .map((key) => [key, value[key]])) };
}

function documentHash(document: ArticleDocument): string {
  return createHash('sha256').update(JSON.stringify(document)).digest('hex');
}

export class DistributionService {
  constructor(
    private readonly content: ContentStore,
    private readonly executor: DistributionExecutor,
    private readonly onRecordSaved: (record: ContentItem, source: 'desktop' | 'cli') => void = () => undefined,
    private readonly publishingDefaults: (projectId: string) => PublishingDefaults | null = () => null,
    private readonly version = 'unknown',
  ) {}

  private readonly pendingDouyinClaims = new Set<string>();

  private async startRecord(projectId: string, item: ContentInput): Promise<ContentItem> {
    const payload = item.payload!;
    if (item.platform !== 'douyin' || payload.mode !== 'publish') return this.content.save(projectId, item);
    const key = [projectId, payload.contentType, payload.contentHash].join('/');
    const duplicate = () => new Error('DISTRIBUTION_ALREADY_FINALIZED: 这份抖音作品正在提交、已成功或结果待确认，请先核对作品管理');
    if (this.pendingDouyinClaims.has(key)) throw duplicate();
    this.pendingDouyinClaims.add(key);
    try {
      const history = await this.content.list(projectId, 'distribution', { platform: 'douyin' });
      if (history.some(record => record.platform === 'douyin' && record.payload.mode === 'publish'
        && record.payload.contentHash === payload.contentHash && record.payload.contentType === payload.contentType
        && ['running','success','result_uncertain'].includes(record.status))) throw duplicate();
      return await this.content.save(projectId, item);
    } finally { this.pendingDouyinClaims.delete(key); }
  }

  private async attachDiagnostic(record: ContentItem): Promise<ContentItem> {
    if (record.status === 'success' || record.status === 'filled' || record.status === 'running' || record.status === 'pending_manual') return record;
    try {
      const diagnosticPath = await writeDistributionDiagnostic(record, this.version);
      return await this.content.save(record.projectId, {
        id: record.id,
        kind: 'distribution',
        status: record.status,
        platform: record.platform,
        payload: { ...record.payload, diagnosticPath },
      });
    } catch {
      // A diagnostic must never turn a platform result into another failure.
      return record;
    }
  }

  async run(rawInput: DesktopDistributionRequest): Promise<{ records: ContentItem[] }> {
    const input = desktopDistributionRequestSchema.parse(rawInput);
    this.executor.ensureProject(input.projectId);
    const article = (await this.content.list(input.projectId, 'article')).find((item) => item.id === input.articleId);
    if (!article) throw new Error('ARTICLE_NOT_FOUND: 找不到要分发的文章');
    if (article.status !== 'ready' && article.status !== 'published') throw new Error('ARTICLE_NOT_READY: 文章尚未通过质量检查');
    if (article.payload.quality && typeof article.payload.quality === 'object' && (article.payload.quality as { passed?: unknown }).passed === false) throw new Error('ARTICLE_QUALITY_REJECTED: 文章质量检查未通过');
    const document = articleDocumentSchema.parse(article.payload.document);
    if (input.platforms.includes('toutiao') && [...document.title].length > 30) throw new Error('TOUTIAO_TITLE_TOO_LONG: 头条号标题不能超过 30 个字符');
    if (input.platforms.includes('wechat') && [...(input.platformOptions.wechat?.title ?? document.title)].length > 32) throw new Error('WECHAT_TITLE_TOO_LONG: 公众号标题最多 32 个字，请填写公众号专用标题');
    const contentHash = documentHash(document);
    const stored = article.payload.platformOptions as PlatformOptions | undefined;
    const douyin = input.platforms.includes('douyin')
      ? resolveDouyinDistributionOptions(this.publishingDefaults(input.projectId)?.douyin, stored?.douyin, input.platformOptions.douyin)
      : undefined;
    const options = this.optionsFor(input.projectId, { ...input.platformOptions, douyin });
    if (input.platforms.includes('douyin') && !options.douyin) throw new Error('DOUYIN_TYPE_REQUIRED: 请选择抖音图文或文章');
    const history = await this.content.list(input.projectId, 'distribution');
    const finalizedPlatforms = new Set<Platform>();
    if (input.mode === 'publish') {
      for (const record of history) {
        if (input.platforms.includes(record.platform as Platform)
        && (record.platform === 'douyin' ? record.payload.contentType === options.douyin?.contentType : record.payload.articleId === article.id)
        && record.payload.contentHash === contentHash
        && record.payload.mode === 'publish'
        && (record.status === 'success' || record.status === 'result_uncertain')) {
          finalizedPlatforms.add(record.platform as Platform);
        }
      }
      if (finalizedPlatforms.size === input.platforms.length) {
        const platform = [...finalizedPlatforms][0];
        throw new Error(`DISTRIBUTION_ALREADY_FINALIZED: ${platform} 已成功发布或结果待确认，禁止重复发布`);
      }
    }

    const targetPlatforms = input.platforms.filter((platform) => !finalizedPlatforms.has(platform));
    assertDistributionInput(targetPlatforms, document.tags, input.coverPath);
    const resolved = targetPlatforms.some(p => p !== 'douyin' || options.douyin?.contentType !== 'image_text')
      ? await this.content.resolveArticleImages(input.projectId, document) : document;

    const taskId = crypto.randomUUID();
    const records: ContentItem[] = [];
    for (const platform of targetPlatforms) {
      const executionDocument = platform === 'douyin' && options.douyin?.contentType === 'image_text' ? document : resolved;
      const startedAt = new Date().toISOString();
      let record = await this.startRecord(input.projectId, {
        kind: 'distribution', title: platform === 'wechat' ? options.wechat?.title ?? document.title : article.title, status: 'running', platform,
        payload: { ...(platform === 'douyin' ? { contentType: options.douyin!.contentType } : {}), taskId, articleId: article.id, contentHash, mode: input.mode, source: 'desktop', targetPlatforms, startedAt },
      });
      this.onRecordSaved(record, 'desktop');
      try {
        this.executor.ensureProject(input.projectId);
        let result: unknown;
        if (input.mode === 'publish') {
          result = await this.executor.publishDraft(platform, executionDocument, input.coverPath, options);
        } else {
          try {
            result = await this.executor.fillDraft(platform, executionDocument, input.coverPath, options);
          } catch (error) {
            if (platform === 'wechat' || platform === 'lieju' || platform === 'douyin' || !isRetryableFillError(error)) throw error;
            await delay(1_000);
            result = await this.executor.fillDraft(platform, executionDocument, input.coverPath, options);
          }
        }
        const status = resultStatus(input.mode, result, platform);
        record = await this.content.save(input.projectId, {
          id: record.id, kind: 'distribution', status, platform,
          payload: { ...record.payload, completedAt: new Date().toISOString(), evidence: resultEvidence(result) },
        });
        record = await this.attachDiagnostic(record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        record = await this.content.save(input.projectId, {
          id: record.id, kind: 'distribution', status: douyinErrorStatus(platform,input.mode,error), platform,
          payload: { ...record.payload, completedAt: new Date().toISOString(), error: { code: errorCode(error), message, ...(errorDetails(error) ? { details: errorDetails(error) } : {}) } },
        });
        record = await this.attachDiagnostic(record);
      }
      this.onRecordSaved(record, 'desktop');
      records.push(record);
    }
    if (input.mode === 'publish' && records.length > 0 && records.every((record) => record.status === 'success')) {
      const previous = article.payload.distribution && typeof article.payload.distribution === 'object'
        ? article.payload.distribution as Record<string, unknown>
        : {};
      const successfulPlatforms = [...new Set([
        ...(Array.isArray(previous.successfulPlatforms) ? previous.successfulPlatforms.filter((value): value is string => typeof value === 'string') : []),
        ...targetPlatforms,
      ])];
      const completedArticle = await this.content.save(input.projectId, {
        id: article.id,
        kind: 'article',
        status: 'published',
        payload: {
          ...article.payload,
          distribution: {
            ...previous,
            completedAt: new Date().toISOString(),
            lastTaskId: taskId,
            lastTargetPlatforms: targetPlatforms,
            successfulPlatforms,
          },
        },
      });
      this.onRecordSaved(completedArticle, 'desktop');
    }
    return { records };
  }

  /** Records WorkBuddy/production CLI actions without changing their response contract. */
  async runDirect(rawInput: DirectDistributionRequest): Promise<unknown> {
    if (rawInput.platform === 'lieju' && rawInput.mode === 'publish') throw new Error('LIEJU_MANUAL_ONLY: 列举网仅支持自动填充，验证和提交发布由用户手动完成');
    if (rawInput.platform === 'wechat' && rawInput.mode === 'publish') throw new Error('WECHAT_DRAFT_ONLY: 微信公众号目前仅支持保存草稿');
    const document = articleDocumentSchema.parse(rawInput.document);
    this.executor.ensureProject(rawInput.projectId);
    assertDistributionInput([rawInput.platform], document.tags, rawInput.coverPath);
    const options = this.optionsFor(rawInput.projectId, rawInput.platformOptions);
    if (rawInput.platform === 'douyin' && !options.douyin) throw new Error('DOUYIN_TYPE_REQUIRED: 请选择抖音图文或文章');
    const executionDocument = rawInput.platform === 'douyin' && options.douyin?.contentType === 'image_text'
      ? document : await this.content.resolveArticleImages(rawInput.projectId, document);
    const contentHash = documentHash(document);
    const articles = await this.content.list(rawInput.projectId, 'article');
    const hashMatches = articles.filter((item) => {
      if (rawInput.platform === 'douyin' && (item.platform !== 'douyin' ||
        (item.payload.platformOptions as PlatformOptions | undefined)?.douyin?.contentType !== options.douyin?.contentType)) return false;
      try {
        return documentHash(articleDocumentSchema.parse(item.payload.document)) === contentHash;
      } catch {
        return false;
      }
    });
    const titleMatches = articles.filter((item) => item.title === document.title);
    const article = hashMatches.length === 1 ? hashMatches[0] : rawInput.platform !== 'douyin' && titleMatches.length === 1 ? titleMatches[0] : undefined;
    const savedMusic = (article?.payload.platformOptions as PlatformOptions | undefined)?.douyin?.musicQuery;
    if (rawInput.platform === 'douyin' && options.douyin?.musicQuery && !options.douyin.musicMode
      && options.douyin.musicQuery === savedMusic) {
      // Older WorkBuddy packages saved a generated song and passed it back as a default.
      options.douyin = { ...options.douyin, musicMode: 'auto' };
    }
    const taskId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    let record = await this.startRecord(rawInput.projectId, {
      kind: 'distribution',
      title: rawInput.platform === 'wechat' ? rawInput.platformOptions?.wechat?.title ?? document.title : document.title,
      status: 'running',
      platform: rawInput.platform,
      payload: {
        taskId,
        ...(article ? { articleId: article.id } : {}),
        contentHash,
        ...(rawInput.platform === 'douyin' ? { contentType: options.douyin!.contentType } : {}),
        mode: rawInput.mode,
        source: 'cli',
        targetPlatforms: [rawInput.platform],
        startedAt,
        ...(rawInput.platformOptions && Object.keys(rawInput.platformOptions).length > 0 ? { platformOptions: rawInput.platformOptions } : {}),
      },
    });
    this.onRecordSaved(record, 'cli');

    try {
      // Local content reads above can yield; revalidate before selecting an account.
      this.executor.ensureProject(rawInput.projectId);
      const result = rawInput.mode === 'publish'
        ? await this.executor.publishDraft(rawInput.platform, executionDocument, rawInput.coverPath, options)
        : await this.executor.fillDraft(rawInput.platform, executionDocument, rawInput.coverPath, options);
      const status = resultStatus(rawInput.mode, result, rawInput.platform);
      record = await this.content.save(rawInput.projectId, {
        id: record.id,
        kind: 'distribution',
        status,
        platform: rawInput.platform,
        payload: { ...record.payload, completedAt: new Date().toISOString(), evidence: resultEvidence(result) },
      });
      record = await this.attachDiagnostic(record);
      this.onRecordSaved(record, 'cli');
      if (article && rawInput.mode === 'publish' && status === 'success') {
        await this.markArticlePublished(rawInput.projectId, article, taskId, [rawInput.platform], 'cli');
      }
      return result;
    } catch (error) {
      // A later bookkeeping failure cannot reverse a platform receipt.
      if (rawInput.platform === 'douyin' && record.status !== 'running') throw error;
      const message = error instanceof Error ? error.message : String(error);
      record = await this.content.save(rawInput.projectId, {
        id: record.id,
        kind: 'distribution',
        status: douyinErrorStatus(rawInput.platform,rawInput.mode,error),
        platform: rawInput.platform,
        payload: { ...record.payload, completedAt: new Date().toISOString(), error: { code: errorCode(error), message, ...(errorDetails(error) ? { details: errorDetails(error) } : {}) } },
      });
      record = await this.attachDiagnostic(record);
      this.onRecordSaved(record, 'cli');
      throw error;
    }
  }

  async recheckPendingDouyin(projectId: string, lookup: (input: DouyinWorkLookup) => Promise<DouyinWorkReceipt | undefined>) {
    this.executor.ensureProject(projectId);
    const records = await this.content.list(projectId, 'distribution', { platform: 'douyin' });
    for (const record of records) {
      if (shouldAutoRecheckDouyin(record)) {
        await this.recheckDouyin(projectId, record.id, lookup).catch(() => undefined);
      }
    }
  }

  async recheckDouyin(projectId: string, recordId: string, lookup: (input: DouyinWorkLookup) => Promise<DouyinWorkReceipt | undefined>) {
    this.executor.ensureProject(projectId);
    const records = await this.content.list(projectId, 'distribution');
    const record = records.find(item => item.id === recordId && item.platform === 'douyin' && item.payload.mode === 'publish');
    const contentType = record?.payload.contentType;
    if (!record || (contentType !== 'article' && contentType !== 'image_text')) throw new Error('这条记录缺少可核对的抖音作品信息');
    const evidence = record.payload.evidence as Record<string, unknown> | undefined;
    const previousWork = evidence?.douyinWork as DouyinWorkReceipt | undefined;
    if (record.status === 'success' && (!previousWork || previousWork.state === 'published')) return { record, matched: true };
    if (!['action_required', 'result_uncertain', 'success'].includes(record.status)) throw new Error('这条分发记录无法重新核对');
    const from = Date.parse(String(record.payload.startedAt ?? record.createdAt));
    const completed = Date.parse(String(record.payload.completedAt ?? record.updatedAt));
    const latest = completed + (evidence?.primaryClicked === false ? douyinRecheckWindowMs : 2 * 60_000);
    const nextAttempt = Math.min(...records.filter(item => item.id !== record.id && item.platform === 'douyin' && item.title === record.title
      && item.payload.mode === 'publish' && item.payload.contentType === contentType)
      .map(item => Date.parse(String(item.payload.startedAt ?? item.createdAt))).filter(time => time > from));
    const to = Math.min(latest, Math.floor(nextAttempt / 60_000) * 60_000);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { record, matched: false };
    const topics = Array.isArray(evidence?.topicsApplied)
      ? evidence.topicsApplied.filter((topic): topic is string => typeof topic === 'string' && !!topic.trim())
      : undefined;
    const work = await lookup({ title: record.title, contentType, from, to, ...(topics?.length ? { topics } : {}) });
    if (!work) return { record, matched: false };
    if (work.state === previousWork?.state || (work.state === 'submitted' && record.status === 'success')) return { record, matched: true };
    this.executor.ensureProject(projectId);
    const saved = await this.content.save(projectId, {
      id: record.id, kind: 'distribution', status: 'success', platform: 'douyin',
      payload: { ...record.payload, evidence: {
        ...evidence, stage: 'management_verified', message: douyinWorkLabels[work.state], douyinWork: work, contentType,
      }, initialOutcome: record.payload.initialOutcome ?? { status: record.status, evidence, error: record.payload.error, diagnosticPath: record.payload.diagnosticPath },
        recheckedAt: new Date().toISOString(), error: undefined, diagnosticPath: undefined },
    });
    this.onRecordSaved(saved, 'desktop');
    const taskId = String(record.payload.taskId ?? record.id);
    const targets = Array.isArray(record.payload.targetPlatforms) ? record.payload.targetPlatforms : [];
    const completedPlatforms = new Set<Platform>(['douyin']);
    for (const item of records) {
      if (item.payload.taskId === taskId && item.payload.mode === 'publish' && item.status === 'success') completedPlatforms.add(item.platform as Platform);
    }
    if (record.status !== 'success' && record.payload.articleId && targets.every(platform => completedPlatforms.has(platform))) {
      const article = (await this.content.list(projectId, 'article')).find(item => item.id === record.payload.articleId);
      const document = articleDocumentSchema.safeParse(article?.payload.document);
      if (article && document.success && documentHash(document.data) === record.payload.contentHash) {
        await this.markArticlePublished(projectId, article, taskId, [...completedPlatforms], 'desktop');
      }
    }
    return { record: saved, matched: true };
  }

  private optionsFor(projectId: string, override?: PlatformOptions): PlatformOptions {
    const defaults = this.publishingDefaults(projectId);
    return { ...(override?.douyin ? { douyin: platformOptionsSchema.parse({ douyin: override.douyin }).douyin } : {}), baijia: resolveBaijiaSettings(defaults, override?.baijia), ...(defaults?.lieju || override?.lieju ? { lieju: resolveLiejuSettings(defaults, override?.lieju) } : {}), ...(override?.wechat ? { wechat: override.wechat } : {}), ...(override?.penguin ? { penguin: override.penguin } : {}) };
  }

  private async markArticlePublished(projectId: string, article: ContentItem, taskId: string, platforms: Platform[], source: 'desktop' | 'cli'): Promise<void> {
    const previous = article.payload.distribution && typeof article.payload.distribution === 'object'
      ? article.payload.distribution as Record<string, unknown>
      : {};
    const successfulPlatforms = [...new Set([
      ...(Array.isArray(previous.successfulPlatforms) ? previous.successfulPlatforms.filter((value): value is string => typeof value === 'string') : []),
      ...platforms,
    ])];
    const completedArticle = await this.content.save(projectId, {
      id: article.id,
      kind: 'article',
      status: 'published',
      payload: {
        ...article.payload,
        distribution: {
          ...previous,
          completedAt: new Date().toISOString(),
          lastTaskId: taskId,
          lastTargetPlatforms: platforms,
          successfulPlatforms,
        },
      },
    });
    this.onRecordSaved(completedArticle, source);
  }
}
