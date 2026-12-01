/* ==========================================================================
   Family Tree JSON Database Module (Vanilla ES Module)
   Loads static JSON files from /database via fetch() using relative URLs
   compatible with both local development and GitHub Pages.
   ========================================================================== */

import { PROD_API_ORIGIN } from './config.js';

const DATABASE_BASE_URL = new URL('../../database/', import.meta.url);
const PROJECT_ROOT_URL = new URL('../../', import.meta.url);

let cachedData = null;
let inflightPromise = null;

/**
 * Fetches and parses a JSON file.
 * - When PROD_API_ORIGIN is configured (Cloudflare Worker + Private GitHub repo),
 *   fetches through the authenticated Worker endpoint (/api/family/data/:file).
 * - Otherwise loads from the local /database folder for localhost / static preview.
 * @param {string} filename
 * @returns {Promise<object>}
 */
async function fetchJson(filename) {
  if (PROD_API_ORIGIN) {
    const workerUrl = `${PROD_API_ORIGIN.replace(/\/+$/, '')}/api/family/data/${encodeURIComponent(filename)}`;
    const res = await fetch(workerUrl, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const payload = await res.json();
      return payload.data || payload;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('Authentication and administrator approval are required to view private family records.');
    }
    throw new Error(`Failed to load ${filename} from API (HTTP ${res.status})`);
  }

  const url = new URL(filename, DATABASE_BASE_URL);
  const response = await fetch(url, { cache: 'no-cache' });

  if (!response.ok) {
    throw new Error(`Failed to load ${filename} (HTTP ${response.status})`);
  }

  return response.json();
}

/**
 * Resolves a repo-relative asset path (e.g. "assets/images/avatar-placeholder.svg")
 * to a valid URL from any page depth (root or /pages/).
 * @param {string} relativePath
 * @returns {string}
 */
