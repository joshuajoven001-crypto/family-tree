/* ==========================================================================
   Admin Dashboard Controller (Direct GitHub REST API Persistence)
   - Uses GitHub repository files as the sole persistent database & photo store.
   - Fine-grained PAT is held in memory only during the active session.
   - Every add/edit/delete/settings update commits directly to GitHub after
     verifying the current file SHA to prevent accidental overwrites.
   - Success notifications appear only after GitHub confirms the commit.
   ========================================================================== */

import { loadDatabase, getFullName, resolveAssetUrl } from './database.js';
import {
  GitHubApiError,
  loadRepoConfig,
  saveRepoConfig,
  setMemoryToken,
  hasCredentials,
  testGitHubConnection,
  fetchJsonFromGitHub,
  commitJsonFile,
  commitImageDataUrl,
  fetchDatabaseCommits,
  downloadJsonFile,
} from './github-api.js';

const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/svg+xml',
]);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB

const FILE_PATHS = {
  members: 'database/members.json',
  relationships: 'database/relationships.json',
  settings: 'database/settings.json',
};

// In-memory state (no localStorage database drafts)
const state = {
  members: [],
  relationships: [],
  settings: {},
  shas: {
    members: null,
    relationships: null,
    settings: null,
  },
  githubConfig: loadRepoConfig(),
  connected: false,
  isSaving: false,
  editingMemberId: null,
  editingRelId: null,
  assignedChildIds: [],
  pendingAvatarPath: '',
  pendingAvatarDataUrl: '',
  memberSearch: '',
  stagedBackup: null, // validated { members, relationships, settings, exportedAt }
};

let fatherSelect;
let motherSelect;
let quickSpouseSelect;
let addChildSelect;
let relPartner1Select;
let relPartner2Select;

document.addEventListener('DOMContentLoaded', initAdminDashboard);

async function initAdminDashboard() {
  try {
    const db = await loadDatabase();
    state.members = structuredClone(db.members);
    state.relationships = structuredClone(db.relationships);
    state.settings = structuredClone(db.settings);

    initTabs();
    initGitHubConnectionPanel();
    initSearchableSelects();
    initMemberForm();
    initRelationshipForm();
    initSettingsForm();
    initBackupAndRestorePanel();

    renderAll();
    updateConnectionStatusUI();
  } catch (error) {
    console.error('Admin initialization failed:', error);
    showToast(
      'Unable to load initial JSON files. Serve this site via HTTP (GitHub Pages or localhost).',
      'error'
    );
  }
}

/* ==========================================================================
   1. GitHub Connection & Live Sync (In-Memory Token Only)
   ========================================================================== */

function initGitHubConnectionPanel() {
  const form = document.querySelector('[data-github-form]');
  const testBtn = document.querySelector('[data-github-test]');
  const reloadBtn = document.querySelector('[data-github-reload]');
  const openSyncBtn = document.querySelector('[data-open-github-tab]');

  form.owner.value = state.githubConfig.owner;
  form.repo.value = state.githubConfig.repo;
  form.branch.value = state.githubConfig.branch || 'main';
  form.token.value = ''; // Never prefilled from storage

  const syncInputsToMemory = () => {
    state.githubConfig = saveRepoConfig({
      owner: form.owner.value,
      repo: form.repo.value,
      branch: form.branch.value,
    });
    setMemoryToken(form.token.value);
    return state.githubConfig;
  };

  form.token.addEventListener('input', () => {
    setMemoryToken(form.token.value);
    if (!form.token.value.trim()) {
      state.connected = false;
      updateConnectionStatusUI();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    testBtn?.click();
  });

  testBtn?.addEventListener('click', async () => {
    const config = syncInputsToMemory();
    setButtonBusy(testBtn, true, 'Testing…');
    try {
      const info = await testGitHubConnection(config);
      if (!info.canPush) {
        state.connected = false;
        updateConnectionStatusUI();
        showToast(
          `Connected to ${info.fullName}, but this token has read-only access. Grant Contents: Read and write.`,
          'error'
        );
        return;
      }

      // Immediately pull latest JSON files & SHAs from GitHub
      await syncAllFromGitHub(config);
      state.connected = true;
      updateConnectionStatusUI();
      loadCommitHistory();
      showToast(
        `Connected to ${info.fullName} (${info.branch}) and synced latest database SHAs.`,
        'success'
      );
    } catch (error) {
      state.connected = false;
      updateConnectionStatusUI();
      handleGitHubError(error);
    } finally {
      setButtonBusy(testBtn, false, 'Test Connection');
    }
  });

  reloadBtn?.addEventListener('click', async () => {
    const config = syncInputsToMemory();
    if (!requireGitHubReady()) return;

    setButtonBusy(reloadBtn, true, 'Reloading…');
    try {
      await syncAllFromGitHub(config);
      state.connected = true;
      updateConnectionStatusUI();
      showToast('Reloaded latest members, relationships, and settings from GitHub.', 'success');
    } catch (error) {
      handleGitHubError(error);
    } finally {
      setButtonBusy(reloadBtn, false, 'Reload from GitHub');
    }
  });

  openSyncBtn?.addEventListener('click', () => {
    switchTab('github');
    document.querySelector('[data-panel="github"]')?.scrollIntoView({ behavior: 'smooth' });
  });
}

async function syncAllFromGitHub(config) {
  const [membersRes, relRes, settingsRes] = await Promise.all([
    fetchJsonFromGitHub(config, FILE_PATHS.members),
    fetchJsonFromGitHub(config, FILE_PATHS.relationships),
    fetchJsonFromGitHub(config, FILE_PATHS.settings),
  ]);

  state.members = Array.isArray(membersRes.data.members) ? membersRes.data.members : [];
  state.relationships = Array.isArray(relRes.data.relationships)
    ? relRes.data.relationships
    : [];
  state.settings = settingsRes.data || {};

  state.shas.members = membersRes.sha;
  state.shas.relationships = relRes.sha;
  state.shas.settings = settingsRes.sha;

  resetMemberForm();
  resetRelationshipForm();
  populateSettingsForm();
  renderAll();
}

function requireGitHubReady() {
  const form = document.querySelector('[data-github-form]');
  if (form) {
    state.githubConfig = saveRepoConfig({
      owner: form.owner.value,
      repo: form.repo.value,
      branch: form.branch.value,
    });
    setMemoryToken(form.token.value);
  }

  if (!hasCredentials(state.githubConfig)) {
    switchTab('github');
    showToast(
      'Connect your GitHub repository and fine-grained token first before saving changes.',
      'error'
    );
    document.querySelector('#gh-token')?.focus();
    return false;
  }
  return true;
}

function updateConnectionStatusUI() {
  const badge = document.querySelector('[data-connection-badge]');
  if (!badge) return;

  if (state.connected && state.githubConfig.owner && state.githubConfig.repo) {
    badge.textContent = `Connected: ${state.githubConfig.owner}/${state.githubConfig.repo}@${state.githubConfig.branch}`;
    badge.classList.add('is-connected');
  } else {
    badge.textContent = 'GitHub Not Connected';
    badge.classList.remove('is-connected');
  }
}

function handleGitHubError(error) {
  console.error('GitHub API error:', error);
  if (error instanceof GitHubApiError) {
    showToast(error.message, 'error');
    if (error.code === 'INVALID_TOKEN' || error.code === 'FORBIDDEN') {
      state.connected = false;
      updateConnectionStatusUI();
    }
    return;
  }
  showToast(error?.message || 'Unexpected error communicating with GitHub.', 'error');
}

/* ==========================================================================
   2. Reusable Searchable Dropdown Component (No Manual ID Entry)
   ========================================================================== */

function createSearchableSelect(
  rootEl,
  { placeholder = 'Search member...', getExcludeIds = () => [], onSelect = () => {} } = {}
) {
  const input = rootEl.querySelector('[data-ss-input]');
  const clearBtn = rootEl.querySelector('[data-ss-clear]');
  const dropdown = rootEl.querySelector('[data-ss-dropdown]');

  let selectedId = '';
  input.placeholder = placeholder;

  const formatOptionLabel = (member) => {
    const year = getYear(member.birthDate);
    return year ? `${getFullName(member)} (b. ${year})` : getFullName(member);
  };

  const renderDropdown = (query = '') => {
    const q = query.trim().toLowerCase();
    const excluded = new Set(getExcludeIds());

    const matches = state.members.filter((m) => {
      if (excluded.has(m.id)) return false;
      if (!q) return true;
      const hay = `${m.firstName} ${m.middleName || ''} ${m.lastName} ${m.nickname || ''} ${getYear(m.birthDate)}`.toLowerCase();
      return hay.includes(q);
    });

    dropdown.replaceChildren();

    if (matches.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'searchable-empty';
      empty.textContent = 'No matching family members';
      dropdown.appendChild(empty);
      dropdown.hidden = false;
      return;
    }

    matches.forEach((member) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'searchable-option';

      const nameSpan = document.createElement('span');
      nameSpan.textContent = getFullName(member, { includeNickname: Boolean(member.nickname) });

      const metaSpan = document.createElement('span');
      metaSpan.className = 'searchable-option-meta';
      metaSpan.textContent = getYear(member.birthDate)
        ? `b. ${getYear(member.birthDate)}`
        : member.status;

      btn.append(nameSpan, metaSpan);
      btn.addEventListener('click', () => {
        selectedId = member.id;
        input.value = formatOptionLabel(member);
        clearBtn.hidden = false;
        dropdown.hidden = true;
        onSelect(selectedId);
      });

      dropdown.appendChild(btn);
    });

    dropdown.hidden = false;
  };

  input.addEventListener('focus', () => renderDropdown(selectedId ? '' : input.value));
  input.addEventListener('input', () => {
    selectedId = '';
    clearBtn.hidden = input.value.length === 0;
    renderDropdown(input.value);
    onSelect('');
  });

  clearBtn.addEventListener('click', () => {
    selectedId = '';
    input.value = '';
    clearBtn.hidden = true;
    dropdown.hidden = true;
    onSelect('');
    input.focus();
  });

  document.addEventListener('click', (event) => {
    if (!rootEl.contains(event.target)) {
      dropdown.hidden = true;
    }
  });

  return {
    getValue: () => selectedId,
    setValue: (id) => {
      selectedId = id || '';
      const member = findMember(selectedId);
      if (member) {
        input.value = formatOptionLabel(member);
        clearBtn.hidden = false;
      } else {
        selectedId = '';
        input.value = '';
        clearBtn.hidden = true;
      }
      dropdown.hidden = true;
    },
    clear: () => {
      selectedId = '';
      input.value = '';
      clearBtn.hidden = true;
      dropdown.hidden = true;
    },
  };
}

