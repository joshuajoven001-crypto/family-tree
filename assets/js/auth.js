/* ==========================================================================
   Authentication & Session Client (Prepared for Secure Backend Integration)
   - Zero hardcoded credentials and zero client-side password verification.
   - Uses cookie-based server sessions (credentials: 'include') — never stores
     passwords or auth tokens in localStorage.
   - Supports two roles:
       * 'admin'  -> System Administrator (./admin.html)
       * 'member' -> Family Member        (./my-account.html)
   - Manages session expiration checks and automatic redirect on expiry.
   ========================================================================== */

import { API_ORIGIN, IS_LOCAL_DEV } from './config.js';

export const ROLES = Object.freeze({
  ADMIN: 'admin',
  MEMBER: 'member',
});

export const ACCOUNT_STATUS = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  APPROVED: 'approved',
  DISABLED: 'disabled',
  REJECTED: 'rejected',
});

/**
 * Returns true if the authenticated user is approved to access private family features.
 */
export function isAccountApproved(user) {
  if (!user) return false;
  if (user.role === ROLES.ADMIN) return true;
  const status = String(user.status || '').toLowerCase();
  return status === ACCOUNT_STATUS.ACTIVE || status === ACCOUNT_STATUS.APPROVED;
}

export const ROLE_LABELS = Object.freeze({
  [ROLES.ADMIN]: 'System Administrator',
  [ROLES.MEMBER]: 'Family Member',
});

export const DASHBOARD_BY_ROLE = Object.freeze({
  [ROLES.ADMIN]: './admin.html',
  [ROLES.MEMBER]: './my-account.html',
});

/**
 * Configure your backend authentication API base URL here (or via window.FAMILY_AUTH_API_BASE).
 * Expected endpoints:
 *   POST {base}/login           { username, password } -> { user: { id, username, displayName, role, memberId? }, expiresAt }
 *   POST {base}/register        { fullName, username, email, password } -> { message }
 *   POST {base}/forgot-password { identifier } -> { message }
 *   POST {base}/logout          -> { ok: true }
 *   GET  {base}/session         -> { authenticated: boolean, user?: {...}, expiresAt?: string }
 */
export function getAuthApiBase() {
  if (typeof window !== 'undefined' && window.FAMILY_AUTH_API_BASE) {
    return String(window.FAMILY_AUTH_API_BASE).replace(/\/+$/, '');
  }
  const origin = API_ORIGIN.replace(/\/+$/, '');
  return `${origin}/api/auth`;
}

export class AuthApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'AuthApiError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Resolves a page URL relative to the /pages/ directory regardless of current depth.
 */
export function resolvePageUrl(pageFilename) {
  const inPagesDir = window.location.pathname.includes('/pages/');
  return inPagesDir ? `./${pageFilename}` : `./pages/${pageFilename}`;
}

/**
 * Returns the dashboard URL for a given role.
 */
export function getDashboardUrlForRole(role) {
  if (role === ROLES.ADMIN) return resolvePageUrl('admin.html');
  if (role === ROLES.MEMBER) return resolvePageUrl('my-account.html');
  return resolvePageUrl('login.html');
}

/**
 * Internal fetch wrapper configured for secure HttpOnly cookie sessions.
 */
async function authFetch(endpoint, options = {}) {
  const url = `${getAuthApiBase()}${endpoint}`;
  let response;

  try {
    response = await fetch(url, {
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    });
  } catch {
    const detail = IS_LOCAL_DEV
      ? `Unable to reach the local authentication server at ${API_ORIGIN}. Start it with "node worker/dev-server.mjs".`
      : 'Unable to reach the authentication server. Check your network or backend configuration.';
    throw new AuthApiError('NETWORK_ERROR', detail);
  }

  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const body = isJson ? await response.json().catch(() => ({})) : {};

  if (!response.ok) {
    if (response.status === 404 || (!isJson && response.status >= 400)) {
      throw new AuthApiError(
        'BACKEND_NOT_CONFIGURED',
        'Authentication backend is not connected yet. Connect your server API at /api/auth to sign in.',
        response.status
      );
    }
    if (response.status === 401) {
      throw new AuthApiError(
        'UNAUTHORIZED',
        body.message || 'Invalid username or password.',
        401
      );
    }
    if (response.status === 403) {
      throw new AuthApiError(
        'FORBIDDEN',
        body.message || 'Your account does not have permission to access this area.',
        403
      );
    }
    if (response.status === 409) {
      throw new AuthApiError(
        'CONFLICT',
        body.message || 'An account with that username or email already exists.',
        409
      );
    }
    if (response.status === 429) {
      throw new AuthApiError(
        'RATE_LIMITED',
        body.message || 'Too many attempts. Please wait a moment and try again.',
        429
      );
    }
    throw new AuthApiError(
      'AUTH_ERROR',
      body.message || `Authentication request failed (HTTP ${response.status}).`,
      response.status
    );
  }

  if (!isJson) {
    throw new AuthApiError(
      'BACKEND_NOT_CONFIGURED',
      'Authentication backend is not connected yet. Connect your server API at /api/auth to sign in.',
      response.status
    );
  }

  return body;
}

