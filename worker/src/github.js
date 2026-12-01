/* ==========================================================================
   Server-Side GitHub Storage Client (Cloudflare Worker)
   - Reads/writes JSON database files & photographs in a PRIVATE GitHub repo.
   - Uses env.GITHUB_TOKEN (Cloudflare Worker Secret) — NEVER exposed to clients.
   - Enforces SHA conflict checking before every commit.
   ========================================================================== */

const GITHUB_API_BASE = 'https://api.github.com';

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUtf8(base64) {
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function buildHeaders(env) {
  if (!env.GITHUB_TOKEN) {
    throw new Error('Server misconfiguration: GITHUB_TOKEN secret is not set.');
  }
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'family-tree-cloudflare-worker',
    'Content-Type': 'application/json',
  };
}

function contentsUrl(env, filePath, withRef = false) {
  const clean = filePath
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const branch = env.GITHUB_DATA_BRANCH || 'main';
  const base = `${GITHUB_API_BASE}/repos/${encodeURIComponent(env.GITHUB_DATA_OWNER)}/${encodeURIComponent(env.GITHUB_DATA_REPO)}/contents/${clean}`;
  return withRef ? `${base}?ref=${encodeURIComponent(branch)}` : base;
}

export async function fetchGitHubJson(env, filePath) {
  const res = await fetch(contentsUrl(env, filePath, true), {
    headers: buildHeaders(env),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `GitHub read failed for ${filePath} (HTTP ${res.status})`);
  }
  const meta = await res.json();
  return {
    data: JSON.parse(base64ToUtf8(meta.content || '')),
    sha: meta.sha,
  };
}

export async function fetchGitHubFileSha(env, filePath) {
  const res = await fetch(contentsUrl(env, filePath, true), {
    headers: buildHeaders(env),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GitHub SHA lookup failed for ${filePath} (HTTP ${res.status})`);
  }
  const meta = await res.json();
  return meta.sha || null;
}

export async function commitGitHubJson(env, filePath, jsonObject, message, expectedSha = null) {
  const remoteSha = await fetchGitHubFileSha(env, filePath);
  if (expectedSha && remoteSha && remoteSha !== expectedSha) {
    const conflictErr = new Error(
      `Update conflict on ${filePath}: newer changes exist in GitHub. Reload and retry.`
    );
    conflictErr.status = 409;
    throw conflictErr;
  }

  const payload = {
    message,
    content: utf8ToBase64(`${JSON.stringify(jsonObject, null, 2)}\n`),
    branch: env.GITHUB_DATA_BRANCH || 'main',
  };
  if (remoteSha) payload.sha = remoteSha;

  const res = await fetch(contentsUrl(env, filePath), {
    method: 'PUT',
    headers: buildHeaders(env),
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const apiErr = new Error(err.message || `GitHub commit failed (HTTP ${res.status})`);
    apiErr.status = res.status;
    throw apiErr;
  }

  const body = await res.json();
  return {
    sha: body.content?.sha || '',
    commitUrl: body.commit?.html_url || '',
  };
}

export async function commitGitHubImage(env, filePath, dataUrl, message) {
  const clean = filePath.replace(/^\/+/, '');
  if (!clean.startsWith('assets/images/') || clean.includes('..')) {
    const err = new Error('Uploaded images must be stored inside assets/images/.');
    err.status = 400;
    throw err;
  }
  const commaIdx = String(dataUrl || '').indexOf(',');
  if (commaIdx === -1) {
    const err = new Error('Invalid image data URL.');
    err.status = 400;
    throw err;
  }

  const remoteSha = await fetchGitHubFileSha(env, clean);
  const payload = {
    message,
    content: dataUrl.slice(commaIdx + 1),
    branch: env.GITHUB_DATA_BRANCH || 'main',
  };
  if (remoteSha) payload.sha = remoteSha;

  const res = await fetch(contentsUrl(env, clean), {
    method: 'PUT',
    headers: buildHeaders(env),
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const apiErr = new Error(err.message || `GitHub image upload failed (HTTP ${res.status})`);
    apiErr.status = res.status;
    throw apiErr;
  }

  const body = await res.json();
  return {
    sha: body.content?.sha || '',
    path: body.content?.path || clean,
  };
}

export async function fetchGitHubCommits(env, limit = 15) {
  const branch = env.GITHUB_DATA_BRANCH || 'main';
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(env.GITHUB_DATA_OWNER)}/${encodeURIComponent(env.GITHUB_DATA_REPO)}/commits?path=database&sha=${encodeURIComponent(branch)}&per_page=${encodeURIComponent(limit)}`;
  const res = await fetch(url, { headers: buildHeaders(env) });
  if (!res.ok) {
    throw new Error(`Failed to fetch GitHub commit history (HTTP ${res.status})`);
  }
  const commits = await res.json();
  if (!Array.isArray(commits)) return [];

  return commits.map((item) => ({
    sha: item.sha || '',
    shortSha: (item.sha || '').slice(0, 7),
    message: item.commit?.message?.split('\n')[0] || '(no commit message)',
    author: item.commit?.author?.name || item.author?.login || 'Unknown',
    date: item.commit?.author?.date || '',
    url: item.html_url || '',
  }));
}
