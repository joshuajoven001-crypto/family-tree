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
  ownFamilyMembers: [],
  ownFamilySearch: '',
  editingFamilyMemberId: null,
  pendingFamilyAvatarDataUrl: '',
  selectedPhotoTagIds: [],
  ownPhotos: [],
  editingPhotoId: null,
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
  initMemberFamilyModal();
  initPhotoSubmissionForm();
  initCorrectionRequestForm();
  initChangePasswordForm();
  initStyledFileLabels();

  await Promise.all([loadOwnFamilyMembers(), loadOwnPhotos()]);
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
    const avatarFormPreview = document.querySelector('[data-my-avatar-preview]');
    if (avatarFormPreview && linkedMember.profilePicture) {
      avatarFormPreview.src = resolveAssetUrl(linkedMember.profilePicture);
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
  initPhotoTagPicker();
}

function initPhotoTagPicker() {
  const picker = document.querySelector('[data-photo-tag-picker]');
  const searchInput = picker?.querySelector('[data-photo-tag-search]');
  const dropdown = picker?.querySelector('[data-photo-tag-dropdown]');
  const chipsEl = picker?.querySelector('[data-photo-tag-chips]');
  if (!picker || !searchInput || !dropdown || !chipsEl) return;

  const renderChips = () => {
    chipsEl.replaceChildren();
    state.selectedPhotoTagIds.forEach((id) => {
      const member = getMemberById(id);
      if (!member) return;
      const chip = document.createElement('span');
      chip.className = 'photo-tag-chip';
      const label = document.createElement('span');
      label.textContent = getFullName(member);
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', `Remove ${getFullName(member)}`);
      removeBtn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      removeBtn.addEventListener('click', () => {
        state.selectedPhotoTagIds = state.selectedPhotoTagIds.filter((item) => item !== id);
        renderChips();
        renderDropdown();
      });
      chip.append(label, removeBtn);
      chipsEl.appendChild(chip);
    });
  };

  const renderDropdown = () => {
    const q = searchInput.value.trim().toLowerCase();
    const selectedSet = new Set(state.selectedPhotoTagIds);
    const matches = getMembers().filter((m) => {
      if (selectedSet.has(m.id)) return false;
      if (!q) return true;
      const hay = `${m.firstName || ''} ${m.middleName || ''} ${m.lastName || ''} ${m.nickname || ''}`.toLowerCase();
      return hay.includes(q);
    });

    dropdown.replaceChildren();
    if (matches.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'photo-tag-empty';
      empty.textContent = q ? 'No matching family members found.' : 'All family members are tagged.';
      dropdown.appendChild(empty);
      return;
    }

    matches.forEach((member) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'photo-tag-option';
      btn.setAttribute('role', 'option');

      const nameSpan = document.createElement('span');
      nameSpan.textContent = getFullName(member, { includeMiddle: true });
      const metaSpan = document.createElement('span');
      metaSpan.className = 'photo-tag-option-meta';
      metaSpan.textContent = member.nickname ? `"${member.nickname}"` : member.status || '';

      btn.append(nameSpan, metaSpan);
      btn.addEventListener('click', () => {
        if (!state.selectedPhotoTagIds.includes(member.id)) {
          state.selectedPhotoTagIds.push(member.id);
        }
        searchInput.value = '';
        renderChips();
        renderDropdown();
        searchInput.focus();
      });
      dropdown.appendChild(btn);
    });
  };

  if (!picker.dataset.initialized) {
    picker.dataset.initialized = 'true';
    searchInput.addEventListener('focus', () => {
      renderDropdown();
      dropdown.hidden = false;
    });
    searchInput.addEventListener('input', () => {
      renderDropdown();
      dropdown.hidden = false;
    });
    document.addEventListener('click', (event) => {
      if (!picker.contains(event.target)) {
        dropdown.hidden = true;
      }
    });
    picker.closest('form')?.addEventListener('reset', () => {
      state.selectedPhotoTagIds = [];
      searchInput.value = '';
      dropdown.hidden = true;
      renderChips();
    });
  }

  renderChips();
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
  const modal = document.querySelector('[data-profile-modal]');
  const form = document.querySelector('[data-profile-edit-form]');
  const avatarInput = document.querySelector('[data-my-avatar-input]');
  const openBtn = document.querySelector('[data-open-profile-modal]');
  const closeBtns = document.querySelectorAll('[data-close-profile-modal]');
  if (!form) return;

  const openProfileModal = () => {
    if (!modal) return;
    modal.hidden = false;
    document.body.classList.add('is-modal-open');
    const bodyEl = modal.querySelector('.account-modal-body');
    if (bodyEl) bodyEl.scrollTop = 0;
    form.nickname?.focus();
  };

  const closeProfileModal = () => {
    if (!modal) return;
    modal.hidden = true;
    const anyOpen = Array.from(document.querySelectorAll('.account-modal')).some((m) => !m.hidden);
    document.body.classList.toggle('is-modal-open', anyOpen);
  };

  openBtn?.addEventListener('click', openProfileModal);
  closeBtns.forEach((btn) => btn.addEventListener('click', closeProfileModal));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modal && !modal.hidden) closeProfileModal();
  });

  const profileTabBtn = document.querySelector('[data-account-tab="profile"]');
  profileTabBtn?.addEventListener('click', openProfileModal);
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
      closeProfileModal();
      showBanner(res?.message || 'Your personal information has been updated.', 'success');
    } catch (error) {
      showBanner(error.message, 'error');
    } finally {
      setBusy(submitBtn, false, 'Save Personal Information');
    }
  });
}