export function resolveAssetUrl(relativePath) {
  if (!relativePath) return '';
  const trimmed = String(relativePath).trim();
  // Security: reject unsafe URI schemes
  if (/^(javascript|vbscript):/i.test(trimmed)) {
    return new URL('assets/images/avatar-placeholder.svg', PROJECT_ROOT_URL).href;
  }
  if (/^(https?:)?\/\//i.test(trimmed) || trimmed.startsWith('data:image/')) {
    return trimmed;
  }
  const cleanPath = trimmed.replace(/^\.?\//, '');
  return new URL(cleanPath, PROJECT_ROOT_URL).href;
}

/**
 * Loads members.json, relationships.json, and settings.json in parallel.
 * Results are cached in memory unless forceRefresh is true.
 * @param {{ forceRefresh?: boolean }} [options]
 * @returns {Promise<{ members: Array, relationships: Array, settings: object }>}
 */
export async function loadDatabase({ forceRefresh = false } = {}) {
  if (cachedData && !forceRefresh) {
    return cachedData;
  }

  if (inflightPromise && !forceRefresh) {
    return inflightPromise;
  }

  inflightPromise = Promise.all([
    fetchJson('members.json'),
    fetchJson('relationships.json'),
    fetchJson('settings.json'),
  ])
    .then(([membersDoc, relationshipsDoc, settingsDoc]) => {
      const members = Array.isArray(membersDoc.members) ? membersDoc.members : [];
      const relationships = Array.isArray(relationshipsDoc.relationships)
        ? relationshipsDoc.relationships
        : [];
      const memberMap = new Map(members.map((member) => [member.id, member]));

      cachedData = {
        members,
        relationships,
        settings: settingsDoc || {},
        memberMap,
      };
      return cachedData;
    })
    .finally(() => {
      inflightPromise = null;
    });

  return inflightPromise;
}

/**
 * Returns the cached database synchronously, or throws if loadDatabase() wasn't awaited first.
 */
function ensureLoaded() {
  if (!cachedData) {
    throw new Error('Database not loaded yet. Call `await loadDatabase()` first.');
  }
  return cachedData;
}

/**
 * Returns all family members.
 * @returns {Array<object>}
 */
export function getMembers() {
  return ensureLoaded().members;
}

/**
 * Looks up a single member by unique ID.
 * @param {string} id
 * @returns {object|null}
 */
export function getMemberById(id) {
  if (!id) return null;
  return ensureLoaded().memberMap.get(id) || null;
}

/**
 * Formats a member's full display name.
 * @param {object} member
 * @param {{ includeMiddle?: boolean, includeNickname?: boolean }} [options]
 * @returns {string}
 */
export function getFullName(
  member,
  { includeMiddle = false, includeNickname = false } = {}
) {
  if (!member) return '';
  const parts = [member.firstName];
  if (includeMiddle && member.middleName) parts.push(member.middleName);
  if (member.lastName) parts.push(member.lastName);

  const baseName = parts.filter(Boolean).join(' ');
  if (includeNickname && member.nickname) {
    return `${baseName} ("${member.nickname}")`;
  }
  return baseName;
}

/**
 * Returns the father and mother objects for a member.
 * @param {string} memberId
 * @returns {{ father: object|null, mother: object|null }}
 */
export function getParents(memberId) {
  const member = getMemberById(memberId);
  if (!member) return { father: null, mother: null };
  return {
    father: getMemberById(member.fatherId),
    mother: getMemberById(member.motherId),
  };
}

/**
 * Returns all biological/recorded children of a member.
 * @param {string} memberId
 * @returns {Array<object>}
 */
export function getChildren(memberId) {
  if (!memberId) return [];
  return getMembers().filter(
    (m) => m.fatherId === memberId || m.motherId === memberId
  );
}

/**
 * Returns siblings sharing at least one recorded parent.
 * @param {string} memberId
 * @returns {Array<object>}
 */
export function getSiblings(memberId) {
  const member = getMemberById(memberId);
  if (!member || (!member.fatherId && !member.motherId)) return [];

  return getMembers().filter((other) => {
    if (other.id === member.id) return false;
    const sameFather = member.fatherId && other.fatherId === member.fatherId;
    const sameMother = member.motherId && other.motherId === member.motherId;
    return Boolean(sameFather || sameMother);
  });
}

/**
 * Returns all marriage/partnership relationships.
 * @returns {Array<object>}
 */
export function getRelationships() {
  return ensureLoaded().relationships;
}

/**
 * Returns all marriage/partnership records involving a specific member.
 * @param {string} memberId
 * @returns {Array<object>}
 */
export function getRelationshipsForMember(memberId) {
  if (!memberId) return [];
  return getRelationships().filter(
    (rel) => rel.partner1Id === memberId || rel.partner2Id === memberId
  );
}

/**
 * Returns partner member objects along with relationship metadata.
 * @param {string} memberId
 * @returns {Array<{ partner: object, relationship: object }>}
 */
export function getPartners(memberId) {
  return getRelationshipsForMember(memberId)
    .map((relationship) => {
      const partnerId =
        relationship.partner1Id === memberId
          ? relationship.partner2Id
          : relationship.partner1Id;
      const partner = getMemberById(partnerId);
      return partner ? { partner, relationship } : null;
    })
    .filter(Boolean);
}

/**
 * Returns site settings from settings.json.
 * @returns {object}
 */
export function getSettings() {
  return ensureLoaded().settings;
}

/**
 * Computes generation numbers (1 = oldest founding ancestors) for all members,
 * aligning married/partnered spouses with their partner's generation.
 * @returns {Map<number, Array<object>>}
 */
export function getGenerations() {
  const { members } = ensureLoaded();
  const depthMap = new Map();

  const computeDepth = (memberId, visited = new Set()) => {
    if (depthMap.has(memberId)) return depthMap.get(memberId);
    if (visited.has(memberId)) return 1;
    visited.add(memberId);

    const member = getMemberById(memberId);
    if (!member) return 1;

    const parentDepths = [];
    if (member.fatherId && getMemberById(member.fatherId)) {
      parentDepths.push(computeDepth(member.fatherId, visited));
    }
    if (member.motherId && getMemberById(member.motherId)) {
      parentDepths.push(computeDepth(member.motherId, visited));
    }

    const depth = parentDepths.length > 0 ? Math.max(...parentDepths) + 1 : 1;
    depthMap.set(memberId, depth);
    return depth;
  };

  members.forEach((m) => computeDepth(m.id));

  // Align married-in spouses (no recorded parents) to their partner's generation
  members.forEach((m) => {
    if (!m.fatherId && !m.motherId) {
      const partners = getPartners(m.id);
      const partnerWithParents = partners.find(
        ({ partner }) => partner.fatherId || partner.motherId
      );
      if (partnerWithParents) {
        depthMap.set(m.id, depthMap.get(partnerWithParents.partner.id) || 1);
      }
    }
  });

  const grouped = new Map();
  members.forEach((member) => {
    const gen = depthMap.get(member.id) || 1;
    if (!grouped.has(gen)) grouped.set(gen, []);
    grouped.get(gen).push(member);
  });

  return new Map([...grouped.entries()].sort((a, b) => a[0] - b[0]));
}

/**
 * Returns summary statistics computed directly from the loaded JSON database.
 * @returns {{ totalMembers: number, livingCount: number, deceasedCount: number, generationCount: number, relationshipCount: number }}
 */
export function getStats() {
  const members = getMembers();
  const livingCount = members.filter(
    (m) => String(m.status).toLowerCase() === 'living'
  ).length;
  const deceasedCount = members.length - livingCount;
  const generationCount = getGenerations().size;

  return {
    totalMembers: members.length,
    livingCount,
    deceasedCount,
    generationCount,
    relationshipCount: getRelationships().length,
  };
}

export default {
  loadDatabase,
  resolveAssetUrl,
  getMembers,
  getMemberById,
  getFullName,
  getParents,
  getChildren,
  getSiblings,
  getRelationships,
  getRelationshipsForMember,
  getPartners,
  getSettings,
  getGenerations,
  getStats,
};
