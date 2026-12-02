import { describe, expect, it } from 'vitest';
import { isValidSecret, parseNotifyBody } from './watchman.js';

describe('isValidSecret', () => {
  it('一致するときだけ true', () => {
    expect(isValidSecret('abc', 'abc')).toBe(true);
    expect(isValidSecret('abd', 'abc')).toBe(false);
    expect(isValidSecret('abcd', 'abc')).toBe(false);
  });

  it('合言葉が未設定・未指定なら常に false', () => {
    expect(isValidSecret('', '')).toBe(false);
    expect(isValidSecret('abc', '')).toBe(false);
    expect(isValidSecret(undefined, 'abc')).toBe(false);
  });
});

describe('parseNotifyBody', () => {
  it('タイトルと本文を取り出して長さを抑える', () => {
    const r = parseNotifyBody({ title: ' task が応答しません ', body: 'x'.repeat(500), extra: 1 });
    expect(r.title).toBe('task が応答しません');
    expect(r.body).toHaveLength(300);
  });

  it('タイトルがなければ null', () => {
    expect(parseNotifyBody({ body: 'a' })).toBeNull();
    expect(parseNotifyBody(null)).toBeNull();
  });
});