function initPhotoSubmissionForm() {
  const modal = document.querySelector('[data-photo-modal]');
  const form = document.querySelector('[data-photo-submit-form]');
  const fileInput = document.querySelector('[data-photo-file-input]');
  const previewBox = document.querySelector('[data-photo-preview-box]');
  const previewImg = document.querySelector('[data-photo-preview-img]');
  const thumbPreview = document.querySelector('[data-photo-thumb-preview]');
  const modalTitle = document.querySelector('[data-photo-modal-title]');
  const submitBtn = document.querySelector('[data-photo-submit-btn]');
  const openBtn = document.querySelector('[data-open-photo-modal]');
  const closeBtns = document.querySelectorAll('[data-close-photo-modal]');
  if (!form) return;

  const openPhotoModal = (photoToEdit = null) => {
    if (!modal) return;
    form.reset();
    clearErrors(form);
    state.pendingPhotoDataUrl = '';
    if (previewBox) previewBox.hidden = true;

    if (photoToEdit) {
      state.editingPhotoId = photoToEdit.id;
      if (modalTitle) modalTitle.textContent = 'Edit Photo';
      if (submitBtn) submitBtn.textContent = 'Save Photo Changes';
      form.title.value = photoToEdit.title || '';
      form.date.value = photoToEdit.date || '';
      form.category.value = photoToEdit.category || 'Reunions';
      form.location.value = photoToEdit.location || '';
      form.caption.value = photoToEdit.caption || '';
      state.selectedPhotoTagIds = Array.isArray(photoToEdit.memberIds) ? [...photoToEdit.memberIds] : [];
      if (thumbPreview && photoToEdit.image) {
        thumbPreview.src = resolveAssetUrl(photoToEdit.image);
      }
    } else {
      state.editingPhotoId = null;
      if (modalTitle) modalTitle.textContent = 'Upload Photo';
      if (submitBtn) submitBtn.textContent = 'Upload Photo';
      state.selectedPhotoTagIds = [];
      if (thumbPreview) thumbPreview.src = '../assets/images/photo-placeholder.svg';
    }

    initPhotoTagPicker();
    modal.hidden = false;
    document.body.classList.add('is-modal-open');
    const bodyEl = modal.querySelector('.account-modal-body');
    if (bodyEl) bodyEl.scrollTop = 0;
    form.title?.focus();
  };

  window.__openEditPhotoModal = openPhotoModal;

  const closePhotoModal = () => {
    if (!modal) return;
    modal.hidden = true;
    state.editingPhotoId = null;
    state.pendingPhotoDataUrl = '';
    const anyOpen = Array.from(document.querySelectorAll('.account-modal')).some((m) => !m.hidden);
    document.body.classList.toggle('is-modal-open', anyOpen);
  };

  openBtn?.addEventListener('click', () => openPhotoModal(null));
  closeBtns.forEach((btn) => btn.addEventListener('click', closePhotoModal));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modal && !modal.hidden) closePhotoModal();
  });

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
    const memberIds = [...state.selectedPhotoTagIds];

    const isEdit = Boolean(state.editingPhotoId);
    let valid = true;
    if (!title) {
      setError(form, 'title', 'Photo title is required.');
      valid = false;
    }
    if (!isEdit && !state.pendingPhotoDataUrl) {
      setError(form, 'photoFile', 'Please choose a photograph to upload.');
      valid = false;
    }
    if (!valid) return;

    setBusy(submitBtn, true, isEdit ? 'Saving…' : 'Uploading…');
    try {
      const endpoint = isEdit
        ? `/photos/${encodeURIComponent(state.editingPhotoId)}`
        : '/photo-submissions';
      const method = isEdit ? 'PATCH' : 'POST';
      const payload = {
        title,
        date,
        category,
        location,
        caption,
        memberIds,
        ...(state.pendingPhotoDataUrl ? { imageDataUrl: state.pendingPhotoDataUrl } : {}),
      };
      const res = await memberApiPost(endpoint, payload, method);
      form.reset();
      state.pendingPhotoDataUrl = '';
      if (previewBox) previewBox.hidden = true;
      closePhotoModal();
      await loadOwnPhotos();
      showBanner(
        res?.message || (isEdit ? 'Photo updated!' : 'Photograph published to the Family Gallery!'),
        'success'
      );
    } catch (error) {
      showBanner(error.message, 'error');
    } finally {
      setBusy(submitBtn, false, isEdit ? 'Save Photo Changes' : 'Upload Photo');
    }
  });
}

