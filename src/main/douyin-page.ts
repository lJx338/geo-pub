// Serialized into the platform renderer. Keep DOM queries scoped to the current editor.
export type DouyinPublishBlock = 'editor' | 'title' | 'body' | 'layout' | 'topics' | 'images' | 'cover' | 'declaration' | 'music'
  | 'dialog' | 'notice' | 'platform_error' | 'button_missing' | 'button_disabled' | 'button_ambiguous';

type ArticleLayout = { headings: number; lists: number; quotes: number };

export type DouyinPhotoTopicLink = { name: string; id: string };

export interface DouyinPageInput {
  origin: string;
  action: 'tab' | 'startArticle' | 'state' | 'write' | 'file' | 'openCover' | 'addPhoto' | 'confirmCover' | 'coverState' | 'declaration' | 'selectAI' | 'confirmAI'
  | 'focusTopicEnd' | 'openTopics' | 'searchTopic' | 'chooseTopic' | 'commitPhotoTopics' | 'clearPhotoDescription' | 'confirmTopics' | 'closeTopics'
  | 'openMusic' | 'searchMusic' | 'searchLocation' | 'options' | 'choose' | 'dismiss' | 'publish' | 'confirmPublish';
  type?: 'article' | 'image_text';
  title?: string;
  text?: string;
  html?: string;
  query?: string;
  kind?: 'music' | 'location';
  choice?: string;
  verified?: { text: string; layout: ArticleLayout; topics: string[]; photoTopicLinks: DouyinPhotoTopicLink[]; pictures: string[]; cover: string; declaration: string; bodyImages: number; musicSelection: string | null };
}

