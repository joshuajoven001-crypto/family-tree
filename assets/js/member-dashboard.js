/* ==========================================================================
   Family Member Dashboard Controller
   - Verifies server session via auth.js (role: 'member' or 'admin')
   - Displays session expiration countdown & Logout button
   - Renders upcoming family birthdays from database/members.json
   ========================================================================== */

import { loadDatabase, getMembers, getFullName } from './database.js';
import { API_ORIGIN } from './config.js';
import {
  ROLE_LABELS,
  isAccountApproved,
  fetchCurrentSession,
  logout,
  startSessionExpirationWatcher,
  formatRemainingTime,
} from './auth.js';

document.addEventListener('DOMContentLoaded', initMemberDashboard);

async function initMemberDashboard() {
  const welcomeEl = document.querySelector('[data-member-welcome]');
  const rolePillEl = document.querySelector('[data-role-pill]');
  const timerEl = document.querySelector('[data-session-timer]');
  const logoutBtn = document.querySelector('[data-logout-btn]');
  const signinLink = document.querySelector('[data-signin-link]');
  const noticeEl = document.querySelector('[data-member-session-notice]');

  logoutBtn?.addEventListener('click', () => logout({ reason: 'logout' }));

  const session = await fetchCurrentSession();
  if (session.authenticated && session.user) {
    if (welcomeEl) {
      welcomeEl.textContent = `Welcome, ${session.user.displayName || session.user.username}`;
    }
    if (rolePillEl) {
      rolePillEl.textContent = ROLE_LABELS[session.user.role] || 'Family Member';
    }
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

    // Enforce administrator approval before showing private family details
    if (!isAccountApproved(session.user)) {
      window.location.replace('./my-account.html');
      return;
    }
  } else if (session.backendUnavailable && !API_ORIGIN) {
    if (signinLink) signinLink.hidden = false;
    if (noticeEl) {
      noticeEl.textContent =
        'Local preview mode: deploy the Cloudflare Worker and set API_ORIGIN in assets/js/config.js to enforce Family Member sign-in.';
      noticeEl.hidden = false;
    }
  } else {
    window.location.replace('./login.html?reason=auth_required');
    return;
  }

  try {
    await loadDatabase();
    renderUpcomingBirthdays();
  } catch (error) {
    console.error('Could not load birthdays:', error);
  }
}

function renderUpcomingBirthdays() {
  const container = document.querySelector('[data-upcoming-birthdays]');
  if (!container) return;

  const today = new Date();
  const livingWithDob = getMembers().filter(
    (m) => String(m.status).toLowerCase() === 'living' && m.birthDate
  );

  const upcoming = livingWithDob
    .map((member) => {
      const [, monthStr, dayStr] = String(member.birthDate).split('-');
      const month = Number(monthStr) - 1;
      const day = Number(dayStr);
      let next = new Date(today.getFullYear(), month, day);
      if (next < new Date(today.getFullYear(), today.getMonth(), today.getDate())) {
        next = new Date(today.getFullYear() + 1, month, day);
      }
      return { member, next };
    })
    .sort((a, b) => a.next - b.next)
    .slice(0, 5);

  container.replaceChildren();

  upcoming.forEach(({ member, next }) => {
    const row = document.createElement('a');
    row.className = 'birthday-item';
    row.href = `./members.html?member=${encodeURIComponent(member.id)}`;

    const name = document.createElement('span');
    name.className = 'birthday-name';
    name.textContent = getFullName(member);

    const date = document.createElement('span');
    date.className = 'birthday-date';
    date.textContent = next.toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
    });

    row.append(name, date);
    container.appendChild(row);
  });
}
