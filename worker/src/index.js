/* ==========================================================================
   Family Tree Secure Backend — Cloudflare Worker + D1 + Private GitHub Repo
   - PBKDF2-SHA256 password hashing & constant-time verification
   - D1-backed HttpOnly, Secure, SameSite=None session cookies with expiration
   - D1-backed login rate limiting (5 attempts / 15 min lockout)
   - Role-based access control ('admin' vs approved 'member')
   - Secure one-time initial System Administrator bootstrap endpoint
   - Server-side GitHub storage using env.GITHUB_TOKEN Worker secret
   ========================================================================== */

import {
  hashPassword,
  verifyPassword,
  generateRandomToken,
  sha256Hex,
  timingSafeEqual,
} from './crypto.js';
import {
  fetchGitHubJson,
  commitGitHubJson,
  commitGitHubImage,
  fetchGitHubCommits,
} from './github.js';

const SESSION_COOKIE_NAME = 'family_session';
const MAX_LOGIN_ATTEMPTS = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const ALLOWED_DATA_FILES = new Set([
  'members.json',
  'relationships.json',
  'settings.json',
  'gallery.json',
]);
const ALLOWED_WRITE_PATHS = new Set([
  'database/members.json',
  'database/relationships.json',
  'database/settings.json',
  'database/gallery.json',
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      const response = await routeRequest(request, env, url);
      return withCors(response, corsHeaders);
    } catch (error) {
      const status = error.status || 500;
      const message =
        status >= 500 ? 'Internal server error.' : error.message || 'Request failed.';
      return withCors(jsonResponse({ message }, status), corsHeaders);
    }
  },
};

/* ==========================================================================
   Router
   ========================================================================== */

async function routeRequest(request, env, url) {
  const { pathname } = url;
  const method = request.method;

  // --- Auth Endpoints ---
  if (pathname === '/api/auth/setup-admin' && method === 'POST') {
    return handleSetupInitialAdmin(request, env);
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    return handleLogin(request, env);
  }
  if (pathname === '/api/auth/register' && method === 'POST') {
    return handleRegister(request, env);
  }
  if (pathname === '/api/auth/forgot-password' && method === 'POST') {
    return handleForgotPassword(request, env);
  }
  if (pathname === '/api/auth/reset-password' && method === 'POST') {
    return handleResetPassword(request, env);
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    return handleLogout(request, env);
  }
  if (pathname === '/api/auth/session' && method === 'GET') {
    return handleGetSession(request, env);
  }
  if (pathname === '/api/auth/change-password' && method === 'POST') {
    return handleChangePassword(request, env);
  }

  // --- Protected Private GitHub Data Read (Approved Members + Admins) ---
  if (pathname.startsWith('/api/family/data/') && method === 'GET') {
    const filename = pathname.replace('/api/family/data/', '');
    return handleProtectedDataRead(request, env, filename);
  }

  // --- System Administrator Data & GitHub Storage Endpoints ---
  if (pathname === '/api/family/database' && method === 'PUT') {
    return handleAdminDatabaseWrite(request, env);
  }
  if (pathname === '/api/family/uploads' && method === 'POST') {
    return handleAdminImageUpload(request, env);
  }
  if (pathname === '/api/family/commits' && method === 'GET') {
    return handleAdminCommits(request, env, url);
  }

  // --- System Administrator User Management Endpoints ---
  if (pathname === '/api/admin/users' && method === 'GET') {
    return handleAdminListUsers(request, env);
  }
  if (pathname === '/api/admin/users' && method === 'POST') {
    return handleAdminCreateUser(request, env);
  }
  const userMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)(?:\/(approve|reject|status|reset-password))?$/);
  if (userMatch) {
    const userId = decodeURIComponent(userMatch[1]);
    const action = userMatch[2] || '';
    if (!action && method === 'PATCH') return handleAdminUpdateUser(request, env, userId);
    if (action === 'approve' && method === 'POST') return handleAdminApproveUser(request, env, userId);
    if (action === 'reject' && method === 'POST') return handleAdminRejectUser(request, env, userId);
    if (action === 'status' && method === 'PATCH') return handleAdminToggleStatus(request, env, userId);
    if (action === 'reset-password' && method === 'POST') return handleAdminResetPassword(request, env, userId);
  }
  if (pathname === '/api/admin/photo-categories' && method === 'POST') {
    return handleAdminAddPhotoCategory(request, env);
  }
  const catItemMatch = pathname.match(/^\/api\/admin\/photo-categories\/([^/]+)$/);
  if (catItemMatch && method === 'PATCH') {
    return handleAdminRenamePhotoCategory(request, env, decodeURIComponent(catItemMatch[1]));
  }
  if (catItemMatch && method === 'DELETE') {
    return handleAdminDeletePhotoCategory(request, env, decodeURIComponent(catItemMatch[1]));
  }

  // --- Approved Family Member Endpoints ---
  if (pathname === '/api/member/profile' && method === 'PATCH') {
    return handleMemberUpdateOwnProfile(request, env);
  }
  if (pathname === '/api/member/members' && method === 'GET') {
    return handleMemberListOwnFamily(request, env);
  }
  if (pathname === '/api/member/members' && method === 'POST') {
    return handleMemberCreateFamilyMember(request, env);
  }
  const memberEditMatch = pathname.match(/^\/api\/member\/members\/([^/]+)$/);
  if (memberEditMatch && method === 'PATCH') {
    return handleMemberUpdateFamilyMember(request, env, decodeURIComponent(memberEditMatch[1]));
  }
  if (memberEditMatch && method === 'DELETE') {
    return handleMemberDeleteFamilyMember(request, env, decodeURIComponent(memberEditMatch[1]));
  }
  if (pathname === '/api/member/photo-submissions' && method === 'POST') {
    return handleMemberSubmitPhoto(request, env);
  }
  if (pathname === '/api/member/photos' && method === 'GET') {
    return handleMemberListOwnPhotos(request, env);
  }
  const photoEditMatch = pathname.match(/^\/api\/member\/photos\/([^/]+)$/);
  if (photoEditMatch && method === 'PATCH') {
    return handleMemberUpdatePhoto(request, env, decodeURIComponent(photoEditMatch[1]));
  }
  if (photoEditMatch && method === 'DELETE') {
    return handleMemberDeletePhoto(request, env, decodeURIComponent(photoEditMatch[1]));
  }
  if (pathname === '/api/member/correction-requests' && method === 'POST') {
    return handleMemberCorrectionRequest(request, env);
  }

  return jsonResponse({ message: 'Not found' }, 404);
}

/* ==========================================================================
   Auth & Session Handlers
   ========================================================================== */

/**
 * One-time bootstrap endpoint to create the first System Administrator.
 * Permanently locks itself once any admin exists in D1.
 */
