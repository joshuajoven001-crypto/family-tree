/* ==========================================================================
   Interactive Family Tree Engine (Native SVG + Vanilla JavaScript)
   Generates the generational tree dynamically from /database/*.json via
   database.js with zero overlapping cards, accurate parent/spouse/child
   connectors, pan/zoom, mobile pinch gestures, search, and profile drawer.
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
  getSettings,
  resolveAssetUrl,
} from './database.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Layout constants (px in SVG world coordinates)
const CARD_W = 208;
const CARD_H = 88;
const COUPLE_GAP = 42;
const SIBLING_GAP = 36;
const BRANCH_GAP = 72;
const GEN_GAP = 92;
const PAD_LEFT = 128;
const PAD_TOP = 56;
const PAD_RIGHT = 64;
const PAD_BOTTOM = 64;

const MIN_SCALE = 0.35;
const MAX_SCALE = 2.0;

// Runtime state
const state = {
  units: [],
  nodePositions: new Map(), // memberId -> { x, y, width, height, centerX, centerY, generation }
  nodeElements: new Map(),  // memberId -> SVGGElement
  worldBounds: { width: 900, height: 500 },
  transform: { x: 0, y: 0, scale: 1 },
  selectedMemberId: null,
  defaultAvatar: 'assets/images/avatar-placeholder.svg',
  dateLocale: 'en-US',
};

// Cached DOM elements
let svgEl;
let viewportEl;
let stageEl;
let zoomReadoutEl;
let statusOverlayEl;
let statusTitleEl;
let statusTextEl;
let searchInputEl;
let searchClearEl;
let searchResultsEl;
let drawerEl;
let drawerBackdropEl;
let drawerBodyEl;
let drawerCloseEl;

document.addEventListener('DOMContentLoaded', initTreePage);

async function initTreePage() {
  svgEl = document.querySelector('[data-tree-svg]');
  viewportEl = document.querySelector('[data-tree-viewport]');
  stageEl = document.querySelector('[data-tree-stage]');
  zoomReadoutEl = document.querySelector('[data-zoom-readout]');
  statusOverlayEl = document.querySelector('[data-tree-status]');
  statusTitleEl = document.querySelector('[data-tree-status-title]');
  statusTextEl = document.querySelector('[data-tree-status-text]');
  searchInputEl = document.querySelector('[data-tree-search]');
  searchClearEl = document.querySelector('[data-tree-search-clear]');
  searchResultsEl = document.querySelector('[data-tree-search-results]');
  drawerEl = document.querySelector('[data-profile-drawer]');
  drawerBackdropEl = document.querySelector('[data-profile-backdrop]');
  drawerBodyEl = document.querySelector('[data-profile-body]');
  drawerCloseEl = document.querySelector('[data-profile-close]');

  if (!svgEl || !viewportEl || !stageEl) return;

  try {
    await loadDatabase();
    const settings = getSettings();
    if (settings.defaultAvatar) state.defaultAvatar = settings.defaultAvatar;
    if (settings.display?.dateLocale) state.dateLocale = settings.display.dateLocale;

    const members = getMembers();
    if (members.length === 0) {
      showStatus('No Family Members Yet', 'Add members to database/members.json to generate the family tree.');
      return;
    }

    buildAndRenderTree();
    hideStatus();
    fitTreeToViewport();
    initControls();
    initPanAndZoom();
    initSearch();
    initProfileDrawer();

    // Support deep-linking from Family Members / Gallery: tree.html?member=mem-001
    const requestedMemberId = new URLSearchParams(window.location.search).get('member');
    if (requestedMemberId && getMemberById(requestedMemberId)) {
      focusMemberInViewport(requestedMemberId);
      openProfile(requestedMemberId);
    }
  } catch (error) {
    console.error('Family Tree initialization error:', error);
    showStatus(
      'Unable to Load Family Data',
      'Make sure the site is served over HTTP (e.g. GitHub Pages or localhost) so fetch() can read the JSON database.'
    );
  }
}

/* ==========================================================================
   1. Tree Structure & Non-Overlapping Layout Engine
   ========================================================================== */

