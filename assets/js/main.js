/* ==========================================================================
   Main Site Interactions — Vanilla JavaScript
   Handles mobile navigation drawer, header scroll state, and footer year.
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  initMobileNav();
  initHeaderScroll();
  initFooterYear();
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
