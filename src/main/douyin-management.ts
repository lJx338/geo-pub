import type { WebContents } from 'electron';
import type { DouyinContentType } from '../shared/platform-settings.js';

export const douyinManagementPath = '/creator-micro/content/manage';
const managementRefreshMs = 8_000;
const submittedStatusWaitMs = 2_500;

export interface DouyinWorkLookup {
  title: string;
  contentType: DouyinContentType;
  topics?: readonly string[];
  from: number;
  to: number;
}

export interface DouyinWorkReceipt {
  state: 'published' | 'in_review' | 'submitted';
  submittedAt: string;
}

export const douyinWorkLabels: Record<DouyinWorkReceipt['state'], string> = {
  published: '已发布', in_review: '已提交审核', submitted: '已提交',
};
type ManagementAction = 'read' | 'open_filter' | 'select_published';

// Serialized into the creator-center renderer. Only read work rows and use the native status filter.
export function douyinManagementPage(origin: string, path: string, lookup: DouyinWorkLookup, action: ManagementAction) {
  const empty = { receipts: [] as DouyinWorkReceipt[], publishedFilter: false, selecting: false };
  if (location.origin !== origin || location.pathname !== path) return empty;
  const visible = (element: HTMLElement) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const text = (element: HTMLElement) => element.innerText?.trim() || '';
  const label = (element: HTMLElement) => element.getAttribute('aria-label') || element.getAttribute('title') || text(element);
  const elements = (root: ParentNode, selector: string) => Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(visible);
  const filter = elements(document, '[role=combobox]').find(element => ['审核状态', '已发布'].includes(text(element)));
  const publishedFilter = !!filter && text(filter) === '已发布';
  if (action !== 'read' && !publishedFilter && filter) {
    if (action === 'open_filter') {
      filter.click();
      return { ...empty, selecting: true };
    }
    const options = elements(document, '[role=option],[class*="select-option" i]').filter(element => text(element) === '已发布');
    const option = options.find(element => element.matches('[role=option]'))
      ?? options.find(element => !options.some(child => child !== element && element.contains(child)));
    option?.click();
    return { ...empty, selecting: !!option };
  }

  const datePattern = /(20\d{2})年\s*(\d{1,2})月\s*(\d{1,2})日\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/g;
  const previewSelector = 'button,[role=button],[aria-label],[title]';
  const previews = elements(document, previewSelector).filter(element => label(element) === '预览作品');
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const title = normalize(lookup.title);
  const articleTitleWithTopics = lookup.topics?.length ? normalize([lookup.title, ...lookup.topics.map(topic => '#' + topic)].join(' ')) : undefined;
  const format = lookup.contentType === 'article' ? '文章' : '图文';
  const receipts: DouyinWorkReceipt[] = [];
  for (const preview of previews) {
    let row = preview.parentElement;
    for (let depth = 0; row && row !== document.body && depth < 8; depth++, row = row.parentElement) {
      const dates = [...text(row).matchAll(datePattern)];
      if (dates.length !== 1) continue;
      if (previews.some(other => other !== preview && row!.contains(other))) break;
      const date = dates[0]!;
      // The platform displays local time and may omit seconds.
      const time = new Date(+date[1]!, +date[2]! - 1, +date[3]!, +date[4]!, +date[5]!, +(date[6] ?? 0)).getTime();
      const precision = date[6] ? 1000 : 60_000;
      if (time >= lookup.to || time + precision <= lookup.from) break;
      const matchesTitle = elements(row, 'button,[role=button],a,[title],[class*="title" i]').some(element => {
        const value = normalize(text(element) || label(element));
        return value === title || (lookup.contentType === 'article' && value === articleTitleWithTopics)
          || (lookup.contentType === 'image_text' && value.startsWith(title + '。'));
      });
      const matchesFormat = elements(row, 'img,[aria-label],[title],span').some(element =>
        [element.getAttribute('alt'), element.getAttribute('aria-label'), element.getAttribute('title'), text(element)].includes(format));
      const statuses = elements(row, 'button,[role=button],span,div').map(text);
      if (matchesTitle && matchesFormat && !statuses.some(status => /^(草稿|定时发布|审核未通过|未通过|审核失败|发布失败|已下架)$/.test(status))) {
        const state = statuses.some(status => status === '审核中' || status === '审核中，请耐心等待') ? 'in_review'
          : publishedFilter ? 'published' : 'submitted';
        receipts.push({ state, submittedAt: new Date(time).toISOString() });
      }
      break;
    }
  }
  return { receipts, publishedFilter, selecting: false };
}

export async function readDouyinWork(contents: WebContents, entry: string, lookup: DouyinWorkLookup, action: ManagementAction = 'read') {
  const origin = new URL(entry).origin;
  const argumentsJSON = [origin, douyinManagementPath, lookup, action].map(value => JSON.stringify(value)).join(',');
  return contents.mainFrame.executeJavaScript(`(${douyinManagementPage.toString()})(${argumentsJSON})`) as Promise<ReturnType<typeof douyinManagementPage>>;
}

export async function waitForDouyinWork(
  contents: WebContents, entry: string, lookup: DouyinWorkLookup, deadline: number, openManagement = false,
): Promise<DouyinWorkReceipt | undefined> {
  const managementUrl = new URL(douyinManagementPath, entry);
  let navigationError: unknown;
  if (openManagement) void contents.loadURL(managementUrl.href).catch(error => { navigationError = error; });
  let refreshAt = Date.now() + managementRefreshMs;
  let previous: DouyinWorkReceipt | undefined;
  let submittedSince = 0;
  let filterOpened = false;
  let publishedSelected = false;
  let publishedSince = 0;
  while (!contents.isDestroyed() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (contents.isDestroyed()) break;
    const current = new URL(contents.getURL() || 'about:blank');
    const inManagement = current.origin === managementUrl.origin && current.pathname === douyinManagementPath;
    if (!inManagement) {
      if (navigationError && !String(navigationError).includes('ERR_ABORTED')) throw navigationError;
      continue;
    }
    // Work lists can remain stale when opened immediately after a submission.
    // Refresh the separate management page until a matching row is visible.
    if (openManagement && !previous && Date.now() >= refreshAt && !contents.isLoadingMainFrame()) {
      contents.reloadIgnoringCache();
      refreshAt = Date.now() + managementRefreshMs;
      continue;
    }
    const action = !previous || publishedSelected || publishedSince ? 'read' : filterOpened ? 'select_published' : 'open_filter';
    const result = await readDouyinWork(contents, entry, { ...lookup, to: Math.min(lookup.to, Date.now() + 1) }, action).catch(() => undefined);
    if (!result) continue;
    if (result.receipts.length > 1) return;
    const receipt = result.receipts[0];
    if (!filterOpened && receipt?.state === 'in_review') return receipt;
    if (!filterOpened && receipt?.state === 'submitted') {
      previous = receipt;
      submittedSince ||= Date.now();
    }
    if (result.selecting && action === 'open_filter') filterOpened = true;
    if (result.selecting && action === 'select_published') publishedSelected = true;
    if (result.publishedFilter) {
      publishedSince ||= Date.now();
      if (Date.now() - publishedSince >= 750 && receipt?.state === 'published') return receipt;
    }
    if (previous && Date.now() - submittedSince >= submittedStatusWaitMs) return previous;
  }
  return previous;
}

export function recheckDouyinWork(contents: WebContents, entry: string, lookup: DouyinWorkLookup, deadline = Date.now() + 22_000): Promise<DouyinWorkReceipt | undefined> {
  return waitForDouyinWork(contents, entry, lookup, deadline, true);
}
