import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import { createClient as createWebClient } from '@libsql/client/web';
import bcrypt from 'bcryptjs';
import webpush from 'web-push';
import cron from 'node-cron';
import { addDaysToDateStr, getTodayJST, advanceToCurrent } from './dates.js';
import { buildCalendar, calendarFeedUrl } from './calendar.js';
import { renderAppPage } from './pages.js';
import { isValidSecret, parseNotifyBody } from './watchman.js';

const PORT = Number(process.env.PORT ?? 8787);
const SESSION_DAYS = 30;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN ?? 'https://subnote.taila11db1.ts.net';
// 外部に見せる URL（canonical・カレンダー配信の URL など）。リクエストの Host やプロトコルから
// 組み立てると、プロキシ（Tailscale Funnel）次第で http:// やローカルのホスト名になるため固定する
const SITE_URL = process.env.SITE_URL ?? ALLOWED_ORIGIN;
const CAPACITOR_ORIGINS = ['capacitor://localhost', 'https://localhost', 'http://localhost', 'ionic://localhost'];
const LOCAL_DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:4173'];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.join(__dirname, '..', 'dist');

// Turso (libSQL) クライアント
const tursoUrl = process.env.TURSO_DATABASE_URL ?? `file:${path.join(__dirname, 'subnote.db')}`;
// リモートDBはWebクライアントを使う（armv7等でネイティブlibsqlが使えない環境向け）。
// ローカルファイルのときだけNodeクライアントを読み込む。
const createClient = tursoUrl.startsWith('file:')
  ? (await import('@libsql/client')).createClient
  : createWebClient;
