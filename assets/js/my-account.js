/* ==========================================================================
   My Account Page Controller (Approved Family Members)
   - Enforces administrator approval before allowing private family features.
   - Permitted actions only:
       * View own linked profile
       * Edit permitted personal info (nickname, email, bio, avatar)
       * Submit family photographs for administrator review
       * Request corrections to family relationships
       * Change own password
   - All writes call backend endpoints with credentials: 'include' so server-side
     authorization prevents editing other people's profiles or admin actions.
   ========================================================================== */

import {
  loadDatabase,
  getMembers,
  getMemberById,
  getFullName,
  resolveAssetUrl,
} from './database.js';
import { API_ORIGIN } from './config.js';
import {
  ROLE_LABELS,
  isAccountApproved,
  fetchCurrentSession,
  changePassword,
  logout,
  startSessionExpirationWatcher,
  formatRemainingTime,
  initPasswordToggles,
} from './auth.js';

const MEMBER_API_BASE =
  (typeof window !== 'undefined' && window.FAMILY_MEMBER_API_BASE) ||
  `${API_ORIGIN.replace(/\/+$/, '')}/api/member`;

const ALLOWED_AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']);
const ALLOWED_PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

const state = {
  sessionUser: null,
  authenticated: false,
  approved: false,
  pendingAvatarDataUrl: '',
  pendingPhotoDataUrl: '',
};

let bannerEl;

document.addEventListener('DOMContentLoaded', initMyAccountPage);

async function initMyAccountPage() {
  bannerEl = document.querySelector('[data-account-banner]');
  initPasswordToggles();
  initTabs();

  const logoutBtn = document.querySelector('[data-logout-btn]');
  logoutBtn?.addEventListener('click', () => logout({ reason: 'logout' }));

  const allowedToRender = await verifyMemberSession();
  if (!allowedToRender) return;

  try {
    await loadDatabase();
    hydrateMemberProfileSummary();
    populateMemberSelectors();
  } catch (error) {
    console.error('Could not load family database:', error);
  }

  initPersonalProfileForm();
  initPhotoSubmissionForm();
  initCorrectionRequestForm();
  initChangePasswordForm();
}

async function verifyMemberSession() {
  const rolePill = document.querySelector('[data-account-role-pill]');
  const statusPill = document.querySelector('[data-account-status-pill]');
  const timerEl = document.querySelector('[data-session-timer]');
  const logoutBtn = document.querySelector('[data-logout-btn]');
  const signinLink = document.querySelector('[data-signin-link]');
  const pendingCard = document.querySelector('[data-pending-approval-card]');
  const workspace = document.querySelector('[data-account-workspace]');

  const session = await fetchCurrentSession();
  if (session.authenticated && session.user) {
    state.authenticated = true;
    state.sessionUser = session.user;
    state.approved = isAccountApproved(session.user);

    if (rolePill) rolePill.textContent = ROLE_LABELS[session.user.role] || 'Family Member';
    if (logoutBtn) logoutBtn.hidden = false;
    if (signinLink) signinLink.hidden = true;

    if (session.expiresAt && timerEl) {
      timerEl.hidden = false;
      startSessionExpirationWatcher(session.expiresAt, {
        onTick: (remainingMs) => {
          timerEl.textContent = `Session: ${formatRemainingTime(remainingMs)}`;
          timerEl.classList.toggle('session-pill--warning', remainingMs < 5 * 60 * 1000);
        },
      });
    }

    if (!state.approved) {
      if (statusPill) {
        statusPill.textContent = 'Pending Approval';
        statusPill.classList.add('session-pill--warning');
        statusPill.hidden = false;
      }
      if (pendingCard) pendingCard.hidden = false;
      if (workspace) workspace.hidden = true;
      return false;
    }

    if (statusPill) {
      statusPill.textContent = 'Approved';
      statusPill.hidden = false;
    }
    return true;
  }

  if (session.backendUnavailable && !API_ORIGIN) {
    if (signinLink) signinLink.hidden = false;
    showBanner(
      'Local preview mode: deploy the Cloudflare Worker and set API_ORIGIN in assets/js/config.js to sign in as an approved Family Member.',
      'info'
    );
    return true;
  }

  window.location.replace('./login.html?reason=auth_required');
  return false;
}

function hydrateMemberProfileSummary() {
  const nameEl = document.querySelector('[data-my-fullname]');
  const metaEl = document.querySelector('[data-my-meta]');
  const avatarEl = document.querySelector('[data-my-avatar]');
  const treeLink = document.querySelector('[data-my-tree-link]');
  const form = document.querySelector('[data-profile-edit-form]');

  const linkedMember = state.sessionUser?.memberId
    ? getMemberById(state.sessionUser.memberId)
    : null;

  if (linkedMember) {
    if (nameEl) nameEl.textContent = getFullName(linkedMember, { includeMiddle: true });
    if (metaEl) {
      metaEl.textContent = `Born ${linkedMember.birthDate || 'Unknown'} · Linked to @${state.sessionUser.username}`;
    }
    if (avatarEl && linkedMember.profilePicture) {
      avatarEl.src = resolveAssetUrl(linkedMember.profilePicture);
    }
    if (treeLink) {
      treeLink.href = `./tree.html?member=${encodeURIComponent(linkedMember.id)}`;
    }
    if (form) {
      form.nickname.value = linkedMember.nickname || '';
      form.biography.value = linkedMember.biography || '';
      form.email.value = state.sessionUser.email || '';
    }
  } else if (state.sessionUser) {
    if (nameEl) nameEl.textContent = state.sessionUser.displayName || state.sessionUser.username;
    if (metaEl) metaEl.textContent = `Account @${state.sessionUser.username} · Not yet linked to a tree profile`;
    if (form) form.email.value = state.sessionUser.email || '';
  }
}