function initSearchableSelects() {
  fatherSelect = createSearchableSelect(document.querySelector('[data-select="father"]'), {
    placeholder: 'Search father by name...',
    getExcludeIds: () => [state.editingMemberId, motherSelect?.getValue()].filter(Boolean),
  });

  motherSelect = createSearchableSelect(document.querySelector('[data-select="mother"]'), {
    placeholder: 'Search mother by name...',
    getExcludeIds: () => [state.editingMemberId, fatherSelect?.getValue()].filter(Boolean),
  });

  quickSpouseSelect = createSearchableSelect(
    document.querySelector('[data-select="quick-spouse"]'),
    {
      placeholder: 'Search spouse or partner...',
      getExcludeIds: () => [state.editingMemberId].filter(Boolean),
    }
  );

  addChildSelect = createSearchableSelect(document.querySelector('[data-select="add-child"]'), {
    placeholder: 'Search a member to assign as child...',
    getExcludeIds: () =>
      [
        state.editingMemberId,
        fatherSelect?.getValue(),
        motherSelect?.getValue(),
        ...state.assignedChildIds,
      ].filter(Boolean),
    onSelect: (childId) => {
      if (!childId) return;
      if (state.editingMemberId && wouldCreateCycle(childId, state.editingMemberId)) {
        showToast('Cannot assign this child: it would create circular ancestry.', 'error');
        addChildSelect.clear();
        return;
      }
      if (!state.assignedChildIds.includes(childId)) {
        state.assignedChildIds.push(childId);
        renderAssignedChildrenChips();
      }
      addChildSelect.clear();
    },
  });

  relPartner1Select = createSearchableSelect(
    document.querySelector('[data-select="rel-partner1"]'),
    {
      placeholder: 'Search Partner 1...',
      getExcludeIds: () => [relPartner2Select?.getValue()].filter(Boolean),
    }
  );

  relPartner2Select = createSearchableSelect(
    document.querySelector('[data-select="rel-partner2"]'),
    {
      placeholder: 'Search Partner 2...',
      getExcludeIds: () => [relPartner1Select?.getValue()].filter(Boolean),
    }
  );
}

/* ==========================================================================
   3. Validation, Duplicate & Circular Ancestry Guards
   ========================================================================== */

function findMember(id, list = state.members) {
  return list.find((m) => m.id === id) || null;
}

function isAncestor(candidateAncestorId, memberId, list = state.members, visited = new Set()) {
  if (!candidateAncestorId || !memberId) return false;
  if (candidateAncestorId === memberId) return true;
  if (visited.has(memberId)) return false;
  visited.add(memberId);

  const member = findMember(memberId, list);
  if (!member) return false;

  return (
    isAncestor(candidateAncestorId, member.fatherId, list, visited) ||
    isAncestor(candidateAncestorId, member.motherId, list, visited)
  );
}

function wouldCreateCycle(childId, parentId, list = state.members) {
  if (!childId || !parentId) return false;
  if (childId === parentId) return true;
  return isAncestor(childId, parentId, list);
}

function isDuplicateMember({ firstName, lastName, birthDate }, ignoreId = null) {
  const norm = (v) => String(v || '').trim().toLowerCase();
  return state.members.some(
    (m) =>
      m.id !== ignoreId &&
      norm(m.firstName) === norm(firstName) &&
      norm(m.lastName) === norm(lastName) &&
      norm(m.birthDate) === norm(birthDate)
  );
}

function isDuplicateRelationship(p1, p2, ignoreRelId = null) {
  return state.relationships.some(
    (rel) =>
      rel.id !== ignoreRelId &&
      ((rel.partner1Id === p1 && rel.partner2Id === p2) ||
        (rel.partner1Id === p2 && rel.partner2Id === p1))
  );
}