const client = createClient({
  url: tursoUrl,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// sqlite パッケージと同じ API でラップ
const db = {
  get: async (sql, ...args) => {
    const result = await client.execute({ sql, args });
    return result.rows[0] ?? null;
  },
  all: async (sql, ...args) => {
    const result = await client.execute({ sql, args });
    return result.rows;
  },
  run: async (sql, ...args) => {
    const result = await client.execute({ sql, args });
    return result;
  },
};

await client.executeMultiple(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

  CREATE TABLE IF NOT EXISTS user_states (
    user_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    user_id TEXT PRIMARY KEY,
    subscription_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// マイグレーション: recovery_code_hash カラムを追加（既存 DB に対して安全に実行）
try {
  await db.run('ALTER TABLE users ADD COLUMN recovery_code_hash TEXT');
} catch { /* カラムが既に存在する場合は無視 */ }

// カレンダー配信用の秘密 URL のトークン（1ユーザー1つ、SHA-256 で保存）
await db.run(`
  CREATE TABLE IF NOT EXISTS calendar_tokens (
    user_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )
`);

// VAPID キー初期化（DBに保存して永続化）
let vapidPublicKey = '';

async function initVapidKeys() {
  let publicKey = process.env.VAPID_PUBLIC_KEY;
  let privateKey = process.env.VAPID_PRIVATE_KEY;

  if (!publicKey || !privateKey) {
    const pubRow = await db.get("SELECT value FROM app_settings WHERE key = 'vapid_public_key'");
    const privRow = await db.get("SELECT value FROM app_settings WHERE key = 'vapid_private_key'");

    if (pubRow && privRow) {
      publicKey = pubRow.value;
      privateKey = privRow.value;
    } else {
      const keys = webpush.generateVAPIDKeys();
      publicKey = keys.publicKey;
      privateKey = keys.privateKey;
      await db.run(
        "INSERT INTO app_settings (key, value) VALUES ('vapid_public_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        publicKey
      );
      await db.run(
        "INSERT INTO app_settings (key, value) VALUES ('vapid_private_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        privateKey
      );
      console.log('[VAPID] 新しいキーを生成してDBに保存しました');
    }
  }

  webpush.setVapidDetails(
    `mailto:${process.env.VAPID_EMAIL ?? 'noreply@subnote.app'}`,
    publicKey,
    privateKey
  );
  vapidPublicKey = publicKey;
  console.log('[VAPID] キー初期化完了');
}

await initVapidKeys();

async function sendRenewalNotifications() {
  try {
    const today = getTodayJST();
    const in1day = addDaysToDateStr(today, 1);
    const in3days = addDaysToDateStr(today, 3);

    const rows = await db.all(`
      SELECT ps.user_id, ps.subscription_json, us.state_json
      FROM push_subscriptions ps
      JOIN user_states us ON us.user_id = ps.user_id
    `);

    let notifCount = 0;
    for (const row of rows) {
      try {
        const state = JSON.parse(row.state_json);
        const pushSub = JSON.parse(row.subscription_json);
        const subs = state?.subscriptions ?? [];

        for (const sub of subs) {
          if (sub.status !== 'active' || typeof sub.nextBillingDate !== 'string') continue;

          // アプリを開いていない間は保存日付が過去のまま残るので、周期ぶん進めてから比べる
          const next = advanceToCurrent(sub.nextBillingDate, sub.billingCycle, sub.customCycleDays, today);
          const daysUntil =
            next === in1day ? 1 :
            next === in3days ? 3 :
            null;
          if (daysUntil === null) continue;

          const amount = sub.currency === 'JPY'
            ? `¥${Number(sub.amount).toLocaleString('ja-JP')}`
            : `$${sub.amount}`;
          const timing = daysUntil === 1 ? '明日' : '3日後';

          await webpush.sendNotification(
            pushSub,
            JSON.stringify({
              title: `${sub.name} の更新は${timing}です`,
              body: `${amount} が請求される予定です`,
              icon: '/icon-192.png',
              url: '/app',
            })
          );
          notifCount++;
        }
      } catch (e) {
        console.error('[Push] ユーザー', row.user_id, 'への送信エラー:', e.message);
        // 期限切れ・無効なサブスクリプションは削除
        if (e.statusCode === 410 || e.statusCode === 404) {
          await db.run('DELETE FROM push_subscriptions WHERE user_id = ?', row.user_id);
        }
      }
    }
    if (notifCount > 0) console.log(`[Push] ${notifCount}件の通知を送信しました`);
  } catch (e) {
    console.error('[Push] cron エラー:', e.message);
  }
}

// 移転案内モード（旧URL側）: バナーを出し、通知の二重送信を止める
const MIGRATION_NOTICE_URL = process.env.MIGRATION_NOTICE_URL;
const migrationBanner = MIGRATION_NOTICE_URL
  ? `<div style="position:fixed;inset:0 0 auto 0;z-index:9999;background:#111827;color:#fff;padding:14px 16px;text-align:center;font-size:15px;line-height:1.6">SubNoteは移転しました。新しいURLはこちらです → <a href="${MIGRATION_NOTICE_URL}" style="color:#93c5fd;font-weight:bold">${MIGRATION_NOTICE_URL}</a><br>アカウントとデータはそのまま使えます。ブックマークの更新と通知の再登録をお願いします。この旧URLは2026年12月20日に閉鎖予定です。</div>`
  : '';
const injectBanner = (html) => migrationBanner ? html.replace('</body>', `${migrationBanner}</body>`) : html;

// cron の時刻は日本時間で固定する。タイムゾーンを指定しないとサーバーの時計の地域で動くため、
// UTC の Railway では 9:00 だった通知が、日本時間設定のラズパイでは深夜 0:00 になってしまう
const CRON_OPTIONS = { timezone: 'Asia/Tokyo' };

// 毎朝 9:00 JST に通知チェック（移転案内モードでは止める）
const notifyTask = cron.schedule('0 9 * * *', () => {
  if (MIGRATION_NOTICE_URL) return;
  console.log('[Cron] 更新通知チェック開始...');
  void sendRenewalNotifications();
}, CRON_OPTIONS);

// 期限切れセッションの掃除は日次で実行
// （getAuthUser のクエリは expires_at > now 条件付きなので、掃除が遅れても認証には影響しない）
const cleanupTask = cron.schedule('30 9 * * *', () => {
  console.log('[Cron] 期限切れセッション削除...');
  void deleteExpiredSessions().catch((e) => console.error('[Cron] セッション削除エラー:', e.message));
}, CRON_OPTIONS);

const isProd = process.env.NODE_ENV === 'production';

const app = express();
app.set('trust proxy', 1);
const allowedOrigins = [ALLOWED_ORIGIN, ...CAPACITOR_ORIGINS, ...LOCAL_DEV_ORIGINS];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      console.error(`CORS rejected origin: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
}));
app.use(cookieParser());
// /api/state の 500KB チェックと整合させる（デフォルト 100kb だと先に 413 になる）
app.use(express.json({ limit: '600kb' }));
app.disable('x-powered-by');

if (isProd) {
  // 同じページが2つの URL で見えないよう、ファイル名での直接アクセスは正式な URL へ
  app.get('/index.html', (_req, res) => res.redirect(301, '/'));
  app.get('/app.html', (_req, res) => res.redirect(301, '/app'));
  app.get('/usd-jpy.html', (_req, res) => res.redirect(301, '/usd-jpy'));
  // ログイン不要の静的ページ（拡張子なしの URL で返す）
  app.get('/usd-jpy', (_req, res) => res.sendFile(path.join(distPath, 'usd-jpy.html')));
  // / は静的な紹介ページ（dist/index.html）がそのまま返る
  if (MIGRATION_NOTICE_URL) {
    app.get('/', (_req, res) => {
      const html = fs.readFileSync(path.join(distPath, 'index.html'), 'utf8');
      res.type('html').send(injectBanner(html));
    });
  }
  app.use(express.static(distPath));
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'too_many_requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'subnote-auth-api',
    endpoints: ['/api/auth/register', '/api/auth/login', '/api/auth/session', '/api/auth/logout', '/api/state', '/api/push-subscription'],
  });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

// DB 情報・ユーザー数を露出するため開発時のみ有効
if (!isProd) {
  app.get('/api/debug/db', async (_req, res) => {
    try {
      const userCount = await db.get('SELECT COUNT(*) as count FROM users');
      res.json({
        db: tursoUrl.startsWith('file:') ? 'local-sqlite' : 'turso-cloud',
        url: tursoUrl.startsWith('file:') ? tursoUrl : tursoUrl.replace(/\/\/.*@/, '//***@'),
        userCount: userCount?.count ?? 0,
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });
}

function createSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function sanitizeUser(userRow) {
  return {
    id: userRow.id,
    username: userRow.username,
    createdAt: userRow.created_at,
  };
}

function getTokenFromRequest(req) {
  // Cookie を優先（Web ブラウザ）、次に Authorization ヘッダー（Capacitor 等）
  if (req.cookies?.auth_token) return req.cookies.auth_token;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice('Bearer '.length).trim();
}

function setAuthCookie(res, token) {
  res.cookie('auth_token', token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'strict',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

function clearAuthCookie(res) {
  res.clearCookie('auth_token', { path: '/' });
}

async function createSession(userId) {
  const token = createSessionToken();
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  await db.run(
    'INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    token,
    userId,
    expiresAt,
    new Date().toISOString()
  );
  return { token, expiresAt };
}

async function deleteExpiredSessions() {
  await db.run('DELETE FROM sessions WHERE expires_at <= ?', Date.now());
}

async function getAuthUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;

  const row = await db.get(
    `
      SELECT u.id, u.username, u.created_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?
    `,
    token,
    Date.now()
  );
  return row ?? null;
}

app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');

    if (username.length < 2 || username.length > 32 || password.length < 6) {
      return res.status(400).json({ error: 'invalid_input' });
    }

    const existing = await db.get('SELECT id FROM users WHERE username = ? COLLATE NOCASE', username);
    if (existing) {
      return res.status(409).json({ error: 'username_taken' });
    }

    const id = crypto.randomUUID().replace(/-/g, '');
    const createdAt = new Date().toISOString().slice(0, 10);
    const passwordHash = await bcrypt.hash(password, 10);

    // リカバリーコードを生成（24文字の URL セーフ base64）
    const recoveryCode = crypto.randomBytes(18).toString('base64url');
    const recoveryCodeHash = await bcrypt.hash(recoveryCode, 10);

    await db.run(
      'INSERT INTO users (id, username, password_hash, recovery_code_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      id,
      username,
      passwordHash,
      recoveryCodeHash,
      createdAt
    );

    const session = await createSession(id);
    setAuthCookie(res, session.token);
    return res.json({
      user: { id, username, createdAt },
      token: session.token,
      recoveryCode, // 平文は1回だけ返す。以後はハッシュのみ保存。
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (!username || !password) {
      return res.status(400).json({ error: 'invalid_input' });
    }

    const userRow = await db.get(
      'SELECT id, username, password_hash, created_at FROM users WHERE username = ? COLLATE NOCASE',
      username
    );

    if (!userRow) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    const ok = await bcrypt.compare(password, userRow.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    const session = await createSession(userRow.id);
    setAuthCookie(res, session.token);
    return res.json({ user: sanitizeUser(userRow), token: session.token });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/auth/session', async (req, res) => {
  try {
    const row = await getAuthUser(req);
    if (!row) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    // Migration: if authenticated via Bearer header (legacy localStorage token),
    // set a Cookie so subsequent requests use Cookie-based auth.
    const token = getTokenFromRequest(req);
    if (token && !req.cookies?.auth_token) {
      setAuthCookie(res, token);
    }
    return res.json({ user: sanitizeUser(row) });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const row = await db.get('SELECT state_json FROM user_states WHERE user_id = ?', user.id);
    if (!row) {
      return res.json({ state: null });
    }
    return res.json({ state: JSON.parse(row.state_json) });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.put('/api/state', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    const state = req.body?.state;
    if (!state || typeof state !== 'object') {
      return res.status(400).json({ error: 'invalid_state' });
    }

    const stateJson = JSON.stringify(state);
    if (stateJson.length > 500_000) {
      return res.status(413).json({ error: 'state_too_large' });
    }
    const now = new Date().toISOString();

    await db.run(
      `
      INSERT INTO user_states (user_id, state_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
      `,
      user.id,
      stateJson,
      now
    );

    return res.status(204).send();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const token = getTokenFromRequest(req);
    if (token) {
      await db.run('DELETE FROM sessions WHERE token = ?', token);
    }
    clearAuthCookie(res);
    return res.status(204).send();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  try {
    const username = String(req.body?.username ?? '').trim();
    const recoveryCode = String(req.body?.recoveryCode ?? '');
    const newPassword = String(req.body?.newPassword ?? '');

    if (!username || !recoveryCode || newPassword.length < 6) {
      return res.status(400).json({ error: 'invalid_input' });
    }

    const userRow = await db.get(
      'SELECT id, recovery_code_hash FROM users WHERE username = ? COLLATE NOCASE',
      username
    );

    // ユーザー不在・コード未設定も同じエラー（ユーザー名列挙防止）
    if (!userRow || !userRow.recovery_code_hash) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    const codeOk = await bcrypt.compare(recoveryCode, userRow.recovery_code_hash);
    if (!codeOk) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    const newPasswordHash = await bcrypt.hash(newPassword, 10);
    // パスワード更新とリカバリーコード無効化をアトミックに実行
    // recovery_code_hash IS NOT NULL の条件付きUPDATEで競合リクエストを排除
    const updateResult = await db.run(
      'UPDATE users SET password_hash = ?, recovery_code_hash = NULL WHERE id = ? AND recovery_code_hash IS NOT NULL',
      newPasswordHash,
      userRow.id
    );
    if (updateResult.rowsAffected === 0) {
      // 別リクエストが先にコードを消費した
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    // 全セッションを無効化
    await db.run('DELETE FROM sessions WHERE user_id = ?', userRow.id);

    return res.json({ ok: true });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/auth/setup-recovery-code', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'unauthorized' });

    const recoveryCode = crypto.randomBytes(18).toString('base64url');
    const recoveryCodeHash = await bcrypt.hash(recoveryCode, 10);

    await db.run(
      'UPDATE users SET recovery_code_hash = ? WHERE id = ?',
      recoveryCodeHash,
      user.id
    );

    return res.json({ recoveryCode }); // 平文は1回だけ返す
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

// ---- カレンダー配信（ICS） ----
// カレンダーアプリはヘッダーを付けられないため、URL に含めた秘密のトークンで本人を識別する。
// トークンは 32 バイト乱数なので bcrypt は不要。SHA-256 で保存し、ハッシュで直接引く。
const hashCalendarToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

app.post('/api/calendar-token', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'unauthorized' });

    const token = `snc_${crypto.randomBytes(32).toString('hex')}`;
    // 1ユーザー1つ。再発行すると古い URL は読めなくなる
    await db.run(
      `INSERT INTO calendar_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at`,
      user.id,
      hashCalendarToken(token),
      new Date().toISOString()
    );
    // URL は1回だけ返す（ハッシュしか保存しないので再表示できない）
    return res.json({ url: calendarFeedUrl(SITE_URL, token) });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.delete('/api/calendar-token', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    await db.run('DELETE FROM calendar_tokens WHERE user_id = ?', user.id);
    return res.status(204).send();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/calendar/:file', async (req, res) => {
  try {
    const match = /^(snc_[0-9a-f]{64})\.ics$/.exec(req.params.file);
    if (!match) return res.status(404).send('Not found');
    const row = await db.get(
      `SELECT us.state_json FROM calendar_tokens ct
       LEFT JOIN user_states us ON us.user_id = ct.user_id
       WHERE ct.token_hash = ?`,
      hashCalendarToken(match[1])
    );
    if (!row) return res.status(404).send('Not found');

    const state = row.state_json ? JSON.parse(row.state_json) : {};
    const ics = buildCalendar(state, {
      today: getTodayJST(),
      appUrl: `${SITE_URL}/app`,
    });
    res.set({
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="subnote.ics"',
      'Cache-Control': 'private, max-age=0',
      // 秘密の URL なので、万一どこかに貼られても検索結果に載せない
      'X-Robots-Tag': 'noindex, nofollow',
    });
    return res.send(ics);
  } catch (error) {
    console.error(error);
    return res.status(500).send('Server error');
  }
});

// プッシュ通知エンドポイント
app.get('/api/vapid-public-key', (_req, res) => {
  if (!vapidPublicKey) return res.status(503).json({ error: 'vapid_not_ready' });
  res.json({ publicKey: vapidPublicKey });
});

app.post('/api/push-subscription', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'unauthorized' });

    const subscription = req.body?.subscription;
    if (!subscription || typeof subscription !== 'object') {
      return res.status(400).json({ error: 'invalid_subscription' });
    }

    await db.run(
      `INSERT INTO push_subscriptions (user_id, subscription_json, created_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET subscription_json = excluded.subscription_json, created_at = excluded.created_at`,
      user.id,
      JSON.stringify(subscription),
      new Date().toISOString()
    );

    return res.status(204).send();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.delete('/api/push-subscription', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'unauthorized' });

    await db.run('DELETE FROM push_subscriptions WHERE user_id = ?', user.id);
    return res.status(204).send();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'server_error' });
  }
});

// 見張り番（watchman）からの通知を、WATCHMAN_NOTIFY_USERNAME のユーザーの端末へ Web Push で送る。
// 環境変数が未設定なら受け口自体を無効（404）にする
app.post('/api/internal/notify', async (req, res) => {
  const secret = process.env.WATCHMAN_SECRET ?? '';
  const username = process.env.WATCHMAN_NOTIFY_USERNAME ?? '';
  if (!secret || !username) return res.status(404).json({ error: 'not_found' });
  if (!isValidSecret(req.get('x-watchman-secret'), secret)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const message = parseNotifyBody(req.body);
  if (!message) return res.status(400).json({ error: 'invalid_body' });

  try {
    const row = await db.get(
      `SELECT ps.subscription_json
       FROM push_subscriptions ps
       JOIN users u ON u.id = ps.user_id
       WHERE u.username = ?`,
      username
    );
    if (!row) return res.status(409).json({ error: 'no_push_subscription' });

    await webpush.sendNotification(
      JSON.parse(row.subscription_json),
      JSON.stringify({ ...message, icon: '/icon-192.png', url: '/app' })
    );
    return res.status(204).send();
  } catch (error) {
    // 購読切れ（404/410）の削除は毎朝の cron に任せ、ここでは消さない
    console.error('[Watchman] 通知の送信エラー:', error.statusCode ?? '', error.message);
    if (error.statusCode === 404 || error.statusCode === 410) {
      return res.status(410).json({ error: 'push_subscription_expired' });
    }
    return res.status(502).json({ error: 'push_failed' });
  }
});

// 未定義の API パスは SPA フォールバックに飲ませず JSON 404 を返す
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'not_found' });
});

if (isProd) {
  const siteUrl = SITE_URL;
  const appTemplate = fs.readFileSync(path.join(distPath, 'app.html'), 'utf8');

  // アプリ画面のページにはページごとのタイトル・説明文を埋め込んで返す。
  // それ以外は 404（以前は何でも 200 で返していたため、存在しない URL が正常なページに見えていた）
  app.get('*', (req, res) => {
    const html = renderAppPage(appTemplate, req.path, siteUrl);
    if (html) return res.type('html').send(injectBanner(html));
    return res.status(404).sendFile(path.join(distPath, '404.html'));
  });
}

const server = app.listen(PORT, async () => {
  console.log(`SubNote API running on port ${PORT}`);
  console.log(`DB: ${tursoUrl.startsWith('file:') ? 'local SQLite' : 'Turso cloud'}`);
  const userCount = await db.get('SELECT COUNT(*) as count FROM users');
  console.log(`Users in DB: ${userCount?.count ?? 0}`);
  console.log(`Allowed origins: ${allowedOrigins.join(', ')}`);
});

// Railway はデプロイの入れ替え時に旧インスタンスへ SIGTERM を送る。
// 何もしないと Node はシグナルで落ち、Railway が「Deploy Crashed」として通知するため、
// 受け付け中のリクエストを終えてから正常終了（終了コード 0）する
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} を受信。終了します...`);
  notifyTask.stop();
  cleanupTask.stop();
  // 長く残る接続で終了が止まらないよう、一定時間で打ち切る
  const timer = setTimeout(() => process.exit(0), 8000);
  timer.unref();
  server.close(() => {
    client.close();
    process.exit(0);
  });
  server.closeIdleConnections?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
