/* ==========================================================================
   Family Members Directory & Individual Profile Controller
   Dynamically loads members from /database/*.json via database.js.
   ========================================================================== */

import {
  loadDatabase,
  getMembers,
  getMemberById,
  getFullName,
  getParents,
  getChildren,
  getSiblings,
  getPartners,
  getGenerations,
  getSettings,
  resolveAssetUrl,
} from './database.js';

const state = {
  searchQuery: '',
  selectedGen: 'all',
  generationLookup: new Map(), // memberId -> generation number
  defaultAvatar: 'assets/images/avatar-placeholder.svg',
  dateLocale: 'en-US',
};

let gridEl;
let countEl;
let filtersEl;
let searchInputEl;
let searchClearEl;
let modalBackdropEl;
let modalBodyEl;
let modalTreeLinkEl;
let modalCloseEl;

document.addEventListener('DOMContentLoaded', initMembersPage);

async function initMembersPage() {
  gridEl = document.querySelector('[data-members-grid]');
  countEl = document.querySelector('[data-members-count]');
  filtersEl = document.querySelector('[data-gen-filters]');
  searchInputEl = document.querySelector('[data-members-search]');
  searchClearEl = document.querySelector('[data-members-search-clear]');
  modalBackdropEl = document.querySelector('[data-profile-modal-backdrop]');
  modalBodyEl = document.querySelector('[data-profile-modal-body]');
  modalTreeLinkEl = document.querySelector('[data-modal-tree-link]');
  modalCloseEl = document.querySelector('[data-profile-modal-close]');

  if (!gridEl) return;

  try {
    await loadDatabase();
    const settings = getSettings();
    if (settings.defaultAvatar) state.defaultAvatar = settings.defaultAvatar;
    if (settings.display?.dateLocale) state.dateLocale = settings.display.dateLocale;

    const generations = getGenerations();
    generations.forEach((members, genNum) => {
      members.forEach((m) => state.generationLookup.set(m.id, genNum));
    });

    renderGenerationFilters(generations);
    initSearch();
    initModalEvents();
    renderMembers();

    // Deep-link support: members.html?member=mem-001
    const requestedId = new URLSearchParams(window.location.search).get('member');
    if (requestedId && getMemberById(requestedId)) {
      openMemberModal(requestedId);
    }
  } catch (error) {
    console.error('Failed to load Family Members directory:', error);
    renderEmptyState(
      'Unable to Load Family Members',
      'Make sure the site is served over HTTP (e.g. GitHub Pages or localhost) so fetch() can read database/members.json.'
    );
  }
}

function renderGenerationFilters(generations) {
  if (!filtersEl) return;
  filtersEl.replaceChildren();

  const createPill = (label, value) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = value === state.selectedGen ? 'filter-pill is-active' : 'filter-pill';
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(value === state.selectedGen));
    btn.addEventListener('click', () => {
      state.selectedGen = value;
      filtersEl.querySelectorAll('.filter-pill').forEach((p) => {
        const active = p === btn;
        p.classList.toggle('is-active', active);
        p.setAttribute('aria-pressed', String(active));
      });
      renderMembers();
    });
    return btn;
  };

  filtersEl.appendChild(createPill('All Generations', 'all'));
  generations.forEach((_list, genNum) => {
    filtersEl.appendChild(createPill(`Generation ${genNum}`, String(genNum)));
  });
}

function initSearch() {
  if (!searchInputEl) return;

  searchInputEl.addEventListener('input', (event) => {
    state.searchQuery = event.target.value.trim().toLowerCase();
    if (searchClearEl) searchClearEl.hidden = state.searchQuery.length === 0;
    renderMembers();
  });

  searchClearEl?.addEventListener('click', () => {
    searchInputEl.value = '';
    state.searchQuery = '';
    searchClearEl.hidden = true;
    renderMembers();
    searchInputEl.focus();
  });
}

function renderMembers() {
  const allMembers = getMembers();
  const filtered = allMembers.filter((member) => {
    const gen = String(state.generationLookup.get(member.id) || 1);
    if (state.selectedGen !== 'all' && gen !== state.selectedGen) return false;

    if (state.searchQuery) {
      const searchable = [
        member.firstName,
        member.middleName,
        member.lastName,
        member.nickname,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!searchable.includes(state.searchQuery)) return false;
    }
    return true;
  });

  if (countEl) {
    countEl.textContent = `Showing ${filtered.length} of ${allMembers.length} family members`;
  }

  gridEl.replaceChildren();

  if (filtered.length === 0) {
    renderEmptyState(
      'No Family Members Found',
      'Try clearing your search or selecting a different generation filter.'
    );
    return;
  }

  filtered.forEach((member) => {
    gridEl.appendChild(createMemberCard(member));
  });
}

