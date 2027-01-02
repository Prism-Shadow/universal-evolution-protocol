import {useState} from 'react';

export default function BackupPath({path, onDismiss}:{path:string; onDismiss?:()=>void}) {
  const [status,setStatus] = useState('');
  return <div className="backup-path" role="status">
    <span>工作台服务器上的备份文件 <code>{path}</code></span>
    <button type="button" onClick={async()=>{
      try { await navigator.clipboard.writeText(path); setStatus('已复制'); }
      catch { setStatus('请手动复制文件路径'); }
    }}>复制路径</button>
    {status && <small>{status}</small>}
    {onDismiss && <button type="button" onClick={onDismiss}>关闭</button>}
  </div>;
}
