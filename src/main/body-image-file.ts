import { randomUUID } from 'node:crypto';
import type { ArticleBlock, ArticleDocument } from '../shared/article-document.js';

export type BodyImageSlot = { marker: string; source: string };

export function prepareBodyImageSlots(document: ArticleDocument) {
  const images: BodyImageSlot[] = [];
  const prefix = `配图位置${randomUUID().replaceAll('-', '')}`;
  const blocks = document.blocks.flatMap((block, index): ArticleBlock[] => {
    if (block.type !== 'image' || !block.src) return [block];
    const marker = `${prefix}第${index + 1}张`;
    images.push({ marker, source: block.src });
    const slot: ArticleBlock = { type: 'paragraph', text: marker };
    return block.caption ? [slot, { type: 'paragraph', text: block.caption }] : [slot];
  });
  return { document: { ...document, blocks }, images };
}

export async function readBodyImageFile(source: string) {
  const limit = 20 * 1024 * 1024;
  const local = /^data:image\/(jpeg|png|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(source);
  if (local?.[1] && local[2]) {
    const bytes = Buffer.from(local[2], 'base64');
    if (!bytes.length || bytes.length > limit) throw new Error('正文图片大小无效');
    const format = local[1].toLowerCase();
    return { bytes, extension: format === 'jpeg' ? 'jpg' : format };
  }
  if (!/^https?:\/\//i.test(source)) throw new Error('请选择正文图片素材或有效的网络图片地址');
  const response = await fetch(source, { signal: AbortSignal.timeout(15_000) });
  const [, format] = /^image\/(jpeg|png|gif|webp)(?:\s*;|$)/i.exec(response.headers.get('content-type') || '') ?? [];
  if (!response.ok || !format || !response.body) {
    await response.body?.cancel();
    throw new Error('网络图片不可读取，或图片格式不受支持');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error('正文图片超过 20 MB');
    chunks.push(Buffer.from(chunk));
  }
  if (!bytes) throw new Error('正文图片大小无效');
  return { bytes: Buffer.concat(chunks), extension: format.toLowerCase() === 'jpeg' ? 'jpg' : format.toLowerCase() };
}
