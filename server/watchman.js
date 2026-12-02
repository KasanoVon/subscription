import crypto from 'node:crypto';

// 見張り番（watchman）からの通知の受け口で使う小さな関数

// 長さの違いで比較時間が変わらないよう、ハッシュ同士で比べる
export function isValidSecret(given, expected) {
  if (!expected || typeof given !== 'string' || given === '') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// 本文から通知に使う値だけを取り出す。タイトルがなければ null
export function parseNotifyBody(body) {
  const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 100) : '';
  if (!title) return null;
  const text = typeof body?.body === 'string' ? body.body.trim().slice(0, 300) : '';
  return { title, body: text };
}
