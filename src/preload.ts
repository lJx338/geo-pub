import { contextBridge, ipcRenderer } from 'electron';
import { APP_NAME } from './shared/branding.js';
import type { BetaActivationResult, DataChangeEvent, DesktopDistributionRequest, DiagnosticSummary, DesktopStatus, LaunchAtLoginStatus, Platform, PlatformStatus, UpdateStatus, WorkBuddyIntegrationStatus } from './shared/protocol.js';
import type { Project, ProjectInput } from './main/project-store.js';
import type { ContentFilter, ContentInput, ContentItem, ContentKind } from './main/content-store.js';
import type { ContentRepairNotice } from './main/content-repair.js';
import type { WechatConnectionSettings, WechatConnectionStatus, WechatCredentials } from './main/wechat/types.js';
import type { LiejuFormOptions } from './shared/platform-settings.js';

const appName = APP_NAME;

// Keep startup recovery independent from the full workspace API.
contextBridge.exposeInMainWorld('lingxiStartupBridge', {
  ready: () => ipcRenderer.send('lingxi:startup-ready'),
  failed: (code: string, message: string) => ipcRenderer.send('lingxi:startup-failed', code, message),
  copy: (): Promise<boolean> => ipcRenderer.invoke('lingxi:startup-copy'),
});

// 反检测：确保不暴露任何Electron相关的全局对象
// 删除可能被注入的 process 和 require
if (typeof window !== 'undefined') {
  // @ts-expect-error - 删除可能的Electron特征
  delete window.process;
  // @ts-expect-error - 删除可能的Electron特征
  delete window.require;
  // @ts-expect-error - 删除可能的Electron特征
  delete window.module;
  // @ts-expect-error - 删除可能的Electron特征
  delete window.__dirname;
  // @ts-expect-error - 删除可能的Electron特征
  delete window.__filename;
}