function buildAndRenderTree() {
  const members = getMembers();
  const settings = getSettings();
  const visited = new Set();

  // Helper to sort children chronologically by birthDate
  const sortByBirth = (a, b) =>
    (a.birthDate || '9999-12-31').localeCompare(b.birthDate || '9999-12-31');

  // Identify primary root candidates:
  // 1) Configured rootMemberIds (if valid)
  // 2) Any member without recorded parents who is NOT purely married-in to someone with parents
  const rootCandidates = [];
  const configuredRoots = Array.isArray(settings.rootMemberIds) ? settings.rootMemberIds : [];
  configuredRoots.forEach((id) => {
    const member = getMemberById(id);
    if (member && !rootCandidates.includes(member)) {
      rootCandidates.push(member);
    }
  });

  members.forEach((member) => {
    if (member.fatherId || member.motherId) return;
    if (rootCandidates.includes(member)) return;

    const partners = getPartners(member.id);
    const marriedIntoLineage = partners.some(
      ({ partner }) => Boolean(partner.fatherId || partner.motherId)
    );
    if (!marriedIntoLineage) {
      rootCandidates.push(member);
    }
  });

  const buildUnit = (primaryMember, generation) => {
    visited.add(primaryMember.id);

    // Attach unvisited spouses/partners to this family unit
    const partnerEntries = getPartners(primaryMember.id)
      .filter(({ partner }) => !visited.has(partner.id))
      .map(({ partner, relationship }) => {
        visited.add(partner.id);
        return { member: partner, relationship };
      });

    const unitMemberIds = new Set([
      primaryMember.id,
      ...partnerEntries.map((p) => p.member.id),
    ]);

    // Find all children belonging to primaryMember or their partners in this unit
    const childMembers = members
      .filter((m) => {
        if (visited.has(m.id)) return false;
        return unitMemberIds.has(m.fatherId) || unitMemberIds.has(m.motherId);
      })
      .sort(sortByBirth);

    // Mark children visited immediately so sibling recursion stays deterministic
    childMembers.forEach((child) => visited.add(child.id));

    const childUnits = childMembers.map((child) => buildUnit(child, generation + 1));

    const memberCount = 1 + partnerEntries.length;
    const ownWidth = memberCount * CARD_W + (memberCount - 1) * COUPLE_GAP;

    return {
      primary: primaryMember,
      partners: partnerEntries,
      generation,
      children: childUnits,
      ownWidth,
      subtreeWidth: ownWidth,
      x: 0,
      y: 0,
    };
  };

  const rootUnits = [];
  rootCandidates.forEach((candidate) => {
    if (!visited.has(candidate.id)) {
      rootUnits.push(buildUnit(candidate, 1));
    }
  });

  // Safety net: include any unvisited disconnected members as standalone branches
  members.forEach((member) => {
    if (!visited.has(member.id)) {
      rootUnits.push(buildUnit(member, 1));
    }
  });

  // Bottom-up subtree width calculation (guarantees zero overlap)
  const computeWidths = (unit) => {
    if (unit.children.length === 0) {
      unit.subtreeWidth = unit.ownWidth;
      return unit.subtreeWidth;
    }

    const childrenTotal =
      unit.children.reduce((sum, child) => sum + computeWidths(child), 0) +
      SIBLING_GAP * (unit.children.length - 1);

    unit.subtreeWidth = Math.max(unit.ownWidth, childrenTotal);
    return unit.subtreeWidth;
  };

  rootUnits.forEach(computeWidths);

  // Top-down coordinate assignment
  state.nodePositions.clear();
  let maxX = 0;
  let maxY = 0;
  let maxGeneration = 1;

  const assignPositions = (unit, subtreeStartX) => {
    const unitX = subtreeStartX + (unit.subtreeWidth - unit.ownWidth) / 2;
    const unitY = PAD_TOP + (unit.generation - 1) * (CARD_H + GEN_GAP);
    unit.x = unitX;
    unit.y = unitY;
    maxGeneration = Math.max(maxGeneration, unit.generation);

    // Place primary member card
    const unitMembers = [unit.primary, ...unit.partners.map((p) => p.member)];
    unitMembers.forEach((member, idx) => {
      const cardX = unitX + idx * (CARD_W + COUPLE_GAP);
      const cardY = unitY;
      state.nodePositions.set(member.id, {
        x: cardX,
        y: cardY,
        width: CARD_W,
        height: CARD_H,
        centerX: cardX + CARD_W / 2,
        centerY: cardY + CARD_H / 2,
        generation: unit.generation,
      });
      maxX = Math.max(maxX, cardX + CARD_W);
      maxY = Math.max(maxY, cardY + CARD_H);
    });

    // Place child subtrees centered beneath this unit
    if (unit.children.length > 0) {
      const childrenTotal =
        unit.children.reduce((sum, c) => sum + c.subtreeWidth, 0) +
        SIBLING_GAP * (unit.children.length - 1);
      let cursorX = subtreeStartX + (unit.subtreeWidth - childrenTotal) / 2;

      unit.children.forEach((childUnit) => {
        assignPositions(childUnit, cursorX);
        cursorX += childUnit.subtreeWidth + SIBLING_GAP;
      });
    }
  };

  let branchCursorX = PAD_LEFT;
  rootUnits.forEach((rootUnit) => {
    assignPositions(rootUnit, branchCursorX);
    branchCursorX += rootUnit.subtreeWidth + BRANCH_GAP;
  });

  state.units = rootUnits;
  state.worldBounds = {
    width: maxX + PAD_RIGHT,
    height: maxY + PAD_BOTTOM,
  };

  renderSvgTree(rootUnits, maxGeneration);
}

