import { useState, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { api, connectLocal, host, maintainLease } from './client';
import Panel from './Panel';
import type { Overview } from './contract';
import './controls.css';

const browserNotice = '已请求在浏览器打开工作台';

function Desktop() {
  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (notice !== browserNotice) return;
    const timer = window.setTimeout(() => setNotice(''), 2800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  async function start() {
    setConnecting(true);
    try {
      await connectLocal();
      location.reload();
    } catch (e) {
      setNotice((e as Error).message);
      setConnecting(false);
    }
  }
  const openBrowser = () => {
    void api('/stack/open-browser', {}).then(() => setNotice(browserNotice),
      (e: Error) => setNotice(e.message));
  };
  const send = useCallback(desktopApi, []);
  return <>
    <App api={send} host={host} Panel={Panel} openBrowser={openBrowser} />
    {(notice || offline) && <aside className="desktop-notice" role="status">
      {notice || '尚未连接本机服务'}
      {offline && <button disabled={connecting} onClick={start}>{connecting ? '连接中…' : '连接本机工作台'}</button>}
      <button aria-label="关闭提示" onClick={() => { setNotice(''); setOffline(false); }}>×</button>
    </aside>}
  </>;
  function desktopApi<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return api<T>(path, body, signal).then(result => {
      if (path === '/canvas/overview' && !signal?.aborted) {
        const {session} = result as Overview;
        const local = host === 'penguin' && !session.configured && !['saved','env'].includes(String(session.source));
        setOffline(local);
        if (session.connected === false && !local) throw new Error('连接已失效，请从原入口重新连接。');
      }
      return result;
    });
  }
}

maintainLease();
createRoot(document.getElementById('root')!).render(<Desktop />);