/* ==========================================================================
   4. Members CRUD (Direct GitHub Commits + Photo Upload to assets/images/)
   ========================================================================== */

function initMemberForm() {
  const form = document.querySelector('[data-member-form]');
  const statusSelect = form.querySelector('[name="status"]');
  const deathField = form.querySelector('[data-death-date-field]');
  const fileInput = form.querySelector('[data-avatar-input]');
  const resetBtn = form.querySelector('[data-member-form-cancel]');
  const submitBtn = form.querySelector('[data-member-submit-label]');
  const addNewBtn = document.querySelector('[data-open-add-member]');
  const searchInput = document.querySelector('[data-admin-member-search]');

  const syncDeathVisibility = () => {
    const isDeceased = statusSelect.value === 'Deceased';
    deathField.hidden = !isDeceased;
    if (!isDeceased) form.querySelector('[name="deathDate"]').value = '';
  };

  statusSelect.addEventListener('change', syncDeathVisibility);
  syncDeathVisibility();

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;

    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      showToast('Invalid file type. Upload JPG, PNG, WebP, or SVG.', 'error');
      fileInput.value = '';
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      showToast('Image is too large. Maximum size is 2 MB.', 'error');
      fileInput.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const safeName = file.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
      const targetId = state.editingMemberId || generateNextId(state.members, 'mem');
      state.pendingAvatarPath = `assets/images/members/${targetId}-${safeName}`;
      state.pendingAvatarDataUrl = String(reader.result);

      const preview = document.querySelector('[data-avatar-preview]');
      if (preview) preview.src = state.pendingAvatarDataUrl;
      const hint = document.querySelector('[data-avatar-filename]');
      if (hint) hint.textContent = `Will upload to GitHub: ${state.pendingAvatarPath}`;
    };
    reader.readAsDataURL(file);
  });

  addNewBtn?.addEventListener('click', () => {
    resetMemberForm();
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    form.querySelector('[name="firstName"]').focus();
  });

  resetBtn?.addEventListener('click', resetMemberForm);

  searchInput?.addEventListener('input', (event) => {
    state.memberSearch = event.target.value.trim().toLowerCase();
    renderMembersTable();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.isSaving) return;
    clearFormErrors(form);

    const firstName = form.firstName.value.trim();
    const middleName = form.middleName.value.trim();
    const lastName = form.lastName.value.trim();
    const nickname = form.nickname.value.trim();
    const birthDate = form.birthDate.value;
    const status = form.status.value;
    const deathDate = status === 'Deceased' ? form.deathDate.value || null : null;
    const gender = form.gender.value;
    const biography = form.biography.value.trim();
    const fatherId = fatherSelect.getValue() || null;
    const motherId = motherSelect.getValue() || null;
    const quickSpouseId = quickSpouseSelect.getValue() || null;

    let valid = true;
    if (!firstName) {
      setFieldError(form, 'firstName', 'First name is required.');
      valid = false;
    }
    if (!lastName) {
      setFieldError(form, 'lastName', 'Last name is required.');
      valid = false;
    }
    if (!birthDate) {
      setFieldError(form, 'birthDate', 'Birth date is required.');
      valid = false;
    }
    if (deathDate && birthDate && deathDate < birthDate) {
      setFieldError(form, 'deathDate', 'Date of passing cannot be earlier than birth date.');
      valid = false;
    }
    if (!valid) {
      showToast('Please fix the highlighted form errors.', 'error');
      return;
    }

    if (isDuplicateMember({ firstName, lastName, birthDate }, state.editingMemberId)) {
      setFieldError(form, 'firstName', 'A member with this exact name and birth date already exists.');
      showToast('Duplicate record prevented: member already exists.', 'error');
      return;
    }

    const memberId = state.editingMemberId || generateNextId(state.members, 'mem');

    if (fatherId && motherId && fatherId === motherId) {
      showToast('Father and Mother cannot be the same person.', 'error');
      return;
    }
    if (fatherId && wouldCreateCycle(memberId, fatherId)) {
      showToast('Invalid father assignment: this would create circular ancestry.', 'error');
      return;
    }
    if (motherId && wouldCreateCycle(memberId, motherId)) {
      showToast('Invalid mother assignment: this would create circular ancestry.', 'error');
      return;
    }

    for (const childId of state.assignedChildIds) {
      if (childId === memberId || childId === fatherId || childId === motherId) {
        showToast('Invalid child assignment: a member cannot be their own child or parent.', 'error');
        return;
      }
      if (wouldCreateCycle(childId, memberId)) {
        showToast('Circular ancestry prevented on assigned child.', 'error');
        return;
      }
    }

    if (quickSpouseId) {
      if (quickSpouseId === memberId) {
        showToast('A member cannot be paired with themselves.', 'error');
        return;
      }
      if (isAncestor(quickSpouseId, memberId) || isAncestor(memberId, quickSpouseId)) {
        showToast('Invalid relationship: cannot pair direct ancestors and descendants.', 'error');
        return;
      }
    }

    // Require GitHub connection before committing
    if (!requireGitHubReady()) return;

    const existing = findMember(memberId);
    let profilePicture =
      existing?.profilePicture ||
      state.settings.defaultAvatar ||
      'assets/images/avatar-placeholder.svg';

    const nextMembers = structuredClone(state.members);
    const nextRelationships = structuredClone(state.relationships);
    const needsRelUpdate = Boolean(
      quickSpouseId && !isDuplicateRelationship(memberId, quickSpouseId)
    );

    const originalLabel = submitBtn.textContent;
    state.isSaving = true;
    setButtonBusy(submitBtn, true, 'Saving to GitHub…');

    try {
      // 1. Upload profile photograph to assets/images/ on GitHub if selected
      if (state.pendingAvatarDataUrl && state.pendingAvatarPath) {
        const imgRes = await commitImageDataUrl(
          state.githubConfig,
          state.pendingAvatarPath,
          state.pendingAvatarDataUrl,
          `Upload profile photo for ${firstName} ${lastName}`
        );
        profilePicture = imgRes.path;
      }

      // 2. Prepare next members array
      const record = {
        id: memberId,
        firstName,
        middleName,
        lastName,
        nickname,
        birthDate,
        deathDate,
        gender,
        profilePicture,
        fatherId,
        motherId,
        biography,
        status,
      };

      if (existing) {
        const idx = nextMembers.findIndex((m) => m.id === memberId);
        nextMembers[idx] = record;
      } else {
        nextMembers.push(record);
      }
      applyAssignedChildren(nextMembers, record, state.assignedChildIds);

      // 3. Commit members.json to GitHub (verifies SHA first)
      const today = new Date().toISOString().slice(0, 10);
      const memberAction = existing ? 'Update' : 'Add';
      const memCommit = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.members,
        { schemaVersion: '1.0.0', updatedAt: today, members: nextMembers },
        `${memberAction} family member: ${firstName} ${lastName}`,
        state.shas.members
      );
      state.shas.members = memCommit.sha;

      // 4. Commit relationships.json if a new spouse was linked
      if (needsRelUpdate) {
        nextRelationships.push({
          id: generateNextId(nextRelationships, 'rel'),
          type: 'marriage',
          partner1Id: memberId,
          partner2Id: quickSpouseId,
          startDate: '',
          endDate: null,
          status: 'active',
          location: '',
          notes: '',
        });

        const relCommit = await commitJsonFile(
          state.githubConfig,
          FILE_PATHS.relationships,
          { schemaVersion: '1.0.0', updatedAt: today, relationships: nextRelationships },
          `Link spouse relationship for ${firstName} ${lastName}`,
          state.shas.relationships
        );
        state.shas.relationships = relCommit.sha;
      }

      // 5. Only after GitHub confirms: update UI state & notify success
      state.members = nextMembers;
      state.relationships = nextRelationships;
      state.connected = true;
      updateConnectionStatusUI();
      renderAll();
      resetMemberForm();
      showToast(
        `GitHub confirmed: ${existing ? 'updated' : 'added'} ${getFullName(record)}.`,
        'success'
      );
    } catch (error) {
      handleGitHubError(error);
    } finally {
      state.isSaving = false;
      setButtonBusy(submitBtn, false, originalLabel);
    }
  });
}

