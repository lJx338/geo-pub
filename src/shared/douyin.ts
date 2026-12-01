import { renderArticleDocument, type ArticleDocument } from './article-document.js';

export function douyinDescription(document: ArticleDocument): string {
  return renderArticleDocument({ ...document, blocks: document.blocks.filter(block => block.type !== 'image') }).text;
}

export function douyinPhotoIssue(document: ArticleDocument): string | null {
  if ([...document.title].length > 20) return '抖音图文标题最多 20 字';
  const description = douyinDescription(document);
  if (!description || [...description].length > 1000) return '抖音图文描述须为 1–1000 字（含话题和换行）';
  const images = document.blocks.filter(block => block.type === 'image');
  if (images.some(block => !block.materialId)) return '图文配图须来自当前客户素材库';
  if (images.length > 35) return '抖音图文最多上传 35 张图片（含封面）';
  return null;
}