/* ==========================================================================
   2. Native SVG Rendering
   ========================================================================== */

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs).forEach(([key, value]) => {
    el.setAttribute(key, String(value));
  });
  return el;
}

function renderSvgTree(rootUnits, maxGeneration) {
  viewportEl.replaceChildren();
  state.nodeElements.clear();

  const defs = createSvgEl('defs');
  const guideLayer = createSvgEl('g', { class: 'layer-guides' });
  const connectorLayer = createSvgEl('g', { class: 'layer-connectors' });
  const nodeLayer = createSvgEl('g', { class: 'layer-nodes' });

  // Distinct per-generation colors (vertical accent bar + soft low-opacity band)
  const GEN_COLORS = [
    '#1B6B4A', // Gen 1: Forest Emerald
    '#C58B2B', // Gen 2: Warm Gold
    '#3B6EA5', // Gen 3: Heritage Blue
    '#B85D4C', // Gen 4: Terracotta
    '#7C5295', // Gen 5: Plum
    '#2A8A8A', // Gen 6: Deep Teal
  ];

  // Generation row bands, vertical colored lines & labels
  for (let gen = 1; gen <= maxGeneration; gen += 1) {
    const rowY = PAD_TOP + (gen - 1) * (CARD_H + GEN_GAP);
    const bandTop = rowY - 16;
    const bandHeight = CARD_H + 32;
    const bandWidth = Math.max(state.worldBounds.width - 32, 320);
    const color = GEN_COLORS[(gen - 1) % GEN_COLORS.length];

    // Soft tinted generation band
    guideLayer.appendChild(
      createSvgEl('rect', {
        x: 16,
        y: bandTop,
        width: bandWidth,
        height: bandHeight,
        rx: 14,
        fill: color,
        'fill-opacity': '0.06',
        stroke: color,
        'stroke-opacity': '0.16',
        'stroke-width': '1',
      })
    );

    // Vertical colored line on the left of each generation with opacity
    guideLayer.appendChild(
      createSvgEl('rect', {
        x: 16,
        y: bandTop,
        width: 6,
        height: bandHeight,
        rx: 3,
        fill: color,
        'fill-opacity': '0.68',
      })
    );

    // Generation label pill next to the vertical bar
    const pillY = rowY + CARD_H / 2 - 12;
    guideLayer.appendChild(
      createSvgEl('rect', {
        x: 30,
        y: pillY,
        width: 52,
        height: 24,
        rx: 12,
        fill: color,
        'fill-opacity': '0.14',
        stroke: color,
        'stroke-opacity': '0.35',
        'stroke-width': '1',
      })
    );

    const label = createSvgEl('text', {
      x: 56,
      y: rowY + CARD_H / 2 + 4,
      'text-anchor': 'middle',
      fill: color,
      'fill-opacity': '0.92',
      class: 'gen-band-label',
    });
    label.textContent = `Gen ${gen}`;
    guideLayer.appendChild(label);

    if (gen < maxGeneration) {
      const dividerY = rowY + CARD_H + GEN_GAP / 2;
      const line = createSvgEl('line', {
        x1: 24,
        y1: dividerY,
        x2: state.worldBounds.width - 24,
        y2: dividerY,
        class: 'gen-band-line',
      });
      guideLayer.appendChild(line);
    }
  }

  // Recursive render of connectors & member cards
  const renderUnit = (unit) => {
    const primaryPos = state.nodePositions.get(unit.primary.id);

    // 1. Spouse / partnership connectors
    unit.partners.forEach(({ member: partner, relationship }, idx) => {
      const prevMember = idx === 0 ? unit.primary : unit.partners[idx - 1].member;
      const prevPos = state.nodePositions.get(prevMember.id);
      const partnerPos = state.nodePositions.get(partner.id);

      const x1 = prevPos.x + prevPos.width;
      const x2 = partnerPos.x;
      const y = primaryPos.centerY;
      const isPartnership = relationship.type === 'partnership';

      connectorLayer.appendChild(
        createSvgEl('line', {
          x1,
          y1: y,
          x2,
          y2: y,
          class: isPartnership
            ? 'connector-spouse connector-spouse--partnership'
            : 'connector-spouse',
        })
      );

      // Subtle center badge on spouse/partner line
      const midX = (x1 + x2) / 2;
      connectorLayer.appendChild(
        createSvgEl('circle', {
          cx: midX,
          cy: y,
          r: 8,
          class: 'spouse-badge-bg',
        })
      );

      if (isPartnership) {
        connectorLayer.appendChild(
          createSvgEl('circle', {
            cx: midX,
            cy: y,
            r: 2.8,
            class: 'spouse-badge-icon',
          })
        );
      } else {
        // Tiny heart symbol for marriage
        const heart = createSvgEl('path', {
          d: `M ${midX} ${y + 3.2} l -3.2 -3.1 a 2.1 2.1 0 0 1 3.2 -2.6 a 2.1 2.1 0 0 1 3.2 2.6 z`,
          class: 'spouse-badge-icon',
        });
        connectorLayer.appendChild(heart);
      }
    });

    // 2. Parent-to-child orthogonal connectors
    if (unit.children.length > 0) {
      let originX = primaryPos.centerX;
      let originY = primaryPos.y + primaryPos.height;

      // If primary has a spouse/partner in this unit, drop from midpoint of marriage line
      if (unit.partners.length > 0) {
        const firstPartnerPos = state.nodePositions.get(unit.partners[0].member.id);
        originX = (primaryPos.x + primaryPos.width + firstPartnerPos.x) / 2;
        originY = primaryPos.centerY + 8; // Just below the spouse badge
      }

      const busY = primaryPos.y + primaryPos.height + GEN_GAP / 2;

      // Vertical drop from parent unit to sibling bus
      connectorLayer.appendChild(
        createSvgEl('path', {
          d: `M ${originX} ${originY} V ${busY}`,
          class: 'connector-lineage',
        })
      );

      // Child card centers (always connect directly to the descendant child's card)
      const childCenters = unit.children.map(
        (childUnit) => state.nodePositions.get(childUnit.primary.id)
      );

      const minChildX = Math.min(originX, ...childCenters.map((p) => p.centerX));
      const maxChildX = Math.max(originX, ...childCenters.map((p) => p.centerX));

      // Horizontal sibling bus
      if (maxChildX > minChildX) {
        connectorLayer.appendChild(
          createSvgEl('path', {
            d: `M ${minChildX} ${busY} H ${maxChildX}`,
            class: 'connector-lineage',
          })
        );
      }

      // Vertical drop into each child's top center
      childCenters.forEach((childPos) => {
        connectorLayer.appendChild(
          createSvgEl('path', {
            d: `M ${childPos.centerX} ${busY} V ${childPos.y}`,
            class: 'connector-lineage',
          })
        );
      });
    }

    // 3. Render member cards in this unit
    const unitMembers = [unit.primary, ...unit.partners.map((p) => p.member)];
    unitMembers.forEach((member) => {
      const pos = state.nodePositions.get(member.id);
      const cardNode = createMemberCardSvg(member, pos, defs);
      nodeLayer.appendChild(cardNode);
      state.nodeElements.set(member.id, cardNode);
    });

    unit.children.forEach(renderUnit);
  };

  rootUnits.forEach(renderUnit);

  viewportEl.appendChild(defs);
  viewportEl.appendChild(guideLayer);
  viewportEl.appendChild(connectorLayer);
  viewportEl.appendChild(nodeLayer);
}