function applyAssignedChildren(memberList, parentMember, desiredChildIds) {
  const desiredSet = new Set(desiredChildIds);
  const parentSlot = parentMember.gender === 'Female' ? 'motherId' : 'fatherId';

  memberList.forEach((candidate) => {
    if (candidate.id === parentMember.id) return;
    const currentlyLinked =
      candidate.fatherId === parentMember.id || candidate.motherId === parentMember.id;

    if (desiredSet.has(candidate.id) && !currentlyLinked) {
      if (!candidate[parentSlot]) {
        candidate[parentSlot] = parentMember.id;
      } else {
        const altSlot = parentSlot === 'fatherId' ? 'motherId' : 'fatherId';
        candidate[altSlot] = parentMember.id;
      }
    } else if (!desiredSet.has(candidate.id) && currentlyLinked) {
      if (candidate.fatherId === parentMember.id) candidate.fatherId = null;
      if (candidate.motherId === parentMember.id) candidate.motherId = null;
    }
  });
}

function editMember(memberId) {
  const member = findMember(memberId);
  if (!member) return;

  const form = document.querySelector('[data-member-form]');
  clearFormErrors(form);

  state.editingMemberId = member.id;
  state.pendingAvatarPath = '';
  state.pendingAvatarDataUrl = '';

  form.firstName.value = member.firstName || '';
  form.middleName.value = member.middleName || '';
  form.lastName.value = member.lastName || '';
  form.nickname.value = member.nickname || '';
  form.birthDate.value = member.birthDate || '';
  form.status.value = member.status || 'Living';
  form.deathDate.value = member.deathDate || '';
  form.gender.value = member.gender || 'Female';
  form.biography.value = member.biography || '';

  form.querySelector('[data-death-date-field]').hidden = member.status !== 'Deceased';

  const preview = document.querySelector('[data-avatar-preview]');
  if (preview) {
    preview.src = resolveAssetUrl(member.profilePicture || state.settings.defaultAvatar);
  }
  const hint = document.querySelector('[data-avatar-filename]');
  if (hint) hint.textContent = member.profilePicture || 'Using default avatar';

  fatherSelect.setValue(member.fatherId);
  motherSelect.setValue(member.motherId);

  const existingRel = state.relationships.find(
    (r) => r.partner1Id === member.id || r.partner2Id === member.id
  );
  const existingSpouseId = existingRel
    ? existingRel.partner1Id === member.id
      ? existingRel.partner2Id
      : existingRel.partner1Id
    : '';
  quickSpouseSelect.setValue(existingSpouseId);

  state.assignedChildIds = state.members
    .filter((m) => m.fatherId === member.id || m.motherId === member.id)
    .map((m) => m.id);
  renderAssignedChildrenChips();

  document.querySelector('[data-member-form-title]').textContent = `Edit Member: ${getFullName(member)}`;
  document.querySelector('[data-member-submit-label]').textContent = 'Save Changes to GitHub';
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetMemberForm() {
  const form = document.querySelector('[data-member-form]');
  if (!form) return;
  form.reset();
  clearFormErrors(form);

  state.editingMemberId = null;
  state.assignedChildIds = [];
  state.pendingAvatarPath = '';
  state.pendingAvatarDataUrl = '';

  fatherSelect?.clear();
  motherSelect?.clear();
  quickSpouseSelect?.clear();
  addChildSelect?.clear();
  renderAssignedChildrenChips();

  form.querySelector('[data-death-date-field]').hidden = true;
  const preview = document.querySelector('[data-avatar-preview]');
  if (preview) {
    preview.src = resolveAssetUrl(
      state.settings.defaultAvatar || 'assets/images/avatar-placeholder.svg'
    );
  }
  const hint = document.querySelector('[data-avatar-filename]');
  if (hint) hint.textContent = 'JPG, PNG, WebP, or SVG (max 2 MB) · saved to assets/images/';

  document.querySelector('[data-member-form-title]').textContent = 'Add New Family Member';
  document.querySelector('[data-member-submit-label]').textContent = 'Save Member to GitHub';
}

async function confirmDeleteMember(memberId) {
  if (state.isSaving) return;
  const member = findMember(memberId);
  if (!member) return;

  const { confirmed, createBackup } = await openConfirmDialog({
    title: 'Delete Family Member from GitHub?',
    message: `Permanently delete ${getFullName(member)} from database/members.json on GitHub? Linked parent references and relationships will also be cleaned up.`,
    confirmLabel: 'Delete from GitHub',
    danger: true,
    offerBackup: true,
  });

  if (!confirmed) return;
  if (!requireGitHubReady()) return;
  if (createBackup) {
    downloadBackupSnapshot('pre-delete-backup');
  }

  const nextMembers = structuredClone(state.members).filter((m) => m.id !== memberId);
  nextMembers.forEach((m) => {
    if (m.fatherId === memberId) m.fatherId = null;
    if (m.motherId === memberId) m.motherId = null;
  });

  const nextRelationships = state.relationships.filter(
    (rel) => rel.partner1Id !== memberId && rel.partner2Id !== memberId
  );
  const relChanged = nextRelationships.length !== state.relationships.length;

  const nextSettings = structuredClone(state.settings);
  const settingsChanged =
    Array.isArray(nextSettings.rootMemberIds) && nextSettings.rootMemberIds.includes(memberId);
  if (settingsChanged) {
    nextSettings.rootMemberIds = nextSettings.rootMemberIds.filter((id) => id !== memberId);
  }

  state.isSaving = true;
  try {
    const today = new Date().toISOString().slice(0, 10);
    const memCommit = await commitJsonFile(
      state.githubConfig,
      FILE_PATHS.members,
      { schemaVersion: '1.0.0', updatedAt: today, members: nextMembers },
      `Delete family member: ${getFullName(member)}`,
      state.shas.members
    );
    state.shas.members = memCommit.sha;

    if (relChanged) {
      const relCommit = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.relationships,
        { schemaVersion: '1.0.0', updatedAt: today, relationships: nextRelationships },
        `Remove relationships for deleted member: ${getFullName(member)}`,
        state.shas.relationships
      );
      state.shas.relationships = relCommit.sha;
    }

    if (settingsChanged) {
      const setCommit = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.settings,
        { ...nextSettings, schemaVersion: '1.0.0', updatedAt: today },
        `Update rootMemberIds after deleting ${getFullName(member)}`,
        state.shas.settings
      );
      state.shas.settings = setCommit.sha;
    }

    state.members = nextMembers;
    state.relationships = nextRelationships;
    state.settings = nextSettings;
    if (state.editingMemberId === memberId) resetMemberForm();
    renderAll();
    showToast(`GitHub confirmed: deleted ${getFullName(member)}.`, 'success');
  } catch (error) {
    handleGitHubError(error);
  } finally {
    state.isSaving = false;
  }
}