contextBridge.exposeInMainWorld('geoPublisher', {
  appName,
  status: (): Promise<DesktopStatus> => ipcRenderer.invoke('geo:status'),
  openPlatform: (platform: Platform): Promise<PlatformStatus> => ipcRenderer.invoke('geo:open-platform', platform),
  liejuFormOptions: (projectId: string, cityId: string, categoryId: string): Promise<LiejuFormOptions> => ipcRenderer.invoke('geo:lieju-form-options', projectId, cityId, categoryId),
  hidePlatform: (): Promise<DesktopStatus> => ipcRenderer.invoke('geo:hide-platform'),
  platformBack: (): Promise<DesktopStatus> => ipcRenderer.invoke('geo:platform-back'),
  platformForward: (): Promise<DesktopStatus> => ipcRenderer.invoke('geo:platform-forward'),
  platformReload: (): Promise<DesktopStatus> => ipcRenderer.invoke('geo:platform-reload'),
  platformReopen: (): Promise<DesktopStatus> => ipcRenderer.invoke('geo:platform-reopen'),
  platformZoom: (action: 'out' | 'in' | 'reset'): Promise<DesktopStatus> => ipcRenderer.invoke('geo:platform-zoom', action),
  chooseDistributionCover: (): Promise<{ canceled: boolean; filePath: string }> => ipcRenderer.invoke('geo:distribution-cover-choose'),
  runDistribution: (input: DesktopDistributionRequest): Promise<{ records: ContentItem[] }> => ipcRenderer.invoke('geo:distribution-run', input),
  wechatSettings: (projectId: string): Promise<WechatConnectionSettings> => ipcRenderer.invoke('geo:wechat-settings', projectId),
  wechatOpenDeveloperPlatform: (projectId: string): Promise<{ opened: true }> => ipcRenderer.invoke('geo:wechat-open-developer-platform', projectId),
  wechatSaveCredentials: (projectId: string, credentials: WechatCredentials): Promise<WechatConnectionSettings> => ipcRenderer.invoke('geo:wechat-save-credentials', projectId, credentials),
  wechatTestConnection: (projectId: string): Promise<WechatConnectionStatus> => ipcRenderer.invoke('geo:wechat-test-connection', projectId),
  wechatClearCredentials: (projectId: string): Promise<WechatConnectionSettings> => ipcRenderer.invoke('geo:wechat-clear-credentials', projectId),
  wechatRecheckDraft: (projectId: string, recordId: string): Promise<{ record: ContentItem }> => ipcRenderer.invoke('geo:wechat-recheck-draft', projectId, recordId),
  douyinRecheck: (projectId: string, recordId: string): Promise<{ record: ContentItem; matched: boolean }> => ipcRenderer.invoke('geo:douyin-recheck', projectId, recordId),
  projects: (): Promise<{ projects: Project[]; currentProject: Project | null }> => ipcRenderer.invoke('geo:projects-list'),
  workspaceSnapshot: (): Promise<{ revision: number; projects: Project[]; currentProject: Project | null; items: ContentItem[]; contentCounts: Record<string, number>; contentRepair: ContentRepairNotice | null }> => ipcRenderer.invoke('geo:workspace-snapshot'),
  dataRevision: (): Promise<number> => ipcRenderer.invoke('geo:data-revision'),
  contentList: (projectId: string, kind?: ContentKind, filter?: ContentFilter): Promise<{ items: ContentItem[] }> => ipcRenderer.invoke('geo:content-list', projectId, kind, filter),
  contentSave: (projectId: string, input: ContentInput): Promise<{ item: ContentItem }> => ipcRenderer.invoke('geo:content-save', projectId, input),
  contentDelete: (projectId: string, itemId: string): Promise<{ item: ContentItem }> => ipcRenderer.invoke('geo:content-delete', projectId, itemId),
  contentImportMaterial: (projectId: string, sourcePath: string, input?: Omit<ContentInput, 'kind'>): Promise<{ item: ContentItem }> => ipcRenderer.invoke('geo:content-import-material', projectId, sourcePath, input),
  contentChooseMaterial: (projectId: string): Promise<{ canceled: boolean; items: ContentItem[] }> => ipcRenderer.invoke('geo:content-choose-material', projectId),
  materialThumbnail: (projectId: string, materialId: string): Promise<{ dataUrl: string; width: number; height: number }> => ipcRenderer.invoke('geo:material-thumbnail', projectId, materialId),
  topicVariant: (projectId: string, topicId: string, input: ContentInput): Promise<{ item: ContentItem }> => ipcRenderer.invoke('geo:topic-variant', projectId, topicId, input),
  createProject: (input: ProjectInput): Promise<{ project: Project; currentProject: Project }> => ipcRenderer.invoke('geo:project-create', input),
  updateProject: (id: string, input: Partial<ProjectInput>): Promise<{ project: Project }> => ipcRenderer.invoke('geo:project-update', id, input),
  selectProject: (id: string): Promise<{ project: Project; currentProject: Project }> => ipcRenderer.invoke('geo:project-select', id),
  archiveProject: (id: string): Promise<{ projects: Project[]; currentProject: Project | null }> => ipcRenderer.invoke('geo:project-archive', id),
  deleteProject: (id: string): Promise<{ projects: Project[]; currentProject: Project | null }> => ipcRenderer.invoke('geo:project-delete', id),
  exportProject: (id: string): Promise<{ canceled: boolean; filePath?: string }> => ipcRenderer.invoke('geo:project-export', id),
  importProject: (): Promise<{ canceled: boolean; project: Project | null; currentProject: Project | null }> => ipcRenderer.invoke('geo:project-import'),
  workBuddyStatus: (): Promise<WorkBuddyIntegrationStatus> => ipcRenderer.invoke('geo:workbuddy-status'),
  connectWorkBuddy: (): Promise<WorkBuddyIntegrationStatus & { prompt: string }> => ipcRenderer.invoke('geo:workbuddy-connect'),
  organizeMaterialsWithWorkBuddy: (): Promise<WorkBuddyIntegrationStatus & { prompt: string }> => ipcRenderer.invoke('geo:workbuddy-organize-materials'),
  updateStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke('geo:update-status'),
  checkForUpdates: (): Promise<UpdateStatus> => ipcRenderer.invoke('geo:update-check'),
  installUpdate: (): Promise<{ accepted: boolean; message: string }> => ipcRenderer.invoke('geo:update-install'),
  setUiOverlayOpen: (open: boolean): Promise<void> => ipcRenderer.invoke('geo:ui-overlay', open),
  activateBeta: (code: string): Promise<BetaActivationResult> => ipcRenderer.invoke('geo:beta-activate', code),
  deactivateBeta: (): Promise<BetaActivationResult> => ipcRenderer.invoke('geo:beta-deactivate'),
  launchAtLoginStatus: (): Promise<LaunchAtLoginStatus> => ipcRenderer.invoke('geo:launch-at-login-status'),
  setLaunchAtLogin: (enabled: boolean): Promise<LaunchAtLoginStatus> => ipcRenderer.invoke('geo:set-launch-at-login', enabled),
  openLaunchAtLoginSettings: (): Promise<{ opened: true }> => ipcRenderer.invoke('geo:open-launch-at-login-settings'),
  copyDiagnostics: (): Promise<{ copied: true; diagnostic: DiagnosticSummary }> => ipcRenderer.invoke('geo:copy-diagnostics'),
  exportDiagnosticLogs: (): Promise<{ exported: boolean; path?: string; message?: string }> => ipcRenderer.invoke('geo:diagnostic-logs-export'),
  exportDiagnostic: (projectId: string, recordId: string): Promise<{ exported: boolean; path?: string; message?: string }> => ipcRenderer.invoke('geo:diagnostic-export', projectId, recordId),
  copyText: (text: string): Promise<{ copied: true }> => ipcRenderer.invoke('geo:copy-text', text),
  openDataDirectory: (): Promise<{ opened: boolean; error?: string }> => ipcRenderer.invoke('geo:open-data-directory'),
  openContentBackups: (): Promise<{ opened: boolean; error?: string }> => ipcRenderer.invoke('geo:open-content-backups'),
  onContentRepair: (listener: (notice: ContentRepairNotice) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, notice: ContentRepairNotice) => listener(notice);
    ipcRenderer.on('geo:content-repair', handler);
    return () => ipcRenderer.removeListener('geo:content-repair', handler);
  },
  onUpdateStatus: (listener: (status: UpdateStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => listener(status);
    ipcRenderer.on('geo:update-status-changed', handler);
    return () => ipcRenderer.removeListener('geo:update-status-changed', handler);
  },
  onAttentionRequired: (listener: (attention: DesktopStatus['attentionRequired']) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, attention: DesktopStatus['attentionRequired']) => listener(attention);
    ipcRenderer.on('geo:attention-required', handler);
    return () => ipcRenderer.removeListener('geo:attention-required', handler);
  },
  onStatusChanged: (listener: (status: DesktopStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: DesktopStatus) => listener(status);
    ipcRenderer.on('geo:status-changed', handler);
    return () => ipcRenderer.removeListener('geo:status-changed', handler);
  },
  onDataChanged: (listener: (change: DataChangeEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, change: DataChangeEvent) => listener(change);
    ipcRenderer.on('geo:data-changed', handler);
    return () => ipcRenderer.removeListener('geo:data-changed', handler);
  },
});
