import { useState } from 'react';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { AccountSettingsModal } from './AccountSettingsModal';
import type { Currency, Subscription } from '../types';

function exportToCSV(subscriptions: Subscription[]) {
  const headers = ['サービス名', '金額', '通貨', '請求サイクル', 'カスタム日数',
    'カテゴリ', '次回更新日', 'ステータス', '支払方法', 'メモ', 'URL', '作成日'];
  const rows = subscriptions.map((s) => [
    s.name, s.amount, s.currency, s.billingCycle, s.customCycleDays ?? '',
    s.category, s.nextBillingDate, s.status,
    s.paymentMethod ?? '', s.notes ?? '', s.url ?? '', s.createdAt,
  ]);
  const csv = [headers, ...rows]
    .map((row) =>
      row
        .map((c) => {
          let cell = String(c);
          // Excel 等での数式インジェクション対策（=SUM(...) などの実行を防ぐ）
          if (/^[=+\-@]/.test(cell)) cell = `'${cell}`;
          return `"${cell.replace(/"/g, '""')}"`;
        })
        .join(',')
    )
    .join('\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `subnote-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

interface HeaderProps {
  onAddClick: () => void;
}

export function Header({ onAddClick }: HeaderProps) {
  const { state, dispatch } = useApp();
  const { authState, logout } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const push = usePushNotifications(authState.token ?? '');
  const [testSending, setTestSending] = useState(false);
  const [testMessage, setTestMessage] = useState('');

  async function handleTestPush() {
    setTestSending(true);
    setTestMessage('');
    const result = await push.sendTest();
    setTestSending(false);
    setTestMessage(
      {
        ok: 'テスト通知を送りました。数秒で届きます（最後に通知をオンにした端末に届きます）',
        not_subscribed: 'サーバーに通知の登録がありません。通知を一度オフにして、もう一度オンにしてください',
        expired: 'この端末の通知の登録が切れていました。通知をもう一度オンにしてください',
        too_many: 'テスト通知は15分に5回までです。少し待ってからお試しください',
        error: '送信に失敗しました。しばらく経ってからお試しください',
      }[result]
    );
  }

  function setCurrency(c: Currency) {
    dispatch({ type: 'SET_DISPLAY_CURRENCY', payload: c });
  }

  const username = authState.currentUser?.username ?? '';

  return (
    <>
    <header
      style={{
        background: 'var(--paper-base)',
        borderBottom: '1.5px solid var(--ink)',
        padding: '12px 20px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        position: 'sticky',
        top: 0,
        zIndex: 100,
        boxShadow: '0 2px 0px rgba(44, 43, 38, 0.1)',
      }}
    >
      {/* Logo */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <span style={{ fontSize: '1.6rem' }}>✏️</span>
        <h1 className="p-heading p-heading--lg" style={{ lineHeight: 1 }}>
          SubNote
        </h1>
      </div>

      {/* Right controls */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        {/* Currency Toggle */}
        <div className="p-currency-toggle">
          <button
            className={`p-currency-toggle__btn${state.displayCurrency === 'JPY' ? ' p-currency-toggle__btn--active' : ''}`}
            onClick={() => setCurrency('JPY')}
          >
            ¥<span className="p-currency-label"> JPY</span>
          </button>
          <button
            className={`p-currency-toggle__btn${state.displayCurrency === 'USD' ? ' p-currency-toggle__btn--active' : ''}`}
            onClick={() => setCurrency('USD')}
          >
            $<span className="p-currency-label"> USD</span>
          </button>
        </div>

        {/* Add Button */}
        <button className="p-btn p-btn--primary" onClick={onAddClick}>
          <span style={{ fontSize: '1.1rem', lineHeight: 1 }}>＋</span>
          追加
        </button>

        {/* User Menu */}
        <div style={{ position: 'relative' }}>
          <button
            className="p-btn p-btn--ghost"
            onClick={() => setMenuOpen((v) => !v)}
            style={{
              padding: '6px 10px',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              border: '1.5px solid var(--pencil-line)',
            }}
            aria-label="ユーザーメニュー"
          >
            <span
              style={{
                width: '26px',
                height: '26px',
                borderRadius: '50%',
                background: 'var(--ink)',
                color: 'var(--paper-base)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontFamily: 'var(--font-sketch)',
                fontWeight: 700,
                fontSize: '0.9rem',
                flexShrink: 0,
              }}
            >
              {username.charAt(0).toUpperCase()}
            </span>
            <span
              className="p-username-text"
              style={{
                fontFamily: 'var(--font-sketch)',
                fontSize: '0.95rem',
                maxWidth: '100px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {username}
            </span>
            <span style={{ fontSize: '0.7rem', color: 'var(--ink-light)' }}>▾</span>
          </button>

          {/* Dropdown */}
          {menuOpen && (
            <>
              {/* Backdrop */}
              <div
                style={{ position: 'fixed', inset: 0, zIndex: 99 }}
                onClick={() => setMenuOpen(false)}
              />
              <div
                style={{
                  position: 'absolute',
                  right: 0,
                  top: 'calc(100% + 6px)',
                  background: 'var(--paper-base)',
                  border: '1.5px solid var(--ink)',
                  borderRadius: 'var(--radius-md)',
                  boxShadow: 'var(--shadow-md)',
                  minWidth: '160px',
                  zIndex: 100,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    padding: '10px 14px',
                    borderBottom: '1px dashed var(--pencil-line)',
                    fontSize: '0.85rem',
                    color: 'var(--ink-light)',
                  }}
                >
                  <span style={{ fontFamily: 'var(--font-sketch)', fontWeight: 700, color: 'var(--ink)', display: 'block' }}>
                    {username}
                  </span>
                  としてログイン中
                </div>
                {/* Notification Toggle Row */}
                {push.supported && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 14px',
                      borderBottom: '1px dashed var(--pencil-line)',
                    }}
                  >
                    <span style={{ fontSize: '0.9rem', color: push.permission === 'denied' ? 'var(--ink-light)' : 'var(--ink)', fontFamily: 'var(--font-body)' }}>
                      更新通知
                    </span>
                    {push.permission === 'denied' ? (
                      <span style={{ fontSize: '0.75rem', color: 'var(--ink-light)' }}>ブロック中</span>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{
                          fontSize: '0.72rem',
                          fontFamily: 'var(--font-sketch)',
                          color: push.subscribed ? 'var(--ink)' : 'var(--ink-light)',
                          fontWeight: push.subscribed ? 700 : 400,
                          minWidth: '18px',
                          textAlign: 'right',
                        }}>
                          {push.subscribed ? 'オン' : 'オフ'}
                        </span>
                        <button
                          onClick={() => push.subscribed ? push.unsubscribe() : push.subscribe()}
                          disabled={push.loading}
                          aria-label={push.subscribed ? '通知をオフ' : '通知をオン'}
                          style={{
                            position: 'relative',
                            width: '36px',
                            height: '20px',
                            borderRadius: '20px',
                            border: '1.5px solid var(--ink)',
                            background: push.subscribed ? 'var(--ink)' : 'var(--paper-base)',
                            cursor: push.loading ? 'wait' : 'pointer',
                            padding: 0,
                            flexShrink: 0,
                            transition: 'background 0.15s',
                          }}
                        >
                          <span
                            style={{
                              position: 'absolute',
                              top: '2px',
                              left: push.subscribed ? '16px' : '2px',
                              width: '12px',
                              height: '12px',
                              borderRadius: '50%',
                              background: push.subscribed ? 'var(--paper-base)' : 'var(--ink)',
                              transition: 'left 0.15s',
                            }}
                          />
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* テスト通知。ボタンは通知がオンのときだけ。結果の文は、登録切れで通知がオフに
                    なってボタンが消えた場合も読めるよう、ボタンとは別に出す */}
                {push.supported && ((push.subscribed && push.permission !== 'denied') || testMessage) && (
                  <div style={{ padding: '8px 14px', borderBottom: '1px dashed var(--pencil-line)' }}>
                    {push.subscribed && push.permission !== 'denied' && (
                      <button
                        className="p-btn p-btn--ghost p-btn--sm"
                        onClick={handleTestPush}
                        disabled={testSending}
                        style={{ padding: '4px 0', boxShadow: 'none', fontSize: '0.88rem' }}
                      >
                        {testSending ? '送信中...' : '🔔 テスト通知を送る'}
                      </button>
                    )}
                    {testMessage && (
                      <p style={{ fontSize: '0.75rem', color: 'var(--ink-light)', lineHeight: 1.5, marginTop: '2px', maxWidth: '220px' }}>
                        {testMessage}
                      </p>
                    )}
                  </div>
                )}

                <button
                  className="p-btn p-btn--ghost"
                  onClick={() => {
                    setMenuOpen(false);
                    exportToCSV(state.subscriptions);
                  }}
                  style={{
                    width: '100%',
                    justifyContent: 'flex-start',
                    borderRadius: '0',
                    padding: '10px 14px',
                    fontSize: '0.95rem',
                    boxShadow: 'none',
                    borderBottom: '1px dashed var(--pencil-line)',
                  }}
                >
                  ↓ CSV エクスポート
                </button>

                <button
                  className="p-btn p-btn--ghost"
                  onClick={() => {
                    setMenuOpen(false);
                    setSettingsOpen(true);
                  }}
                  style={{
                    width: '100%',
                    justifyContent: 'flex-start',
                    borderRadius: '0',
                    padding: '10px 14px',
                    fontSize: '0.95rem',
                    boxShadow: 'none',
                    borderBottom: '1px dashed var(--pencil-line)',
                  }}
                >
                  ⚙ アカウント設定
                </button>

                <button
                  className="p-btn p-btn--ghost"
                  onClick={() => {
                    setMenuOpen(false);
                    logout();
                  }}
                  style={{
                    width: '100%',
                    justifyContent: 'flex-start',
                    borderRadius: '0',
                    padding: '10px 14px',
                    color: 'var(--red)',
                    fontSize: '0.95rem',
                    boxShadow: 'none',
                  }}
                >
                  ↩ ログアウト
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </header>

    {settingsOpen && <AccountSettingsModal onClose={() => setSettingsOpen(false)} />}
    </>
  );
}