export function douyinPage(input: DouyinPageInput) {
  const state = {
    ok: false, reason: '', title: '', text: '', topics: [] as string[], pendingTopics: [] as string[], topicText: '', topicDialogOpen: false,
    chosenTopicId: '', photoTopicLinks: [] as DouyinPhotoTopicLink[],
    pictures: [] as string[], pictureSlots: 0, bodyImages: 0, cover: '',
    layout: { headings: 0, lists: 0, quotes: 0 },
    options: [] as string[], applied: '', declaration: '', notice: '', confirmation: false, error: '',
    coverEditing: false, publishBlock: undefined as DouyinPublishBlock | undefined,
  };
  if (location.origin !== input.origin) return { ...state, reason: 'origin' };
  const all = (root: ParentNode, selector: string) => Array.from(root.querySelectorAll<HTMLElement>(selector));
  const visible = (e: HTMLElement) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== 'hidden';
  const text = (e?: HTMLElement | null) => (e?.innerText || '').trim();
  const normalize = (value: string) => value.replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const exact = (root: ParentNode, labels: string[], selector = 'button,[role=button],label,a,span,div,p,li') =>
    all(root, selector).filter(e => visible(e) && labels.includes(text(e))).sort((a, b) => a.contains(b) ? 1 : b.contains(a) ? -1 : 0)[0];
  const disabled = (e: HTMLElement) => !!e.closest(':disabled,[aria-disabled=true],[inert]');
  const click = (e?: HTMLElement | null) => {
    if (!e || !visible(e) || disabled(e)) return false;
    e.click();
    return true;
  };
  const main = document.querySelector('main,[role=main]') || document.body;
  const overlays = all(document, 'dialog[open],[role=dialog],[aria-modal=true],[class*="modal-content" i],[class*="modalContent"],[class*="drawer-content" i],.semi-sidesheet-content,[class*="modalContainer-"]').filter(visible);
  const dialog = overlays.at(-1);
  const button = (root: ParentNode, labels: string[]) => exact(root, labels, 'button,[role=button]');
  const pageText = text(document.body);
  if (/扫码登录|登录后即可|请先登录|手机号登录/.test(pageText) && !document.querySelector('[contenteditable=true]')) return { ...state, reason: 'login' };
  if (/请完成.{0,6}验证|拖动滑块|安全验证/.test(text(dialog) || pageText.slice(0, 500))) return { ...state, reason: 'verification' };
  if (/暂无.{0,8}发布权限|尚未开通.{0,8}文章|无文章发布权限/.test(pageText)) return { ...state, reason: 'permission' };
  const region = (labels: string[], matches: string) => {
    let e = exact(main, labels)?.parentElement;
    for (let i = 0; e && e !== main && i < 5; i++, e = e.parentElement) {
      if (e.querySelector(matches)) return e;
    }
    return null;
  };
  const hint = (e: HTMLElement) => ['placeholder', 'data-placeholder', 'data-text', 'aria-label'].map(a => e.getAttribute(a) || '').join(' ');
  const fields = all(main, 'input:not([type=file]),textarea,[contenteditable=true]').filter(visible);
  const title = fields.find(e => /标题/.test(hint(e)) || (e instanceof HTMLInputElement && e.maxLength === 20));
  const editors = fields.filter(e => e !== title && e.matches('textarea,[contenteditable=true]') && !e.closest('[role=dialog]'));
  // The summary and image caption fields can also have “内容” or “描述” in their hints.
  const articleEditor = input.type === 'article' ? editors.find(e => e.matches('.ProseMirror[contenteditable=true]')) : undefined;
  const body = articleEditor || editors.find(e => /正文|作品描述|内容|描述/.test(hint(e))) || (editors.length === 1 ? editors[0] : undefined);
  const value = (e?: HTMLElement) => e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement ? e.value : text(e);
  const articleText = (root: HTMLElement) => {
    if (!root.querySelector('img')) return value(root);
    // Read the live editor without mutating its selection or deleting matching words
    // from the author's paragraphs and captions.
    const isImageControl = (element: HTMLElement) => {
      if (element.isContentEditable && !element.matches('button,[role=button],[class*="placeholder" i]')) return false;
      const label = (element.textContent || '').replace(/[\s\u200b\ufeff]/g, '');
      if (!/^(编辑图片|点击输入图片描述[（(]最多30字[）)])$/.test(label)) return false;
      for (let p: HTMLElement | null = element; p && p !== root; p = p.parentElement) {
        if (p.previousElementSibling?.matches('img') || p.querySelector('img')) return true;
      }
      return false;
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node instanceof Element) {
          if (getComputedStyle(node).display === 'none' || (node instanceof HTMLElement && isImageControl(node))) return NodeFilter.FILTER_REJECT;
          return node.matches('p,li,h1,h2,h3,h4,h5,blockquote,br') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        return node.nodeType === Node.TEXT_NODE && node.parentElement && getComputedStyle(node.parentElement).visibility === 'visible'
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const parts: string[] = [];
    // Retain line boundaries for the second comparison immediately before publishing.
    while (walker.nextNode()) parts.push(walker.currentNode.nodeValue ?? '\n');
    return parts.join('').trim();
  };
  const focusDescriptionEnd = (suffix?: string) => {
    if (!body?.isContentEditable || (suffix && !body.textContent?.replace(/[\s\u200b\ufeff]+$/g, '').endsWith(suffix))) return false;
    // EditorKit can reset the browser caret to the line start after re-rendering
    // the hash or query. Put it back in the text node before searching or selecting.
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let tail: Node = body;
    let offset = body.childNodes.length;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const end = (node as Text).data.replace(suffix ? /[\s\u200b\ufeff]+$/g : /[\u200b\ufeff]+$/g, '').length;
      if (end) {
        tail = node;
        offset = end;
      }
    }
    const selection = getSelection();
    if (!selection) return false;
    if (document.activeElement !== body) body.focus();
    if (!selection.isCollapsed || selection.anchorNode !== tail || selection.anchorOffset !== offset) {
      selection.collapse(tail, offset);
    }
    return true;
  };
  const coverDialog = () => {
    const completion = ['确定', '完成', '保存'];
    const matchingOverlay = overlays.filter(e => /封面|裁剪/.test(text(e)) && button(e, completion)).at(-1);
    if (matchingOverlay) return matchingOverlay;
    // The article cropper can be portalled without a dialog role or modal class.
    const headings = all(document.body, 'h1,h2,h3,[role=heading],div,span')
      .filter(e => e.childElementCount === 0 && ['编辑封面', '裁剪封面', '调整封面'].includes(text(e)) && visible(e));
    for (const heading of headings.reverse()) {
      for (let panel = heading.parentElement; panel && panel !== document.body; panel = panel.parentElement) {
        if ((title && panel.contains(title)) || (body && panel.contains(body))) break;
        if (button(panel, completion) && (button(panel, ['替换封面', '+ 替换封面']) || panel.querySelector('canvas'))) return panel;
      }
    }
    return undefined;
  };
  const coverEditor = ['confirmCover', 'coverState', 'publish'].includes(input.action) ? coverDialog() : undefined;
  state.coverEditing = !!coverEditor;
  const write = (e: HTMLElement, v: string, html?: string, paste = false) => {
    e.focus();
    if (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement) {
      const proto = e instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(e, v);
      e.dispatchEvent(new Event('input', { bubbles: true }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const range = document.createRange();
      range.selectNodeContents(e);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (paste && (html || v)) {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', v);
        if (html) clipboardData.setData('text/html', html);
        if (!e.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))) return true;
      }
      if (html || v) return document.execCommand(html ? 'insertHTML' : 'insertText', false, html || v);
      return !text(e) || document.execCommand('delete');
    }
    return true;
  };
  const imageSource = (e: HTMLElement) => {
    const source = e instanceof HTMLImageElement
      ? (e.complete && e.naturalWidth ? (e.currentSrc || e.src) : '')
      : getComputedStyle(e).backgroundImage.match(/^url\(["']?(.*?)["']?\)$/)?.[1] || '';
    if (!source.startsWith('https://p0-creator-media-private.douyin.com/')) return source;
    // The cover and gallery can have separate signatures for the same media.
    const asset = new URL(source);
    asset.searchParams.delete('x-orig-expires');
    asset.searchParams.delete('x-orig-sign');
    return asset.href;
  };
  const visibleImages = (root: HTMLElement | null) => root ? all(root, 'img,[style*="background-image"]').filter(visible) : [];
  const gallery = region(['编辑图片', '图片列表'], 'img,[style*="background-image"]') || main.querySelector<HTMLElement>('[class*="image-list" i],[class*="imageList"],[class*="photo-list" i]');
  const coverLabel = exact(main, ['封面设置', '文章封面', '封面']);
  const cover = coverLabel?.closest<HTMLElement>('[class*="new-layout-"]') || region(['封面设置', '文章封面', '封面'], 'input[type=file],img,[style*="background-image"],button,[class*="cover" i]');
  const fileInputs = (root: ParentNode) => all(root, 'input[type=file]').filter(e => {
    const el = e as HTMLInputElement;
    return !el.disabled && /image|jpg|jpeg|webp|png/i.test(el.accept) && !/video/i.test(el.accept);
  });
  state.title = value(title);
  state.text = input.type === 'article' && body ? articleText(body) : value(body);
  if (input.type === 'article' && body) {
    const count = (selector: string) => all(body, selector).filter(e => visible(e) && text(e)).length;
    state.layout = { headings: count('h1,h2,h3,h4,h5,[role=heading]'), lists: count('ol,ul'), quotes: count('blockquote') };
  }
  const topicName = (e: HTMLElement) => normalize(text(e)).replace(/^[#＃]\s*/, '');
  type TopicAnnotation = { hashtag_id?: string | number; hashtag_name?: string; start: number; end: number; type: number };
  type TopicFiber = {
    return?: TopicFiber;
    memoizedProps?: {
      data?: { name?: string; cid?: string | number };
      text?: string;
      textExtra?: TopicAnnotation[];
      onChange?: unknown;
      editor?: { setText?(value: string): void };
    };
  };
  const fiberFor = (element: HTMLElement) => {
    const key = Object.keys(element).find(key => key.startsWith('__reactFiber$'));
    return key ? (element as unknown as Record<string, TopicFiber>)[key] : undefined;
  };
  const validTopicId = (value: unknown) => {
    const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    return /^[1-9]\d*$/.test(id) ? id : '';
  };
  const photoTopicOptionId = (option: HTMLElement, name: string) => {
    const data = fiberFor(option)?.return?.memoizedProps?.data;
    return data?.name === name ? validTopicId(data.cid) : '';
  };
  const serializedPhotoTopics = (editor: HTMLElement): DouyinPhotoTopicLink[] => {
    // The visible chip appears before the editor updates the description's textExtra.
    for (let fiber = fiberFor(editor); fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (typeof props?.onChange !== 'function' || typeof props.text !== 'string' || !Array.isArray(props.textExtra)) continue;
      const description = props.text;
      return props.textExtra.flatMap(annotation => {
        if (annotation?.type !== 1 || typeof annotation.hashtag_name !== 'string') return [];
        const name = annotation.hashtag_name;
        const id = validTopicId(annotation.hashtag_id);
        const { start, end } = annotation;
        if (!id || !name || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > description.length) return [];
        const selectedText = description.slice(start, end);
        return selectedText === '#' + name || selectedText === name ? [{ name, id }] : [];
      });
    }
    return [];
  };
  const articleTopics = input.type === 'article' ? main.querySelector<HTMLElement>('[class*="topicSelector-"]') : null;
  const topicDialog = input.type === 'article'
    ? all(document, '[class*="topicsModal-"]').find(visible)
      ?? overlays.find(e => e.querySelector('input[placeholder*="话题"]') && e.querySelector('button[class*="confirmButton-"]'))
    : undefined;
  state.topicDialogOpen = !!topicDialog;
  if (articleTopics) {
    state.topics = all(articleTopics, '[class*="topicText-"]').filter(visible).map(topicName);
  }
  if (topicDialog) {
    state.pendingTopics = all(topicDialog, '[class*="selectedTopicList-"] [class*="topicText-"]').filter(visible).map(topicName);
  }
  if (input.type === 'image_text' && body) {
    const mentions = all(body, '[data-mention="#"],[data-mention="activity"]').filter(visible);
    state.topics = mentions.map(topicName);
    state.topicText = mentions.map(text).join(' ');
    state.photoTopicLinks = serializedPhotoTopics(body);
  }
  state.bodyImages = body ? all(body, input.type === 'article' ? 'img:not(.ProseMirror-separator)' : 'img').filter(e => imageSource(e)).length : 0;
  const galleryItems = gallery ? all(gallery, '[class^="img-"] > img').filter(visible) : [];
  const thumbnails = galleryItems.length ? galleryItems : visibleImages(gallery);
  state.pictureSlots = thumbnails.length;
  state.pictures = thumbnails.map(imageSource).filter(src => src && (galleryItems.length || !src.startsWith('data:image/svg+xml')));
  state.cover = visibleImages(cover).map(imageSource).find(Boolean) || '';
  const declarationLabel = exact(main, ['自主声明', '作品声明', '内容声明']);
  const declaration = declarationLabel?.closest<HTMLElement>('[class*="wrapper-"][class]') || declarationLabel?.parentElement;
  state.declaration = text(declaration);
  const musicLabels = ['选择音乐', '选择配乐', '配乐'];
  const fieldLabel = exact(main, input.kind === 'music' ? musicLabels : ['添加标签'], '[class*="title-content"]');
  const row = fieldLabel?.closest<HTMLElement>('[class*="new-layout-"]') || (input.kind === 'music' ? region(musicLabels, 'button,img,[class*="music" i]') : region(['添加标签', '位置', '地点'], 'input,[class*="select" i]'));
  // Search results and text still in a search input are not selected values.
  if (row) {
    const copy = row.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('input,[role=listbox],[role=option],[class*="select-option" i],[class*="option-item" i]').forEach(e => e.remove());
    state.applied = copy.textContent?.trim() || '';
  }
  const resultElements = all(document, '[role=alert],[role=status],[class*="toast" i],[class*="message-notice" i],[class*="result-title" i]').filter(visible);
  const receipt = /^(发布成功|作品发布成功|文章发布成功|提交成功|已提交审核|作品已提交审核|发布成功，审核中)[！!。]?$/;
  state.notice = resultElements.map(text).find(s => receipt.test(s)) || text(exact(main, ['发布成功', '作品发布成功', '文章发布成功', '作品已提交审核'], 'h1,h2,h3'));
  state.error = resultElements.map(text).find(s => /失败|请填写|请上传|不符合|超出|未通过/.test(s)) || '';
  state.confirmation = !!(dialog && button(dialog, ['确认发布', '确定发布', '确认提交']));
  if (input.action === 'tab') {
    const label = input.type === 'image_text' ? '发布图文' : '发布文章';
    const tab = exact(main, [label], '[role=tab],button,a,span,div,li') || exact(document.body, [label], '[role=tab],button,a');
    state.ok = click(tab);
  } else if (input.action === 'startArticle') {
    state.ok = click(button(main, ['我要发文']));
  } else if (input.action === 'file') {
    document.querySelectorAll('[data-geo-douyin-file]').forEach(e => e.removeAttribute('data-geo-douyin-file'));
    const root = input.type === 'article' ? dialog || cover : gallery?.parentElement || main;
    let candidates = root ? fileInputs(root) : [];
    if (!candidates.length && input.type === 'image_text') candidates = fileInputs(main).filter(e => !cover?.contains(e));
    if (candidates.length === 1) {
      candidates[0]!.setAttribute('data-geo-douyin-file', '1');
      state.ok = true;
    }
  } else if (input.action === 'write') {
    state.ok = !!title && !!body && write(title, input.title!)
      && write(body, input.text!, input.html, body.matches('.ProseMirror,.editor-kit-container'));
  } else if (input.action === 'focusTopicEnd') {
    state.ok = focusDescriptionEnd();
  } else if (input.action === 'openTopics') {
    state.ok = input.type === 'article'
      ? !!articleTopics && click(articleTopics.querySelector<HTMLElement>('[class*="noTopic-"],[class*="modifyButton-"]'))
      : click(exact(main, ['#添加话题', '# 添加话题'], '[class*="toolbar-button-"],button,[role=button]'));
  } else if (input.action === 'searchTopic') {
    if (input.type === 'article') {
      const search = topicDialog && all(topicDialog, 'input').find(e => visible(e) && hint(e).includes('话题'));
      state.ok = !!search && write(search, input.query!);
    } else {
      state.ok = focusDescriptionEnd('#') && document.execCommand('insertText', false, input.query!);
    }
  } else if (input.action === 'chooseTopic') {
    const article = input.type === 'article';
    const root = article ? topicDialog
      : focusDescriptionEnd('#' + input.query) && document.querySelector('.mention-suggest-mount-dom');
    if (root) {
      const selector = article ? '[class*="dropdownItem-"]' : '[class*="tag-hash-"]';
      const label = article ? '[class*="topicName-"]' : '[class*="tag-hash-view-name-"]';
      const matches = all(root, selector).flatMap(option => {
        const name = option.querySelector<HTMLElement>(label);
        if (!visible(option) || !name || topicName(name) !== input.query || option.matches('[class*="disabled-"]')) return [];
        if (article) return text(option.querySelector('[class*="topicHeat-"]')).includes('创建新话题') ? [] : [{ option, id: '' }];
        const id = photoTopicOptionId(option, input.query!);
        return id ? [{ option, id }] : [];
      });
      if (matches.length === 1 && click(matches[0]!.option)) {
        state.ok = true;
        state.chosenTopicId = matches[0]!.id;
      }
    }
  } else if (input.action === 'commitPhotoTopics') {
    // A native text edit makes EditorKit emit its latest description and annotations.
    state.ok = input.type === 'image_text' && focusDescriptionEnd() && document.execCommand('insertText', false, ' ');
  } else if (input.action === 'clearPhotoDescription') {
    if (input.type === 'image_text' && body) {
      for (let fiber = fiberFor(body); fiber; fiber = fiber.return) {
        const editor = fiber.memoizedProps?.editor;
        if (typeof editor?.setText !== 'function') continue;
        editor.setText('');
        return { ...state, ok: true };
      }
      state.ok = write(body, '');
    }
  } else if (input.action === 'confirmTopics') {
    // The native control includes a selected-count prefix before its label.
    const confirm = topicDialog?.querySelector<HTMLElement>('button[class*="confirmButton-"]');
    state.ok = !!confirm && text(confirm).endsWith('确认添加') && click(confirm);
  } else if (input.action === 'closeTopics') {
    const close = topicDialog?.querySelector('[class*="closeIcon-"],button[aria-label="关闭"]');
    if (close instanceof SVGElement && close.getClientRects().length) {
      close.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      state.ok = true;
    } else if (close instanceof HTMLElement) state.ok = click(close);
  } else if (input.action === 'addPhoto') {
    state.ok = click(button(main, ['继续添加']));
  } else if (input.action === 'openCover') {
    state.ok = !!cover && click(exact(cover, ['点击上传封面图', '添加封面', '上传封面', '编辑封面', '选择封面', '上传图片']) || cover.querySelector('button'));
  } else if (input.action === 'confirmCover') {
    state.ok = !!coverEditor && click(button(coverEditor, ['确定', '完成', '保存']));
  } else if (input.action === 'declaration') {
    state.ok = click(declaration?.querySelector<HTMLElement>('[class*="selectBox"],button,[role=button]') || declaration?.lastElementChild as HTMLElement);
  } else if (input.action === 'selectAI' || input.action === 'confirmAI') {
    if (dialog && /声明/.test(text(dialog))) state.ok = input.action === 'selectAI' ? click(exact(dialog, ['内容由AI生成', '内容由 AI 生成'])) : click(button(dialog, ['确定', '确认']));
  } else if (input.action === 'openMusic') {
    const actions = ['选择音乐', '选择配乐', '添加音乐', '添加配乐'];
    state.ok = !!row && click(row.querySelector<HTMLElement>('[class^="action-"]') || button(row, actions)
      || exact(row, actions, 'span:not([class*="title-content"])'));
  } else if (input.action === 'searchMusic' || input.action === 'searchLocation') {
    const root = input.action === 'searchMusic' ? dialog || region(musicLabels, 'input') : row;
    let search = root && all(root, 'input').find(e => visible(e) && (input.kind !== 'music' || hint(e).includes('搜索音乐')));
    if (!search && input.kind === 'location' && root) {
      click(all(root, '[role=combobox],.semi-select').filter(visible).at(-1));
      search = all(root, 'input').find(visible);
    }
    state.ok = !!search && write(search, input.query!);
    if (search) search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  } else if (input.action === 'options' || input.action === 'choose') {
    const candidates = input.kind === 'music'
      ? all(dialog || main, 'button,[role=button]').filter(e => e.textContent?.trim() === '使用')
        .map(e => ({ label: text(e.closest<HTMLElement>('[class*="card-wrapper"]') || e.parentElement), e }))
      : all(document, '[role=option],[class*="select-option" i],[class*="option-item" i]').filter(visible).map(e => ({ label: text(e), e }));
    state.options = candidates.map(c => c.label);
    const matches = candidates.filter(c => c.label === input.choice);
    if (input.action === 'choose' && matches.length === 1) {
      const target = matches[0]!.e;
      if (input.kind === 'music' && !target.matches(':disabled') && target.closest('[class*="card-wrapper"]')?.getClientRects().length) {
        target.click();
        state.ok = true;
      } else state.ok = click(target);
    }
  } else if (input.action === 'dismiss') {
    if (dialog) state.ok = click(dialog.querySelector('[aria-label="关闭"],[aria-label="Close"],[class*="close" i]') || button(dialog, ['关闭', '取消']));
    else {
      (document.activeElement as HTMLElement)?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      (document.activeElement as HTMLElement)?.blur();
      state.ok = true;
    }
  } else if (input.action === 'publish') {
    const verified = input.verified;
    const blocked = (publishBlock: DouyinPublishBlock) => ({ ...state, publishBlock });
    if (state.notice) return blocked('notice');
    if (state.error) return blocked('platform_error');
    if (dialog || coverEditor || topicDialog) return blocked('dialog');
    if (!verified || !title || !body) return blocked('editor');
    if (state.title !== input.title) return blocked('title');
    if (JSON.stringify(state.topics) !== JSON.stringify(verified.topics)
      || JSON.stringify(state.photoTopicLinks) !== JSON.stringify(verified.photoTopicLinks)) return blocked('topics');
    if (normalize(state.text) !== normalize(verified.text)) return blocked('body');
    if (JSON.stringify(state.layout) !== JSON.stringify(verified.layout)) return blocked('layout');
    if (state.bodyImages !== verified.bodyImages
      || (input.type === 'image_text' && JSON.stringify(state.pictures) !== JSON.stringify(verified.pictures))) return blocked('images');
    if (state.cover !== verified.cover) return blocked('cover');
    if (normalize(state.declaration) !== normalize(verified.declaration)) return blocked('declaration');
    if (!verified.musicSelection || normalize(state.applied) !== normalize(verified.musicSelection)) return blocked('music');

    const publishingLabels = ['发布', '立即发布', '提交发布'];
    // A floating publish toolbar may be outside main. Search the current page
    // after verifying the editor, and act only on a unique enabled control.
    const controls = all(document.body, 'button,[role=button]')
      .filter(element => visible(element) && !body.contains(element) && !element.closest('nav,[role=navigation],[aria-hidden=true]')
        && publishingLabels.includes(normalize(text(element) || element.getAttribute('aria-label') || '')));
    const candidates = controls.filter(element => !controls.some(child => child !== element && element.contains(child)));
    if (!candidates.length) return blocked('button_missing');
    if (candidates.length > 1) return blocked('button_ambiguous');
    state.ok = click(candidates[0]);
    if (!state.ok) return blocked('button_disabled');
  } else if (input.action === 'confirmPublish') {
    state.ok = !!dialog && click(button(dialog, ['确认发布', '确定发布', '确认提交']));
  } else state.ok = !!title && !!body;
  return state;
}