async function loadOwnPhotos() {
  const listEl = document.querySelector('[data-my-photos-list]');
  if (!listEl) return;

  if (!state.authenticated || !state.approved) {
    listEl.innerHTML = '<p class="auth-hint">Sign in with an approved account to view and manage your photos.</p>';
    return;
  }

  try {
    const res = await fetch(`${MEMBER_API_BASE}/photos`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      listEl.innerHTML = `<p class="auth-hint">${data.message || 'Unable to load your uploaded photos.'}</p>`;
      return;
    }

    state.ownPhotos = Array.isArray(data.photos) ? data.photos : [];
    if (Array.isArray(data.categories) && data.categories.length > 0) {
      syncPhotoCategorySelect(data.categories);
    }
    renderOwnPhotosList();
  } catch {
    listEl.innerHTML = '<p class="auth-hint">Unable to reach the server to load your photos.</p>';
  }
}

function syncPhotoCategorySelect(categories) {
  const select = document.getElementById('photo-category');
  if (!select) return;
  const currentVal = select.value;
  select.replaceChildren();
  categories.forEach((cat) => {
    const opt = document.createElement('option');
    opt.value = cat;
    opt.textContent = cat;
    select.appendChild(opt);
  });
  if (currentVal && categories.includes(currentVal)) {
    select.value = currentVal;
  }
}