function createMemberCardSvg(member, pos, defs) {
  const isDeceased = String(member.status).toLowerCase() === 'deceased';
  const group = createSvgEl('g', {
    class: isDeceased ? 'member-node member-node--deceased' : 'member-node',
    transform: `translate(${pos.x}, ${pos.y})`,
    tabindex: '0',
    role: 'button',
    'data-member-id': member.id,
    'aria-label': `${getFullName(member)}, born ${getBirthYear(member.birthDate)}`,
  });

  // Card background
  group.appendChild(
    createSvgEl('rect', {
      x: 0,
      y: 0,
      width: CARD_W,
      height: CARD_H,
      rx: 14,
      class: 'member-card-bg',
    })
  );

  // Left accent bar
  group.appendChild(
    createSvgEl('rect', {
      x: 0,
      y: 12,
      width: 4,
      height: CARD_H - 24,
      rx: 2,
      class: 'member-accent-bar',
    })
  );

  // Circular clip path for profile avatar
  const clipId = `avatar-clip-${member.id}`;
  const clipPath = createSvgEl('clipPath', { id: clipId });
  clipPath.appendChild(createSvgEl('circle', { cx: 36, cy: CARD_H / 2, r: 22 }));
  defs.appendChild(clipPath);

  group.appendChild(
    createSvgEl('circle', {
      cx: 36,
      cy: CARD_H / 2,
      r: 23.5,
      class: 'member-avatar-ring',
    })
  );

  const avatarUrl = resolveAssetUrl(member.profilePicture || state.defaultAvatar);
  group.appendChild(
    createSvgEl('image', {
      href: avatarUrl,
      x: 14,
      y: CARD_H / 2 - 22,
      width: 44,
      height: 44,
      preserveAspectRatio: 'xMidYMid slice',
      'clip-path': `url(#${clipId})`,
    })
  );

  // Member name (truncated cleanly to fit card width)
  const nameText = createSvgEl('text', {
    x: 68,
    y: 33,
    class: 'member-name-text',
  });
  nameText.textContent = truncateText(getFullName(member), 18);
  group.appendChild(nameText);

  // Nickname (optional)
  if (member.nickname) {
    const nickText = createSvgEl('text', {
      x: 68,
      y: 50,
      class: 'member-nickname-text',
    });
    nickText.textContent = truncateText(`"${member.nickname}"`, 20);
    group.appendChild(nickText);
  }

  // Birth year / lifespan + living status indicator dot
  const yearY = member.nickname ? 68 : 56;
  group.appendChild(
    createSvgEl('circle', {
      cx: 72,
      cy: yearY - 4,
      r: 3.5,
      class: 'member-status-dot',
    })
  );

  const yearText = createSvgEl('text', {
    x: 81,
    y: yearY,
    class: 'member-year-text',
  });
  yearText.textContent = formatLifespan(member);
  group.appendChild(yearText);

  // Open profile on click or keyboard Enter/Space
  group.addEventListener('click', (event) => {
    if (stageEl.dataset.wasDragging === 'true') return;
    event.stopPropagation();
    openProfile(member.id);
  });

  group.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openProfile(member.id);
    }
  });

  return group;
}

