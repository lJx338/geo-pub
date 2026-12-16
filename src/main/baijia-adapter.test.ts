import { describe, expect, it } from 'vitest';
import { baijiaCoverUploadFormat } from './baijia-adapter.js';
import { baijiaBodyWithImageSlots } from './baijia-body-images.js';
import { articleDocumentSchema, renderArticleDocument } from '../shared/article-document.js';

describe('Baijia body image slots', () => {
  it('stages local bytes in article order and retains captions and existing URL sources', () => {
    const remote = { type: 'image', src: 'https://example.test/hosted.png' };
    const article = articleDocumentSchema.parse({ title: '文章测试', blocks: [
      { type: 'paragraph', text: '开始' },
      { type: 'image', src: 'data:image/jpeg;base64,YQ==', alt: '图片一', caption: '图注一' },
      remote,
      { type: 'image', src: 'data:image/png;base64,Yg==' },
      { type: 'paragraph', text: '结束' },
    ] });
    const { document, images } = baijiaBodyWithImageSlots(article);
    expect(images.map(image => [image.filename, image.bytes.toString(), image.alt])).toEqual([
      ['image-2.jpg', 'a', '图片一'], ['image-4.png', 'b', undefined],
    ]);
    expect(document.blocks).toEqual([
      { type: 'paragraph', text: '开始' },
      { type: 'paragraph', text: images[0]?.marker },
      { type: 'paragraph', text: '图注一' },
      remote,
      { type: 'paragraph', text: images[1]?.marker },
      { type: 'paragraph', text: '结束' },
    ]);
    expect(renderArticleDocument(document, 'baijia').html).not.toContain('data:image/');
  });
});

describe('Baijia cover compatibility', () => {
  it('passes Baijia-supported cover formats through unchanged', () => {
    expect(baijiaCoverUploadFormat('cover.jpg')).toBe('original');
    expect(baijiaCoverUploadFormat('cover.JPEG')).toBe('original');
    expect(baijiaCoverUploadFormat('cover.png')).toBe('original');
  });

  it('converts WebP covers before upload', () => {
    expect(baijiaCoverUploadFormat('cover.webp')).toBe('convert-webp');
    expect(baijiaCoverUploadFormat('cover.WEBP')).toBe('convert-webp');
  });

  it('rejects formats that Baijia cannot accept', () => {
    expect(baijiaCoverUploadFormat('cover.gif')).toBe('unsupported');
    expect(baijiaCoverUploadFormat('cover')).toBe('unsupported');
  });
});
