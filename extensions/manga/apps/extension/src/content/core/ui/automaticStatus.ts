import type { DurableImageJob } from "../translation/durableImageJobs";
import {reportAutomaticDiagnostic} from "../automaticDiagnostic";
import type { PhotoState } from '../types';

export function isNoTextMessage(message: string): boolean {
  return /未找到文本|没有.*(?:文本|文字)|未检测到.*(?:文本|文字)|no (?:foreign )?text/i.test(message);
}

export function readableAutomaticStage(stage: string): string {
  if (/预览已撤回|排队|检查翻译设置|获取原图|读取已保存译图|启动图片处理|保存译图|显示译图/.test(stage)) return stage;
  if (/翻译/.test(stage)) return '正在翻译';
  if (/渲染|排版|绘制|清字|擦除|修复|生成|完成|final/i.test(stage)) return '正在生成译图';
  return '正在识别';
}

/** Summarize only the jobs supplied by the current-view projection. */
export function describeAutomaticJobs(jobs: DurableImageJob[], available = true, admitted = 0, preview?: { translated: number; total: number }): { text: string; failed: boolean } | null {
  const connection = jobs.find(job => job.id === 'connection' && !job.imageUrl);
  if (connection) return { text: `后台连接异常 · ${connection.error || '请检查本机服务'}`, failed: true };
  const running = jobs.find(job => job.state === 'running');
  const queued = jobs.filter(job => job.state === 'queued');
  const failures = jobs.filter(job => job.state === 'failed');
  const completed = jobs.filter(job => job.state === 'completed');
  const saved = completed.filter(job => job.cacheKey).length;
  const finished = saved ? `已保存到 T9 · ${saved} 张译图` : completed.length ? `已完成 ${completed.length} 张（无需替换）` : '';
  const mixed = [finished, failures.length ? `另有 ${failures.length} 张上次处理失败` : ''].filter(Boolean).join(' · ');
  const withResults = (text: string) => mixed ? `${text} · ${mixed}` : text;
  if (preview) return { text: withResults(`已显示 ${preview.translated}/${preview.total} 段 · 仍在处理中`), failed: false };
  if (!available) return { text: '后台译图 · T9 暂不可用，等待恢复', failed: true };
  if (running) return { text: withResults(`后台翻译中${running.stage ? ` · ${readableAutomaticStage(running.stage)}` : ''}${queued.length ? ` · 另有 ${queued.length} 张排队` : ''}`), failed: false };
  if (queued.length) {
    const position = Math.min(...queued.map(job => job.position ?? Number.POSITIVE_INFINITY));
    return { text: withResults(`已登记后台 · ${queued.length} 张排队${Number.isFinite(position) ? ` · 队列位置 ${position}` : ''}`), failed: false };
  }
  if (finished) return { text: failures.length ? mixed : finished, failed: false };
  if (failures.length) {
    const failure = failures[0]!;
    const date = failure.updatedAt === undefined ? null : new Date(failure.updatedAt);
    const time = date && !Number.isNaN(date.getTime()) ? date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
    return { text: `${failures.length > 1 ? `${failures.length} 张图片` : ''}上次处理失败${time ? `（${time}）` : ''} · ${failure.error || '可在弹窗中手动重试'}`, failed: true };
  }
  return admitted ? { text: '正在登记后台队列…', failed: false } : null;
}

/** One small status chip for currently visible/nearby images, not the historical queue. */
export class AutomaticImageStatus {
  private host: HTMLDivElement | null = null;

  clear(): void {
    this.host?.remove();
    this.host = null;
  }

  showState(state: PhotoState): void {
    reportAutomaticDiagnostic("pipeline",{status:state.status,stage:state.stageText,error:state.errorText});
    if (state.status === 'running') {
      this.show(`自动译图 · ${readableAutomaticStage(state.stageText)}`, false);
    } else if (state.status === 'error' && !isNoTextMessage(state.errorText)) {
      this.show(`自动译图 · 失败：${state.errorText || '请检查本机服务后重新开关重试'}`, true);
    } else {
      this.clear();
    }
  }

  showJobs(jobs: DurableImageJob[], available = true, admitted = 0, preview?: { translated: number; total: number }): void {
    const summary = describeAutomaticJobs(jobs, available, admitted, preview);
    if (summary) this.show(summary.text, summary.failed);
    else this.clear();
  }

  private show(text: string, failed: boolean): void {
    if (!this.host) {
      this.host = document.createElement('div');
      this.host.className = 'codex-automatic-image-status';
      this.host.setAttribute('role', 'status');
      this.host.style.cssText = 'position:fixed!important;right:14px!important;bottom:14px!important;z-index:2147483646!important;max-width:240px!important;max-height:76px!important;overflow:hidden!important;padding:7px 10px!important;border-radius:7px!important;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif!important;color:#fff!important;box-shadow:0 2px 10px #0002!important;pointer-events:none!important;';
      document.documentElement.appendChild(this.host);
    }
    this.host.style.setProperty('background', failed ? 'rgba(123,52,38,.92)' : 'rgba(37,75,57,.9)', 'important');
    this.host.textContent = text.length > 116 ? `${text.slice(0, 113)}…` : text;
    this.host.title = text;
  }
}