/* ==========================================================================
   3. Viewport Transform, Zoom Controls, Pan & Mobile Pinch Gestures
   ========================================================================== */

function applyTransform() {
  const { x, y, scale } = state.transform;
  viewportEl.setAttribute('transform', `translate(${x}, ${y}) scale(${scale})`);
  if (zoomReadoutEl) {
    zoomReadoutEl.textContent = `${Math.round(scale * 100)}%`;
  }
}

function clampScale(scale) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function fitTreeToViewport() {
  const rect = stageEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const { width, height } = state.worldBounds;
  const padding = 28;
  const scaleX = (rect.width - padding * 2) / width;
  const scaleY = (rect.height - padding * 2) / height;
  const scale = clampScale(Math.min(scaleX, scaleY, 1.05));

  state.transform.scale = scale;
  state.transform.x = (rect.width - width * scale) / 2;
  state.transform.y = Math.max(padding, (rect.height - height * scale) / 2);
  applyTransform();
}

function zoomAtPoint(factor, clientX, clientY) {
  const rect = stageEl.getBoundingClientRect();
  const pointerX = clientX - rect.left;
  const pointerY = clientY - rect.top;

  const prevScale = state.transform.scale;
  const nextScale = clampScale(prevScale * factor);
  if (nextScale === prevScale) return;

  const ratio = nextScale / prevScale;
  state.transform.x = pointerX - (pointerX - state.transform.x) * ratio;
  state.transform.y = pointerY - (pointerY - state.transform.y) * ratio;
  state.transform.scale = nextScale;
  applyTransform();
}

function focusMemberInViewport(memberId) {
  const pos = state.nodePositions.get(memberId);
  if (!pos) return;

  const rect = stageEl.getBoundingClientRect();
  const targetScale = Math.max(state.transform.scale, 1.0);
  state.transform.scale = clampScale(targetScale);
  state.transform.x = rect.width / 2 - pos.centerX * state.transform.scale;
  state.transform.y = rect.height / 2 - pos.centerY * state.transform.scale;
  applyTransform();
}

function initControls() {
  const zoomInBtn = document.querySelector('[data-zoom-in]');
  const zoomOutBtn = document.querySelector('[data-zoom-out]');
  const resetBtn = document.querySelector('[data-zoom-reset]');
  const fullscreenBtn = document.querySelector('[data-tree-fullscreen]');
  const fullscreenLabel = document.querySelector('[data-fullscreen-label]');
  const workspaceEl = document.querySelector('.tree-workspace');

  const zoomCenter = (factor) => {
    const rect = stageEl.getBoundingClientRect();
    zoomAtPoint(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  };

  zoomInBtn?.addEventListener('click', () => zoomCenter(1.2));
  zoomOutBtn?.addEventListener('click', () => zoomCenter(1 / 1.2));
  resetBtn?.addEventListener('click', fitTreeToViewport);

  const setFullscreen = (active) => {
    if (!workspaceEl || !fullscreenBtn) return;
    workspaceEl.classList.toggle('is-fullscreen', active);
    document.body.classList.toggle('is-tree-fullscreen', active);
    fullscreenBtn.setAttribute('aria-pressed', String(active));
    if (fullscreenLabel) fullscreenLabel.textContent = active ? 'Exit' : 'Expand';
    window.requestAnimationFrame(() => fitTreeToViewport());
  };

  fullscreenBtn?.addEventListener('click', () => {
    const next = !workspaceEl?.classList.contains('is-fullscreen');
    setFullscreen(next);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && workspaceEl?.classList.contains('is-fullscreen')) {
      const drawer = document.querySelector('[data-profile-drawer]');
      if (drawer?.classList.contains('is-open')) return;
      setFullscreen(false);
    }
  });

  let resizeTimer = null;
  const handleViewportResize = () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      fitTreeToViewport();
    }, 140);
  };

  window.addEventListener('resize', handleViewportResize);
  window.addEventListener('orientationchange', handleViewportResize);
}

