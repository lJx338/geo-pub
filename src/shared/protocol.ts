import { z } from 'zod';
import { distributionInputIssues } from './distribution-requirements.js';
import { articleDocumentSchema } from './article-document.js';
import type { ContentFilter, ContentKind } from '../main/content-store.js';
import { platformOptionsSchema, type PlatformOptions } from './platform-settings.js';

export const PLATFORMS = ['baijia', 'toutiao', 'zhihu', 'penguin', 'sohu', 'netease', 'wechat', 'lieju', 'douyin'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const platformSchema = z.enum(PLATFORMS);

export const desktopDistributionRequestSchema = z.object({
  projectId: z.string().uuid(),
  articleId: z.string().min(1),
  platforms: z.array(platformSchema).min(1).max(PLATFORMS.length).transform((values) => [...new Set(values)]),
  mode: z.enum(['fill', 'publish']),
  coverPath: z.string().default(''),
  confirmPublish: z.boolean().default(false),
  /** One-shot WorkBuddy override. Omitted means use the current project defaults. */
  platformOptions: platformOptionsSchema,
}).superRefine((request, context) => {
  if (request.mode === 'publish' && request.platforms.includes('lieju')) {
    context.addIssue({ code: 'custom', path: ['mode'], message: '列举网仅支持自动填充，滑块验证和提交发布由用户手动完成' });
  }
  if (request.mode === 'publish' && request.platforms.includes('wechat')) {
    context.addIssue({ code: 'custom', path: ['mode'], message: '微信公众号目前仅支持保存草稿，请选择仅填充／存草稿' });
  }
  if (request.mode === 'publish' && !request.confirmPublish) {
    context.addIssue({ code: 'custom', path: ['confirmPublish'], message: '真实发布需要明确确认' });
  }
});

export type DesktopDistributionRequest = z.input<typeof desktopDistributionRequestSchema>;
export type { PlatformOptions };

const requestBase = z.object({
  id: z.string().min(1),
  token: z.string().min(32),
});

const articleRequest = {
  platform: platformSchema,
  projectId: z.string().uuid(),
  document: articleDocumentSchema,
  coverPath: z.string().default(''),
  platformOptions: platformOptionsSchema,
} as const;

const articleRefinements = <T extends { platform: string; document: { title: string; tags: string[] }; coverPath: string; platformOptions: PlatformOptions }>(request: T, context: z.RefinementCtx) => {
  if (request.platform === 'douyin' && !request.platformOptions.douyin) {
    context.addIssue({ code: 'custom', path: ['platformOptions', 'douyin'], message: '请选择抖音图文或文章' });
  }
  if (request.platform === 'lieju' && (request.document.title.length < 5 || request.document.title.length > 30)) {
    context.addIssue({ code: 'custom', path: ['document', 'title'], message: '列举网标题必须为 5～30 字' });
  }
  if (request.platform === 'toutiao' && request.document.title.length > 30) {
    context.addIssue({ code: 'custom', path: ['document', 'title'], message: '头条号标题不能超过 30 个字符' });
  }
  for (const issue of distributionInputIssues([request.platform], request.document.tags, request.coverPath)) {
    context.addIssue({ code: 'custom', path: issue.field === 'tags' ? ['document', 'tags'] : ['coverPath'], message: `${issue.code}: ${issue.message}` });
  }
};

export const controlRequestSchema = z.discriminatedUnion('action', [
  requestBase.extend({ action: z.literal('status') }),
  requestBase.extend({ action: z.literal('project.list') }),
  requestBase.extend({ action: z.literal('project.current') }),
  requestBase.extend({ action: z.literal('project.get'), projectId: z.string().uuid() }),
  requestBase.extend({ action: z.literal('project.create'), project: z.record(z.string(), z.unknown()) }),
  requestBase.extend({ action: z.literal('project.update'), projectId: z.string().uuid(), project: z.record(z.string(), z.unknown()) }),
  requestBase.extend({ action: z.literal('project.select'), projectId: z.string().uuid() }),
  requestBase.extend({ action: z.literal('project.archive'), projectId: z.string().uuid() }),
  requestBase.extend({ action: z.literal('content.list'), projectId: z.string().uuid(), kind: z.string().optional(), filter: z.record(z.string(), z.unknown()).optional() }),
  requestBase.extend({ action: z.literal('content.save'), projectId: z.string().uuid(), item: z.record(z.string(), z.unknown()) }),
  requestBase.extend({ action: z.literal('content.import-material'), projectId: z.string().uuid(), sourcePath: z.string().min(1), item: z.record(z.string(), z.unknown()).optional() }),
  requestBase.extend({ action: z.literal('material.pending'), projectId: z.string().uuid(), limit: z.number().int().min(1).max(50).optional() }),
  requestBase.extend({ action: z.literal('material.get'), projectId: z.string().uuid(), materialId: z.string().min(1) }),
  requestBase.extend({ action: z.literal('material.analyze'), projectId: z.string().uuid(), materialId: z.string().min(1), analysis: z.record(z.string(), z.unknown()) }),
  requestBase.extend({ action: z.literal('topic.reserve'), projectId: z.string().uuid(), topicId: z.string().min(1), taskId: z.string().min(1), ttlMs: z.number().int().positive().max(3600000).optional() }),
  requestBase.extend({ action: z.literal('topic.release'), projectId: z.string().uuid(), topicId: z.string().min(1), taskId: z.string().min(1).optional() }),
  requestBase.extend({ action: z.literal('topic.use'), projectId: z.string().uuid(), topicId: z.string().min(1), articleId: z.string().min(1), taskId: z.string().min(1).optional() }),
  requestBase.extend({ action: z.literal('topic.variant'), projectId: z.string().uuid(), topicId: z.string().min(1), item: z.record(z.string(), z.unknown()) }),
  requestBase.extend({ action: z.literal('app.show') }),
  requestBase.extend({ action: z.literal('platform.open'), platform: platformSchema }),
  requestBase.extend({ action: z.literal('platform.management'), platform: z.enum(['toutiao', 'penguin']) }),
  requestBase.extend({ action: z.literal('platform.inspect'), platform: platformSchema }),
  requestBase.extend({
    action: z.literal('draft.fill'),
    ...articleRequest,
  }).superRefine(articleRefinements),
  requestBase.extend({
    action: z.literal('draft.publish'),
    ...articleRequest,
    platform: z.enum(['baijia', 'toutiao', 'zhihu', 'penguin', 'sohu', 'netease', 'douyin']),
    confirmPublish: z.literal(true),
  }).superRefine(articleRefinements),
]);

export type ControlRequest = z.infer<typeof controlRequestSchema>;

export type { ContentKind };
export type { ContentFilter };

export interface DataChangeEvent {
  revision: number;
  entity: 'project' | 'content';
  action: 'created' | 'updated' | 'selected' | 'archived' | 'imported' | 'saved' | 'deleted';
  projectId: string;
  itemId?: string;
  contentKind?: ContentKind;
  source: 'cli' | 'desktop';
  changedAt: string;
}

export interface ControlResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface PlatformStatus {
  platform: Platform;
  created: boolean;
  attached: boolean;
  runtimeState: 'not_loaded' | 'resident' | 'background' | 'active';
  loginState: 'not_checked';
  statusNote: string;
  loading: boolean;
  pageState?: 'loading' | 'ready' | 'slow' | 'login_required' | 'error';
  pageMessage?: string;
  url: string;
  title: string;
}

export interface DesktopStatus {
  version: string;
  cliPath?: string | null;
  pid: number;
  ready: boolean;
  busy: boolean;
  activePlatform: Platform | null;
  activePlatformZoomFactor?: number;
  activePlatformCanGoBack: boolean;
  activePlatformCanGoForward: boolean;
  executingPlatform: Platform | null;
  windowState: 'visible' | 'minimized' | 'hidden';
  currentProject: ProjectSummary | null;
  attentionRequired: {
    platform: Platform;
    code: 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED' | 'RISK_CONTROL_REQUIRED' | 'MANUAL_SUBMISSION_REQUIRED';
    message: string;
    url: string;
  } | null;
  platforms: PlatformStatus[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  companyName: string;
  updatedAt: string;
}

export type UpdatePhase = 'disabled' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'error';

export interface UpdateStatus {
  phase: UpdatePhase;
  currentVersion: string;
  channel: 'stable' | 'beta';
  availableVersion: string | null;
  progress: number | null;
  message: string;
  checkedAt: string | null;
  canRestart: boolean;
}

export interface WorkBuddyIntegrationStatus {
  available: boolean;
  prepared: boolean;
  skillPath: string | null;
  profileSkillPath: string | null;
  topicSkillPath: string | null;
  articleSkillPath: string | null;
  materialSkillPath: string | null;
  promptPath: string | null;
}

export interface LaunchAtLoginStatus {
  available: boolean;
  enabled: boolean | null;
  management: 'app' | 'system';
  message: string;
}

export interface DiagnosticSummary {
  generatedAt: string;
  app: {
    version: string;
    platform: NodeJS.Platform;
    arch: string;
    packaged: boolean;
  };
  cli: {
    installed: boolean;
    profile: 'production';
  };
  publisher: {
    ready: boolean;
    busy: boolean;
    executingPlatform: Platform | null;
    projectSelected: boolean;
    attentionCode: DesktopStatus['attentionRequired'] extends infer T
      ? T extends { code: infer C } ? C : null
      : null;
  };
  update: Pick<UpdateStatus, 'channel' | 'phase' | 'currentVersion' | 'availableVersion'>;
}

export interface BetaActivationResult {
  accepted: boolean;
  enabled: boolean;
  message: string;
  update: UpdateStatus;
}