function renderAssignedChildrenChips() {
  const container = document.querySelector('[data-assigned-children]');
  if (!container) return;
  container.replaceChildren();

  state.assignedChildIds.forEach((childId) => {
    const child = findMember(childId);
    if (!child) return;

    const chip = document.createElement('span');
    chip.className = 'member-chip';
    chip.textContent = getFullName(child);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.setAttribute('aria-label', `Remove ${getFullName(child)}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      state.assignedChildIds = state.assignedChildIds.filter((id) => id !== childId);
      renderAssignedChildrenChips();
    });

    chip.appendChild(removeBtn);
    container.appendChild(chip);
  });
}

/* ==========================================================================
   5. Relationships CRUD (Direct GitHub Commits)
   ========================================================================== */

function initRelationshipForm() {
  const form = document.querySelector('[data-rel-form]');
  const cancelBtn = form.querySelector('[data-rel-cancel]');
  const submitBtn = form.querySelector('[data-rel-submit-label]');

  cancelBtn?.addEventListener('click', resetRelationshipForm);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.isSaving) return;
    clearFormErrors(form);

    const partner1Id = relPartner1Select.getValue();
    const partner2Id = relPartner2Select.getValue();
    const type = form.type.value;
    const status = form.status.value;
    const startDate = form.startDate.value || '';
    const endDate = form.endDate.value || null;
    const location = form.location.value.trim();
    const notes = form.notes.value.trim();

    if (!partner1Id || !partner2Id) {
      showToast('Please select both Partner 1 and Partner 2 from the dropdowns.', 'error');
      return;
    }
    if (partner1Id === partner2Id) {
      showToast('Invalid relationship: Partner 1 and Partner 2 cannot be the same person.', 'error');
      return;
    }
    if (isAncestor(partner1Id, partner2Id) || isAncestor(partner2Id, partner1Id)) {
      showToast('Invalid relationship: cannot pair direct ancestors and descendants.', 'error');
      return;
    }
    if (isDuplicateRelationship(partner1Id, partner2Id, state.editingRelId)) {
      showToast('Duplicate relationship prevented: these two members are already linked.', 'error');
      return;
    }
    if (startDate && endDate && endDate < startDate) {
      setFieldError(form, 'endDate', 'End date cannot be earlier than start date.');
      showToast('End date cannot be earlier than start date.', 'error');
      return;
    }

    if (!requireGitHubReady()) return;

    const relId = state.editingRelId || generateNextId(state.relationships, 'rel');
    const record = {
      id: relId,
      type,
      partner1Id,
      partner2Id,
      startDate,
      endDate,
      status,
      location,
      notes,
    };

    const nextRelationships = structuredClone(state.relationships);
    const idx = nextRelationships.findIndex((r) => r.id === relId);
    if (idx >= 0) {
      nextRelationships[idx] = record;
    } else {
      nextRelationships.push(record);
    }

    const originalLabel = submitBtn.textContent;
    state.isSaving = true;
    setButtonBusy(submitBtn, true, 'Saving to GitHub…');

    try {
      const today = new Date().toISOString().slice(0, 10);
      const p1 = findMember(partner1Id);
      const p2 = findMember(partner2Id);
      const commitRes = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.relationships,
        { schemaVersion: '1.0.0', updatedAt: today, relationships: nextRelationships },
        `${idx >= 0 ? 'Update' : 'Add'} ${type}: ${p1 ? getFullName(p1) : partner1Id} & ${p2 ? getFullName(p2) : partner2Id}`,
        state.shas.relationships
      );

      state.shas.relationships = commitRes.sha;
      state.relationships = nextRelationships;
      renderAll();
      resetRelationshipForm();
      showToast(
        `GitHub confirmed: ${idx >= 0 ? 'updated' : 'added'} relationship.`,
        'success'
      );
    } catch (error) {
      handleGitHubError(error);
    } finally {
      state.isSaving = false;
      setButtonBusy(submitBtn, false, originalLabel);
    }
  });
}

function editRelationship(relId) {
  const rel = state.relationships.find((r) => r.id === relId);
  if (!rel) return;

  const form = document.querySelector('[data-rel-form]');
  state.editingRelId = rel.id;
  relPartner1Select.setValue(rel.partner1Id);
  relPartner2Select.setValue(rel.partner2Id);
  form.type.value = rel.type || 'marriage';
  form.status.value = rel.status || 'active';
  form.startDate.value = rel.startDate || '';
  form.endDate.value = rel.endDate || '';
  form.location.value = rel.location || '';
  form.notes.value = rel.notes || '';

  document.querySelector('[data-rel-form-title]').textContent = 'Edit Relationship';
  document.querySelector('[data-rel-submit-label]').textContent = 'Save Relationship to GitHub';
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetRelationshipForm() {
  const form = document.querySelector('[data-rel-form]');
  if (!form) return;
  form.reset();
  clearFormErrors(form);
  state.editingRelId = null;
  relPartner1Select?.clear();
  relPartner2Select?.clear();
  document.querySelector('[data-rel-form-title]').textContent = 'Add Marriage or Partnership';
  document.querySelector('[data-rel-submit-label]').textContent = 'Save Relationship to GitHub';
}

async function confirmDeleteRelationship(relId) {
  if (state.isSaving) return;
  const rel = state.relationships.find((r) => r.id === relId);
  if (!rel) return;

  const p1 = findMember(rel.partner1Id);
  const p2 = findMember(rel.partner2Id);
  const label = `${p1 ? getFullName(p1) : rel.partner1Id} & ${p2 ? getFullName(p2) : rel.partner2Id}`;

  const { confirmed, createBackup } = await openConfirmDialog({
    title: 'Remove Relationship from GitHub?',
    message: `Permanently delete the ${rel.type} record between ${label} in database/relationships.json?`,
    confirmLabel: 'Remove from GitHub',
    danger: true,
    offerBackup: true,
  });

  if (!confirmed) return;
  if (!requireGitHubReady()) return;
  if (createBackup) {
    downloadBackupSnapshot('pre-delete-backup');
  }

  const nextRelationships = state.relationships.filter((r) => r.id !== relId);
  state.isSaving = true;

  try {
    const today = new Date().toISOString().slice(0, 10);
    const commitRes = await commitJsonFile(
      state.githubConfig,
      FILE_PATHS.relationships,
      { schemaVersion: '1.0.0', updatedAt: today, relationships: nextRelationships },
      `Remove relationship: ${label}`,
      state.shas.relationships
    );

    state.shas.relationships = commitRes.sha;
    state.relationships = nextRelationships;
    if (state.editingRelId === relId) resetRelationshipForm();
    renderAll();
    showToast('GitHub confirmed: relationship removed.', 'success');
  } catch (error) {
    handleGitHubError(error);
  } finally {
    state.isSaving = false;
  }
}

/* ==========================================================================
   6. Site Settings (Direct GitHub Commit)
   ========================================================================== */

function initSettingsForm() {
  const form = document.querySelector('[data-settings-form]');
  const submitBtn = form.querySelector('[data-settings-submit]');
  populateSettingsForm();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.isSaving) return;
    clearFormErrors(form);

    const siteTitle = form.siteTitle.value.trim();
    const familyName = form.familyName.value.trim();
    const tagline = form.tagline.value.trim();
    const foundedYear = Number(form.foundedYear.value) || null;

    if (!siteTitle) {
      setFieldError(form, 'siteTitle', 'Website title is required.');
      return;
    }
    if (!familyName) {
      setFieldError(form, 'familyName', 'Family surname / name is required.');
      return;
    }

    if (!requireGitHubReady()) return;

    const today = new Date().toISOString().slice(0, 10);
    const nextSettings = {
      ...state.settings,
      schemaVersion: '1.0.0',
      updatedAt: today,
      siteTitle,
      familyName,
      tagline,
      foundedYear,
      display: {
        ...(state.settings.display || {}),
        showNicknames: form.showNicknames.checked,
        showLivingStatus: form.showLivingStatus.checked,
        showBirthDates: form.showBirthDates.checked,
      },
    };

    state.isSaving = true;
    setButtonBusy(submitBtn, true, 'Saving to GitHub…');

    try {
      const commitRes = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.settings,
        nextSettings,
        `Update website settings: ${siteTitle}`,
        state.shas.settings
      );

      state.shas.settings = commitRes.sha;
      state.settings = nextSettings;
      renderStats();
      showToast('GitHub confirmed: website settings updated.', 'success');
    } catch (error) {
      handleGitHubError(error);
    } finally {
      state.isSaving = false;
      setButtonBusy(submitBtn, false, 'Save Settings to GitHub');
    }
  });
}

function populateSettingsForm() {
  const form = document.querySelector('[data-settings-form]');
  if (!form) return;

  form.siteTitle.value = state.settings.siteTitle || '';
  form.familyName.value = state.settings.familyName || '';
  form.tagline.value = state.settings.tagline || '';
  form.foundedYear.value = state.settings.foundedYear || '';
  form.showNicknames.checked = state.settings.display?.showNicknames !== false;
  form.showLivingStatus.checked = state.settings.display?.showLivingStatus !== false;
  form.showBirthDates.checked = state.settings.display?.showBirthDates !== false;
}

/* ==========================================================================
   7. Rendering Tables, Stats, Tabs, Modals & Toasts
   ========================================================================== */

function initTabs() {
  document.querySelectorAll('[data-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.tab));
  });
}

function switchTab(tabName) {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.querySelectorAll('[data-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== tabName;
  });
}

function renderAll() {
  renderStats();
  renderMembersTable();
  renderRelationshipsTable();
}

function renderStats() {
  const memberCountEl = document.querySelector('[data-admin-stat="members"]');
  const relCountEl = document.querySelector('[data-admin-stat="relationships"]');
  const familyNameEl = document.querySelector('[data-admin-stat="family"]');

  if (memberCountEl) memberCountEl.textContent = String(state.members.length);
  if (relCountEl) relCountEl.textContent = String(state.relationships.length);
  if (familyNameEl) familyNameEl.textContent = state.settings.familyName || 'Family Archive';
}

function renderMembersTable() {
  const tbody = document.querySelector('[data-members-tbody]');
  if (!tbody) return;
  tbody.replaceChildren();

  const filtered = state.members.filter((m) => {
    if (!state.memberSearch) return true;
    const hay = `${m.firstName} ${m.middleName || ''} ${m.lastName} ${m.nickname || ''}`.toLowerCase();
    return hay.includes(state.memberSearch);
  });

  filtered.forEach((member) => {
    const tr = document.createElement('tr');

    const tdMember = document.createElement('td');
    const cell = document.createElement('div');
    cell.className = 'member-cell';

    const img = document.createElement('img');
    img.className = 'member-cell-avatar';
    img.src = resolveAssetUrl(member.profilePicture || state.settings.defaultAvatar);
    img.alt = '';

    const textWrap = document.createElement('div');
    const nameEl = document.createElement('span');
    nameEl.className = 'member-cell-name';
    nameEl.textContent = getFullName(member);
    const subEl = document.createElement('span');
    subEl.className = 'member-cell-sub';
    subEl.textContent = member.nickname ? `"${member.nickname}"` : member.gender || '';

    textWrap.append(nameEl, subEl);
    cell.append(img, textWrap);
    tdMember.appendChild(cell);

    const tdBirth = document.createElement('td');
    tdBirth.textContent = member.birthDate || '—';

    const tdParents = document.createElement('td');
    const father = findMember(member.fatherId);
    const mother = findMember(member.motherId);
    const parentNames = [father && getFullName(father), mother && getFullName(mother)].filter(
      Boolean
    );
    tdParents.textContent = parentNames.length ? parentNames.join(' & ') : '—';

    const tdStatus = document.createElement('td');
    tdStatus.textContent = member.status || 'Living';

    const tdActions = document.createElement('td');
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'table-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'icon-action-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => editMember(member.id));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-action-btn icon-action-btn--danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => confirmDeleteMember(member.id));

    actionsWrap.append(editBtn, delBtn);
    tdActions.appendChild(actionsWrap);

    tr.append(tdMember, tdBirth, tdParents, tdStatus, tdActions);
    tbody.appendChild(tr);
  });
}

function renderRelationshipsTable() {
  const tbody = document.querySelector('[data-rel-tbody]');
  if (!tbody) return;
  tbody.replaceChildren();

  state.relationships.forEach((rel) => {
    const tr = document.createElement('tr');
    const p1 = findMember(rel.partner1Id);
    const p2 = findMember(rel.partner2Id);

    const tdCouple = document.createElement('td');
    tdCouple.textContent = `${p1 ? getFullName(p1) : rel.partner1Id} & ${p2 ? getFullName(p2) : rel.partner2Id}`;

    const tdType = document.createElement('td');
    tdType.textContent = capitalize(rel.type);

    const tdStatus = document.createElement('td');
    tdStatus.textContent = capitalize(rel.status);

    const tdDate = document.createElement('td');
    tdDate.textContent = rel.startDate || '—';

    const tdActions = document.createElement('td');
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'table-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'icon-action-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => editRelationship(rel.id));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-action-btn icon-action-btn--danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => confirmDeleteRelationship(rel.id));

    actionsWrap.append(editBtn, delBtn);
    tdActions.appendChild(actionsWrap);

    tr.append(tdCouple, tdType, tdStatus, tdDate, tdActions);
    tbody.appendChild(tr);
  });
}

function openConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  danger = false,
  offerBackup = false,
}) {
  return new Promise((resolve) => {
    const backdrop = document.querySelector('[data-confirm-backdrop]');
    const titleEl = document.querySelector('[data-confirm-title]');
    const msgEl = document.querySelector('[data-confirm-message]');
    const okBtn = document.querySelector('[data-confirm-ok]');
    const cancelBtn = document.querySelector('[data-confirm-cancel]');
    const backupRow = document.querySelector('[data-confirm-backup-row]');
    const backupCheckbox = document.querySelector('[data-confirm-backup-checkbox]');

    titleEl.textContent = title;
    msgEl.textContent = message;
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? 'btn btn--danger' : 'btn btn--primary';

    if (backupRow && backupCheckbox) {
      backupRow.hidden = !offerBackup;
      backupCheckbox.checked = offerBackup;
    }

    const cleanup = (confirmed) => {
      const createBackup = Boolean(offerBackup && backupCheckbox?.checked);
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve({ confirmed, createBackup });
    };

    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === backdrop) cleanup(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);

    backdrop.classList.add('is-open');
    backdrop.setAttribute('aria-hidden', 'false');
    cancelBtn.focus();
  });
}

/* ==========================================================================
   8. Portable Backup, Import Validation, Restore & GitHub Commit History
   ========================================================================== */

function createPortableBackupBundle() {
  return {
    format: 'family-heritage-portable-backup',
    schemaVersion: '1.0.0',
    exportedAt: new Date().toISOString(),
    source: {
      siteTitle: state.settings.siteTitle || 'Our Family Heritage',
      familyName: state.settings.familyName || 'Family Archive',
    },
    database: {
      members: structuredClone(state.members),
      relationships: structuredClone(state.relationships),
      settings: structuredClone(state.settings),
    },
  };
}

function downloadBackupSnapshot(prefix = 'family-archive-backup') {
  const dateStamp = new Date().toISOString().slice(0, 10);
  const filename = `${prefix}-${dateStamp}.json`;
  downloadJsonFile(filename, createPortableBackupBundle());
  showToast(`Downloaded portable backup: ${filename}`, 'info');
}

function initBackupAndRestorePanel() {
  const downloadFullBtn = document.querySelector('[data-backup-download-all]');
  const importInput = document.querySelector('[data-backup-import-input]');
  const restoreBtn = document.querySelector('[data-backup-restore-btn]');
  const refreshCommitsBtn = document.querySelector('[data-commits-refresh]');

  downloadFullBtn?.addEventListener('click', () => {
    downloadBackupSnapshot('family-archive-backup');
  });

  importInput?.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    if (!file) return;

    state.stagedBackup = null;
    if (restoreBtn) restoreBtn.disabled = true;

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const result = validateBackupPayload(parsed);

      renderBackupValidation(result, file.name);
      if (result.valid) {
        state.stagedBackup = result.normalized;
        if (restoreBtn) restoreBtn.disabled = false;
        showToast('Backup file validated and ready to restore.', 'success');
      } else {
        showToast(`Backup validation failed (${result.errors.length} issue(s)).`, 'error');
      }
    } catch {
      renderBackupValidation(
        { valid: false, errors: ['File is not valid JSON. Please select a valid backup .json file.'] },
        file.name
      );
      showToast('Invalid JSON file selected.', 'error');
    }
  });

  restoreBtn?.addEventListener('click', async () => {
    if (state.isSaving || !state.stagedBackup) return;

    const { members, relationships, settings } = state.stagedBackup;
    const { confirmed, createBackup } = await openConfirmDialog({
      title: 'Restore Backup to GitHub?',
      message: `This will replace database/members.json (${members.length} members), database/relationships.json (${relationships.length} relationships), and database/settings.json on GitHub.`,
      confirmLabel: 'Restore to GitHub',
      danger: true,
      offerBackup: true,
    });

    if (!confirmed) return;
    if (!requireGitHubReady()) return;

    if (createBackup) {
      downloadBackupSnapshot('pre-restore-backup');
    }

    state.isSaving = true;
    setButtonBusy(restoreBtn, true, 'Restoring to GitHub…');

    try {
      const today = new Date().toISOString().slice(0, 10);
      const memRes = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.members,
        { schemaVersion: '1.0.0', updatedAt: today, members },
        `Restore members.json from backup (${members.length} members)`,
        state.shas.members
      );
      state.shas.members = memRes.sha;

      const relRes = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.relationships,
        { schemaVersion: '1.0.0', updatedAt: today, relationships },
        `Restore relationships.json from backup (${relationships.length} relationships)`,
        state.shas.relationships
      );
      state.shas.relationships = relRes.sha;

      const setRes = await commitJsonFile(
        state.githubConfig,
        FILE_PATHS.settings,
        { ...settings, schemaVersion: '1.0.0', updatedAt: today },
        'Restore settings.json from backup',
        state.shas.settings
      );
      state.shas.settings = setRes.sha;

      state.members = structuredClone(members);
      state.relationships = structuredClone(relationships);
      state.settings = structuredClone(settings);
      state.stagedBackup = null;
      if (importInput) importInput.value = '';
      renderBackupValidation(null);
      resetMemberForm();
      resetRelationshipForm();
      populateSettingsForm();
      renderAll();
      loadCommitHistory();
      showToast('GitHub confirmed: complete database backup restored.', 'success');
    } catch (error) {
      handleGitHubError(error);
    } finally {
      state.isSaving = false;
      setButtonBusy(restoreBtn, false, 'Restore Backup to GitHub');
      if (restoreBtn) restoreBtn.disabled = !state.stagedBackup;
    }
  });

  refreshCommitsBtn?.addEventListener('click', () => loadCommitHistory(true));
}

/**
 * Validates an imported portable JSON backup before allowing restore.
 */
function validateBackupPayload(parsed) {
  const errors = [];
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, errors: ['Root JSON payload must be an object.'] };
  }

  const db = parsed.database && typeof parsed.database === 'object' ? parsed.database : parsed;
  const members = db.members;
  const relationships = db.relationships;
  const settings = db.settings;

  if (!Array.isArray(members)) {
    errors.push('Missing or invalid "members" array.');
  }
  if (!Array.isArray(relationships)) {
    errors.push('Missing or invalid "relationships" array.');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    errors.push('Missing or invalid "settings" object.');
  }
  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const idSet = new Set();
  const dupKeys = new Set();

  members.forEach((m, idx) => {
    const label = `Member #${idx + 1}`;
    if (!m || typeof m !== 'object') {
      errors.push(`${label} is not a valid object.`);
      return;
    }
    if (!m.id || typeof m.id !== 'string') errors.push(`${label} is missing a unique string "id".`);
    else if (idSet.has(m.id)) errors.push(`Duplicate member ID found: "${m.id}".`);
    else idSet.add(m.id);

    if (!m.firstName || !m.lastName) {
      errors.push(`${label} (${m.id || 'no ID'}) must include firstName and lastName.`);
    }
    if (!m.birthDate) {
      errors.push(`${label} (${m.id || 'no ID'}) is missing birthDate.`);
    }

    const dupKey = `${String(m.firstName || '').trim().toLowerCase()}|${String(m.lastName || '').trim().toLowerCase()}|${String(m.birthDate || '').trim()}`;
    if (dupKeys.has(dupKey)) {
      errors.push(`Duplicate member record detected: ${m.firstName} ${m.lastName} (${m.birthDate}).`);
    } else {
      dupKeys.add(dupKey);
    }
  });

  // Parent & circular ancestry checks
  members.forEach((m) => {
    if (!m || !m.id) return;
    if (m.fatherId && !idSet.has(m.fatherId)) {
      errors.push(`Member "${m.id}" references missing fatherId "${m.fatherId}".`);
    }
    if (m.motherId && !idSet.has(m.motherId)) {
      errors.push(`Member "${m.id}" references missing motherId "${m.motherId}".`);
    }
    if (m.fatherId && m.motherId && m.fatherId === m.motherId) {
      errors.push(`Member "${m.id}" has identical fatherId and motherId.`);
    }
    if (m.fatherId && wouldCreateCycle(m.id, m.fatherId, members)) {
      errors.push(`Circular ancestry detected involving member "${m.id}" and father "${m.fatherId}".`);
    }
    if (m.motherId && wouldCreateCycle(m.id, m.motherId, members)) {
      errors.push(`Circular ancestry detected involving member "${m.id}" and mother "${m.motherId}".`);
    }
  });

  // Relationship integrity checks
  const relPairSet = new Set();
  relationships.forEach((rel, idx) => {
    const label = `Relationship #${idx + 1}`;
    if (!rel || typeof rel !== 'object') {
      errors.push(`${label} is not a valid object.`);
      return;
    }
    if (!rel.partner1Id || !rel.partner2Id) {
      errors.push(`${label} is missing partner1Id or partner2Id.`);
      return;
    }
    if (!idSet.has(rel.partner1Id) || !idSet.has(rel.partner2Id)) {
      errors.push(`${label} references an unknown member ID.`);
      return;
    }
    if (rel.partner1Id === rel.partner2Id) {
      errors.push(`${label} pairs a member with themselves.`);
      return;
    }
    const pairKey = [rel.partner1Id, rel.partner2Id].sort().join('::');
    if (relPairSet.has(pairKey)) {
      errors.push(`Duplicate relationship found between "${rel.partner1Id}" and "${rel.partner2Id}".`);
    } else {
      relPairSet.add(pairKey);
    }
    if (
      isAncestor(rel.partner1Id, rel.partner2Id, members) ||
      isAncestor(rel.partner2Id, rel.partner1Id, members)
    ) {
      errors.push(`${label} pairs direct ancestor and descendant.`);
    }
  });

  if (errors.length > 0) {
    return { valid: false, errors: errors.slice(0, 12) };
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      members,
      relationships,
      settings,
      exportedAt: parsed.exportedAt || null,
    },
  };
}