function createMemberCard(member) {
  const gen = state.generationLookup.get(member.id) || 1;
  const isDeceased = String(member.status).toLowerCase() === 'deceased';

  const card = document.createElement('article');
  card.className = 'member-card';

  // Top row: avatar + name
  const top = document.createElement('div');
  top.className = 'member-card-top';

  const avatar = document.createElement('img');
  avatar.className = 'member-card-avatar';
  avatar.src = resolveAssetUrl(member.profilePicture || state.defaultAvatar);
  avatar.alt = getFullName(member);
  avatar.loading = 'lazy';

  const titleWrap = document.createElement('div');
  const name = document.createElement('h2');
  name.className = 'member-card-name';
  name.textContent = getFullName(member);
  titleWrap.appendChild(name);

  if (member.nickname) {
    const nick = document.createElement('p');
    nick.className = 'member-card-nick';
    nick.textContent = `"${member.nickname}"`;
    titleWrap.appendChild(nick);
  }

  top.append(avatar, titleWrap);

  // Badges: Generation + Status
  const badges = document.createElement('div');
  badges.className = 'member-card-badges';

  const genBadge = document.createElement('span');
  genBadge.className = 'member-badge member-badge--gold';
  genBadge.textContent = `Generation ${gen}`;

  const statusBadge = document.createElement('span');
  statusBadge.className = isDeceased
    ? 'member-badge member-badge--deceased'
    : 'member-badge';
  statusBadge.textContent = member.status || 'Living';

  badges.append(genBadge, statusBadge);

  // Birthday row
  const birthday = document.createElement('p');
  birthday.className = 'member-card-birthday';
  birthday.append(
    createCalendarIcon(),
    document.createTextNode(`Born ${formatDate(member.birthDate)}`)
  );

  // Biography snippet
  const bio = document.createElement('p');
  bio.className = 'member-card-bio';
  bio.textContent = member.biography || 'No biography recorded yet.';

  // Actions: View Profile + View in Family Tree
  const actions = document.createElement('div');
  actions.className = 'member-card-actions';

  const profileBtn = document.createElement('button');
  profileBtn.type = 'button';
  profileBtn.className = 'card-btn card-btn--primary';
  profileBtn.textContent = 'View Profile';
  profileBtn.addEventListener('click', () => openMemberModal(member.id));

  const treeLink = document.createElement('a');
  treeLink.className = 'card-btn card-btn--outline';
  treeLink.href = `./tree.html?member=${encodeURIComponent(member.id)}`;
  treeLink.textContent = 'View in Tree';

  actions.append(profileBtn, treeLink);
  card.append(top, badges, birthday, bio, actions);
  return card;
}

function renderEmptyState(title, message) {
  gridEl.replaceChildren();
  const box = document.createElement('div');
  box.className = 'empty-state';
  box.style.gridColumn = '1 / -1';

  const heading = document.createElement('h2');
  heading.textContent = title;
  const text = document.createElement('p');
  text.textContent = message;

  box.append(heading, text);
  gridEl.appendChild(box);
}

/* ==========================================================================
   Individual Member Profile Modal
   ========================================================================== */

function initModalEvents() {
  modalCloseEl?.addEventListener('click', closeMemberModal);
  modalBackdropEl?.addEventListener('click', (event) => {
    if (event.target === modalBackdropEl) closeMemberModal();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modalBackdropEl?.classList.contains('is-open')) {
      closeMemberModal();
    }
  });
}