function initPanAndZoom() {
  const activePointers = new Map();
  let dragStart = null;
  let lastPinchDist = null;

  stageEl.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;

    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    stageEl.dataset.wasDragging = 'false';

    if (activePointers.size === 1) {
      dragStart = {
        x: event.clientX,
        y: event.clientY,
        tx: state.transform.x,
        ty: state.transform.y,
        captured: false,
      };
    } else if (activePointers.size === 2) {
      dragStart = null;
      lastPinchDist = getPinchDistance(activePointers);
      try {
        stageEl.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if pointer cannot be captured
      }
    }
  });

  stageEl.addEventListener('pointermove', (event) => {
    if (!activePointers.has(event.pointerId)) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    // Single-pointer drag / pan (only capture pointer once user actually drags > 5px)
    if (activePointers.size === 1 && dragStart) {
      const dx = event.clientX - dragStart.x;
      const dy = event.clientY - dragStart.y;
      if (Math.hypot(dx, dy) > 5) {
        stageEl.dataset.wasDragging = 'true';
        if (!dragStart.captured) {
          dragStart.captured = true;
          stageEl.classList.add('is-panning');
          try {
            stageEl.setPointerCapture(event.pointerId);
          } catch {
            // Ignore if pointer cannot be captured
          }
        }
      }
      if (stageEl.dataset.wasDragging === 'true') {
        state.transform.x = dragStart.tx + dx;
        state.transform.y = dragStart.ty + dy;
        applyTransform();
      }
    }

    // Two-finger pinch-to-zoom on mobile touchscreens
    if (activePointers.size === 2) {
      const currentDist = getPinchDistance(activePointers);
      const mid = getPinchMidpoint(activePointers);
      if (lastPinchDist && currentDist > 0) {
        stageEl.dataset.wasDragging = 'true';
        zoomAtPoint(currentDist / lastPinchDist, mid.x, mid.y);
      }
      lastPinchDist = currentDist;
    }
  });

  const endPointer = (event) => {
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) lastPinchDist = null;
    if (activePointers.size === 0) {
      dragStart = null;
      stageEl.classList.remove('is-panning');
      setTimeout(() => {
        stageEl.dataset.wasDragging = 'false';
      }, 0);
    } else if (activePointers.size === 1) {
      const remaining = [...activePointers.values()][0];
      dragStart = {
        x: remaining.x,
        y: remaining.y,
        tx: state.transform.x,
        ty: state.transform.y,
      };
    }
  };

  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);

  // Mouse wheel zoom
  stageEl.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAtPoint(factor, event.clientX, event.clientY);
    },
    { passive: false }
  );
}

function getPinchDistance(pointersMap) {
  const [p1, p2] = [...pointersMap.values()];
  return Math.hypot(p2.x - p1.x, p2.y - p1.y);
}

function getPinchMidpoint(pointersMap) {
  const [p1, p2] = [...pointersMap.values()];
  return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
}

/* ==========================================================================
   4. Family Member Search
   ========================================================================== */

function initSearch() {
  if (!searchInputEl || !searchResultsEl) return;

  const renderResults = (query) => {
    const trimmed = query.trim().toLowerCase();
    if (searchClearEl) searchClearEl.hidden = trimmed.length === 0;

    if (!trimmed) {
      searchResultsEl.hidden = true;
      searchResultsEl.replaceChildren();
      return;
    }

    const matches = getMembers().filter((member) => {
      const haystack = [
        member.firstName,
        member.middleName,
        member.lastName,
        member.nickname,
        getBirthYear(member.birthDate),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(trimmed);
    });

    searchResultsEl.replaceChildren();

    if (matches.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'search-empty';
      empty.textContent = 'No matching family members found.';
      searchResultsEl.appendChild(empty);
      searchResultsEl.hidden = false;
      return;
    }

    matches.forEach((member) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-result-btn';

      const img = document.createElement('img');
      img.className = 'search-result-avatar';
      img.src = resolveAssetUrl(member.profilePicture || state.defaultAvatar);
      img.alt = '';

      const info = document.createElement('span');
      const name = document.createElement('span');
      name.className = 'search-result-name';
      name.textContent = getFullName(member, { includeNickname: true });

      const meta = document.createElement('span');
      meta.className = 'search-result-meta';
      const pos = state.nodePositions.get(member.id);
      const genLabel = pos ? `Generation ${pos.generation} · ` : '';
      meta.textContent = `${genLabel}${formatLifespan(member)} · ${member.status}`;

      info.append(name, meta);
      btn.append(img, info);

      btn.addEventListener('click', () => {
        searchResultsEl.hidden = true;
        searchInputEl.value = getFullName(member);
        if (searchClearEl) searchClearEl.hidden = false;
        focusMemberInViewport(member.id);
        openProfile(member.id);
      });

      searchResultsEl.appendChild(btn);
    });

    searchResultsEl.hidden = false;
  };

  searchInputEl.addEventListener('input', (event) => renderResults(event.target.value));
  searchInputEl.addEventListener('focus', () => {
    if (searchInputEl.value.trim()) renderResults(searchInputEl.value);
  });

  searchClearEl?.addEventListener('click', () => {
    searchInputEl.value = '';
    renderResults('');
    searchInputEl.focus();
  });

  document.addEventListener('click', (event) => {
    if (!searchResultsEl.contains(event.target) && event.target !== searchInputEl) {
      searchResultsEl.hidden = true;
    }
  });
}

