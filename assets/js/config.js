/* ==========================================================================
   Public Frontend API Configuration (Non-Sensitive)
   - Set PROD_API_ORIGIN to your deployed Cloudflare Worker URL, e.g.:
       'https://family-tree-api.your-subdomain.workers.dev'
   - When viewing locally on http://localhost or http://127.0.0.1, this
     automatically connects to the local Worker dev server (http://localhost:8787).
   - NEVER place passwords, API keys, or GitHub tokens in this file.
   ========================================================================== */

export const PROD_API_ORIGIN = '';

const isLocalHost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

export const IS_LOCAL_DEV = isLocalHost && !PROD_API_ORIGIN;
export const API_ORIGIN =
  PROD_API_ORIGIN || (isLocalHost ? `http://${window.location.hostname}:8787` : '');

export function apiUrl(path) {
  const base = API_ORIGIN.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${cleanPath}`;
}
