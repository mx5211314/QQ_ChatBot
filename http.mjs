export class ApiError extends Error {
  constructor(service, status, code = '') {
    super(service + ' 请求失败（HTTP ' + status + (code ? '，code=' + code : '') + '）。');
    this.status = status; this.code = code;
  }
}

export async function requestJson(fetchImpl, service, url, options = {}, timeout = 15000) {
  const response = await fetchImpl(url, { ...options, signal: options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout) });
  let data;
  try { data = await response.json(); }
  catch { throw new ApiError(service, response.status, 'invalid_json'); }
  if (!response.ok) {
    // 只保留状态和错误码，避免把供应商响应中的密钥、正文写入日志。
    const code = String(data?.error?.code ?? data?.code ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    throw new ApiError(service, response.status, code);
  }
  return data;
}
