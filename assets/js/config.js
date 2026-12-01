/* ==========================================================================
   Public Frontend API Configuration (Non-Sensitive)
   - Leave API_ORIGIN as '' for local static preview (uses ./database/*.json).
   - After deploying your Cloudflare Worker, set API_ORIGIN to your Worker URL,
     for example: 'https://family-tree-api.your-subdomain.workers.dev'
   - NEVER place passwords, API keys, or GitHub tokens in this file.
   ========================================================================== */

export const API_ORIGIN = '';

export function apiUrl(path) {
  const base = API_ORIGIN.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${cleanPath}`;
}