async function handleSetupInitialAdmin(request, env) {
  const setupSecret = env.INITIAL_ADMIN_SETUP_SECRET;
  const providedSecret = request.headers.get('X-Setup-Secret') || '';

  if (!setupSecret || !timingSafeEqual(providedSecret, setupSecret)) {
    return jsonResponse({ message: 'Forbidden' }, 403);
  }

  const existingAdmin = await env.DB.prepare(
    "SELECT id FROM users WHERE role = 'admin' LIMIT 1"
  ).first();
  if (existingAdmin) {
    return jsonResponse(
      { message: 'Initial System Administrator already exists. Setup endpoint is locked.' },
      403
    );
  }

  const body = await readJson(request);
  const { fullName, username, email, password } = body;
  if (!fullName || !isValidUsername(username) || !isValidEmail(email) || !isStrongPassword(password)) {
    return jsonResponse(
      { message: 'Provide valid fullName, username (3-30 chars), email, and strong password (8+ chars with letters & numbers).' },
      400
    );
  }

  const { hash, salt } = await hashPassword(password);
  const now = new Date().toISOString();
  const id = `usr-${generateRandomToken(8)}`;

  await env.DB.prepare(
    `INSERT INTO users (id, full_name, username, email, password_hash, password_salt, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`
  )
    .bind(id, fullName.trim(), username.trim(), email.trim().toLowerCase(), hash, salt, now, now)
    .run();

  return jsonResponse({ message: 'Initial System Administrator created.', userId: id }, 201);
}