function renderOwnPhotosList() {
  const listEl = document.querySelector('[data-my-photos-list]');
  if (!listEl) return;
  listEl.replaceChildren();

  if (state.ownPhotos.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'auth-hint';
    empty.textContent = 'You have not uploaded any photos yet. Click "+ Upload Photo" above to share one.';
    listEl.appendChild(empty);
    return;
  }

  state.ownPhotos.forEach((photo) => {
    const card = document.createElement('article');
    card.className = 'my-photo-card';

    const img = document.createElement('img');
    img.className = 'my-photo-thumb';
    img.src = resolveAssetUrl(photo.image || 'assets/images/photo-placeholder.svg');
    img.alt = photo.title || 'Family photo';

    const body = document.createElement('div');
    body.className = 'my-photo-body';

    const title = document.createElement('h3');
    title.className = 'my-photo-title';
    title.textContent = photo.title || 'Untitled Photo';

    const meta = document.createElement('p');
    meta.className = 'my-photo-meta';
    meta.textContent = [photo.date, photo.location].filter(Boolean).join(' · ') || 'Family Archive';

    body.append(title, meta);

    if (photo.caption) {
      const cap = document.createElement('p');
      cap.className = 'my-photo-caption';
      cap.textContent = photo.caption;
      body.appendChild(cap);
    }

    const footer = document.createElement('div');
    footer.className = 'my-photo-footer';

    const badge = document.createElement('span');
    badge.className = 'my-family-badge';
    badge.textContent = photo.category || 'Reunions';

    const actions = document.createElement('div');
    actions.className = 'my-family-row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'my-family-action-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => window.__openEditPhotoModal?.(photo));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'my-family-action-btn my-family-action-btn--danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteOwnPhoto(photo));

    actions.append(editBtn, delBtn);
    footer.append(badge, actions);

    card.append(img, body, footer);
    listEl.appendChild(card);
  });
}

async function deleteOwnPhoto(photo) {
  const confirmed = await openAccountConfirmDialog({
    title: 'Delete Uploaded Photo?',
    message: `Permanently delete "${photo.title || 'this photo'}" from the Family Photo Gallery?`,
    confirmLabel: 'Delete Photo',
  });
  if (!confirmed) return;

  try {
    const res = await fetch(`${MEMBER_API_BASE}/photos/${encodeURIComponent(photo.id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || 'Unable to delete photo.');
    }

    await loadOwnPhotos();
    showBanner(data.message || 'Photo deleted.', 'success');
  } catch (error) {
    showBanner(error.message || 'Unable to delete photo.', 'error');
  }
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
  const modal = document.querySelector('[data-password-modal]');
  const form = document.querySelector('[data-change-password-form]');
  const submitBtn = document.querySelector('[data-password-submit-btn]');
  const openBtn = document.querySelector('[data-open-password-modal]');
  const closeBtns = document.querySelectorAll('[data-close-password-modal]');
  if (!form) return;

  const openPasswordModal = () => {
    if (!modal) return;
    clearErrors(form);
    modal.hidden = false;
    document.body.classList.add('is-modal-open');
    const bodyEl = modal.querySelector('.account-modal-body');
    if (bodyEl) bodyEl.scrollTop = 0;
    form.currentPassword?.focus();
  };

  const closePasswordModal = () => {
    if (!modal) return;
    modal.hidden = true;
    form.reset();
    clearErrors(form);
    const anyOpen = Array.from(document.querySelectorAll('.account-modal')).some((m) => !m.hidden);
    document.body.classList.toggle('is-modal-open', anyOpen);
  };

  openBtn?.addEventListener('click', openPasswordModal);
  closeBtns.forEach((btn) => btn.addEventListener('click', closePasswordModal));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modal && !modal.hidden) closePasswordModal();
  });

  const securityTabBtn = document.querySelector('[data-account-tab="security"]');
  securityTabBtn?.addEventListener('click', openPasswordModal);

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
      closePasswordModal();
      showBanner(res?.message || 'Your password has been updated.', 'success');
    } catch (error) {
      showBanner(error.message || 'Unable to change password.', 'error');
    } finally {
      setBusy(submitBtn, false, 'Update Password');
    }
  });
}

/* ==========================================================================
   My Family Management (Add & Edit Own Profile + Own Family Members Only)
   ========================================================================== */

async function loadOwnFamilyMembers() {
  const tbody = document.querySelector('[data-my-family-tbody]');
  const createSelfBtn = document.querySelector('[data-open-create-self-modal]');
  if (!tbody) return;

  if (!state.authenticated || !state.approved) {
    tbody.innerHTML =
      '<tr><td colspan="6"><p class="auth-hint">Sign in with an approved Family Member account to manage your family.</p></td></tr>';
    return;
  }

  try {
    const res = await fetch(`${MEMBER_API_BASE}/members`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="6"><p class="auth-hint">${data.message || 'Unable to load your family members.'}</p></td></tr>`;
      return;
    }

    state.ownFamilyMembers = Array.isArray(data.members) ? data.members : [];
    if (data.linkedMemberId && state.sessionUser) {
      state.sessionUser.memberId = data.linkedMemberId;
      hydrateMemberProfileSummary();
    }

    if (createSelfBtn) {
      createSelfBtn.hidden = Boolean(data.linkedMemberId);
    }

    renderOwnFamilyList();
  } catch {
    tbody.innerHTML =
      '<tr><td colspan="6"><p class="auth-hint">Unable to reach the server to load your family members.</p></td></tr>';
  }
}

