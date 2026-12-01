/* ==========================================================================
   GitHub REST API Integration Module (GitHub as Sole Persistent Storage)
   - Uses GitHub Contents API v3 for JSON database files & photo uploads.
   - Keeps the Fine-Grained Personal Access Token in memory ONLY (never
     hardcoded, never written to localStorage or sessionStorage).
   - Retrieves current file SHA before every update to prevent overwriting
     newer changes (optimistic concurrency / conflict detection).
   - Classifies network errors, invalid tokens (401/403), missing repo or
     branch (404), and update conflicts (409 / SHA mismatch).
   ========================================================================== */

const CONFIG_STORAGE_KEY = 'family_tree_github_repo_config';
const GITHUB_API_BASE = 'https://api.github.com';

// Strictly in-memory token storage (cleared automatically on page reload)
let inMemoryToken = '';

/**
 * Custom error class with machine-readable code for UI handling.
 */
export class GitHubApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'GitHubApiError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Loads non-sensitive repository coordinates (owner, repo, branch).
 * @returns {{ owner: string, repo: string, branch: string }}
 */
export function loadRepoConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      owner: parsed.owner || '',
      repo: parsed.repo || '',
      branch: parsed.branch || 'main',
    };
  } catch {
    return { owner: '', repo: '', branch: 'main' };
  }
}

/**
 * Saves non-sensitive repository coordinates (never saves any token).
 * @param {{ owner: string, repo: string, branch: string }} config
 */
export function saveRepoConfig({ owner, repo, branch }) {
  const clean = {
    owner: String(owner || '').trim(),
    repo: String(repo || '').trim(),
    branch: String(branch || 'main').trim() || 'main',
  };
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(clean));
  return clean;
}

/**
 * Stores the fine-grained PAT in memory only for the active editing session.
 */
export function setMemoryToken(token) {
  inMemoryToken = String(token || '').trim();
}

export function getMemoryToken() {
  return inMemoryToken;
}

export function hasCredentials(config) {
  return Boolean(config?.owner && config?.repo && config?.branch && inMemoryToken);
}

function assertCredentials(config) {
  if (!config?.owner || !config?.repo || !config?.branch) {
    throw new GitHubApiError(
      'MISSING_CONFIG',
      'Enter your GitHub username, repository name, and branch first.'
    );
  }
  if (!inMemoryToken) {
    throw new GitHubApiError(
      'MISSING_TOKEN',
      'Enter your fine-grained Personal Access Token (kept in memory only).'
    );
  }
}

function buildHeaders() {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${inMemoryToken}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

/**
 * Wrapper around fetch() that classifies network failures and HTTP errors.
 */
async function githubFetch(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        ...buildHeaders(),
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new GitHubApiError(
      'NETWORK_ERROR',
      'Network error: unable to reach GitHub API. Check your internet connection.'
    );
  }

  if (response.ok) {
    return response;
  }

  const body = await response.json().catch(() => ({}));
  const apiMessage = body.message || `HTTP ${response.status}`;

  if (response.status === 401) {
    throw new GitHubApiError(
      'INVALID_TOKEN',
      'Invalid or expired GitHub token (401 Unauthorized). Check your fine-grained PAT.',
      401
    );
  }
  if (response.status === 403) {
    throw new GitHubApiError(
      'FORBIDDEN',
      `Permission denied (403): ensure your token has Contents read/write access to this repository. (${apiMessage})`,
      403
    );
  }
  if (response.status === 404) {
    throw new GitHubApiError(
      'NOT_FOUND',
      `Repository, branch, or file not found (404): ${apiMessage}`,
      404
    );
  }
  if (response.status === 409 || response.status === 422) {
    throw new GitHubApiError(
      'CONFLICT',
      `Update conflict (${response.status}): the file changed on GitHub. Reload from GitHub and try again.`,
      response.status
    );
  }

  throw new GitHubApiError('API_ERROR', `GitHub API error: ${apiMessage}`, response.status);
}

/**
 * UTF-8 safe Base64 encode/decode helpers.
 */
function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary);
}