async function handleLogin(request, env) {
  const body = await readJson(request);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');

  if (!username || !password) {
    return jsonResponse({ message: 'Username and password are required.' }, 400);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateKey = `${ip}:${username.toLowerCase()}`;
  const rateCheck = await checkLoginRateLimit(env, rateKey);
  if (rateCheck.blocked) {
    return jsonResponse(
      { message: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.' },
      429
    );
  }

  const user = await env.DB.prepare(
    'SELECT * FROM users WHERE username = ? OR email = ? LIMIT 1'
  )
    .bind(username, username.toLowerCase())
    .first();

  const validPw = user
    ? await verifyPassword(password, user.password_hash, user.password_salt)
    : false;

  if (!user || !validPw) {
    await recordFailedLogin(env, rateKey);
    return jsonResponse({ message: 'Invalid username or password.' }, 401);
  }

  if (user.status === 'pending') {
    return jsonResponse(
      { message: 'Your account is pending System Administrator approval.' },
      403
    );
  }
  if (user.status === 'disabled' || user.status === 'rejected') {
    return jsonResponse(
      { message: 'This account is disabled. Contact a System Administrator.' },
      403
    );
  }

  await clearLoginRateLimit(env, rateKey);

  const ttlHours = Math.max(1, Number(env.SESSION_TTL_HOURS) || 12);
  const rawToken = generateRandomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000).toISOString();
  const sessionId = `ses-${generateRandomToken(8)}`;

  await env.DB.prepare(
    `INSERT INTO sessions (id, token_hash, user_id, expires_at, created_at, ip_address, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      sessionId,
      tokenHash,
      user.id,
      expiresAt,
      now.toISOString(),
      ip,
      (request.headers.get('User-Agent') || '').slice(0, 200)
    )
    .run();

  const res = jsonResponse({
    user: sanitizeUser(user),
    expiresAt,
  });
  res.headers.set('Set-Cookie', buildSessionCookie(rawToken, ttlHours * 3600, env));
  return res;
}

async function handleRegister(request, env) {
  const body = await readJson(request);
  const fullName = String(body.fullName || '').trim();
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');

  if (!fullName || !isValidUsername(username) || !isValidEmail(email) || !isStrongPassword(password)) {
    return jsonResponse(
      { message: 'Please provide valid name, username (3-30 chars), email, and strong password.' },
      400
    );
  }

  const existing = await env.DB.prepare(
    'SELECT id FROM users WHERE username = ? OR email = ? LIMIT 1'
  )
    .bind(username, email)
    .first();

  if (existing) {
    return jsonResponse({ message: 'An account with that username or email already exists.' }, 409);
  }

  const { hash, salt } = await hashPassword(password);
  const now = new Date().toISOString();
  const id = `usr-${generateRandomToken(8)}`;

  // Server-enforced role='member' and status='pending' (requires admin approval)
  await env.DB.prepare(
    `INSERT INTO users (id, full_name, username, email, password_hash, password_salt, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'member', 'pending', ?, ?)`
  )
    .bind(id, fullName, username, email, hash, salt, now, now)
    .run();

  return jsonResponse(
    {
      message:
        'Registration submitted! A System Administrator must approve your account before you can sign in.',
    },
    201
  );
}

async function handleForgotPassword(request, env) {
  const body = await readJson(request);
  const identifier = String(body.identifier || '').trim();
  if (!identifier) {
    return jsonResponse({ message: 'Enter your username or email address.' }, 400);
  }

  const user = await env.DB.prepare(
    "SELECT id, email FROM users WHERE (username = ? OR email = ?) AND status = 'active' LIMIT 1"
  )
    .bind(identifier, identifier.toLowerCase())
    .first();

  if (user) {
    const rawResetToken = generateRandomToken(32);
    const tokenHash = await sha256Hex(rawResetToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString(); // 30 minutes

    await env.DB.prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(`rst-${generateRandomToken(8)}`, user.id, tokenHash, expiresAt, now.toISOString())
      .run();
    // Hook: connect your transactional email provider (e.g. Resend / Postmark / MailChannels)
    // here to email rawResetToken to user.email. Never return rawResetToken in the HTTP response.
  }

  // Always return a generic message to prevent account enumeration
  return jsonResponse({
    message:
      'If an active account matches that username or email, password reset instructions have been sent.',
  });
}

async function handleResetPassword(request, env) {
  const body = await readJson(request);
  const token = String(body.token || '').trim();
  const newPassword = String(body.newPassword || '');

  if (!token || !isStrongPassword(newPassword)) {
    return jsonResponse({ message: 'Valid reset token and strong new password are required.' }, 400);
  }

  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  const resetRow = await env.DB.prepare(
    'SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? LIMIT 1'
  )
    .bind(tokenHash, nowIso)
    .first();

  if (!resetRow) {
    return jsonResponse({ message: 'Reset token is invalid or has expired.' }, 400);
  }

  const { hash, salt } = await hashPassword(newPassword);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?')
      .bind(hash, salt, nowIso, resetRow.user_id),
    env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE id = ?').bind(nowIso, resetRow.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(resetRow.user_id),
  ]);

  return jsonResponse({ message: 'Password has been reset. You can now sign in.' });
}

async function handleChangePassword(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const currentPassword = String(body.currentPassword || '');
  const newPassword = String(body.newPassword || '');

  if (!isStrongPassword(newPassword)) {
    return jsonResponse(
      { message: 'New password must be at least 8 characters with letters and numbers.' },
      400
    );
  }

  const valid = await verifyPassword(currentPassword, auth.user.password_hash, auth.user.password_salt);
  if (!valid) {
    return jsonResponse({ message: 'Current password is incorrect.' }, 401);
  }

  const { hash, salt } = await hashPassword(newPassword);
  const now = new Date().toISOString();
  await env.DB.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?'
  )
    .bind(hash, salt, now, auth.user.id)
    .run();

  return jsonResponse({ message: 'Your password has been updated.' });
}

async function handleLogout(request, env) {
  const rawToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (rawToken) {
    const tokenHash = await sha256Hex(rawToken);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  const res = jsonResponse({ ok: true });
  res.headers.set('Set-Cookie', buildSessionCookie('', 0, env));
  return res;
}

async function handleGetSession(request, env) {
  const auth = await resolveSession(request, env);
  if (!auth) {
    return jsonResponse({ authenticated: false });
  }
  return jsonResponse({
    authenticated: true,
    user: sanitizeUser(auth.user),
    expiresAt: auth.session.expires_at,
  });
}

/* ==========================================================================
   Protected Private GitHub Data & Admin Endpoints
   ========================================================================== */

async function handleProtectedDataRead(request, env, filename) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  if (!ALLOWED_DATA_FILES.has(filename)) {
    return jsonResponse({ message: 'Invalid data file requested.' }, 400);
  }

  const { data, sha } = await fetchGitHubJson(env, `database/${filename}`);
  return jsonResponse({ data, sha });
}

async function handleAdminDatabaseWrite(request, env) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const { filePath, data, message, expectedSha } = body;
  if (!ALLOWED_WRITE_PATHS.has(filePath) || !data || typeof data !== 'object') {
    return jsonResponse({ message: 'Invalid database file path or payload.' }, 400);
  }

  const commitMsg = `${message || `Update ${filePath}`} (by @${auth.user.username})`;
  const res = await commitGitHubJson(env, filePath, data, commitMsg, expectedSha || null);
  return jsonResponse(res);
}

async function handleAdminImageUpload(request, env) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const { filePath, dataUrl, message } = body;
  const res = await commitGitHubImage(
    env,
    filePath,
    dataUrl,
    `${message || 'Upload image'} (by @${auth.user.username})`
  );
  return jsonResponse(res, 201);
}

async function handleAdminCommits(request, env, url) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const limit = Math.min(30, Math.max(1, Number(url.searchParams.get('limit')) || 15));
  const commits = await fetchGitHubCommits(env, limit);
  return jsonResponse({ commits });
}

/* ==========================================================================
   System Administrator User Management Endpoints
   ========================================================================== */

async function handleAdminListUsers(request, env) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const { results } = await env.DB.prepare(
    'SELECT id, full_name, username, email, role, status, linked_member_id, created_at FROM users ORDER BY created_at DESC'
  ).all();

  return jsonResponse({ users: (results || []).map(sanitizeUser) });
}

async function handleAdminCreateUser(request, env) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const fullName = String(body.fullName || '').trim();
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const role = body.role === 'admin' ? 'admin' : 'member';
  const linkedMemberId = body.linkedMemberId || null;
  const password = String(body.password || '');

  if (!fullName || !isValidUsername(username) || !isValidEmail(email) || !isStrongPassword(password)) {
    return jsonResponse({ message: 'Invalid account details or weak password.' }, 400);
  }

  const existing = await env.DB.prepare(
    'SELECT id FROM users WHERE username = ? OR email = ? LIMIT 1'
  )
    .bind(username, email)
    .first();
  if (existing) {
    return jsonResponse({ message: 'Username or email already exists.' }, 409);
  }

  const { hash, salt } = await hashPassword(password);
  const now = new Date().toISOString();
  const id = `usr-${generateRandomToken(8)}`;

  await env.DB.prepare(
    `INSERT INTO users (id, full_name, username, email, password_hash, password_salt, role, status, linked_member_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
  )
    .bind(id, fullName, username, email, hash, salt, role, linkedMemberId, now, now)
    .run();

  return jsonResponse({ id, message: 'User account created.' }, 201);
}

async function handleAdminUpdateUser(request, env, userId) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const fullName = String(body.fullName || '').trim();
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const role = body.role === 'admin' ? 'admin' : 'member';

  if (!fullName || !isValidUsername(username) || !isValidEmail(email)) {
    return jsonResponse({ message: 'Valid fullName, username, and email are required.' }, 400);
  }
  if (userId === auth.user.id && role !== 'admin') {
    return jsonResponse({ message: 'You cannot remove your own System Administrator role.' }, 400);
  }

  const conflict = await env.DB.prepare(
    'SELECT id FROM users WHERE (username = ? OR email = ?) AND id != ? LIMIT 1'
  )
    .bind(username, email, userId)
    .first();
  if (conflict) {
    return jsonResponse({ message: 'Another account already uses that username or email.' }, 409);
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE users SET full_name = ?, username = ?, email = ?, role = ?, linked_member_id = ?, updated_at = ?
     WHERE id = ?`
  )
    .bind(fullName, username, email, role, body.linkedMemberId || null, now, userId)
    .run();

  return jsonResponse({ message: 'Account updated.' });
}

async function handleAdminApproveUser(request, env, userId) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  await env.DB.prepare("UPDATE users SET status = 'active', updated_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), userId)
    .run();
  return jsonResponse({ message: 'Registration approved.' });
}

async function handleAdminRejectUser(request, env, userId) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  await env.DB.batch([
    env.DB.prepare("UPDATE users SET status = 'rejected', updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), userId),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
  ]);
  return jsonResponse({ message: 'Registration rejected.' });
}

async function handleAdminToggleStatus(request, env, userId) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  if (userId === auth.user.id) {
    return jsonResponse({ message: 'You cannot disable your own administrator account.' }, 400);
  }

  const body = await readJson(request);
  const nextStatus = body.status === 'disabled' ? 'disabled' : 'active';
  const stmts = [
    env.DB.prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?').bind(
      nextStatus,
      new Date().toISOString(),
      userId
    ),
  ];
  if (nextStatus === 'disabled') {
    stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId));
  }
  await env.DB.batch(stmts);

  return jsonResponse({ message: `Account is now ${nextStatus}.` });
}

async function handleAdminResetPassword(request, env, userId) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const target = await env.DB.prepare('SELECT id, email FROM users WHERE id = ? LIMIT 1')
    .bind(userId)
    .first();
  if (!target) return jsonResponse({ message: 'User not found.' }, 404);

  const rawToken = generateRandomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();

  await env.DB.prepare(
    'INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(`rst-${generateRandomToken(8)}`, target.id, tokenHash, expiresAt, now.toISOString())
    .run();

  return jsonResponse({ message: 'Password reset initiated.' });
}

/* ==========================================================================
   Approved Family Member Endpoints (Own Profile, Photos, Corrections)
   ========================================================================== */

async function handleMemberUpdateOwnProfile(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const now = new Date().toISOString();

  // Update email on own user record if valid
  if (body.email && isValidEmail(body.email)) {
    await env.DB.prepare('UPDATE users SET email = ?, updated_at = ? WHERE id = ?')
      .bind(body.email.trim().toLowerCase(), now, auth.user.id)
      .run();
  }

  // Only allow updating own linked member profile's permitted fields
  if (auth.user.linked_member_id) {
    const { data: membersDoc, sha } = await fetchGitHubJson(env, 'database/members.json');
    const members = Array.isArray(membersDoc.members) ? membersDoc.members : [];
    const idx = members.findIndex((m) => m.id === auth.user.linked_member_id);
    if (idx >= 0) {
      if (typeof body.nickname === 'string') members[idx].nickname = body.nickname.trim();
      if (typeof body.biography === 'string') members[idx].biography = body.biography.trim();

      if (body.avatarDataUrl) {
        const imgPath = `assets/images/members/${auth.user.linked_member_id}-avatar.png`;
        const uploaded = await commitGitHubImage(
          env,
          imgPath,
          body.avatarDataUrl,
          `Update profile avatar for ${auth.user.linked_member_id}`
        );
        members[idx].profilePicture = uploaded.path;
      }

      membersDoc.updatedAt = now.slice(0, 10);
      membersDoc.members = members;
      await commitGitHubJson(
        env,
        'database/members.json',
        membersDoc,
        `Member self-update for ${auth.user.linked_member_id} (by @${auth.user.username})`,
        sha
      );
    }
  }

  return jsonResponse({ message: 'Your personal information has been saved.' });
}

function getMemberRelationTag(user, member, relationships) {
  if (!user || !member) return '';
  const selfId = user.linked_member_id || null;
  if (selfId && member.id === selfId) return 'You';
  if (selfId) {
    if (member.fatherId === selfId || member.motherId === selfId) return 'Child';
    const isSpouse = relationships.some(
      (r) =>
        (r.partner1Id === selfId && r.partner2Id === member.id) ||
        (r.partner2Id === selfId && r.partner1Id === member.id)
    );
    if (isSpouse) return 'Spouse / Partner';
  }
  if (member.createdByUserId && member.createdByUserId === user.id) return 'Added by You';
  return '';
}

function canMemberEditRecord(user, member, relationships) {
  if (!user || !member) return false;
  if (user.role === 'admin') return true;
  if (user.linked_member_id && member.id === user.linked_member_id) return true;
  if (member.createdByUserId && member.createdByUserId === user.id) return true;
  if (user.linked_member_id) {
    const selfId = user.linked_member_id;
    if (member.fatherId === selfId || member.motherId === selfId) return true;
    const isSpouse = relationships.some(
      (r) =>
        (r.partner1Id === selfId && r.partner2Id === member.id) ||
        (r.partner2Id === selfId && r.partner1Id === member.id)
    );
    if (isSpouse) return true;
  }
  return false;
}

function nextMemberId(members) {
  let maxNum = 0;
  for (const m of members) {
    const match = String(m.id || '').match(/^mem-(\d+)$/);
    if (match) {
      const n = Number(match[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return `mem-${String(maxNum + 1).padStart(3, '0')}`;
}

function nextRelationshipId(relationships) {
  let maxNum = 0;
  for (const r of relationships) {
    const match = String(r.id || '').match(/^rel-(\d+)$/);
    if (match) {
      const n = Number(match[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return `rel-${String(maxNum + 1).padStart(3, '0')}`;
}

function isValidAvatarDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return false;
  if (dataUrl.length > 3 * 1024 * 1024) return false;
  return /^data:image\/(jpeg|png|webp|svg\+xml);base64,/i.test(dataUrl);
}

function normalizeName(str) {
  return String(str || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function resolveOrAutoLinkMemberId(env, user, members) {
  if (user.linked_member_id) return user.linked_member_id;
  const targetName = normalizeName(user.full_name);
  if (!targetName) return null;

  const match = members.find((m) => {
    const full = normalizeName([m.firstName, m.middleName, m.lastName].filter(Boolean).join(' '));
    const shortName = normalizeName([m.firstName, m.lastName].filter(Boolean).join(' '));
    return full === targetName || shortName === targetName;
  });
  if (!match) return null;

  const claimed = await env.DB.prepare(
    'SELECT id FROM users WHERE linked_member_id = ? AND id != ? LIMIT 1'
  )
    .bind(match.id, user.id)
    .first();
  if (claimed) return null;

  await env.DB.prepare('UPDATE users SET linked_member_id = ?, updated_at = ? WHERE id = ?')
    .bind(match.id, new Date().toISOString(), user.id)
    .run();
  user.linked_member_id = match.id;
  return match.id;
}

async function handleMemberListOwnFamily(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const [{ data: membersDoc }, { data: relDoc }] = await Promise.all([
    fetchGitHubJson(env, 'database/members.json'),
    fetchGitHubJson(env, 'database/relationships.json'),
  ]);

  const members = Array.isArray(membersDoc.members) ? membersDoc.members : [];
  const relationships = Array.isArray(relDoc.relationships) ? relDoc.relationships : [];
  const linkedMemberId = await resolveOrAutoLinkMemberId(env, auth.user, members);

  const editableMembers = members
    .filter((m) => canMemberEditRecord(auth.user, m, relationships))
    .map((m) => ({
      ...m,
      relationTag:
        getMemberRelationTag(auth.user, m, relationships) ||
        (auth.user.role === 'admin' ? 'Admin' : 'Family'),
    }));

  return jsonResponse({
    linkedMemberId,
    members: editableMembers,
  });
}

async function handleMemberCreateFamilyMember(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const firstName = String(body.firstName || '').trim();
  const middleName = String(body.middleName || '').trim();
  const lastName = String(body.lastName || '').trim();
  const nickname = String(body.nickname || '').trim();
  const birthDate = String(body.birthDate || '').trim();
  const gender = ['Female', 'Male', 'Other'].includes(body.gender) ? body.gender : 'Female';
  const status = body.status === 'Deceased' ? 'Deceased' : 'Living';
  const deathDate = status === 'Deceased' && body.deathDate ? String(body.deathDate).trim() : null;
  const biography = String(body.biography || '').trim();
  const relationshipToSelf = String(body.relationshipToSelf || 'other').trim().toLowerCase();

  if (!firstName || !lastName) {
    return jsonResponse({ message: 'First name and last name are required.' }, 400);
  }
  if (birthDate && deathDate && deathDate < birthDate) {
    return jsonResponse({ message: 'Date of passing cannot be earlier than birth date.' }, 400);
  }
  if (body.avatarDataUrl && !isValidAvatarDataUrl(body.avatarDataUrl)) {
    return jsonResponse({ message: 'Invalid profile picture format or size (max 2 MB).' }, 400);
  }

  const { data: membersDoc, sha: membersSha } = await fetchGitHubJson(env, 'database/members.json');
  const members = Array.isArray(membersDoc.members) ? [...membersDoc.members] : [];

  const newId = nextMemberId(members);
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  let profilePicture = 'assets/images/avatar-placeholder.svg';
  if (body.avatarDataUrl) {
    const imgPath = `assets/images/members/${newId}-avatar.png`;
    const uploaded = await commitGitHubImage(
      env,
      imgPath,
      body.avatarDataUrl,
      `Add profile picture for ${newId} (by @${auth.user.username})`
    );
    profilePicture = uploaded.path;
  }

  let fatherId = null;
  let motherId = null;
  const selfMember = auth.user.linked_member_id
    ? members.find((m) => m.id === auth.user.linked_member_id)
    : null;

  if (relationshipToSelf === 'child' && selfMember) {
    if (selfMember.gender === 'Female') {
      motherId = selfMember.id;
    } else {
      fatherId = selfMember.id;
    }
  }

  const newRecord = {
    id: newId,
    firstName,
    middleName,
    lastName,
    nickname,
    birthDate,
    deathDate,
    gender,
    status,
    profilePicture,
    fatherId,
    motherId,
    biography,
    createdByUserId: auth.user.id,
  };

  members.push(newRecord);

  // If adding a parent and user has a linked profile missing that parent slot, link it automatically
  if (relationshipToSelf === 'parent' && selfMember) {
    const selfIdx = members.findIndex((m) => m.id === selfMember.id);
    if (selfIdx >= 0) {
      if (gender === 'Female' && !members[selfIdx].motherId) {
        members[selfIdx].motherId = newId;
      } else if (gender !== 'Female' && !members[selfIdx].fatherId) {
        members[selfIdx].fatherId = newId;
      }
    }
  }

  membersDoc.updatedAt = today;
  membersDoc.members = members;
  await commitGitHubJson(
    env,
    'database/members.json',
    membersDoc,
    `Member @${auth.user.username} added ${firstName} ${lastName} (${newId})`,
    membersSha
  );

  // If creating own profile and account isn't linked yet, link it in D1
  let linkedMemberId = auth.user.linked_member_id || null;
  if (relationshipToSelf === 'self' && !linkedMemberId) {
    await env.DB.prepare('UPDATE users SET linked_member_id = ?, updated_at = ? WHERE id = ?')
      .bind(newId, now, auth.user.id)
      .run();
    linkedMemberId = newId;
  }

  // If adding a spouse/partner and user has a linked profile, create the relationship record
  if (relationshipToSelf === 'spouse' && linkedMemberId && linkedMemberId !== newId) {
    const { data: relDoc, sha: relSha } = await fetchGitHubJson(env, 'database/relationships.json');
    const relationships = Array.isArray(relDoc.relationships) ? [...relDoc.relationships] : [];
    const exists = relationships.some(
      (r) =>
        (r.partner1Id === linkedMemberId && r.partner2Id === newId) ||
        (r.partner2Id === linkedMemberId && r.partner1Id === newId)
    );
    if (!exists) {
      relationships.push({
        id: nextRelationshipId(relationships),
        type: 'marriage',
        partner1Id: linkedMemberId,
        partner2Id: newId,
        startDate: '',
        endDate: null,
        status: 'active',
        location: '',
        notes: '',
      });
      relDoc.updatedAt = today;
      relDoc.relationships = relationships;
      await commitGitHubJson(
        env,
        'database/relationships.json',
        relDoc,
        `Member @${auth.user.username} linked spouse ${firstName} ${lastName}`,
        relSha
      );
    }
  }

  return jsonResponse(
    {
      member: newRecord,
      linkedMemberId,
      message:
        relationshipToSelf === 'self'
          ? 'Your family profile has been created and linked to your account!'
          : `${firstName} ${lastName} has been added to your family.`,
    },
    201
  );
}

async function handleMemberUpdateFamilyMember(request, env, memberId) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const [{ data: membersDoc, sha: membersSha }, { data: relDoc }] = await Promise.all([
    fetchGitHubJson(env, 'database/members.json'),
    fetchGitHubJson(env, 'database/relationships.json'),
  ]);

  const members = Array.isArray(membersDoc.members) ? [...membersDoc.members] : [];
  const relationships = Array.isArray(relDoc.relationships) ? relDoc.relationships : [];
  const idx = members.findIndex((m) => m.id === memberId);

  if (idx < 0) {
    return jsonResponse({ message: 'Family member not found.' }, 404);
  }

  const target = members[idx];
  if (!canMemberEditRecord(auth.user, target, relationships)) {
    return jsonResponse(
      { message: 'Forbidden: you can only edit your own profile and your own family members.' },
      403
    );
  }

  const body = await readJson(request);
  const firstName =
    typeof body.firstName === 'string' ? body.firstName.trim() : target.firstName;
  const lastName =
    typeof body.lastName === 'string' ? body.lastName.trim() : target.lastName;
  const middleName =
    typeof body.middleName === 'string' ? body.middleName.trim() : target.middleName || '';
  const nickname =
    typeof body.nickname === 'string' ? body.nickname.trim() : target.nickname || '';
  const birthDate =
    typeof body.birthDate === 'string' ? body.birthDate.trim() : target.birthDate || '';
  const gender = ['Female', 'Male', 'Other'].includes(body.gender) ? body.gender : target.gender;
  const status = body.status === 'Deceased' ? 'Deceased' : body.status === 'Living' ? 'Living' : target.status;
  const deathDate =
    status === 'Deceased'
      ? typeof body.deathDate === 'string'
        ? body.deathDate.trim() || null
        : target.deathDate || null
      : null;
  const biography =
    typeof body.biography === 'string' ? body.biography.trim() : target.biography || '';

  if (!firstName || !lastName) {
    return jsonResponse({ message: 'First name and last name are required.' }, 400);
  }
  if (birthDate && deathDate && deathDate < birthDate) {
    return jsonResponse({ message: 'Date of passing cannot be earlier than birth date.' }, 400);
  }
  if (body.avatarDataUrl && !isValidAvatarDataUrl(body.avatarDataUrl)) {
    return jsonResponse({ message: 'Invalid profile picture format or size (max 2 MB).' }, 400);
  }

  let profilePicture = target.profilePicture || 'assets/images/avatar-placeholder.svg';
  if (body.avatarDataUrl) {
    const imgPath = `assets/images/members/${memberId}-avatar.png`;
    const uploaded = await commitGitHubImage(
      env,
      imgPath,
      body.avatarDataUrl,
      `Update profile picture for ${memberId} (by @${auth.user.username})`
    );
    profilePicture = uploaded.path;
  }

  members[idx] = {
    ...target,
    firstName,
    middleName,
    lastName,
    nickname,
    birthDate,
    deathDate,
    gender,
    status,
    profilePicture,
    biography,
  };

  membersDoc.updatedAt = new Date().toISOString().slice(0, 10);
  membersDoc.members = members;
  await commitGitHubJson(
    env,
    'database/members.json',
    membersDoc,
    `Member @${auth.user.username} updated ${firstName} ${lastName} (${memberId})`,
    membersSha
  );

  return jsonResponse({
    member: members[idx],
    message: `${firstName} ${lastName} has been updated.`,
  });
}

async function handleMemberDeleteFamilyMember(request, env, memberId) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const [{ data: membersDoc, sha: membersSha }, { data: relDoc, sha: relSha }] = await Promise.all([
    fetchGitHubJson(env, 'database/members.json'),
    fetchGitHubJson(env, 'database/relationships.json'),
  ]);

  const members = Array.isArray(membersDoc.members) ? [...membersDoc.members] : [];
  const relationships = Array.isArray(relDoc.relationships) ? [...relDoc.relationships] : [];
  await resolveOrAutoLinkMemberId(env, auth.user, members);

  const idx = members.findIndex((m) => m.id === memberId);
  if (idx < 0) {
    return jsonResponse({ message: 'Family member not found.' }, 404);
  }

  const target = members[idx];
  if (!canMemberEditRecord(auth.user, target, relationships)) {
    return jsonResponse(
      { message: 'Forbidden: you can only delete your own family members.' },
      403
    );
  }

  const today = new Date().toISOString().slice(0, 10);
  const nextMembers = members
    .filter((m) => m.id !== memberId)
    .map((m) => ({
      ...m,
      fatherId: m.fatherId === memberId ? null : m.fatherId,
      motherId: m.motherId === memberId ? null : m.motherId,
    }));

  membersDoc.updatedAt = today;
  membersDoc.members = nextMembers;
  await commitGitHubJson(
    env,
    'database/members.json',
    membersDoc,
    `Member @${auth.user.username} deleted ${target.firstName} ${target.lastName} (${memberId})`,
    membersSha
  );

  const nextRelationships = relationships.filter(
    (r) => r.partner1Id !== memberId && r.partner2Id !== memberId
  );
  if (nextRelationships.length !== relationships.length) {
    relDoc.updatedAt = today;
    relDoc.relationships = nextRelationships;
    await commitGitHubJson(
      env,
      'database/relationships.json',
      relDoc,
      `Clean up relationships after deleting ${memberId}`,
      relSha
    );
  }

  if (auth.user.linked_member_id === memberId) {
    await env.DB.prepare('UPDATE users SET linked_member_id = NULL, updated_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), auth.user.id)
      .run();
  }

  return jsonResponse({
    deletedId: memberId,
    message: `${target.firstName} ${target.lastName} has been deleted.`,
  });
}

async function handleMemberSubmitPhoto(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const title = String(body.title || '').trim();
  if (!title || !body.imageDataUrl) {
    return jsonResponse({ message: 'Photo title and image file are required.' }, 400);
  }

  const dataUrlStr = String(body.imageDataUrl);
  const mimeMatch = dataUrlStr.match(/^data:image\/(jpeg|jpg|png|webp);base64,/i);
  if (!mimeMatch || dataUrlStr.length > 7 * 1024 * 1024) {
    return jsonResponse({ message: 'Upload a valid JPG, PNG, or WebP image (max 5 MB).' }, 400);
  }
  const ext = mimeMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : mimeMatch[1].toLowerCase();

  const { data: galleryDoc, sha: gallerySha } = await fetchGitHubJson(env, 'database/gallery.json');
  const photos = Array.isArray(galleryDoc.photos) ? [...galleryDoc.photos] : [];

  let maxNum = 0;
  for (const p of photos) {
    const m = String(p.id || '').match(/^photo-(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  const photoId = `photo-${String(maxNum + 1).padStart(3, '0')}`;
  const imgPath = `assets/images/gallery/${photoId}.${ext}`;
  const uploaded = await commitGitHubImage(
    env,
    imgPath,
    dataUrlStr,
    `Publish family photo: ${title} (by @${auth.user.username})`
  );

  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const photoDate = String(body.date || '').trim() || today;
  const year = photoDate.slice(0, 4) || today.slice(0, 4);
  const category = String(body.category || 'Reunions').trim() || 'Reunions';
  const location = String(body.location || '').trim();
  const caption = String(body.caption || '').trim();
  const memberIds = Array.isArray(body.memberIds) ? body.memberIds.map(String) : [];

  const newPhoto = {
    id: photoId,
    title,
    date: photoDate,
    year,
    category,
    location,
    caption,
    image: uploaded.path,
    memberIds,
    uploadedByUserId: auth.user.id,
  };

  photos.unshift(newPhoto);
  galleryDoc.updatedAt = today;
  galleryDoc.photos = photos;
  await commitGitHubJson(
    env,
    'database/gallery.json',
    galleryDoc,
    `Add photo "${title}" to gallery (by @${auth.user.username})`,
    gallerySha
  );

  await env.DB.prepare(
    `INSERT INTO photo_submissions (id, submitted_by, title, photo_date, category, location, caption, member_ids_json, image_path, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`
  )
    .bind(
      `sub-${generateRandomToken(6)}`,
      auth.user.id,
      title,
      photoDate,
      category,
      location,
      caption,
      JSON.stringify(memberIds),
      uploaded.path,
      now
    )
    .run();

  return jsonResponse(
    {
      id: photoId,
      photo: newPhoto,
      message: 'Photograph published to the Family Gallery!',
    },
    201
  );
}

function canMemberManagePhoto(user, photo) {
  if (!user || !photo) return false;
  if (user.role === 'admin') return true;
  return Boolean(photo.uploadedByUserId && photo.uploadedByUserId === user.id);
}

const DEFAULT_PHOTO_CATEGORIES = [
  'Reunions',
  'Milestones',
  'Heritage',
  'Everyday Moments',
  'Adventures',
];

function getGalleryCategories(galleryDoc) {
  const base =
    Array.isArray(galleryDoc?.categories) && galleryDoc.categories.length > 0
      ? galleryDoc.categories
      : DEFAULT_PHOTO_CATEGORIES;
  const fromPhotos = Array.isArray(galleryDoc?.photos)
    ? galleryDoc.photos.map((p) => p.category).filter(Boolean)
    : [];
  const seen = new Set();
  const out = [];
  for (const raw of [...base, ...fromPhotos]) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

async function handleMemberListOwnPhotos(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const { data: galleryDoc } = await fetchGitHubJson(env, 'database/gallery.json');
  const photos = Array.isArray(galleryDoc.photos) ? galleryDoc.photos : [];
  const manageable = photos.filter((p) => canMemberManagePhoto(auth.user, p));
  const categories = getGalleryCategories(galleryDoc);

  return jsonResponse({ photos: manageable, categories });
}

async function handleAdminAddPhotoCategory(request, env) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const name = String(body.name || '').trim();
  if (!name || name.length > 50) {
    return jsonResponse({ message: 'Enter a valid category / memory name (1–50 characters).' }, 400);
  }

  const { data: galleryDoc, sha: gallerySha } = await fetchGitHubJson(env, 'database/gallery.json');
  const categories = getGalleryCategories(galleryDoc);
  if (categories.some((c) => c.toLowerCase() === name.toLowerCase())) {
    return jsonResponse({ message: `Category "${name}" already exists.` }, 409);
  }

  const nextCategories = [...categories, name];
  galleryDoc.categories = nextCategories;
  galleryDoc.updatedAt = new Date().toISOString().slice(0, 10);
  await commitGitHubJson(
    env,
    'database/gallery.json',
    galleryDoc,
    `Add gallery category "${name}" (by @${auth.user.username})`,
    gallerySha
  );

  return jsonResponse(
    { categories: nextCategories, message: `Added category "${name}".` },
    201
  );
}

async function handleAdminRenamePhotoCategory(request, env, oldName) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const newName = String(body.name || '').trim();
  const oldKey = String(oldName || '').trim().toLowerCase();

  if (!oldKey || !newName || newName.length > 50) {
    return jsonResponse({ message: 'Enter a valid category / memory name (1–50 characters).' }, 400);
  }

  const { data: galleryDoc, sha: gallerySha } = await fetchGitHubJson(env, 'database/gallery.json');
  const current = getGalleryCategories(galleryDoc);

  if (
    newName.toLowerCase() !== oldKey &&
    current.some((c) => c.toLowerCase() === newName.toLowerCase())
  ) {
    return jsonResponse({ message: `Category "${newName}" already exists.` }, 409);
  }

  const nextCategories = current.map((c) => (c.toLowerCase() === oldKey ? newName : c));
  const nextPhotos = (Array.isArray(galleryDoc.photos) ? galleryDoc.photos : []).map((p) =>
    String(p.category || '').trim().toLowerCase() === oldKey ? { ...p, category: newName } : p
  );

  galleryDoc.categories = nextCategories;
  galleryDoc.photos = nextPhotos;
  galleryDoc.updatedAt = new Date().toISOString().slice(0, 10);
  await commitGitHubJson(
    env,
    'database/gallery.json',
    galleryDoc,
    `Rename gallery category "${oldName}" to "${newName}" (by @${auth.user.username})`,
    gallerySha
  );

  return jsonResponse({
    categories: nextCategories,
    photos: nextPhotos,
    message: `Renamed category "${oldName}" to "${newName}".`,
  });
}

async function handleAdminDeletePhotoCategory(request, env, categoryName) {
  const auth = await requireAdminSession(request, env);
  if (auth.error) return auth.error;

  const target = String(categoryName || '').trim().toLowerCase();
  if (!target) {
    return jsonResponse({ message: 'Category name is required.' }, 400);
  }

  const { data: galleryDoc, sha: gallerySha } = await fetchGitHubJson(env, 'database/gallery.json');
  const current =
    Array.isArray(galleryDoc.categories) && galleryDoc.categories.length > 0
      ? galleryDoc.categories
      : [...DEFAULT_PHOTO_CATEGORIES];
  const nextCategories = current.filter((c) => String(c).trim().toLowerCase() !== target);

  galleryDoc.categories = nextCategories;
  galleryDoc.updatedAt = new Date().toISOString().slice(0, 10);
  await commitGitHubJson(
    env,
    'database/gallery.json',
    galleryDoc,
    `Remove gallery category "${categoryName}" (by @${auth.user.username})`,
    gallerySha
  );

  return jsonResponse({
    categories: nextCategories,
    message: `Removed category "${categoryName}".`,
  });
}

async function handleMemberUpdatePhoto(request, env, photoId) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const { data: galleryDoc, sha: gallerySha } = await fetchGitHubJson(env, 'database/gallery.json');
  const photos = Array.isArray(galleryDoc.photos) ? [...galleryDoc.photos] : [];
  const idx = photos.findIndex((p) => p.id === photoId);
  if (idx < 0) {
    return jsonResponse({ message: 'Photo not found.' }, 404);
  }

  const target = photos[idx];
  if (!canMemberManagePhoto(auth.user, target)) {
    return jsonResponse(
      { message: 'Forbidden: you can only edit photos that you uploaded.' },
      403
    );
  }

  const body = await readJson(request);
  const title = typeof body.title === 'string' ? body.title.trim() : target.title;
  if (!title) {
    return jsonResponse({ message: 'Photo title is required.' }, 400);
  }

  let imagePath = target.image;
  if (body.imageDataUrl) {
    const dataUrlStr = String(body.imageDataUrl);
    const mimeMatch = dataUrlStr.match(/^data:image\/(jpeg|jpg|png|webp);base64,/i);
    if (!mimeMatch || dataUrlStr.length > 7 * 1024 * 1024) {
      return jsonResponse({ message: 'Upload a valid JPG, PNG, or WebP image (max 5 MB).' }, 400);
    }
    const ext = mimeMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : mimeMatch[1].toLowerCase();
    const uploaded = await commitGitHubImage(
      env,
      `assets/images/gallery/${photoId}.${ext}`,
      dataUrlStr,
      `Update family photo image: ${title} (by @${auth.user.username})`
    );
    imagePath = uploaded.path;
  }

  const today = new Date().toISOString().slice(0, 10);
  const photoDate =
    typeof body.date === 'string' ? body.date.trim() || target.date || today : target.date || today;
  const year = photoDate.slice(0, 4) || target.year || today.slice(0, 4);
  const category =
    typeof body.category === 'string' && body.category.trim()
      ? body.category.trim()
      : target.category || 'Reunions';
  const location =
    typeof body.location === 'string' ? body.location.trim() : target.location || '';
  const caption =
    typeof body.caption === 'string' ? body.caption.trim() : target.caption || '';
  const memberIds = Array.isArray(body.memberIds)
    ? body.memberIds.map(String)
    : Array.isArray(target.memberIds)
      ? target.memberIds
      : [];

  photos[idx] = {
    ...target,
    title,
    date: photoDate,
    year,
    category,
    location,
    caption,
    image: imagePath,
    memberIds,
  };

  galleryDoc.updatedAt = today;
  galleryDoc.photos = photos;
  await commitGitHubJson(
    env,
    'database/gallery.json',
    galleryDoc,
    `Update photo "${title}" (${photoId}) (by @${auth.user.username})`,
    gallerySha
  );

  return jsonResponse({
    photo: photos[idx],
    message: `Photo "${title}" has been updated.`,
  });
}

async function handleMemberDeletePhoto(request, env, photoId) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const { data: galleryDoc, sha: gallerySha } = await fetchGitHubJson(env, 'database/gallery.json');
  const photos = Array.isArray(galleryDoc.photos) ? [...galleryDoc.photos] : [];
  const idx = photos.findIndex((p) => p.id === photoId);
  if (idx < 0) {
    return jsonResponse({ message: 'Photo not found.' }, 404);
  }

  const target = photos[idx];
  if (!canMemberManagePhoto(auth.user, target)) {
    return jsonResponse(
      { message: 'Forbidden: you can only delete photos that you uploaded.' },
      403
    );
  }

  galleryDoc.updatedAt = new Date().toISOString().slice(0, 10);
  galleryDoc.photos = photos.filter((p) => p.id !== photoId);
  await commitGitHubJson(
    env,
    'database/gallery.json',
    galleryDoc,
    `Delete photo "${target.title}" (${photoId}) (by @${auth.user.username})`,
    gallerySha
  );

  return jsonResponse({
    deletedId: photoId,
    message: `Photo "${target.title}" has been deleted.`,
  });
}

async function handleMemberCorrectionRequest(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  if (!body.memberId || !String(body.details || '').trim()) {
    return jsonResponse({ message: 'Affected family member and details are required.' }, 400);
  }

  const reqId = `cor-${generateRandomToken(6)}`;
  await env.DB.prepare(
    `INSERT INTO correction_requests (id, submitted_by, member_id, correction_type, related_member_id, details, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
  )
    .bind(
      reqId,
      auth.user.id,
      String(body.memberId),
      String(body.correctionType || 'other'),
      body.relatedMemberId || null,
      String(body.details).trim(),
      new Date().toISOString()
    )
    .run();

  return jsonResponse(
    { id: reqId, message: 'Correction request sent to the System Administrator.' },
    201
  );
}

/* ==========================================================================
   Session, Rate-Limiting & Response Utilities
   ========================================================================== */

async function resolveSession(request, env) {
  const rawToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();

  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.expires_at, u.*
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? LIMIT 1`
  )
    .bind(tokenHash)
    .first();

  if (!row) return null;

  if (row.expires_at <= nowIso || row.status === 'disabled' || row.status === 'rejected') {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(row.session_id).run();
    return null;
  }

  return {
    session: { id: row.session_id, expires_at: row.expires_at },
    user: row,
  };
}

async function requireApprovedSession(request, env) {
  const resolved = await resolveSession(request, env);
  if (!resolved) {
    return { error: jsonResponse({ message: 'Authentication required.' }, 401) };
  }
  if (resolved.user.role !== 'admin' && resolved.user.status !== 'active') {
    return {
      error: jsonResponse(
        { message: 'Administrator approval is required to access this feature.' },
        403
      ),
    };
  }
  return resolved;
}

async function requireAdminSession(request, env) {
  const resolved = await resolveSession(request, env);
  if (!resolved) {
    return { error: jsonResponse({ message: 'Authentication required.' }, 401) };
  }
  if (resolved.user.role !== 'admin') {
    return {
      error: jsonResponse(
        { message: 'Forbidden: System Administrator role required.' },
        403
      ),
    };
  }
  return resolved;
}

async function checkLoginRateLimit(env, rateKey) {
  const row = await env.DB.prepare('SELECT * FROM login_attempts WHERE rate_key = ? LIMIT 1')
    .bind(rateKey)
    .first();
  if (!row || !row.locked_until) return { blocked: false };
  return { blocked: row.locked_until > new Date().toISOString() };
}

async function recordFailedLogin(env, rateKey) {
  const now = new Date();
  const nowIso = now.toISOString();
  const row = await env.DB.prepare('SELECT * FROM login_attempts WHERE rate_key = ? LIMIT 1')
    .bind(rateKey)
    .first();

  if (!row || now.getTime() - Date.parse(row.window_start) > RATE_WINDOW_MS) {
    await env.DB.prepare(
      `INSERT INTO login_attempts (rate_key, attempts, window_start, locked_until)
       VALUES (?, 1, ?, NULL)
       ON CONFLICT(rate_key) DO UPDATE SET attempts = 1, window_start = excluded.window_start, locked_until = NULL`
    )
      .bind(rateKey, nowIso)
      .run();
    return;
  }

  const nextAttempts = row.attempts + 1;
  const lockedUntil =
    nextAttempts >= MAX_LOGIN_ATTEMPTS
      ? new Date(now.getTime() + RATE_WINDOW_MS).toISOString()
      : null;

  await env.DB.prepare(
    'UPDATE login_attempts SET attempts = ?, locked_until = ? WHERE rate_key = ?'
  )
    .bind(nextAttempts, lockedUntil, rateKey)
    .run();
}

async function clearLoginRateLimit(env, rateKey) {
  await env.DB.prepare('DELETE FROM login_attempts WHERE rate_key = ?').bind(rateKey).run();
}

function sanitizeUser(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    displayName: row.full_name,
    username: row.username,
    email: row.email,
    role: row.role,
    status: row.status,
    memberId: row.linked_member_id || null,
    linkedMemberId: row.linked_member_id || null,
    createdAt: row.created_at,
  };
}

function buildSessionCookie(value, maxAgeSeconds, env = {}) {
  if (env.LOCAL_DEV === 'true') {
    return `${SESSION_COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax`;
  }
  return `${SESSION_COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None`;
}

function parseCookie(cookieHeader, name) {
  if (!cookieHeader) return '';
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const [k, ...rest] = pair.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return '';
}

function buildCorsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Setup-Secret',
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
  };
  const isLocalOrigin =
    env.LOCAL_DEV === 'true' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  if (origin && (allowed.includes(origin) || isLocalOrigin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function withCors(response, corsHeaders) {
  const next = new Response(response.body, response);
  Object.entries(corsHeaders).forEach(([k, v]) => next.headers.set(k, v));
  return next;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function isValidUsername(u) {
  return /^[a-zA-Z0-9._-]{3,30}$/.test(String(u || '').trim());
}

function isValidEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim());
}

function isStrongPassword(p) {
  const s = String(p || '');
  return s.length >= 8 && /[a-zA-Z]/.test(s) && /\d/.test(s);
}