function renderOwnFamilyList() {
  const tbody = document.querySelector('[data-my-family-tbody]');
  if (!tbody) return;
  tbody.replaceChildren();

  const q = state.ownFamilySearch;
  const filtered = state.ownFamilyMembers.filter((m) => {
    if (!q) return true;
    const hay = `${m.firstName || ''} ${m.middleName || ''} ${m.lastName || ''} ${m.nickname || ''} ${m.relationTag || ''}`.toLowerCase();
    return hay.includes(q);
  });

  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    const p = document.createElement('p');
    p.className = 'auth-hint';
    p.textContent = q
      ? 'No family members match your search.'
      : 'No family profiles linked to your account yet. Click "+ Create My Profile" or "+ Add Family Member" above to get started.';
    td.appendChild(p);
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  filtered.forEach((member) => {
    const tr = document.createElement('tr');

    // Member cell
    const tdMember = document.createElement('td');
    tdMember.className = 'my-family-cell-primary';
    tdMember.dataset.label = 'Member';
    const cell = document.createElement('div');
    cell.className = 'my-family-member-cell';

    const img = document.createElement('img');
    img.className = 'my-family-avatar';
    img.src = resolveAssetUrl(member.profilePicture || 'assets/images/avatar-placeholder.svg');
    img.alt = '';

    const textWrap = document.createElement('div');
    const nameEl = document.createElement('span');
    nameEl.className = 'my-family-name';
    nameEl.textContent = getFullName(member, { includeMiddle: true });
    const subEl = document.createElement('span');
    subEl.className = 'my-family-meta';
    subEl.textContent = member.nickname ? `"${member.nickname}"` : member.gender || '';
    textWrap.append(nameEl, subEl);
    cell.append(img, textWrap);
    tdMember.appendChild(cell);

    // Relation cell
    const tdRelation = document.createElement('td');
    tdRelation.dataset.label = 'Relation';
    const badge = document.createElement('span');
    badge.className = 'my-family-badge';
    badge.textContent = member.relationTag || 'Family';
    tdRelation.appendChild(badge);

    // Birth Date cell
    const tdBirth = document.createElement('td');
    tdBirth.dataset.label = 'Birth Date';
    tdBirth.textContent = member.birthDate || '—';

    // Parents cell
    const tdParents = document.createElement('td');
    tdParents.dataset.label = 'Parents';
    const father = member.fatherId ? getMemberById(member.fatherId) : null;
    const mother = member.motherId ? getMemberById(member.motherId) : null;
    const parentNames = [father && getFullName(father), mother && getFullName(mother)].filter(Boolean);
    tdParents.textContent = parentNames.length ? parentNames.join(' & ') : '—';

    // Status cell
    const tdStatus = document.createElement('td');
    tdStatus.dataset.label = 'Status';
    tdStatus.textContent = member.status || 'Living';

    // Actions cell (Edit + Delete)
    const tdActions = document.createElement('td');
    tdActions.className = 'my-family-cell-actions';
    tdActions.dataset.label = 'Actions';
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'my-family-row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'my-family-action-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openMemberFamilyModal('edit', member));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'my-family-action-btn my-family-action-btn--danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteOwnFamilyMember(member));

    actionsWrap.append(editBtn, delBtn);
    tdActions.appendChild(actionsWrap);

    tr.append(tdMember, tdRelation, tdBirth, tdParents, tdStatus, tdActions);
    tbody.appendChild(tr);
  });
}

