import { useEffect, useState } from 'react';
import { callCodex } from './bridge';

type SharedState = { enabled: boolean; globalEnabled?: boolean; pageBlocked?: boolean; excludedPages?: {scope: 'page' | 'site'; url: string}[]; settings: { model: string; effort: string; serviceTier: string } };
type QueueState = { available?: boolean; counts?: { queued?: number; running?: number; completed?: number; failed?: number } };

export default function CodexPopup() {
  const [state, setState] = useState<SharedState | null>(null);
  const [pageUrl, setPageUrl] = useState('');
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const page = await callCodex('active-page');
        const url = /^https?:\/\//.test(page.url) ? page.url : '';
        const [nextState, nextQueue] = await Promise.all([callCodex(url ? `state?pageUrl=${encodeURIComponent(url)}` : 'state'), callCodex('image-jobs/status', { ids: [] })]);
        if (live) setPageUrl(url);
        if (live) { setState(nextState); setQueue(nextQueue); setError(''); }
      } catch (failure) { if (live) setError(failure instanceof Error ? failure.message : String(failure)); }
      finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1000);
    return () => { live = false; window.clearInterval(timer); };
  }, []);
  const toggle = async () => {
    if (!state || busy) return;
    setBusy(true); setError('');
    try {
      await callCodex('enabled', { enabled: !(state.globalEnabled ?? state.enabled) });
      setState(await callCodex(pageUrl ? `state?pageUrl=${encodeURIComponent(pageUrl)}` : 'state'));
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const retry = async () => {
    setBusy(true); setError('');
    try { setQueue(await callCodex('image-jobs/retry', {})); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const exclusionUrl = (scope: 'page' | 'site') => {
    if (!pageUrl) return '';
    const url = new URL(pageUrl); url.hash = '';
    return scope === 'site' ? url.origin : url.href;
  };
  const isExcluded = (scope: 'page' | 'site') => state?.excludedPages?.some(entry => entry.scope === scope && entry.url === exclusionUrl(scope)) ?? false;
  const toggleExclusion = async (scope: 'page' | 'site') => {
    if (!state || busy || !pageUrl) return;
    setBusy(true); setError('');
    try {
      await callCodex('exclusions', { action: isExcluded(scope) ? 'remove' : 'add', scope, url: pageUrl });
      setState(await callCodex(`state?pageUrl=${encodeURIComponent(pageUrl)}`));
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const globallyEnabled = state?.globalEnabled ?? state?.enabled ?? false;
  const counts = queue?.counts;
  return <main style={{ width: 340, padding: 24, fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif', lineHeight: 1.7, color: '#27352c', background: '#f4f3ef' }}>
    <h1 style={{ fontSize: 21, marginTop: 0 }}>漫画原位翻译</h1>
    <button type="button" role="switch" aria-checked={globallyEnabled} disabled={!state || busy} onClick={toggle}
      style={{ width: '100%', padding: '12px 18px', border: 0, borderRadius: 8, background: globallyEnabled ? '#256247' : '#57615a', color: 'white', cursor: 'pointer', fontSize: 16 }}>
      {busy ? '正在更新…' : !state ? '连接本机 Codex…' : globallyEnabled ? '翻译总开关：已开启' : '翻译总开关：已关闭'}
    </button>
    {pageUrl && <div style={{ marginTop: 12 }}>
      <button type="button" disabled={!state || busy} onClick={() => void toggleExclusion('page')}>{isExcluded('page') ? '恢复此网页自动翻译' : '此网页不自动翻译'}</button>{' '}
      <button type="button" disabled={!state || busy} onClick={() => void toggleExclusion('site')}>{isExcluded('site') ? '恢复此网站自动翻译' : '此网站不自动翻译'}</button>
      <p style={{ fontSize: 12 }}>{state?.pageBlocked ? '当前页面已排除，显示原图。' : '当前页面未排除。'} 网页与网站规则分别保存，两项均解除后才恢复自动翻译。</p>
    </div>}
    <p style={{ fontSize: 13 }}>浏览时立即登记出现的图片。翻页、隐藏或关闭网页后，后台继续处理并保存到 T9；返回原页时显示已保存的译图。</p>
    <p style={{ fontSize: 12, color: '#667168' }}>关闭总开关后停止登记，待处理任务暂停，当前页恢复原图；重新开启后继续队列。</p>
    {counts && <p role="status" style={{ fontSize: 13, padding: 10, borderRadius: 6, background: '#e8ede7' }}>
      全部后台任务：排队 {counts.queued ?? 0} · 处理中 {counts.running ?? 0}<br />
      已完成 {counts.completed ?? 0} · 失败 {counts.failed ?? 0}
      {queue?.available === false && <><br />T9 暂不可用，等待恢复</>}
    </p>}
    {!!counts?.failed && <button type="button" disabled={busy || !state?.enabled} onClick={() => void retry()}>重试失败任务</button>}
    <button type="button" style={{ padding: '9px 0', border: 0, background: 'transparent', color: '#256247', cursor: 'pointer' }}
      onClick={() => void callCodex('open-settings').catch((failure: Error) => setError(failure.message))}>打开统一设置</button>
    {state && <p style={{ fontSize: 11, color: '#667168' }}>{state.settings.model} · {state.settings.effort} · {state.settings.serviceTier === 'fast' ? 'Fast' : state.settings.model.includes('spark') ? 'Spark 原生速度' : 'Standard'}</p>}
    {error && <p role="alert" style={{ color: '#a13d29', fontSize: 12 }}>{error}</p>}
  </main>;
}
