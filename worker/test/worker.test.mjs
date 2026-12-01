/* ==========================================================================
   Cloudflare Worker Security, Auth, RBAC & GitHub Storage Integration Tests
   Runs worker/src/index.js directly against real SQLite (node:sqlite) loaded
   with worker/migrations/0001_init.sql and a mocked GitHub REST API.
   ========================================================================== */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { sha256Hex } from '../src/crypto.js';

// Minimal D1 adapter backed by real in-memory SQLite
function createD1FromSqlite() {
  const db = new DatabaseSync(':memory:');
  const schemaPath = path.resolve(import.meta.dirname, '../migrations/0001_init.sql');
  db.exec(fs.readFileSync(schemaPath, 'utf-8'));

  const makeStmt = (sql, params = []) => ({
    bind: (...args) => makeStmt(sql, args),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => {
      db.prepare(sql).run(...params);
      return { success: true };
    },
  });

  return {
    _sqlite: db,
    prepare: (sql) => makeStmt(sql),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

// Mock GitHub Contents API in memory
function createGitHubFetchMock() {
  const files = new Map();
  const initialMembers = fs.readFileSync(
    path.resolve(import.meta.dirname, '../../database/members.json'),
    'utf-8'
  );
  files.set('database/members.json', {
    sha: 'sha-members-v1',
    content: Buffer.from(initialMembers, 'utf-8').toString('base64'),
  });
  const initialRelationships = fs.readFileSync(
    path.resolve(import.meta.dirname, '../../database/relationships.json'),
    'utf-8'
  );
  files.set('database/relationships.json', {
    sha: 'sha-relationships-v1',
    content: Buffer.from(initialRelationships, 'utf-8').toString('base64'),
  });
  const initialGallery = fs.readFileSync(
    path.resolve(import.meta.dirname, '../../database/gallery.json'),
    'utf-8'
  );
  files.set('database/gallery.json', {
    sha: 'sha-gallery-v1',
    content: Buffer.from(initialGallery, 'utf-8').toString('base64'),
  });

  let revCounter = 2;

  return async (url, options = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'api.github.com') {
      throw new Error(`Unexpected external fetch to ${url}`);
    }

    if (u.pathname.includes('/commits')) {
      return new Response(
        JSON.stringify([
          {
            sha: 'abc1234567890',
            html_url: 'https://github.com/test/repo/commit/abc1234',
            commit: {
              message: 'Update members.json',
              author: { name: 'Admin', date: '2026-12-02T00:00:00Z' },
            },
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const match = u.pathname.match(/\/contents\/(.+)$/);
    const filePath = match ? decodeURIComponent(match[1]) : '';
    const method = (options.method || 'GET').toUpperCase();

    if (method === 'GET') {
      const entry = files.get(filePath);
      if (!entry) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify({ sha: entry.sha, content: entry.content }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'PUT') {
      const body = JSON.parse(options.body);
      const nextSha = `sha-v${revCounter++}`;
      files.set(filePath, { sha: nextSha, content: body.content });
      return new Response(
        JSON.stringify({
          content: { sha: nextSha, path: filePath },
          commit: { html_url: `https://github.com/test/repo/commit/${nextSha}` },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ message: 'Unsupported' }), { status: 405 });
  };
}

function makeEnv(DB) {
  return {
    DB,
    ALLOWED_ORIGIN: 'https://joshuajoven001-crypto.github.io',
    GITHUB_DATA_OWNER: 'joshuajoven001-crypto',
    GITHUB_DATA_REPO: 'family-tree-data',
    GITHUB_DATA_BRANCH: 'main',
    GITHUB_TOKEN: 'test-worker-secret-token',
    INITIAL_ADMIN_SETUP_SECRET: 'setup-secret-xyz',
    SESSION_TTL_HOURS: '12',
  };
}

async function callWorker(env, method, pathStr, { body, cookie, headers = {} } = {}) {
  const reqHeaders = new Headers({
    Origin: 'https://joshuajoven001-crypto.github.io',
    'CF-Connecting-IP': '203.0.113.10',
    ...headers,
  });
  if (cookie) reqHeaders.set('Cookie', cookie);
  if (body !== undefined) reqHeaders.set('Content-Type', 'application/json');

  const req = new Request(`https://family-tree-api.workers.dev${pathStr}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const res = await worker.fetch(req, env);
  const json = await res.json().catch(() => ({}));
  return { res, status: res.status, json, setCookie: res.headers.get('Set-Cookie') || '' };
}

function extractSessionCookie(setCookieHeader) {
  const match = setCookieHeader.match(/(family_session=[^;]+)/);
  return match ? match[1] : '';
}

test('End-to-end Auth, RBAC, Approval, Rate Limit, Password Reset & GitHub SHA Conflict', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = createGitHubFetchMock();

  try {
    const DB = createD1FromSqlite();
    const env = makeEnv(DB);

    // 1. Unauthenticated requests to protected endpoints must fail with 401
    for (const [m, p] of [
      ['GET', '/api/family/data/members.json'],
      ['GET', '/api/admin/users'],
      ['PUT', '/api/family/database'],
      ['POST', '/api/family/uploads'],
      ['GET', '/api/family/commits'],
      ['PATCH', '/api/member/profile'],
    ]) {
      const r = await callWorker(env, m, p, { body: m === 'GET' ? undefined : {} });
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${m} ${p}`);
    }

    // 2. Initial System Administrator bootstrap (rejects bad secret, succeeds once, then locks forever)
    const badSetup = await callWorker(env, 'POST', '/api/auth/setup-admin', {
      headers: { 'X-Setup-Secret': 'wrong' },
      body: { fullName: 'Admin', username: 'admin', email: 'admin@example.com', password: 'Password123' },
    });
    assert.equal(badSetup.status, 403);

    const okSetup = await callWorker(env, 'POST', '/api/auth/setup-admin', {
      headers: { 'X-Setup-Secret': 'setup-secret-xyz' },
      body: { fullName: 'System Admin', username: 'admin', email: 'admin@example.com', password: 'Password123' },
    });
    assert.equal(okSetup.status, 201);

    const secondSetup = await callWorker(env, 'POST', '/api/auth/setup-admin', {
      headers: { 'X-Setup-Secret': 'setup-secret-xyz' },
      body: { fullName: 'Admin 2', username: 'admin2', email: 'a2@example.com', password: 'Password123' },
    });
    assert.equal(secondSetup.status, 403, 'Setup endpoint must permanently lock after first admin');

    // 3. Login rate limiting (5 failed attempts -> 429)
    for (let i = 0; i < 5; i += 1) {
      const fail = await callWorker(env, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'WrongPassword1' },
      });
      assert.equal(fail.status, 401);
    }
    const locked = await callWorker(env, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: 'Password123' },
    });
    assert.equal(locked.status, 429, '6th attempt must be rate-limited (429)');

    // Clear rate limit for admin test login
    DB._sqlite.prepare('DELETE FROM login_attempts').run();

    // 4. Admin login sets HttpOnly; Secure; SameSite=None cookie
    const adminLogin = await callWorker(env, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: 'Password123' },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.user.role, 'admin');
    assert.match(adminLogin.setCookie, /HttpOnly/i);
    assert.match(adminLogin.setCookie, /Secure/i);
    assert.match(adminLogin.setCookie, /SameSite=None/i);
    const adminCookie = extractSessionCookie(adminLogin.setCookie);

    // 5. Family Member registers -> pending -> blocked from login until approved
    const reg = await callWorker(env, 'POST', '/api/auth/register', {
      body: {
        fullName: 'Maya Alvarez',
        username: 'maya',
        email: 'maya@example.com',
        password: 'MayaPassword1',
      },
    });
    assert.equal(reg.status, 201);

    const pendingLogin = await callWorker(env, 'POST', '/api/auth/login', {
      body: { username: 'maya', password: 'MayaPassword1' },
    });
    assert.equal(pendingLogin.status, 403, 'Pending member must be blocked before admin approval');

    // 6. Admin lists users, links Maya to a member profile, and approves her
    const initialMembersRes = await callWorker(env, 'GET', '/api/family/data/members.json', {
      cookie: adminCookie,
    });
    assert.equal(initialMembersRes.status, 200);
    const initialMembers = initialMembersRes.json.data.members;
    assert.ok(initialMembers.length >= 2, 'Expected at least 2 members in members.json');
    const mayaMemberId = initialMembers[initialMembers.length - 1].id;
    const unrelatedMemberId = initialMembers[0].id;

    const usersList = await callWorker(env, 'GET', '/api/admin/users', { cookie: adminCookie });
    assert.equal(usersList.status, 200);
    const mayaUser = usersList.json.users.find((u) => u.username === 'maya');
    assert.ok(mayaUser);
    assert.equal(mayaUser.status, 'pending');

    const linkRes = await callWorker(env, 'PATCH', `/api/admin/users/${mayaUser.id}`, {
      cookie: adminCookie,
      body: {
        fullName: 'Maya Alvarez',
        username: 'maya',
        email: 'maya@example.com',
        role: 'member',
        linkedMemberId: mayaMemberId,
      },
    });
    assert.equal(linkRes.status, 200);

    const approveRes = await callWorker(env, 'POST', `/api/admin/users/${mayaUser.id}/approve`, {
      cookie: adminCookie,
    });
    assert.equal(approveRes.status, 200);

    // 7. Approved Family Member logs in & is BLOCKED from all Admin endpoints (403)
    const mayaLogin = await callWorker(env, 'POST', '/api/auth/login', {
      body: { username: 'maya', password: 'MayaPassword1' },
    });
    assert.equal(mayaLogin.status, 200);
    assert.equal(mayaLogin.json.user.role, 'member');
    const mayaCookie = extractSessionCookie(mayaLogin.setCookie);

    for (const [m, p] of [
      ['GET', '/api/admin/users'],
      ['PUT', '/api/family/database'],
      ['POST', '/api/family/uploads'],
      ['GET', '/api/family/commits'],
    ]) {
      const denied = await callWorker(env, m, p, {
        cookie: mayaCookie,
        body: m === 'GET' ? undefined : {},
      });
      assert.equal(denied.status, 403, `Family Member must receive 403 on ${m} ${p}`);
    }

    // 8. Approved Family Member CAN read private GitHub data, update own profile, submit photo & correction
    const readData = await callWorker(env, 'GET', '/api/family/data/members.json', {
      cookie: mayaCookie,
    });
    assert.equal(readData.status, 200);
    assert.equal(readData.json.data.members.length, initialMembers.length);

    const selfUpdate = await callWorker(env, 'PATCH', '/api/member/profile', {
      cookie: mayaCookie,
      body: { nickname: 'May-May', biography: 'Updated coastal scientist bio.' },
    });
    assert.equal(selfUpdate.status, 200);

    const photoSub = await callWorker(env, 'POST', '/api/member/photo-submissions', {
      cookie: mayaCookie,
      body: { title: 'Reunion 2026', imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQ' },
    });
    assert.equal(photoSub.status, 201);
    const uploadedPhotoId = photoSub.json.id;

    const myPhotos = await callWorker(env, 'GET', '/api/member/photos', { cookie: mayaCookie });
    assert.equal(myPhotos.status, 200);
    assert.ok(myPhotos.json.photos.some((p) => p.id === uploadedPhotoId));
    assert.ok(!myPhotos.json.photos.some((p) => p.id === 'photo-001'));

    const editOwnPhoto = await callWorker(env, 'PATCH', `/api/member/photos/${uploadedPhotoId}`, {
      cookie: mayaCookie,
      body: { title: 'Reunion 2026 Updated' },
    });
    assert.equal(editOwnPhoto.status, 200);
    assert.equal(editOwnPhoto.json.photo.title, 'Reunion 2026 Updated');

    const editOtherPhotoDenied = await callWorker(env, 'PATCH', '/api/member/photos/photo-001', {
      cookie: mayaCookie,
      body: { title: 'Hacked' },
    });
    assert.equal(editOtherPhotoDenied.status, 403);

    const deleteOtherPhotoDenied = await callWorker(env, 'DELETE', '/api/member/photos/photo-001', {
      cookie: mayaCookie,
    });
    assert.equal(deleteOtherPhotoDenied.status, 403);

    const deleteOwnPhoto = await callWorker(env, 'DELETE', `/api/member/photos/${uploadedPhotoId}`, {
      cookie: mayaCookie,
    });
    assert.equal(deleteOwnPhoto.status, 200);

    // Admin can list and delete ANY family photo (including photos uploaded by others)
    const adminPhotos = await callWorker(env, 'GET', '/api/member/photos', { cookie: adminCookie });
    assert.equal(adminPhotos.status, 200);
    assert.ok(adminPhotos.json.photos.some((p) => p.id === 'photo-001'));

    const adminDeleteAnyPhoto = await callWorker(env, 'DELETE', '/api/member/photos/photo-001', {
      cookie: adminCookie,
    });
    assert.equal(adminDeleteAnyPhoto.status, 200);

    const corrSub = await callWorker(env, 'POST', '/api/member/correction-requests', {
      cookie: mayaCookie,
      body: { memberId: mayaMemberId, correctionType: 'details', details: 'Check middle name.' },
    });
    assert.equal(corrSub.status, 201);

    // 8b. Approved Family Member CAN add & edit own family members, and is BLOCKED (403) from editing others
    const addChild = await callWorker(env, 'POST', '/api/member/members', {
      cookie: mayaCookie,
      body: {
        firstName: 'Lucas',
        lastName: 'Alvarez',
        gender: 'Male',
        status: 'Living',
        relationshipToSelf: 'child',
      },
    });
    assert.equal(addChild.status, 201);
    const addedChildId = addChild.json.member.id;
    assert.ok(addedChildId);

    const ownFamilyList = await callWorker(env, 'GET', '/api/member/members', {
      cookie: mayaCookie,
    });
    assert.equal(ownFamilyList.status, 200);
    assert.ok(
      ownFamilyList.json.members.some((m) => m.id === mayaMemberId),
      'Own linked profile must be in editable list'
    );
    assert.ok(
      ownFamilyList.json.members.some((m) => m.id === addedChildId),
      'Added child must be in editable list'
    );
    assert.ok(
      !ownFamilyList.json.members.some((m) => m.id === unrelatedMemberId),
      'Unrelated member must NOT be in editable list'
    );

    const editOwnChild = await callWorker(env, 'PATCH', `/api/member/members/${addedChildId}`, {
      cookie: mayaCookie,
      body: { nickname: 'Luke' },
    });
    assert.equal(editOwnChild.status, 200);
    assert.equal(editOwnChild.json.member.nickname, 'Luke');

    const editOtherDenied = await callWorker(env, 'PATCH', `/api/member/members/${unrelatedMemberId}`, {
      cookie: mayaCookie,
      body: { nickname: 'Unauthorized' },
    });
    assert.equal(editOtherDenied.status, 403, 'Member must receive 403 when editing unrelated member');

    const deleteOtherDenied = await callWorker(env, 'DELETE', `/api/member/members/${unrelatedMemberId}`, {
      cookie: mayaCookie,
    });
    assert.equal(deleteOtherDenied.status, 403, 'Member must receive 403 when deleting unrelated member');

    const deleteOwnChild = await callWorker(env, 'DELETE', `/api/member/members/${addedChildId}`, {
      cookie: mayaCookie,
    });
    assert.equal(deleteOwnChild.status, 200);

    // 9. Admin GitHub database write + SHA conflict protection (409)
    const conflictWrite = await callWorker(env, 'PUT', '/api/family/database', {
      cookie: adminCookie,
      body: {
        filePath: 'database/members.json',
        data: { members: [] },
        message: 'Stale write',
        expectedSha: 'stale-sha-000',
      },
    });
    assert.equal(conflictWrite.status, 409, 'Mismatched SHA must return 409 Conflict');

    const okWrite = await callWorker(env, 'PUT', '/api/family/database', {
      cookie: adminCookie,
      body: {
        filePath: 'database/members.json',
        data: readData.json.data,
        message: 'Valid update',
      },
    });
    assert.equal(okWrite.status, 200);
    assert.ok(okWrite.json.sha);

    // 10. Password reset revokes old sessions & allows login with new password
    const rawReset = 'test-reset-token-1234567890';
    const resetHash = await sha256Hex(rawReset);
    DB._sqlite
      .prepare(
        'INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('rst-test', mayaUser.id, resetHash, '2099-01-01T00:00:00Z', new Date().toISOString());

    const doReset = await callWorker(env, 'POST', '/api/auth/reset-password', {
      body: { token: rawReset, newPassword: 'NewMayaPassword2' },
    });
    assert.equal(doReset.status, 200);

    const oldSessionAfterReset = await callWorker(env, 'GET', '/api/auth/session', {
      cookie: mayaCookie,
    });
    assert.equal(oldSessionAfterReset.json.authenticated, false, 'Password reset must revoke old sessions');

    const newLogin = await callWorker(env, 'POST', '/api/auth/login', {
      body: { username: 'maya', password: 'NewMayaPassword2' },
    });
    assert.equal(newLogin.status, 200);

    // 11. Logout invalidates session
    const logoutRes = await callWorker(env, 'POST', '/api/auth/logout', { cookie: adminCookie });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await callWorker(env, 'GET', '/api/auth/session', { cookie: adminCookie });
    assert.equal(afterLogout.json.authenticated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
