// ============================================================
// client/upload.ts — 上传前的整理：图片缩小、PDF 体积预检
//
// 为什么在前端缩图：手机拍的解答照片动辄 4000px / 5–10MB，原样转 base64 进 JSON，
//   上传慢、占盘，多模态检查也按图片尺寸算钱；而 host 的附图字段只收 20MB 的 base64
//   （约 15MB 原图），再大就被截断成坏图。长边缩到 2000px 对手写解答仍然清楚。
// 不动的情况：GIF（可能是动图）、本来就小的图、缩了反而更大、浏览器解不开（交给 host 判断）。
// PNG 仍出 PNG（手画示意图是线条 + 透明底，转 JPEG 会糊边、透明变黑）；其余出 JPEG。
// ============================================================

import { fileToBase64 } from './api.ts';

/** 长边上限（像素）。 */
const MAX_EDGE = 2000;
/** 小于这个体积、尺寸也不超的图原样上传。 */
const SMALL_BYTES = 800 * 1024;
const JPEG_QUALITY = 0.88;

/**
 * host 收 JSON body 上限 32MB（见 http.ts MAX_BODY_BYTES），base64 膨胀 4/3，
 * 再留一点给其他字段 —— 原文件超过 23MB 的 PDF 发出去也必然被拒。
 */
export const MAX_PDF_BYTES = 23 * 1024 * 1024;

/** 把图片整理成要上传的 base64（必要时缩小）。任何一步失败都退回原图。 */
export async function prepareImageUpload(file: File): Promise<string> {
  if (file.type === 'image/gif' || typeof createImageBitmap !== 'function') return fileToBase64(file);
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const longEdge = Math.max(bitmap.width, bitmap.height);
    if (longEdge <= MAX_EDGE && file.size <= SMALL_BYTES) return fileToBase64(file);
    const scale = Math.min(1, MAX_EDGE / longEdge);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    if (!g) return fileToBase64(file);
    const png = file.type === 'image/png';
    if (!png) {
      // JPEG 没有透明通道：先铺白底
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, w, h);
    }
    g.imageSmoothingQuality = 'high';
    g.drawImage(bitmap, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, png ? 'image/png' : 'image/jpeg', png ? undefined : JPEG_QUALITY),
    );
    if (!blob || blob.size >= file.size) return fileToBase64(file);
    return fileToBase64(blob);
  } catch {
    return fileToBase64(file);
  } finally {
    bitmap?.close();
  }
}

/** PDF 太大就直接报错（不用等读完、传完再被 host 拒）。返回 null = 可以上传。 */
export function pdfTooLarge(file: File): { mb: number; max: number } | null {
  if (file.size <= MAX_PDF_BYTES) return null;
  return { mb: Math.round((file.size / 1024 / 1024) * 10) / 10, max: Math.round(MAX_PDF_BYTES / 1024 / 1024) };
}