function openMemberModal(memberId) {
  const member = getMemberById(memberId);
  if (!member || !modalBackdropEl || !modalBodyEl) return;

  const gen = state.generationLookup.get(member.id) || 1;
  const isDeceased = String(member.status).toLowerCase() === 'deceased';

  modalBodyEl.replaceChildren();

  // Hero
  const hero = document.createElement('div');
  hero.className = 'profile-modal-hero';

  const avatar = document.createElement('img');
  avatar.className = 'profile-modal-avatar';
  avatar.src = resolveAssetUrl(member.profilePicture || state.defaultAvatar);
  avatar.alt = getFullName(member);

  const infoWrap = document.createElement('div');
  const fullName = document.createElement('h2');
  fullName.className = 'profile-modal-name';
  fullName.textContent = getFullName(member, { includeMiddle: true });
  infoWrap.appendChild(fullName);

  if (member.nickname) {
    const nick = document.createElement('p');
    nick.className = 'profile-modal-nick';
    nick.textContent = `Nickname: "${member.nickname}"`;
    infoWrap.appendChild(nick);
  }

  const badges = document.createElement('div');
  badges.className = 'member-card-badges';
  badges.style.marginTop = '8px';
  badges.style.marginBottom = '0';

  const genBadge = document.createElement('span');
  genBadge.className = 'member-badge member-badge--gold';
  genBadge.textContent = `Generation ${gen}`;

  const statusBadge = document.createElement('span');
  statusBadge.className = isDeceased
    ? 'member-badge member-badge--deceased'
    : 'member-badge';
  statusBadge.textContent = member.status || 'Living';

  badges.append(genBadge, statusBadge);
  infoWrap.appendChild(badges);
  hero.append(avatar, infoWrap);
  modalBodyEl.appendChild(hero);

  // Core metadata
  const infoGrid = document.createElement('div');
  infoGrid.className = 'profile-info-grid';
  infoGrid.append(
    createInfoBox('Birthday', formatDate(member.birthDate)),
    createInfoBox('Gender', member.gender || 'Not specified')
  );
  if (isDeceased && member.deathDate) {
    infoGrid.appendChild(createInfoBox('Date of Passing', formatDate(member.deathDate)));
  }
  modalBodyEl.appendChild(infoGrid);

  // Biography
  const bioBlock = document.createElement('section');
  bioBlock.className = 'profile-block';
  const bioTitle = document.createElement('h3');
  bioTitle.className = 'profile-block-title';
  bioTitle.textContent = 'Biography';
  const bioText = document.createElement('p');
  bioText.className = 'profile-block-text';
  bioText.textContent = member.biography || 'No biography recorded yet.';
  bioBlock.append(bioTitle, bioText);
  modalBodyEl.appendChild(bioBlock);

  // Parents
  const { father, mother } = getParents(member.id);
  const parentItems = [];
  if (father) parentItems.push({ member: father, sub: 'Father' });
  if (mother) parentItems.push({ member: mother, sub: 'Mother' });
  modalBodyEl.appendChild(createRelationsBlock('Parents', parentItems, 'No parents recorded.'));

  // Spouses & Partnerships
  const spouseItems = getPartners(member.id).map(({ partner, relationship }) => {
    const label = relationship.type === 'partnership' ? 'Partner' : 'Spouse';
    const year = getYear(relationship.startDate);
    const status = relationship.status ? ` (${relationship.status})` : '';
    return {
      member: partner,
      sub: year ? `${label} · Since ${year}${status}` : `${label}${status}`,
    };
  });
  modalBodyEl.appendChild(
    createRelationsBlock('Spouses & Partnerships', spouseItems, 'No spouse or partnership recorded.')
  );

  // Children
  const childItems = getChildren(member.id).map((child) => ({
    member: child,
    sub: `Born ${getYear(child.birthDate) || 'Unknown'}`,
  }));
  modalBodyEl.appendChild(createRelationsBlock('Children', childItems, 'No children recorded.'));

  // Siblings
  const siblingItems = getSiblings(member.id).map((sibling) => ({
    member: sibling,
    sub: `Born ${getYear(sibling.birthDate) || 'Unknown'}`,
  }));
  modalBodyEl.appendChild(createRelationsBlock('Siblings', siblingItems, 'No siblings recorded.'));

  // View in Family Tree link
  if (modalTreeLinkEl) {
    modalTreeLinkEl.href = `./tree.html?member=${encodeURIComponent(member.id)}`;
  }

  modalBackdropEl.classList.add('is-open');
  modalBackdropEl.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  modalCloseEl?.focus();
}

function closeMemberModal() {
  modalBackdropEl?.classList.remove('is-open');
  modalBackdropEl?.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}

function createInfoBox(label, value) {
  const box = document.createElement('div');
  box.className = 'profile-info-box';
  const lbl = document.createElement('span');
  lbl.className = 'profile-info-label';
  lbl.textContent = label;
  const val = document.createElement('span');
  val.className = 'profile-info-value';
  val.textContent = value;
  box.append(lbl, val);
  return box;
}

function createRelationsBlock(title, items, emptyText) {
  const section = document.createElement('section');
  section.className = 'profile-block';

  const heading = document.createElement('h3');
  heading.className = 'profile-block-title';
  heading.textContent = title;
  section.appendChild(heading);

  if (items.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'profile-none';
    empty.textContent = emptyText;
    section.appendChild(empty);
    return section;
  }

  const grid = document.createElement('div');
  grid.className = 'profile-relations-grid';

  items.forEach(({ member, sub }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'profile-rel-btn';

    const name = document.createElement('span');
    name.className = 'profile-rel-name';
    name.textContent = getFullName(member);

    const subEl = document.createElement('span');
    subEl.className = 'profile-rel-sub';
    subEl.textContent = sub;

    btn.append(name, subEl);
    btn.addEventListener('click', () => openMemberModal(member.id));
    grid.appendChild(btn);
  });

  section.appendChild(grid);
  return section;
}

function createCalendarIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '18');
  rect.setAttribute('rx', '2');

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M16 2v4M8 2v4M3 10h18');

  svg.append(rect, path);
  return svg;
}

function formatDate(dateString) {
  if (!dateString) return 'Unknown';
  const parsed = new Date(`${dateString}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateString;
  return parsed.toLocaleDateString(state.dateLocale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function getYear(dateString) {
  if (!dateString) return '';
  const match = String(dateString).match(/^(\d{4})/);
  return match ? match[1] : '';
}
