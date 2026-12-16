import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { renderArticleDocument, type ArticleDocument } from '../shared/article-document.js';
import { buildSohuAiDeclarationStateScriptForTest, buildSohuContentScriptForTest } from './sohu-adapter.js';
import { prepareSohuBody, verifySohuBodyImages } from './sohu-body-images.js';

describe('Sohu editor compatibility', () => {
  it('discovers more than the legacy ql-editor selector', () => {
    const script = buildSohuContentScriptForTest('标题', '<p>正文内容</p>');
    expect(script).toContain(".ql-editor,.ProseMirror,.article-editor,[data-editor]");
    expect(script).toContain("current.querySelectorAll('iframe')");
    expect(script).toContain('contentDocument');
  });

  it('uses an editor API when available and retains a DOM fallback', () => {
    const script = buildSohuContentScriptForTest('标题', '<p>正文内容</p>', true);
    expect(script).toContain('dangerouslyPasteHTML');
    expect(script).toContain('setEditorContent');
    expect(script).toContain('bodyElement.innerHTML');
    expect(script).toContain('countStructure');
    expect(script).toContain('formatVerification');
  });

  it('never accepts page or draft-banner text as filled editor content', () => {
    const script = buildSohuContentScriptForTest('标题', '<p>正文内容</p>');
    expect(script).toContain("bodyFilled: bodyVerificationSource === 'editor'");
  });

  it('targets the current Element UI AI declaration control', () => {
    const script = buildSohuAiDeclarationStateScriptForTest(true);
    expect(script).toContain('含有AI生成内容');
    expect(script).not.toContain('包含AI创作内容');
    expect(script).toContain('label.el-radio');
    expect(script).toContain('.el-radio__inner');
    expect(script).toContain('input.checked');
    expect(script).toContain("scrollIntoView({ block: 'center'");
  });
});

describe('Sohu body image upload', () => {
  const article: ArticleDocument = {
    title: '搜狐号正文插图',
    blocks: [
      { type: 'paragraph', text: '第一段' },
      { type: 'image', src: 'data:image/png;base64,AAAA', caption: '本地图注', alt: '本地图片说明' },
      { type: 'image', src: 'https://example.com/remote.jpg', caption: '原有网络图片' },
      { type: 'paragraph', text: '第二段' },
      { type: 'image', src: 'data:image/jpeg;base64,BBBB' },
    ],
    tags: ['行业主题'],
  };

  it('reserves local image positions while preserving captions and existing network images', () => {
    const prepared = prepareSohuBody(article);
    const [first, second] = prepared.images;
    expect(prepared.images).toMatchObject([{ index: 1, alt: '本地图片说明' }, { index: 4 }]);
    expect(prepared.document.blocks).toEqual([
      article.blocks[0],
      { type: 'paragraph', text: first?.marker },
      { type: 'paragraph', text: '本地图注' },
      article.blocks[2], article.blocks[3],
      { type: 'paragraph', text: second?.marker },
    ]);
    const rendered = renderArticleDocument(prepared.document, 'sohu');
    expect(rendered.html).not.toContain('data:image');
    expect(rendered.structuralExpectations.images).toBe(1);
    expect(article.blocks[1]?.type).toBe('image');
  });

  it('requires the uploaded URLs in order even when the editor still displays the expected number of images', async () => {
    const { images } = prepareSohuBody(article);
    const uploaded = ['https://example.com/upload-1.jpg', 'https://example.com/upload-2.jpg'];
    const executeJavaScript = vi.fn()
      .mockResolvedValueOnce({ urls: [uploaded[0], 'https://example.com/remote.jpg', uploaded[1]], markersRemain: false })
      .mockResolvedValueOnce({ urls: [uploaded[1], 'https://example.com/remote.jpg', uploaded[0]], markersRemain: false })
      .mockResolvedValueOnce({ urls: [uploaded[0], 'https://example.com/remote.jpg', 'data:image/png;base64,BBBB'], markersRemain: false })
      .mockResolvedValueOnce({ urls: [uploaded[0], 'https://example.com/remote.jpg', uploaded[1]], markersRemain: true });
    const webContents = { executeJavaScript } as unknown as WebContents;
    await expect(verifySohuBodyImages(webContents, images, uploaded, 3)).resolves.toBeUndefined();
    for (let index = 0; index < 3; index++) {
      await expect(verifySohuBodyImages(webContents, images, uploaded, 3)).rejects.toThrow('SOHU_FORMAT_DEGRADED');
    }
  });
});
