/* ==========================================================================
   Homepage Live Stats Hydration
   Reads counts from the JSON database via database.js and updates the
   homepage stats strip progressively.
   ========================================================================== */

import { loadDatabase, getStats, getSettings } from './database.js';

document.addEventListener('DOMContentLoaded', async () => {
  try {
    await loadDatabase();
    const stats = getStats();
    const settings = getSettings();

    setStat('[data-stat="generations"]', stats.generationCount);
    setStat('[data-stat="members"]', stats.totalMembers);
    setStat('[data-stat="living"]', stats.livingCount);
    setStat('[data-stat="relationships"]', stats.relationshipCount);

    if (settings.siteTitle) {
      document.title = `Home | ${settings.siteTitle}`;
    }
    if (settings.familyName) {
      document.querySelectorAll('.brand-name').forEach((el) => {
        el.textContent = settings.familyName;
      });
    }
    if (settings.tagline) {
      document.querySelectorAll('.brand-tagline').forEach((el) => {
        el.textContent = settings.tagline;
      });
    }
  } catch (error) {
    // Graceful fallback: keep static HTML placeholder text if fetch is unavailable (e.g. file://)
    console.warn('Could not hydrate homepage stats from JSON database:', error.message);
  }
});

function setStat(selector, value) {
  const el = document.querySelector(selector);
  if (el && value !== undefined && value !== null) {
    el.textContent = String(value);
  }
}