function populateMemberSelectors() {
  const members = getMembers();
  const corrMember = document.querySelector('[data-corr-member-select]');
  const corrRelated = document.querySelector('[data-corr-related-select]');
  const tagContainer = document.querySelector('[data-photo-member-tags]');

  members.forEach((member) => {
    const label = getFullName(member);

    if (corrMember) {
      const opt = document.createElement('option');
      opt.value = member.id;
      opt.textContent = label;
      corrMember.appendChild(opt);
    }

    if (corrRelated) {
      const opt = document.createElement('option');
      opt.value = member.id;
      opt.textContent = label;
      corrRelated.appendChild(opt);
    }

    if (tagContainer) {
      const pill = document.createElement('label');
      pill.className = 'tag-checkbox-pill';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.name = 'memberIds';
      cb.value = member.id;
      pill.append(cb, document.createTextNode(label));
      tagContainer.appendChild(pill);
    }
  });
}

/* ==========================================================================
   Backend Helper (Approved Family Member Endpoints Only)
   ========================================================================== */

async function memberApiPost(endpoint, payload, method = 'POST') {
  if (!state.authenticated || !state.approved) {
    throw new Error('Sign in with an approved Family Member account to submit changes.');
  }

  let response;
  try {
    response = await fetch(`${MEMBER_API_BASE}${endpoint}`, {
      method,
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error('Network error: unable to reach the server.');
  }

  const isJson = (response.headers.get('content-type') || '').includes('application/json');
  const body = isJson ? await response.json().catch(() => ({})) : {};

  if (!response.ok) {
    if (response.status === 401) {
      logout({ reason: 'expired' });
      throw new Error('Session expired.');
    }
    throw new Error(body.message || `Request failed (HTTP ${response.status}).`);
  }

  return body;
}

/* ==========================================================================
   Forms: Personal Info, Photo Submission, Correction Request, Change Password
   ========================================================================== */

function initPersonalProfileForm() {
  const form = document.querySelector('[data-profile-edit-form]');
  const avatarInput = document.querySelector('[data-my-avatar-input]');
  const avatarPreview = document.querySelector('[data-my-avatar]');
  const submitBtn = document.querySelector('[data-profile-save-btn]');
  if (!form) return;

  avatarInput?.addEventListener('change', () => {
    const file = avatarInput.files?.[0];
    if (!file) return;
    if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
      showBanner('Please upload a JPG, PNG, WebP, or SVG image.', 'error');
      avatarInput.value = '';
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      showBanner('Profile picture must be 2 MB or smaller.', 'error');
      avatarInput.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingAvatarDataUrl = String(reader.result);
      if (avatarPreview) avatarPreview.src = state.pendingAvatarDataUrl;
    };
    reader.readAsDataURL(file);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);

    const nickname = form.nickname.value.trim();
    const email = form.email.value.trim();
    const biography = form.biography.value.trim();

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError(form, 'email', 'Enter a valid email address.');
      return;
    }

    setBusy(submitBtn, true, 'Saving…');
    try {
      const res = await memberApiPost(
        '/profile',
        {
          nickname,
          email,
          biography,
          avatarDataUrl: state.pendingAvatarDataUrl || undefined,
        },
        'PATCH'
      );
      state.pendingAvatarDataUrl = '';
      showBanner(res?.message || 'Your personal information has been updated.', 'success');
    } catch (error) {
      showBanner(error.message, 'error');
    } finally {
      setBusy(submitBtn, false, 'Save Personal Information');
    }
  });
}