function base64ToUtf8(base64) {
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function contentsUrl(config, filePath, includeRef = false) {
  const cleanPath = filePath
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const base = `${GITHUB_API_BASE}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${cleanPath}`;
  return includeRef ? `${base}?ref=${encodeURIComponent(config.branch)}` : base;
}

/**
 * Tests repository access, branch existence, and write permissions.
 */
export async function testGitHubConnection(config) {
  assertCredentials(config);

  const repoUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const repoRes = await githubFetch(repoUrl);
  const repoData = await repoRes.json();

  // Verify the configured branch exists
  const branchUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/branches/${encodeURIComponent(config.branch)}`;
  await githubFetch(branchUrl);

  return {
    fullName: repoData.full_name,
    branch: config.branch,
    canPush: Boolean(repoData.permissions?.push),
    isPrivate: Boolean(repoData.private),
  };
}

/**
 * Fetches a JSON file and its current blob SHA directly from GitHub.
 * @returns {Promise<{ data: object, sha: string }>}
 */
export async function fetchJsonFromGitHub(config, filePath) {
  assertCredentials(config);
  const res = await githubFetch(contentsUrl(config, filePath, true), { cache: 'no-store' });
  const meta = await res.json();
  const decoded = base64ToUtf8(meta.content || '');
  return {
    data: JSON.parse(decoded),
    sha: meta.sha,
  };
}

/**
 * Fetches only the latest SHA of a file in the repository (returns null if 404).
 */
export async function fetchFileSha(config, filePath) {
  assertCredentials(config);
  try {
    const res = await githubFetch(contentsUrl(config, filePath, true), { cache: 'no-store' });
    const meta = await res.json();
    return meta.sha || null;
  } catch (error) {
    if (error instanceof GitHubApiError && error.code === 'NOT_FOUND') {
      return null;
    }
    throw error;
  }
}

/**
 * Commits a JSON file directly to GitHub after verifying its latest SHA.
 * Prevents accidental overwriting if another change was pushed since load.
 * @param {{ owner: string, repo: string, branch: string }} config
 * @param {string} filePath
 * @param {object} jsonObject
 * @param {string} commitMessage
 * @param {string|null} [expectedSha]
 * @returns {Promise<{ sha: string, commitUrl: string }>}
 */
export async function commitJsonFile(
  config,
  filePath,
  jsonObject,
  commitMessage,
  expectedSha = null
) {
  assertCredentials(config);

  const remoteSha = await fetchFileSha(config, filePath);

  if (expectedSha && remoteSha && remoteSha !== expectedSha) {
    throw new GitHubApiError(
      'CONFLICT',
      `Update conflict on ${filePath}: newer changes exist on GitHub. Click "Reload from GitHub" to sync before saving.`,
      409
    );
  }

  const payload = {
    message: commitMessage,
    content: utf8ToBase64(`${JSON.stringify(jsonObject, null, 2)}\n`),
    branch: config.branch,
  };
  if (remoteSha) {
    payload.sha = remoteSha;
  }

  const res = await githubFetch(contentsUrl(config, filePath), {
    method: 'PUT',
    body: JSON.stringify(payload),
  });

  const result = await res.json();
  return {
    sha: result.content?.sha || '',
    commitUrl: result.commit?.html_url || '',
  };
}

/**
 * Uploads/updates an image file inside assets/images/ via GitHub Contents API.
 * @param {{ owner: string, repo: string, branch: string }} config
 * @param {string} filePath  Must be inside assets/images/
 * @param {string} dataUrl
 * @param {string} commitMessage
 * @returns {Promise<{ sha: string, path: string }>}
 */
export async function commitImageDataUrl(config, filePath, dataUrl, commitMessage) {
  assertCredentials(config);

  const cleanPath = filePath.replace(/^\/+/, '');
  if (!cleanPath.startsWith('assets/images/')) {
    throw new GitHubApiError('INVALID_PATH', 'Uploaded photos must be saved inside assets/images/.');
  }

  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new GitHubApiError('INVALID_IMAGE', 'Invalid image data format.');
  }

  const remoteSha = await fetchFileSha(config, cleanPath);
  const payload = {
    message: commitMessage,
    content: dataUrl.slice(commaIdx + 1),
    branch: config.branch,
  };
  if (remoteSha) {
    payload.sha = remoteSha;
  }

  const res = await githubFetch(contentsUrl(config, cleanPath), {
    method: 'PUT',
    body: JSON.stringify(payload),
  });

  const result = await res.json();
  return {
    sha: result.content?.sha || '',
    path: result.content?.path || cleanPath,
  };
}

/**
 * Fetches recent GitHub commit history for the /database folder.
 * @param {{ owner: string, repo: string, branch: string }} config
 * @param {number} [limit]
 * @returns {Promise<Array<{ sha: string, shortSha: string, message: string, author: string, date: string, url: string }>>}
 */
export async function fetchDatabaseCommits(config, limit = 15) {
  assertCredentials(config);
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/commits?path=database&sha=${encodeURIComponent(config.branch)}&per_page=${encodeURIComponent(limit)}`;
  const res = await githubFetch(url, { cache: 'no-store' });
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

/**
 * Triggers a clean browser download of a portable JSON file.
 */
export function downloadJsonFile(filename, dataObject) {
  const blob = new Blob([`${JSON.stringify(dataObject, null, 2)}\n`], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
