// Talks to the local server. Nothing here reaches beyond this computer.

async function request(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Light Table is not responding. Check that it is still running, then try again.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status}).`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  state: () => request('GET', '/api/state'),
  removeFile: (id) => request('DELETE', `/api/files/${id}`),
  clearFiles: () => request('DELETE', '/api/files'),
  createJob: (fileIds, recipe, label) => request('POST', '/api/jobs', { fileIds, recipe, label }),
  cancelJob: (id) => request('POST', `/api/jobs/${id}/cancel`),
  retryJob: (id, fileIds) => request('POST', `/api/jobs/${id}/retry`, { fileIds }),
  reveal: (id) => request('POST', `/api/jobs/${id}/reveal`),
  trial: (fileId, recipe) => request('POST', '/api/trial', { fileId, recipe }),
  savePreset: (name, recipe) => request('POST', '/api/presets', { name, recipe }),
  deletePreset: (id) => request('DELETE', `/api/presets/${id}`),
};

// Uploads one file with byte-level progress. Resolves with { accepted, rejected }.
export function uploadOne(file, url, field, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    form.append(field, file, file.name);
    xhr.open('POST', `${url}${url.includes('?') ? '&' : '?'}name=${encodeURIComponent(file.name)}`);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => onProgress && onProgress(e.loaded);
    xhr.onload = () => {
      const body = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
      if (body.rejected || body.error) return resolve(body.rejected ? body : { accepted: [], rejected: [{ name: file.name, reason: body.error }], error: body.error });
      const err = new Error(`Upload failed (${xhr.status}).`);
      err.retryable = xhr.status >= 500;
      reject(err);
    };
    xhr.onerror = () => {
      const err = new Error('Upload interrupted. Check that Light Table is still running.');
      err.retryable = true;
      reject(err);
    };
    xhr.send(form);
  });
}
