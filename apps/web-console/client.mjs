export class ApiError extends Error {
  constructor(message, status = 0, code = null) {
    super(message); this.name = 'ApiError'; this.status = status; this.code = code;
  }
}

export function makeApi(fetcher = (...args) => fetch(...args), keygen = createKey) {
  const unfinished = new Map();
  async function request(path, options = {}) {
    let response;
    try {
      response = await fetcher(path, {
        ...options,
        headers: { Accept: 'application/json', ...(options.headers || {}) },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(18000)
      });
    } catch {
      throw new ApiError('没有收到服务端回执。请保持内容不变，重试会沿用原请求号。');
    }
    let data;
    try { data = await response.json(); }
    catch { throw new ApiError('服务端没有返回可核对的 JSON 回执。', response.ok ? 0 : response.status); }
    if (!response.ok) {
      const msg = typeof data?.message === 'string' ? data.message :
        typeof data?.error?.message === 'string' ? data.error.message :
        typeof data?.error === 'string' ? data.error : '服务端未接受此请求。';
      throw new ApiError(msg, response.status, data?.error?.code ?? data?.code ?? null);
    }
    if (data == null || typeof data !== 'object') throw new ApiError('服务端回执格式不完整。');
    return data;
  }
  async function write(path, payload) {
    const body = JSON.stringify(payload);
    const previous = unfinished.get(path);
    if (previous && previous.body !== body) {
      throw new ApiError('这个操作还有未确认的请求。请先用原内容重试，避免重复提交。');
    }
    const command = previous || { key: keygen(), body };
    unfinished.set(path, command);
    try {
      const receipt = await request(path, {
        method: 'POST', body, headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': command.key
        }
      });
      unfinished.delete(path);
      return receipt;
    } catch (err) {
      if (err.status >= 400 && err.status < 500 && ![408, 425, 429].includes(err.status)) unfinished.delete(path);
      throw err;
    }
  }
  return { get: request, write, hasUnfinished: path => unfinished.has(path) };
}

function createKey() {
  return globalThis.crypto.randomUUID?.() ??
    Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
}

export function draftFromText(text) {
  if (typeof text !== 'string' || text.length > 512000) throw new Error('提案文件请控制在 512 KB 以内。');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('无法解析 JSON，请检查引号、逗号和括号。'); }
  const list = Array.isArray(parsed) ? parsed : parsed?.candidates;
  if (!Array.isArray(list)) throw new Error('请提供候选数组，或包含 candidates 数组的对象。');
  if (list.length > 10) throw new Error('每批只接受 10 个候选，请先删去多余条目。');
  const ids = new Set();
  for (const item of list) {
    if (typeof item?.id !== 'string' || !item.id.trim() || typeof item.title !== 'string' || !item.title.trim()) {
      throw new Error('每个候选都需要非空 id 和 title。');
    }
    if (ids.has(item.id)) throw new Error('候选 ID 不得重复。');
    ids.add(item.id);
  }
  return list;
}

export function safePlayUrl(value, previewOrigin, consoleOrigin) {
  if (typeof value !== 'string' || !value.trim() || typeof previewOrigin !== 'string') return null;
  try {
    const expected = new URL(previewOrigin);
    const url = new URL(value, expected);
    return previewOrigin === expected.origin && expected.origin !== consoleOrigin &&
      url.origin === expected.origin && !url.username && !url.password &&
      (url.protocol === 'http:' || url.protocol === 'https:') && url.pathname.startsWith('/play/assets/') ? url.href : null;
  } catch { return null; }
}