/* ==========================================================================
   5. Member Profile Slide-Over Drawer
   ========================================================================== */

function initProfileDrawer() {
  drawerCloseEl?.addEventListener('click', closeProfile);
  drawerBackdropEl?.addEventListener('click', closeProfile);

  const lightbox = document.querySelector('[data-avatar-lightbox]');
  const lightboxClose = document.querySelector('[data-avatar-lightbox-close]');
  lightboxClose?.addEventListener('click', closeAvatarLightbox);
  lightbox?.addEventListener('click', (event) => {
    if (event.target === lightbox) closeAvatarLightbox();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (lightbox && !lightbox.hidden) {
      closeAvatarLightbox();
      return;
    }
    if (drawerEl?.classList.contains('is-open')) {
      closeProfile();
    }
  });
}

function openAvatarLightbox(src, caption) {
  const lightbox = document.querySelector('[data-avatar-lightbox]');
  const img = document.querySelector('[data-avatar-lightbox-img]');
  const cap = document.querySelector('[data-avatar-lightbox-caption]');
  if (!lightbox || !img) return;
  img.src = src;
  img.alt = caption || 'Member photo';
  if (cap) cap.textContent = caption || '';
  lightbox.hidden = false;
}

function closeAvatarLightbox() {
  const lightbox = document.querySelector('[data-avatar-lightbox]');
  if (lightbox) lightbox.hidden = true;
}

function setSelectedNode(memberId) {
  if (state.selectedMemberId && state.nodeElements.has(state.selectedMemberId)) {
    state.nodeElements.get(state.selectedMemberId).classList.remove('is-selected');
  }
  state.selectedMemberId = memberId;
  if (memberId && state.nodeElements.has(memberId)) {
    state.nodeElements.get(memberId).classList.add('is-selected');
  }
}

