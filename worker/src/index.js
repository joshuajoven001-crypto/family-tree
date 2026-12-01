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

  // --- Approved Family Member Endpoints ---
  if (pathname === '/api/member/profile' && method === 'PATCH') {
    return handleMemberUpdateOwnProfile(request, env);
  }
  if (pathname === '/api/member/photo-submissions' && method === 'POST') {
    return handleMemberSubmitPhoto(request, env);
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

async function handleMemberSubmitPhoto(request, env) {
  const auth = await requireApprovedSession(request, env);
  if (auth.error) return auth.error;

  const body = await readJson(request);
  const title = String(body.title || '').trim();
  if (!title || !body.imageDataUrl) {
    return jsonResponse({ message: 'Photo title and image file are required.' }, 400);
  }

  const subId = `sub-${generateRandomToken(6)}`;
  const imgPath = `assets/images/submissions/${subId}.jpg`;
  const uploaded = await commitGitHubImage(
    env,
    imgPath,
    body.imageDataUrl,
    `Member photo submission: ${title} (by @${auth.user.username})`
  );

  await env.DB.prepare(
    `INSERT INTO photo_submissions (id, submitted_by, title, photo_date, category, location, caption, member_ids_json, image_path, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  )
    .bind(
      subId,
      auth.user.id,
      title,
      body.date || '',
      body.category || 'Reunions',
      String(body.location || '').trim(),
      String(body.caption || '').trim(),
      JSON.stringify(Array.isArray(body.memberIds) ? body.memberIds : []),
      uploaded.path,
      new Date().toISOString()
    )
    .run();

  return jsonResponse(
    { id: subId, message: 'Photograph submitted for System Administrator review.' },
    201
  );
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
  if (origin && allowed.includes(origin)) {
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
