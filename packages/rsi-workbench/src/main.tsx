import { useState, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import App, { formatSessionError, isRecoverableLocalOffline, sanitizeSessionError } from './App';
import { api, connectLocal, host, maintainLease, shouldMaintainLocalLease } from './client';
import { sanitizeDiagnosticError } from './penguinDispatch';
import Panel from './Panel';
import type { Overview } from './contract';
import './controls.css';

const browserNotice = '已请求在浏览器打开工作台';
const lease = maintainLease();

function Desktop() {
  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [offline, setOffline] = useState(false);
  const [offlineNotice, setOfflineNotice] = useState('尚未连接本机服务');
  useEffect(() => {
    if (notice !== browserNotice) return;
    const timer = window.setTimeout(() => setNotice(''), 2800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  async function start() {
    if (connecting) return;
    setConnectError('');
    setNotice('');
    setConnecting(true);
    try {
      await connectLocal();
      location.reload();
    } catch (e) {
      setConnectError(`连接失败：${sanitizeDiagnosticError(e instanceof Error ? e.message : e)}`);
      setConnecting(false);
    }
  }
  const openBrowser = () => {
    void api('/stack/open-browser', {}).then(() => setNotice(browserNotice),
      (e: Error) => setNotice(e.message));
  };
  const send = useCallback(desktopApi, []);
  return <>
    <App api={send} host={host} Panel={Panel} openBrowser={openBrowser}
      onConnectLocal={host === 'penguin' ? start : undefined} connectingLocal={connecting} connectError={connectError} />
    {(connectError || notice || offline) && <aside className="desktop-notice" role="status">
      {connectError || notice || offlineNotice}
      {(offline || connectError) && <button disabled={connecting} onClick={start}>{connecting ? '连接中…' : '连接本机工作台'}</button>}
      <button aria-label="关闭提示" onClick={() => { setNotice(''); setConnectError(''); setOffline(false); }}>×</button>
    </aside>}
  </>;
  function desktopApi<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return api<T>(path, body, signal).then(result => {
      if (path === '/canvas/overview' && !signal?.aborted) {
        const {session} = result as Overview;
        lease.setActive(shouldMaintainLocalLease(host, session));
        const local = isRecoverableLocalOffline(host, session);
        setOffline(local);
        if (!local) setConnectError('');
        if (local) {
          const detail = session.source === 'local_handoff' && session.connected === false
            ? sanitizeSessionError(session.error)
            : null;
          setOfflineNotice(
            session.source === 'local_handoff' && session.connected === false
              ? (detail ? `本机工作台服务暂不可达：${detail}` : '本机服务已停止或暂不可达')
              : '尚未连接本机服务',
          );
        }
        if (session.connected === false && !local) throw new Error(formatSessionError(session));
      }
      return result;
    });
  }
}

createRoot(document.getElementById('root')!).render(<Desktop />);
