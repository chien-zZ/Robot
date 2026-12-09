import sharp from 'sharp';
import { problem } from './http-errors.mjs';

const maxBytes = 2 * 1024 * 1024;
const maxSide = 4096;
const formats = new Map([['image/png', 'png'], ['image/jpeg', 'jpeg'], ['image/webp', 'webp']]);
let uploads = 0;

async function readImage(req) {
  const mime = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  const format = formats.get(mime);
  if (!format) throw problem(415, '头像仅支持 PNG、JPEG 或 WebP。');
  if (Number(req.headers['content-length']) > maxBytes) throw problem(413, '头像不能超过 2 MiB。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw problem(413, '头像不能超过 2 MiB。');
    }
    chunks.push(chunk);
  }
  try {
    const image = sharp(Buffer.concat(chunks), { limitInputPixels: maxSide ** 2, failOn: 'warning' });
    const info = await image.metadata();
    if (info.format !== format || info.width > maxSide || info.height > maxSide || (info.pages ?? 1) > 1) throw Error();
    return await image.autoOrient().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
  } catch {
    throw problem(422, '无法读取头像，请选择尺寸不超过 4096 像素的静态图片。');
  }
}

function profile(row) {
  if (!row) throw problem(401, '请登录账号');
  const { display_name: name, email, avatar_version: version } = row;
  return { displayName: name ?? email, avatarUrl: version ? '/api/me/avatar?v=' + version : null };
}

export function validateDisplayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name.isWellFormed() || !name || [...name].length > 60 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
    throw problem(422, '显示名称应为 1–60 个字符，且不能包含控制字符。', { field: 'displayName' });
  }
  return name;
}

export async function accountProfile(auth, { req, account, data }) {
  if (req.method === 'GET') return profile(await auth.profile(account.id));
  if (req.method !== 'POST') throw problem(405, '操作方式无效');
  return profile(await auth.setDisplayName(account.id, validateDisplayName(data.displayName)));
}

export async function accountAvatar(auth, { req, res, account }) {
  if (req.method === 'GET') {
    const row = await auth.avatar(account.id);
    if (!row?.avatar) throw problem(404, '未设置头像。');
    res.writeHead(200, { 'Content-Type': 'image/webp' });
    res.end(row.avatar);
    return;
  }
  if (req.method !== 'PUT') throw problem(405, '操作方式无效');
  if (uploads >= 2) throw problem(429, '头像处理繁忙，请稍后重试。');
  uploads++;
  try {
    const avatar = await readImage(req);
    return profile(await auth.setAvatar(account.id, avatar));
  } finally {
    uploads--;
  }
}