function openProfile(memberId) {
  const member = getMemberById(memberId);
  if (!member || !drawerEl || !drawerBodyEl) return;

  setSelectedNode(memberId);
  drawerBodyEl.replaceChildren();

  const isDeceased = String(member.status).toLowerCase() === 'deceased';
  const pos = state.nodePositions.get(member.id);

  // Header hero
  const hero = document.createElement('div');
  hero.className = 'profile-hero';

  const avatarSrc = resolveAssetUrl(member.profilePicture || state.defaultAvatar);
  const fullName = getFullName(member, { includeMiddle: true });

  const avatarBtn = document.createElement('button');
  avatarBtn.type = 'button';
  avatarBtn.className = 'profile-avatar-btn';
  avatarBtn.setAttribute('aria-label', `Expand photo of ${fullName}`);
  avatarBtn.title = 'Click to expand photo';
  avatarBtn.addEventListener('click', () => openAvatarLightbox(avatarSrc, fullName));

  const avatar = document.createElement('img');
  avatar.className = 'profile-avatar';
  avatar.src = avatarSrc;
  avatar.alt = fullName;
  avatarBtn.appendChild(avatar);

  const headingWrap = document.createElement('div');
  const nameEl = document.createElement('h2');
  nameEl.className = 'profile-name';
  nameEl.textContent = fullName;
  headingWrap.appendChild(nameEl);

  if (member.nickname) {
    const nickEl = document.createElement('p');
    nickEl.className = 'profile-nickname';
    nickEl.textContent = `Known as "${member.nickname}"`;
    headingWrap.appendChild(nickEl);
  }

  const badges = document.createElement('div');
  badges.className = 'profile-badges';

  const statusPill = document.createElement('span');
  statusPill.className = isDeceased ? 'status-pill status-pill--deceased' : 'status-pill';
  statusPill.textContent = member.status || 'Living';
  badges.appendChild(statusPill);

  if (pos) {
    const genPill = document.createElement('span');
    genPill.className = 'status-pill';
    genPill.textContent = `Generation ${pos.generation}`;
    badges.appendChild(genPill);
  }

  headingWrap.appendChild(badges);
  hero.append(avatarBtn, headingWrap);
  drawerBodyEl.appendChild(hero);

  // Key metadata grid
  const metaGrid = document.createElement('div');
  metaGrid.className = 'profile-meta-grid';
  metaGrid.append(
    createMetaBox('Born', formatDate(member.birthDate)),
    createMetaBox('Gender', member.gender || 'Not specified')
  );
  if (isDeceased && member.deathDate) {
    metaGrid.appendChild(createMetaBox('Passed', formatDate(member.deathDate)));
  }
  drawerBodyEl.appendChild(metaGrid);

  // Biography
  if (member.biography) {
    const bioSection = document.createElement('section');
    bioSection.className = 'profile-section';
    const bioTitle = document.createElement('h3');
    bioTitle.className = 'profile-section-title';
    bioTitle.textContent = 'Biography';
    const bioText = document.createElement('p');
    bioText.className = 'profile-bio';
    bioText.textContent = member.biography;
    bioSection.append(bioTitle, bioText);
    drawerBodyEl.appendChild(bioSection);
  }

  // Family connections
  const { father, mother } = getParents(member.id);
  const parentItems = [];
  if (father) parentItems.push({ member: father, role: 'Father' });
  if (mother) parentItems.push({ member: mother, role: 'Mother' });
  if (parentItems.length > 0) {
    drawerBodyEl.appendChild(createRelationSection('Parents', parentItems));
  }

  const partners = getPartners(member.id).map(({ partner, relationship }) => {
    const typeLabel = relationship.type === 'partnership' ? 'Partner' : 'Spouse';
    const year = getBirthYear(relationship.startDate);
    const detail = year ? `${typeLabel} · Since ${year}` : typeLabel;
    return { member: partner, role: detail };
  });
  if (partners.length > 0) {
    drawerBodyEl.appendChild(createRelationSection('Spouse & Partnerships', partners));
  }

  const children = getChildren(member.id).map((child) => ({
    member: child,
    role: `Born ${getBirthYear(child.birthDate)}`,
  }));
  if (children.length > 0) {
    drawerBodyEl.appendChild(createRelationSection('Children', children));
  }

  const siblings = getSiblings(member.id).map((sibling) => ({
    member: sibling,
    role: `Born ${getBirthYear(sibling.birthDate)}`,
  }));
  if (siblings.length > 0) {
    drawerBodyEl.appendChild(createRelationSection('Siblings', siblings));
  }

  drawerEl.classList.add('is-open');
  drawerEl.setAttribute('aria-hidden', 'false');
  drawerBackdropEl?.classList.add('is-open');
  drawerCloseEl?.focus();
}

function closeProfile() {
  drawerEl?.classList.remove('is-open');
  drawerEl?.setAttribute('aria-hidden', 'true');
  drawerBackdropEl?.classList.remove('is-open');
  setSelectedNode(null);
}

function createMetaBox(label, value) {
  const box = document.createElement('div');
  box.className = 'profile-meta-item';
  const lbl = document.createElement('span');
  lbl.className = 'profile-meta-label';
  lbl.textContent = label;
  const val = document.createElement('span');
  val.className = 'profile-meta-value';
  val.textContent = value;
  box.append(lbl, val);
  return box;
}

function createRelationSection(title, items) {
  const section = document.createElement('section');
  section.className = 'profile-section';

  const heading = document.createElement('h3');
  heading.className = 'profile-section-title';
  heading.textContent = title;

  const list = document.createElement('div');
  list.className = 'relation-list';

  items.forEach(({ member, role }) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'relation-chip';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'relation-chip-name';
    nameSpan.textContent = getFullName(member);

    const roleSpan = document.createElement('span');
    roleSpan.className = 'relation-chip-role';
    roleSpan.textContent = role;

    chip.append(nameSpan, roleSpan);
    chip.addEventListener('click', () => {
      focusMemberInViewport(member.id);
      openProfile(member.id);
    });

    list.appendChild(chip);
  });

  section.append(heading, list);
  return section;
}

/* ==========================================================================
   6. Formatting & Status Helpers
   ========================================================================== */

function getBirthYear(dateString) {
  if (!dateString) return 'Unknown';
  const match = String(dateString).match(/^(\d{4})/);
  return match ? match[1] : 'Unknown';
}

function formatLifespan(member) {
  const birthYear = getBirthYear(member.birthDate);
  const isDeceased = String(member.status).toLowerCase() === 'deceased';
  if (isDeceased && member.deathDate) {
    return `${birthYear} – ${getBirthYear(member.deathDate)}`;
  }
  return `b. ${birthYear}`;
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

function truncateText(text, maxLen) {
  if (!text || text.length <= maxLen) return text || '';
  return `${text.slice(0, maxLen - 1).trim()}…`;
}

function showStatus(title, message) {
  if (statusTitleEl) statusTitleEl.textContent = title;
  if (statusTextEl) statusTextEl.textContent = message;
  if (statusOverlayEl) statusOverlayEl.hidden = false;
}

function hideStatus() {
  if (statusOverlayEl) statusOverlayEl.hidden = true;
}
