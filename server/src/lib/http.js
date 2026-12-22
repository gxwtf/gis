// 上游请求封装：8s 超时 + 统一 UA + 明确的错误类型。
export const UPSTREAM_TIMEOUT_MS = 8000;
export const UA = 'Mozilla/5.0 (compatible; gx-gis/1.0)';

export class UpstreamError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

export async function fetchUpstream(url, opts = {}) {
  const { timeout = UPSTREAM_TIMEOUT_MS, headers = {}, method = 'GET', body } = opts;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', ...headers },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(timeout),
      redirect: 'follow',
    });
  } catch (err) {
    const reason = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : err?.message;
    throw new UpstreamError(`upstream request failed: ${reason}`, 0);
  }
  return res;
}

export async function fetchJson(url, opts = {}) {
  const res = await fetchUpstream(url, opts);
  if (!res.ok) {
    throw new UpstreamError(`upstream ${res.status} for ${new URL(url).host}`, res.status);
  }
  try {
    return await res.json();
  } catch {
    throw new UpstreamError('upstream returned invalid JSON', res.status);
  }
}

export async function headOk(url, opts = {}) {
  try {
    const res = await fetchUpstream(url, { ...opts, method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}