function renderBackupValidation(result, filename = '') {
  const box = document.querySelector('[data-backup-validation]');
  if (!box) return;
  box.replaceChildren();

  if (!result) {
    box.hidden = true;
    return;
  }

  box.hidden = false;
  box.className = result.valid
    ? 'validation-box validation-box--valid'
    : 'validation-box validation-box--error';

  const title = document.createElement('strong');
  if (result.valid) {
    const { members, relationships, settings, exportedAt } = result.normalized;
    title.textContent = `Valid Portable Backup: ${filename}`;
    const summary = document.createElement('p');
    const dateNote = exportedAt ? ` · Exported ${exportedAt.slice(0, 10)}` : '';
    summary.textContent = `${members.length} family members · ${relationships.length} relationships · "${settings.familyName || settings.siteTitle || 'Settings'}"${dateNote}. Ready to restore.`;
    box.append(title, summary);
  } else {
    title.textContent = `Validation Failed: ${filename}`;
    const list = document.createElement('ul');
    list.className = 'validation-error-list';
    result.errors.forEach((err) => {
      const li = document.createElement('li');
      li.textContent = err;
      list.appendChild(li);
    });
    box.append(title, list);
  }
}

async function loadCommitHistory(explicitClick = false) {
  const listEl = document.querySelector('[data-commits-list]');
  const btn = document.querySelector('[data-commits-refresh]');
  if (!listEl) return;

  if (!hasCredentials(state.githubConfig)) {
    listEl.replaceChildren();
    const note = document.createElement('p');
    note.className = 'form-hint';
    note.textContent = 'Connect your GitHub repository in the GitHub Connection tab to view database commit history.';
    listEl.appendChild(note);
    if (explicitClick) requireGitHubReady();
    return;
  }

  setButtonBusy(btn, true, 'Loading…');
  try {
    const commits = await fetchDatabaseCommits(state.githubConfig, 15);
    listEl.replaceChildren();

    if (commits.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'form-hint';
      empty.textContent = 'No commits found for the database/ folder on this branch yet.';
      listEl.appendChild(empty);
      return;
    }

    commits.forEach((c) => {
      const item = document.createElement('div');
      item.className = 'commit-item';

      const main = document.createElement('div');
      const msg = document.createElement('p');
      msg.className = 'commit-message';
      msg.textContent = c.message;

      const meta = document.createElement('p');
      meta.className = 'commit-meta';
      const formattedDate = c.date
        ? new Date(c.date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
        : '';
      meta.textContent = `${c.author}${formattedDate ? ` · ${formattedDate}` : ''}`;

      main.append(msg, meta);

      const shaLink = document.createElement('a');
      shaLink.className = 'commit-sha';
      shaLink.href = c.url;
      shaLink.target = '_blank';
      shaLink.rel = 'noopener noreferrer';
      shaLink.textContent = c.shortSha;

      item.append(main, shaLink);
      listEl.appendChild(item);
    });
  } catch (error) {
    if (explicitClick) handleGitHubError(error);
  } finally {
    setButtonBusy(btn, false, 'Refresh History');
  }
}

function showToast(message, variant = 'success') {
  const container = document.querySelector('[data-toast-container]');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast toast--${variant}`;
  toast.setAttribute('role', 'status');

  const text = document.createElement('span');
  text.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => toast.remove());

  toast.append(text, closeBtn);
  container.appendChild(toast);

  setTimeout(() => toast.remove(), 5000);
}

function setButtonBusy(btn, busy, label) {
  if (!btn) return;
  btn.disabled = busy;
  if (label) btn.textContent = label;
}

function setFieldError(form, fieldName, message) {
  const input = form.querySelector(`[name="${fieldName}"]`);
  const field = input?.closest('.form-field');
  if (!field) return;
  field.classList.add('has-error');
  const errEl = field.querySelector('.form-error');
  if (errEl) errEl.textContent = message;
}

function clearFormErrors(form) {
  form.querySelectorAll('.form-field.has-error').forEach((f) => f.classList.remove('has-error'));
  form.querySelectorAll('.form-error').forEach((e) => {
    e.textContent = '';
  });
}

function generateNextId(list, prefix) {
  const maxNum = list.reduce((max, item) => {
    const match = String(item.id || '').match(new RegExp(`^${prefix}-(\\d+)$`));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
}

function getYear(dateStr) {
  const match = String(dateStr || '').match(/^(\d{4})/);
  return match ? match[1] : '';
}

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}