async function deleteOwnFamilyMember(member) {
  const fullName = getFullName(member, { includeMiddle: true });
  const confirmed = await openAccountConfirmDialog({
    title: 'Delete Family Member?',
    message: `Permanently delete ${fullName} from your family archive? Linked parent references and relationships will also be cleaned up.`,
    confirmLabel: 'Delete Member',
  });
  if (!confirmed) return;

  try {
    const res = await fetch(`${MEMBER_API_BASE}/members/${encodeURIComponent(member.id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || 'Unable to delete family member.');
    }

    await loadDatabase();
    if (state.sessionUser?.memberId === member.id) {
      state.sessionUser.memberId = null;
    }
    hydrateMemberProfileSummary();
    await loadOwnFamilyMembers();
    showBanner(data.message || `${fullName} has been deleted.`, 'success');
  } catch (error) {
    showBanner(error.message || 'Unable to delete family member.', 'error');
  }
}

function initMemberFamilyModal() {
  const modal = document.querySelector('[data-member-family-modal]');
  const form = document.querySelector('[data-mf-form]');
  const addBtn = document.querySelector('[data-open-member-family-modal]');
  const createSelfBtn = document.querySelector('[data-open-create-self-modal]');
  const searchInput = document.querySelector('[data-my-family-search]');
  const closeBtns = document.querySelectorAll('[data-close-mf-modal]');

  searchInput?.addEventListener('input', (event) => {
    state.ownFamilySearch = event.target.value.trim().toLowerCase();
    renderOwnFamilyList();
  });
  const statusSelect = form?.querySelector('[name="status"]');
  const deathField = form?.querySelector('[data-mf-death-field]');
  const avatarInput = form?.querySelector('[data-mf-avatar-input]');
  const submitBtn = form?.querySelector('[data-mf-submit-btn]');

  if (!modal || !form) return;

  const syncDeathVisibility = () => {
    const isDeceased = statusSelect?.value === 'Deceased';
    if (deathField) deathField.hidden = !isDeceased;
    if (!isDeceased && form.deathDate) form.deathDate.value = '';
  };

  statusSelect?.addEventListener('change', syncDeathVisibility);

  avatarInput?.addEventListener('change', () => {
    const file = avatarInput.files?.[0];
    if (!file) {
      state.pendingFamilyAvatarDataUrl = '';
      return;
    }
    if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
      showBanner('Invalid image type. Upload JPG, PNG, WebP, or SVG.', 'error');
      avatarInput.value = '';
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      showBanner('Profile picture is too large (max 2 MB).', 'error');
      avatarInput.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingFamilyAvatarDataUrl = String(reader.result);
      const mfPreview = document.querySelector('[data-mf-avatar-preview]');
      if (mfPreview) mfPreview.src = state.pendingFamilyAvatarDataUrl;
    };
    reader.readAsDataURL(file);
  });

  addBtn?.addEventListener('click', () => openMemberFamilyModal('add'));
  createSelfBtn?.addEventListener('click', () => openMemberFamilyModal('self'));

  const closeModal = () => {
    modal.hidden = true;
    document.body.classList.remove('is-modal-open');
    state.editingFamilyMemberId = null;
    state.pendingFamilyAvatarDataUrl = '';
    form.reset();
    clearErrors(form);
    syncDeathVisibility();
  };

  closeBtns.forEach((btn) => btn.addEventListener('click', closeModal));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);

    const firstName = form.firstName.value.trim();
    const middleName = form.middleName.value.trim();
    const lastName = form.lastName.value.trim();
    const nickname = form.nickname.value.trim();
    const birthDate = form.birthDate.value;
    const gender = form.gender.value;
    const status = form.status.value;
    const deathDate = status === 'Deceased' ? form.deathDate.value || null : null;
    const biography = form.biography.value.trim();
    const relationshipToSelf = form.relationshipToSelf?.value || 'other';

    let valid = true;
    if (!firstName) {
      setError(form, 'firstName', 'First name is required.');
      valid = false;
    }
    if (!lastName) {
      setError(form, 'lastName', 'Last name is required.');
      valid = false;
    }
    if (birthDate && deathDate && deathDate < birthDate) {
      setError(form, 'deathDate', 'Date of passing cannot be earlier than birth date.');
      valid = false;
    }
    if (!valid) return;

    const isEdit = Boolean(state.editingFamilyMemberId);
    const url = isEdit
      ? `${MEMBER_API_BASE}/members/${encodeURIComponent(state.editingFamilyMemberId)}`
      : `${MEMBER_API_BASE}/members`;
    const method = isEdit ? 'PATCH' : 'POST';

    const payload = {
      firstName,
      middleName,
      lastName,
      nickname,
      birthDate,
      gender,
      status,
      deathDate,
      biography,
      ...(isEdit ? {} : { relationshipToSelf }),
      ...(state.pendingFamilyAvatarDataUrl ? { avatarDataUrl: state.pendingFamilyAvatarDataUrl } : {}),
    };

    setBusy(submitBtn, true, 'Saving…');
    try {
      const res = await fetch(url, {
        method,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || 'Unable to save family member.');
      }

      closeModal();
      await loadDatabase();
      if (data.linkedMemberId && state.sessionUser) {
        state.sessionUser.memberId = data.linkedMemberId;
      }
      hydrateMemberProfileSummary();
      await loadOwnFamilyMembers();
      showBanner(data.message || 'Saved successfully.', 'success');
    } catch (error) {
      showBanner(error.message || 'Unable to save family member.', 'error');
    } finally {
      setBusy(submitBtn, false, isEdit ? 'Save Changes' : 'Save Family Member');
    }
  });
}

function openMemberFamilyModal(mode, member = null) {
  const modal = document.querySelector('[data-member-family-modal]');
  const form = document.querySelector('[data-mf-form]');
  const titleEl = document.querySelector('[data-mf-modal-title]');
  const relationField = form?.querySelector('[data-mf-relation-field]');
  const deathField = form?.querySelector('[data-mf-death-field]');
  const submitBtn = form?.querySelector('[data-mf-submit-btn]');
  if (!modal || !form) return;

  form.reset();
  clearErrors(form);
  state.pendingFamilyAvatarDataUrl = '';

  const mfPreview = document.querySelector('[data-mf-avatar-preview]');
  if (mode === 'edit' && member) {
    state.editingFamilyMemberId = member.id;
    if (titleEl) titleEl.textContent = `Edit ${getFullName(member)}`;
    if (submitBtn) submitBtn.textContent = 'Save Changes';
    if (relationField) relationField.hidden = true;
    if (mfPreview) {
      mfPreview.src = resolveAssetUrl(member.profilePicture || 'assets/images/avatar-placeholder.svg');
    }

    form.firstName.value = member.firstName || '';
    form.middleName.value = member.middleName || '';
    form.lastName.value = member.lastName || '';
    form.nickname.value = member.nickname || '';
    form.birthDate.value = member.birthDate || '';
    form.gender.value = member.gender || 'Female';
    form.status.value = member.status || 'Living';
    form.deathDate.value = member.deathDate || '';
    form.biography.value = member.biography || '';
    if (deathField) deathField.hidden = form.status.value !== 'Deceased';
  } else {
    state.editingFamilyMemberId = null;
    if (relationField) relationField.hidden = false;
    if (deathField) deathField.hidden = true;
    if (mfPreview) mfPreview.src = '../assets/images/avatar-placeholder.svg';
    if (mode === 'self') {
      if (titleEl) titleEl.textContent = 'Create My Family Profile';
      if (submitBtn) submitBtn.textContent = 'Create My Profile';
      if (form.relationshipToSelf) form.relationshipToSelf.value = 'self';
    } else {
      if (titleEl) titleEl.textContent = 'Add Family Member';
      if (submitBtn) submitBtn.textContent = 'Save Family Member';
      if (form.relationshipToSelf) {
        form.relationshipToSelf.value = state.sessionUser?.memberId ? 'spouse' : 'self';
      }
    }
  }

  modal.hidden = false;
  document.body.classList.add('is-modal-open');
  const bodyEl = modal.querySelector('.account-modal-body');
  if (bodyEl) bodyEl.scrollTop = 0;
  form.firstName?.focus();
}

/* ==========================================================================
   Tabs & UI Helpers
   ========================================================================== */

function initTabs() {
  const activateTab = (target) => {
    document.querySelectorAll('[data-account-tab]').forEach((b) => {
      const active = b.dataset.accountTab === target;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-account-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.accountPanel !== target;
    });
  };

  document.querySelectorAll('[data-account-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => activateTab(tabBtn.dataset.accountTab));
  });

  const initialTab = new URLSearchParams(window.location.search).get('tab');
  if (initialTab && ['family', 'photos', 'profile', 'security'].includes(initialTab)) {
    activateTab(initialTab);
  }
}

function initStyledFileLabels() {
  const previewByInput = {
    'my-avatar-input': '[data-my-avatar-preview]',
    'photo-file': '[data-photo-thumb-preview]',
    'mf-avatar': '[data-mf-avatar-preview]',
  };

  document.querySelectorAll('[data-file-name]').forEach((labelEl) => {
    const inputId = labelEl.dataset.fileName;
    const input = document.getElementById(inputId);
    if (!input) return;

    const defaultHint = labelEl.textContent;
    const previewEl = previewByInput[inputId]
      ? document.querySelector(previewByInput[inputId])
      : null;

    const syncLabel = () => {
      const file = input.files?.[0];
      if (file) {
        const sizeKb = file.size < 1024 * 1024
          ? `${Math.max(1, Math.round(file.size / 1024))} KB`
          : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
        labelEl.textContent = `${file.name} (${sizeKb})`;
        if (previewEl && file.type.startsWith('image/')) {
          const reader = new FileReader();
          reader.onload = () => {
            previewEl.src = String(reader.result);
          };
          reader.readAsDataURL(file);
        }
      } else {
        labelEl.textContent = defaultHint;
        if (previewEl && inputId === 'photo-file') {
          previewEl.src = '../assets/images/photo-placeholder.svg';
        }
      }
    };

    input.addEventListener('change', syncLabel);
    input.closest('form')?.addEventListener('reset', () => {
      window.setTimeout(syncLabel, 0);
    });
  });
}

function openAccountConfirmDialog({ title, message, confirmLabel = 'Delete' }) {
  return new Promise((resolve) => {
    const backdrop = document.querySelector('[data-account-confirm-backdrop]');
    const titleEl = document.querySelector('[data-account-confirm-title]');
    const msgEl = document.querySelector('[data-account-confirm-message]');
    const okBtn = document.querySelector('[data-account-confirm-ok]');
    const cancelBtn = document.querySelector('[data-account-confirm-cancel]');

    if (!backdrop || !okBtn || !cancelBtn) {
      resolve(window.confirm(message));
      return;
    }

    if (titleEl) titleEl.textContent = title || 'Confirm Delete';
    if (msgEl) msgEl.textContent = message || '';
    okBtn.textContent = confirmLabel;

    backdrop.classList.add('is-open');
    backdrop.setAttribute('aria-hidden', 'false');
    cancelBtn.focus();

    const cleanup = (result) => {
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };

    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (event) => {
      if (event.target === backdrop) cleanup(false);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') cleanup(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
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