function initPhotoSubmissionForm() {
  const form = document.querySelector('[data-photo-submit-form]');
  const fileInput = document.querySelector('[data-photo-file-input]');
  const previewBox = document.querySelector('[data-photo-preview-box]');
  const previewImg = document.querySelector('[data-photo-preview-img]');
  const submitBtn = document.querySelector('[data-photo-submit-btn]');
  if (!form) return;

  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (!ALLOWED_PHOTO_TYPES.has(file.type)) {
      showBanner('Please select a JPG, PNG, or WebP photograph.', 'error');
      fileInput.value = '';
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      showBanner('Photograph must be 5 MB or smaller.', 'error');
      fileInput.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingPhotoDataUrl = String(reader.result);
      if (previewImg) previewImg.src = state.pendingPhotoDataUrl;
      if (previewBox) previewBox.hidden = false;
    };
    reader.readAsDataURL(file);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);

    const title = form.title.value.trim();
    const date = form.date.value || '';
    const category = form.category.value;
    const location = form.location.value.trim();
    const caption = form.caption.value.trim();
    const memberIds = [...form.querySelectorAll('input[name="memberIds"]:checked')].map(
      (cb) => cb.value
    );

    let valid = true;
    if (!title) {
      setError(form, 'title', 'Photo title is required.');
      valid = false;
    }
    if (!state.pendingPhotoDataUrl) {
      setError(form, 'photoFile', 'Please choose a photograph to submit.');
      valid = false;
    }
    if (!valid) return;

    setBusy(submitBtn, true, 'Submitting…');
    try {
      const res = await memberApiPost('/photo-submissions', {
        title,
        date,
        category,
        location,
        caption,
        memberIds,
        imageDataUrl: state.pendingPhotoDataUrl,
      });
      form.reset();
      state.pendingPhotoDataUrl = '';
      if (previewBox) previewBox.hidden = true;
      showBanner(
        res?.message || 'Photograph submitted! A System Administrator will review and publish it.',
        'success'
      );
    } catch (error) {
      showBanner(error.message, 'error');
    } finally {
      setBusy(submitBtn, false, 'Submit Photograph for Review');
    }
  });
}

function initCorrectionRequestForm() {
  const form = document.querySelector('[data-correction-form]');
  const submitBtn = document.querySelector('[data-correction-submit-btn]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);

    const memberId = form.memberId.value;
    const correctionType = form.correctionType.value;
    const relatedMemberId = form.relatedMemberId.value || null;
    const details = form.details.value.trim();

    let valid = true;
    if (!memberId) {
      setError(form, 'memberId', 'Select the affected family member.');
      valid = false;
    }
    if (!details) {
      setError(form, 'details', 'Please describe the requested correction.');
      valid = false;
    }
    if (!valid) return;

    setBusy(submitBtn, true, 'Submitting…');
    try {
      const res = await memberApiPost('/correction-requests', {
        memberId,
        correctionType,
        relatedMemberId,
        details,
      });
      form.reset();
      showBanner(
        res?.message || 'Correction request sent to the System Administrator for review.',
        'success'
      );
    } catch (error) {
      showBanner(error.message, 'error');
    } finally {
      setBusy(submitBtn, false, 'Submit Correction Request');
    }
  });
}

function initChangePasswordForm() {
  const form = document.querySelector('[data-change-password-form]');
  const submitBtn = document.querySelector('[data-password-submit-btn]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);

    const currentPassword = form.currentPassword.value;
    const newPassword = form.newPassword.value;
    const confirmPassword = form.confirmPassword.value;
    let valid = true;

    if (!currentPassword) {
      setError(form, 'currentPassword', 'Enter your current password.');
      valid = false;
    }
    if (newPassword.length < 8 || !/[a-zA-Z]/.test(newPassword) || !/\d/.test(newPassword)) {
      setError(form, 'newPassword', 'Use at least 8 characters with letters and numbers.');
      valid = false;
    }
    if (newPassword !== confirmPassword) {
      setError(form, 'confirmPassword', 'New passwords do not match.');
      valid = false;
    }
    if (!valid) return;

    if (!state.authenticated || !state.approved) {
      showBanner('Sign in with an approved Family Member account to change your password.', 'error');
      return;
    }

    setBusy(submitBtn, true, 'Updating…');
    try {
      const res = await changePassword({ currentPassword, newPassword });
      form.reset();
      showBanner(res?.message || 'Your password has been updated.', 'success');
    } catch (error) {
      showBanner(error.message || 'Unable to change password.', 'error');
    } finally {
      setBusy(submitBtn, false, 'Update Password');
    }
  });
}

/* ==========================================================================
   Tabs & UI Helpers
   ========================================================================== */

function initTabs() {
  document.querySelectorAll('[data-account-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.dataset.accountTab;
      document.querySelectorAll('[data-account-tab]').forEach((b) => {
        const active = b.dataset.accountTab === target;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('[data-account-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.accountPanel !== target;
      });
    });
  });
}

function showBanner(message, type = 'info') {
  if (!bannerEl) return;
  bannerEl.textContent = message;
  bannerEl.className = `auth-banner auth-banner--${type}`;
  bannerEl.hidden = false;
  bannerEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function setError(form, fieldName, message) {
  const input = form.querySelector(`[name="${fieldName}"]`);
  const field = input?.closest('.auth-field');
  if (!field) return;
  field.classList.add('has-error');
  const errEl = field.querySelector('.auth-error');
  if (errEl) errEl.textContent = message;
}

function clearErrors(form) {
  form.querySelectorAll('.auth-field.has-error').forEach((f) => f.classList.remove('has-error'));
  form.querySelectorAll('.auth-error').forEach((e) => {
    e.textContent = '';
  });
}

function setBusy(btn, busy, label) {
  if (!btn) return;
  btn.disabled = busy;
  if (label) btn.textContent = label;
}
