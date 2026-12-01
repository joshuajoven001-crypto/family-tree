/* ==========================================================================
   Main Site Interactions — Vanilla JavaScript
   Handles mobile navigation drawer, header scroll state, and footer year.
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  initMobileNav();
  initHeaderScroll();
  initFooterYear();
  initAutoCapitalizeWords();
  initAutoCapitalizeSentences();
  initAuthNav();
});

/**
 * Accessible mobile navigation drawer toggle with Escape & outside-click close.
 */
function initMobileNav() {
  const toggleBtn = document.querySelector('[data-nav-toggle]');
  const nav = document.querySelector('[data-site-nav]');

  if (!toggleBtn || !nav) return;

  const setOpen = (isOpen) => {
    toggleBtn.setAttribute('aria-expanded', String(isOpen));
    nav.classList.toggle('is-open', isOpen);
  };

  toggleBtn.addEventListener('click', () => {
    const currentlyOpen = toggleBtn.getAttribute('aria-expanded') === 'true';
    setOpen(!currentlyOpen);
  });

  // Close menu when a navigation link is clicked
  nav.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => setOpen(false));
  });

  // Close menu on Escape key
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && nav.classList.contains('is-open')) {
      setOpen(false);
      toggleBtn.focus();
    }
  });

  // Close menu when clicking outside header/nav
  document.addEventListener('click', (event) => {
    if (
      nav.classList.contains('is-open') &&
      !nav.contains(event.target) &&
      !toggleBtn.contains(event.target)
    ) {
      setOpen(false);
    }
  });

  // Reset mobile drawer state when resizing to desktop width
  window.addEventListener('resize', () => {
    if (window.innerWidth > 768 && nav.classList.contains('is-open')) {
      setOpen(false);
    }
  });
}

/**
 * Adds subtle elevation to the sticky header once the user scrolls.
 */
function initHeaderScroll() {
  const header = document.querySelector('[data-site-header]');
  if (!header) return;

  const updateHeader = () => {
    header.classList.toggle('is-scrolled', window.scrollY > 10);
  };

  updateHeader();
  window.addEventListener('scroll', updateHeader, { passive: true });
}

/**
 * Keeps the footer copyright year current automatically.
 */
function initFooterYear() {
  const yearEl = document.querySelector('[data-current-year]');
  if (yearEl) {
    yearEl.textContent = String(new Date().getFullYear());
  }
}

/**
 * Automatically capitalizes the first letter of each word as the user types,
 * preserving cursor position for inputs marked with [data-capitalize-words].
 */
function initAutoCapitalizeWords() {
  document.querySelectorAll('[data-capitalize-words]').forEach((input) => {
    input.addEventListener('input', () => {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const formatted = input.value.replace(/(^|\s)(\S)/g, (_, sep, ch) => sep + ch.toUpperCase());
      if (formatted !== input.value) {
        input.value = formatted;
        if (typeof start === 'number' && typeof end === 'number') {
          input.setSelectionRange(start, end);
        }
      }
    });
  });
}

/**
 * Automatically capitalizes the first letter of each sentence as the user types,
 * preserving cursor position for inputs/textareas marked with [data-capitalize-sentences].
 */
function initAutoCapitalizeSentences() {
  document.querySelectorAll('[data-capitalize-sentences]').forEach((field) => {
    field.addEventListener('input', () => {
      const start = field.selectionStart;
      const end = field.selectionEnd;
      const formatted = field.value.replace(
        /(^\s*|[.!?]\s+|\n\s*)([a-z])/g,
        (_, prefix, ch) => prefix + ch.toUpperCase()
      );
      if (formatted !== field.value) {
        field.value = formatted;
        if (typeof start === 'number' && typeof end === 'number') {
          field.setSelectionRange(start, end);
        }
      }
    });
  });
}

/**
 * Updates the header Sign In / Admin pill when a user is signed in:
 * - Admin: changes to "Manage Members" (linking to admin.html)
 * - Member: changes to "Manage Members" (linking to my-account.html?tab=family)
 * - Adds a "Logout" button directly beside it in the primary navigation.
 */
async function initAuthNav() {
  const navList = document.querySelector('[data-site-nav] .nav-list');
  const authLink = navList?.querySelector('.nav-link--admin');
  if (!navList || !authLink) return;

  try {
    const inPagesDir = window.location.pathname.includes('/pages/');
    const authUrl = new URL(
      inPagesDir ? '../assets/js/auth.js' : './assets/js/auth.js',
      window.location.href
    ).href;
    const { fetchCurrentSession, getDashboardUrlForRole, resolvePageUrl, logout, ROLES } = await import(authUrl);

    const session = await fetchCurrentSession();
    if (!session?.authenticated || !session.user?.role) return;

    const isAdmin = session.user.role === ROLES.ADMIN;
    authLink.href = isAdmin
      ? getDashboardUrlForRole(ROLES.ADMIN)
      : `${resolvePageUrl('my-account.html')}?tab=family`;
    authLink.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
           <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
           <circle cx="9" cy="7" r="4"/>
           <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
           <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
         </svg>
         Manage Members`;

    // Show mobile-only Settings nav item exclusively for System Administrators
    const existingSettingsItem = navList.querySelector('[data-mobile-settings-item]');
    if (isAdmin) {
      if (existingSettingsItem) {
        existingSettingsItem.hidden = false;
      } else {
        const settingsLi = document.createElement('li');
        settingsLi.className = 'nav-item--mobile-only';
        settingsLi.setAttribute('data-mobile-settings-item', '');
        const settingsLink = document.createElement('a');
        settingsLink.className = 'nav-link';
        settingsLink.href = `${getDashboardUrlForRole(ROLES.ADMIN)}?tab=settings`;
        settingsLink.textContent = 'Settings';
        settingsLi.appendChild(settingsLink);
        authLink.closest('li')?.insertAdjacentElement('beforebegin', settingsLi);
      }
    } else if (existingSettingsItem) {
      existingSettingsItem.remove();
    }

    if (navList.querySelector('[data-nav-logout]')) return;

    const logoutLi = document.createElement('li');
    const logoutBtn = document.createElement('button');
    logoutBtn.type = 'button';
    logoutBtn.className = 'nav-link nav-link--logout';
    logoutBtn.setAttribute('data-nav-logout', '');
    logoutBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
        <polyline points="16 17 21 12 16 7"/>
        <line x1="21" y1="12" x2="9" y2="12"/>
      </svg>
      Logout
    `;
    logoutBtn.addEventListener('click', () => {
      logoutBtn.disabled = true;
      logout({ reason: 'logout' });
    });

    logoutLi.appendChild(logoutBtn);
    authLink.closest('li')?.insertAdjacentElement('afterend', logoutLi);
  } catch {
    // Keep default Sign In link if session check is unavailable
  }
}
