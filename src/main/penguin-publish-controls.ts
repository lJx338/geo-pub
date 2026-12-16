type Declaration = 'all' | 'none';

// Serializable page function. Only the live article toolbar and an identified
// publication dialog can supply a button. The caller delivers one native click.
export function inspectPenguinPublishControls(title: string, phase: 'primary' | 'observe', declaration?: Declaration) {
  const normalize = (text?: string | null) => (text || '').replace(/\s+/g, ' ').trim();
  const visible = (element: Element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden'
    && getComputedStyle(element).display !== 'none' && getComputedStyle(element).opacity !== '0';
  const point = (button?: HTMLButtonElement) => {
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' || !visible(button)) return null;
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  };
  const dialogs = [...document.querySelectorAll<HTMLElement>('.omui-dialog-wrapper.open')].filter(visible);
  const notices = [...document.querySelectorAll<HTMLElement>('[role="alert"],[class*="toast"],[class*="Toast"],.omui-message,.omui-message__content')]
    .filter(visible).map(node => normalize(node.innerText)).filter(text => text && text.length <= 260);
  const error = notices.find(text => /发布失败|提交失败|暂时无法发布|发布次数|发布频率|不符合|重复发文|相同内容|操作失败|请先|请填写|请确认|请勾选|请重新登录|安全验证|验证码/.test(text)) || '';
  const success = notices.find(text => /^(?:文章|图文|内容)?(?:发布|提交)(?:已)?成功(?:[！!。\s]|$)|^已提交审核/.test(text)) || '';
  const security = dialogs.some(dialog => /安全验证|滑块验证|扫码验证|验证码/.test(normalize(dialog.innerText)))
    || [...document.querySelectorAll('iframe[src]')].some(frame => visible(frame) && /captcha|turing|verify/.test(frame.getAttribute('src') || ''));
  const currentTitle = document.querySelector<HTMLElement>('[contenteditable="true"][data-placeholder*="请输入标题"]');
  const sameTitle = normalize(currentTitle?.innerText) === normalize(title);
  const articleEditor = /^\/main\/creation\/article(?:\/|$)|^\/article\/articlePublish(?:\/|$)/.test(location.pathname);
  const result = { point: null as { x: number; y: number } | null, error, success, security, aiDialog: false, waitingForDeclaration: false, selectedImages: 0, pending: false };
  const primaryButtons = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(button => visible(button) && normalize(button.innerText) === '发布');
  if (!articleEditor || !sameTitle || security || error) return result;
  if (phase === 'primary') {
    if (!dialogs.length && primaryButtons.length === 1) result.point = point(primaryButtons[0]);
    return result;
  }
  const dialog = dialogs.find(element => normalize(element.querySelector('.omui-dialog-header')?.textContent) === 'AI生成声明');
  if (!dialog) {
    const confirm = dialogs.filter(element => /^(?:确认发布|确定发布|发布确认)$/.test(normalize(element.querySelector('.omui-dialog-header')?.textContent)));
    if (confirm.length === 1) {
      const buttons = [...confirm[0]!.querySelectorAll<HTMLButtonElement>('.omui-dialog-footer button')]
        .filter(button => /^(?:确认发布|确定发布|确认|确定|提交)$/.test(normalize(button.innerText)));
      if (buttons.length === 1) result.point = point(buttons[0]);
    }
    return result;
  }
  result.aiDialog = true;
  if (!declaration) { result.waitingForDeclaration = true; return result; }
  const cards = [...dialog.querySelectorAll<HTMLElement>('#ai_declaration_part_image .omui-thumb')].filter(visible);
  const thumbs = cards.map(card => card.querySelector<HTMLImageElement>('img[src]'));
  if (!cards.length || thumbs.some(image => !image?.src.startsWith('https://'))) { result.pending = true; return result; }
  const otherMedia = [...dialog.querySelectorAll('.type__part-clszeARd')].some(section => section.id !== 'ai_declaration_part_image');
  if (otherMedia) { result.waitingForDeclaration = true; return result; }
  const selected = (card: HTMLElement) => card.classList.contains('is--selected');
  cards.forEach((card, index) => {
    if (selected(card) !== (declaration === 'all')) thumbs[index]?.click();
  });
  const checked = [...dialog.querySelectorAll<HTMLElement>('#ai_declaration_part_image .omui-thumb')].filter(visible);
  result.selectedImages = checked.filter(selected).length;
  if (checked.length !== cards.length || checked.some(card => selected(card) !== (declaration === 'all'))) {
    result.pending = true;
    return result;
  }
  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('.omui-dialog-footer button')].filter(button => normalize(button.innerText) === '提交');
  if (buttons.length === 1) result.point = point(buttons[0]);
  result.pending = !result.point;
  return result;
}

export function inspectPenguinReceipt(title: string) {
  const normalize = (text?: string | null) => (text || '').replace(/\s+/g, '').trim();
  if (!/^\/(?:main\/management|article)\/articleManage\/?$/i.test(location.pathname)) return null;
  const exact = [...document.querySelectorAll<HTMLElement>('a,span,div,p,td')].filter(node => node.getClientRects().length
    && normalize(node.textContent) === normalize(title) && ![...node.children].some(child => normalize(child.textContent) === normalize(title)));
  for (const element of exact) {
    for (let row: HTMLElement | null = element, depth = 0; row && depth < 7; row = row.parentElement, depth++) {
      if (row.matches('main,body') || row.querySelectorAll('[class*="title"], [class*="Title"]').length > 5) break;
      const labels = (row.innerText || '').split('\n').map(text => text.trim());
      const state = labels.find(text => /^(?:已发布|审核中|待审核|加工中|发布中|发布失败|未通过)$/.test(text));
      if (state) return state;
    }
  }
  return null;
}
