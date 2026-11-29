import { useState, useEffect } from 'react';

const API_BASE = import.meta.env.VITE_API_BASE ?? '';

function urlBase64ToUint8Array(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const arr = new Uint8Array([...rawData].map((c) => c.charCodeAt(0)));
  return arr.buffer;
}

export function usePushNotifications(authToken: string) {
  const supported =
    typeof Notification !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;

  const [permission, setPermission] = useState<NotificationPermission>(() =>
    supported ? Notification.permission : 'denied'
  );
  const [subscribed, setSubscribed] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!supported) return;

    // 購読状態を確認
    navigator.serviceWorker.ready.then((reg) => {
      reg.pushManager.getSubscription().then((sub) => {
        setSubscribed(sub !== null);
      });
    });

    // ブラウザ側の通知許可変更をリアルタイムで反映
    let permissionStatus: PermissionStatus | null = null;
    navigator.permissions.query({ name: 'notifications' }).then((ps) => {
      permissionStatus = ps;
      ps.onchange = () => {
        setPermission(ps.state as NotificationPermission);
        if (ps.state !== 'granted') {
          setSubscribed(false);
        }
      };
    }).catch(() => {});

    return () => {
      if (permissionStatus) permissionStatus.onchange = null;
    };
  }, [supported]);

  async function subscribe() {
    if (!supported || loading) return;
    setLoading(true);
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== 'granted') return;

      const reg = await navigator.serviceWorker.ready;
      const res = await fetch(`${API_BASE}/api/vapid-public-key`);
      if (!res.ok) throw new Error('VAPID key fetch failed');
      const { publicKey } = (await res.json()) as { publicKey: string };

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });

      const saveRes = await fetch(`${API_BASE}/api/push-subscription`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ subscription: sub }),
      });
      // サーバー保存に失敗したら購読を取り消し、UI が「オン」のまま通知が届かない状態を防ぐ
      if (!saveRes.ok) {
        await sub.unsubscribe().catch(() => {});
        throw new Error(`subscription save failed: HTTP ${saveRes.status}`);
      }

      setSubscribed(true);
    } catch (e) {
      console.error('Push subscribe error:', e);
    } finally {
      setLoading(false);
    }
  }

  async function unsubscribe() {
    if (!supported || loading) return;
    setLoading(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();

      await fetch(`${API_BASE}/api/push-subscription`, {
        method: 'DELETE',
        credentials: 'include',
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      });

      setSubscribed(false);
    } catch (e) {
      console.error('Push unsubscribe error:', e);
    } finally {
      setLoading(false);
    }
  }

  // サーバーからこの端末（最後に通知をオンにした端末）にテスト通知を送る
  async function sendTest(): Promise<'ok' | 'not_subscribed' | 'expired' | 'too_many' | 'error'> {
    if (!supported) return 'error';
    try {
      // 通知の見た目（Service Worker）が古いままにならないよう、先に最新版を取りに行く
      const reg = await navigator.serviceWorker.ready;
      await reg.update().catch(() => {});

      const res = await fetch(`${API_BASE}/api/push-test`, {
        method: 'POST',
        credentials: 'include',
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      });
      if (res.ok) return 'ok';
      if (res.status === 404) return 'not_subscribed';
      if (res.status === 410) {
        setSubscribed(false);
        return 'expired';
      }
      if (res.status === 429) return 'too_many';
      return 'error';
    } catch {
      return 'error';
    }
  }

  return { supported, permission, subscribed, loading, subscribe, unsubscribe, sendTest };
}