/**
 * Authenticates a user via the backend API and returns { user, expiresAt }.
 */
export async function login({ username, password }) {
  return authFetch('/login', {
    method: 'POST',
    body: JSON.stringify({
      username: String(username || '').trim(),
      password: String(password || ''),
    }),
  });
}

/**
 * Registers a new Family Member account via the backend API.
 * Role assignment is enforced server-side (never trusted from the client).
 */
export async function registerAccount({ fullName, username, email, password }) {
  return authFetch('/register', {
    method: 'POST',
    body: JSON.stringify({
      fullName: String(fullName || '').trim(),
      username: String(username || '').trim(),
      email: String(email || '').trim(),
      password: String(password || ''),
    }),
  });
}

/**
 * Requests a password reset email/link via the backend API.
 */
export async function requestPasswordReset({ identifier }) {
  return authFetch('/forgot-password', {
    method: 'POST',
    body: JSON.stringify({
      identifier: String(identifier || '').trim(),
    }),
  });
}

/**
 * Completes a password reset using the single-use token emailed to the user.
 */
export async function completePasswordReset({ token, newPassword }) {
  return authFetch('/reset-password', {
    method: 'POST',
    body: JSON.stringify({
      token: String(token || '').trim(),
      newPassword: String(newPassword || ''),
    }),
  });
}

/**
 * Changes the signed-in user's password via the backend API.
 */
export async function changePassword({ currentPassword, newPassword }) {
  return authFetch('/change-password', {
    method: 'POST',
    body: JSON.stringify({
      currentPassword: String(currentPassword || ''),
      newPassword: String(newPassword || ''),
    }),
  });
}

/**
 * Ends the active server session and redirects to login.html.
 */
export async function logout({ reason = 'logout' } = {}) {
  try {
    await authFetch('/logout', { method: 'POST' });
  } catch {
    // Redirect even if server session already expired or backend is offline
  }
  window.location.href = `${resolvePageUrl('login.html')}?reason=${encodeURIComponent(reason)}`;
}

/**
 * Fetches the current authenticated session from the backend.
 * Returns { authenticated: false, backendUnavailable?: boolean } if not signed in.
 */
export async function fetchCurrentSession() {
  try {
    const data = await authFetch('/session', { method: 'GET', cache: 'no-store' });
    if (data?.authenticated && data?.user?.role) {
      return {
        authenticated: true,
        user: data.user,
        expiresAt: data.expiresAt || null,
      };
    }
    return { authenticated: false };
  } catch (error) {
    if (
      error instanceof AuthApiError &&
      (error.code === 'BACKEND_NOT_CONFIGURED' || error.code === 'NETWORK_ERROR')
    ) {
      return { authenticated: false, backendUnavailable: true };
    }
    return { authenticated: false };
  }
}

/**
 * Monitors session expiration and redirects to login.html?reason=expired when expired.
 * @param {string|number|null} expiresAt ISO timestamp or epoch ms from backend
 * @param {{ onTick?: (remainingMs: number) => void, onExpired?: () => void }} [callbacks]
 * @returns {() => void} cleanup function
 */
export function startSessionExpirationWatcher(expiresAt, { onTick, onExpired } = {}) {
  if (!expiresAt) return () => {};

  const expiryMs = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (Number.isNaN(expiryMs)) return () => {};

  let expiredHandled = false;

  const check = () => {
    const remaining = expiryMs - Date.now();
    if (remaining <= 0 && !expiredHandled) {
      expiredHandled = true;
      clearInterval(timerId);
      if (onExpired) {
        onExpired();
      } else {
        logout({ reason: 'expired' });
      }
      return;
    }
    if (onTick) onTick(Math.max(0, remaining));
  };

  check();
  const timerId = window.setInterval(check, 1000);

  const onVisibility = () => {
    if (document.visibilityState === 'visible') check();
  };
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    clearInterval(timerId);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

/**
 * Formats remaining session milliseconds into mm:ss or hh:mm:ss.
 */
export function formatRemainingTime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/**
 * Attaches accessible show/hide password behavior to all [data-password-toggle] buttons.
 */
export function initPasswordToggles(root = document) {
  root.querySelectorAll('[data-password-toggle]').forEach((btn) => {
    const targetId = btn.getAttribute('aria-controls');
    const input = targetId ? document.getElementById(targetId) : null;
    if (!input) return;

    btn.addEventListener('click', () => {
      const revealing = input.type === 'password';
      input.type = revealing ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(revealing));
      btn.setAttribute('aria-label', revealing ? 'Hide password' : 'Show password');
      btn.classList.toggle('is-visible', revealing);
    });
  });
}
