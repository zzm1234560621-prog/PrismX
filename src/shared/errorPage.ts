export const ERROR_PAGE_DATA_PREFIX = 'data:text/html;charset=utf-8,';

export function isErrorPageUrl(url: string | undefined | null): boolean {
  return typeof url === 'string' && url.startsWith('data:text/html');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface LoadErrorSummary {
  title: string;
  detail: string;
  hint: string;
}

export function describeLoadError(errorCode: number, errorDescription: string): LoadErrorSummary {
  const desc = (errorDescription || '').trim();
  if (errorCode === -105 || desc === 'ERR_NAME_NOT_RESOLVED') {
    return {
      title: '找不到服务器 DNS 地址',
      detail: `域名解析失败（${desc || 'ERR_NAME_NOT_RESOLVED'}）`,
      hint: '请检查网址拼写，或确认当前出口节点能正常解析该域名，也可以切换其他国家/节点后点击重新加载。',
    };
  }
  if (errorCode === -106 || desc === 'ERR_INTERNET_DISCONNECTED') {
    return {
      title: '网络连接已断开',
      detail: `当前设备或网络未连通（${desc || 'ERR_INTERNET_DISCONNECTED'}）`,
      hint: '请检查本机网络或代理内核状态后重试。',
    };
  }
  if (
    errorCode === -130 ||
    errorCode === -111 ||
    desc === 'ERR_PROXY_CONNECTION_FAILED' ||
    desc === 'ERR_TUNNEL_CONNECTION_FAILED'
  ) {
    return {
      title: '代理节点连接失败',
      detail: `无法通过当前代理出口建立隧道（${desc || String(errorCode)}）`,
      hint: '当前出口节点可能暂时离线或端口不可达，请点击右上角切换其他节点/国家，或在设置中测速刷新节点列表。',
    };
  }
  if (errorCode === -118 || errorCode === -7 || desc.includes('TIMED_OUT')) {
    return {
      title: '响应超时，未能加载页面',
      detail: `连接出口节点或目标网站超时（${desc || 'ERR_TIMED_OUT'}）`,
      hint: '当前线路延迟过高或节点被目标网站限流/阻断，可点击「重新加载」重试，或切换延迟更低的节点。',
    };
  }
  if (errorCode === -100 || errorCode === -101 || errorCode === -102 || errorCode === -103) {
    return {
      title: '连接被重置或拒绝',
      detail: `网络握手意外中断（${desc || String(errorCode)}）`,
      hint: '目标站点或中间线路主动断开了连接，可尝试重新加载或切换其他国家出口。',
    };
  }
  if (errorCode <= -200 && errorCode >= -217) {
    return {
      title: '安全证书校验未通过',
      detail: `TLS/SSL 证书错误（${desc || String(errorCode)}）`,
      hint: '请检查系统时间是否准确，或确认代理节点未篡改 HTTPS 流量。',
    };
  }
  return {
    title: '无法访问此网站',
    detail: `加载页面失败：${desc || '网络错误'} (${errorCode})`,
    hint: '可点击下方「重新加载」，或在右上角切换其他出口节点后再试。',
  };
}

export function buildLoadErrorPageUrl(
  failedUrl: string,
  errorCode: number,
  errorDescription: string,
  darkTheme: boolean,
): string {
  const safeUrl = (failedUrl || '').trim();
  const canRetryDirectly = /^https?:\/\//i.test(safeUrl);
  const summary = describeLoadError(errorCode, errorDescription);

  const bg = darkTheme ? '#181b20' : '#f8fafc';
  const cardBg = darkTheme ? '#20242c' : '#ffffff';
  const border = darkTheme ? '#2f3542' : '#e2e8f0';
  const text = darkTheme ? '#f1f5f9' : '#0f172a';
  const muted = darkTheme ? '#94a3b8' : '#475569';
  const badgeBg = darkTheme ? 'rgba(248, 113, 113, 0.14)' : 'rgba(239, 68, 68, 0.1)';
  const badgeColor = darkTheme ? '#fca5a5' : '#dc2626';
  const accent = '#3b82f6';

  const retryButton = canRetryDirectly
    ? `<a class="btn" href="${escapeHtml(safeUrl)}">重新加载</a>`
    : `<button class="btn" onclick="location.reload()">重新加载</button>`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="prismx-error-page" content="1" />
<title>${escapeHtml(summary.title)}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:${bg};color:${text};font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px}
  .card{max-width:520px;width:100%;background:${cardBg};border:1px solid ${border};border-radius:14px;padding:28px 26px;box-shadow:0 12px 32px rgba(0,0,0,0.18)}
  .badge{display:inline-block;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;background:${badgeBg};color:${badgeColor};margin-bottom:12px}
  h1{margin:0 0 10px;font-size:20px;font-weight:650}
  .url{font-size:12.5px;color:${muted};word-break:break-all;margin:0 0 12px;padding:8px 10px;border-radius:8px;background:${bg};border:1px solid ${border}}
  p{margin:0 0 14px;font-size:13.5px;line-height:1.6;color:${muted}}
  .actions{display:flex;gap:10px;margin-top:18px}
  .btn{display:inline-flex;align-items:center;justify-content:center;padding:8px 18px;border-radius:8px;background:${accent};color:#fff;font-size:13.5px;font-weight:600;text-decoration:none;border:none;cursor:pointer}
  .btn:hover{filter:brightness(1.08)}
</style>
</head>
<body>
  <main class="card">
    <span class="badge">${escapeHtml(errorDescription || 'ERR_FAILED')} (${Number.isFinite(errorCode) ? errorCode : -1})</span>
    <h1>${escapeHtml(summary.title)}</h1>
    ${safeUrl ? `<div class="url">${escapeHtml(safeUrl)}</div>` : ''}
    <p>${escapeHtml(summary.detail)}</p>
    <p>${escapeHtml(summary.hint)}</p>
    <div class="actions">${retryButton}</div>
  </main>
</body>
</html>`;

  return ERROR_PAGE_DATA_PREFIX + encodeURIComponent(html);
}
