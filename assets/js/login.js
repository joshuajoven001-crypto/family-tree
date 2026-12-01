/* ==========================================================================
   Unified Login Page Controller
   - Sign In (with automatic role-based redirect: admin -> admin.html,
     member -> member-dashboard.html)
   - Register Account (Family Member registration)
   - Forgot Password (privacy-safe reset request)
   - Show/Hide Password toggles & session-expired / logout notices
   ========================================================================== */

import {
  login,
  registerAccount,
  requestPasswordReset,
  completePasswordReset,
  fetchCurrentSession,
  getDashboardUrlForRole,
  initPasswordToggles,
} from './auth.js';

let bannerEl;

document.addEventListener('DOMContentLoaded', initLoginPage);

async function initLoginPage() {
  bannerEl = document.querySelector('[data-auth-banner]');

  initPasswordToggles();
  initModeSwitchers();
  initLoginForm();
  initRegisterForm();
  initForgotForm();
  initResetForm();
  handleQueryNotices();

  // If the user already has a valid server session, redirect straight to their role dashboard
  const session = await fetchCurrentSession();
  if (session.authenticated && session.user?.role) {
    window.location.replace(getDashboardUrlForRole(session.user.role));
  }
}

function handleQueryNotices() {
  const params = new URLSearchParams(window.location.search);
  const reason = params.get('reason');
  const mode = params.get('mode');
  const resetToken = params.get('resetToken');

  if (resetToken) {
    const resetForm = document.querySelector('[data-reset-form]');
    if (resetForm) resetForm.token.value = resetToken;
    switchAuthView('reset');
  } else if (mode === 'register' || mode === 'forgot') {
    switchAuthView(mode);
  }

  if (reason === 'expired') {
    showBanner('Your session has expired. Please sign in again to continue.', 'info');
  } else if (reason === 'logout') {
    showBanner('You have been signed out securely.', 'success');
  } else if (reason === 'auth_required') {
    showBanner('Please sign in to access that dashboard.', 'info');
  }
}

function initModeSwitchers() {
  document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      hideBanner();
      switchAuthView(btn.dataset.authMode);
    });
  });
}

function switchAuthView(viewName) {
  document.querySelectorAll('[data-auth-view]').forEach((panel) => {
    panel.hidden = panel.dataset.authView !== viewName;
  });

  document.querySelectorAll('.auth-mode-tab').forEach((tab) => {
    const active = tab.dataset.authMode === viewName;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });
}

function initLoginForm() {
  const form = document.querySelector('[data-login-form]');
  const submitBtn = document.querySelector('[data-login-submit]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);
    hideBanner();

    const username = form.username.value.trim();
    const password = form.password.value;
    let valid = true;

    if (!username) {
      setError(form, 'username', 'Please enter your username.');
      valid = false;
    }
    if (!password) {
      setError(form, 'password', 'Please enter your password.');
      valid = false;
    }
    if (!valid) return;

    setBusy(submitBtn, true, 'Signing In…');
    try {
      const result = await login({ username, password });
      const role = result?.user?.role;
      const status = String(result?.user?.status || 'active').toLowerCase();
      if (role === 'member' && status === 'pending') {
        showBanner(
          'Your registration is awaiting System Administrator approval before you can access private family information.',
          'info'
        );
        return;
      }
      if (!role) {
        showBanner('Sign in response did not include an account role.', 'error');
        return;
      }
      window.location.href = getDashboardUrlForRole(role);
    } catch (error) {
      showBanner(error.message || 'Sign in failed. Please try again.', 'error');
    } finally {
      setBusy(submitBtn, false, 'Sign In');
    }
  });
}

function initRegisterForm() {
  const form = document.querySelector('[data-register-form]');
  const submitBtn = document.querySelector('[data-register-submit]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);
    hideBanner();

    const fullName = form.fullName.value.trim();
    const username = form.username.value.trim();
    const email = form.email.value.trim();
    const password = form.password.value;
    const confirmPassword = form.confirmPassword.value;
    let valid = true;

    if (!fullName) {
      setError(form, 'fullName', 'Full name is required.');
      valid = false;
    }
    if (!/^[a-zA-Z0-9._-]{3,30}$/.test(username)) {
      setError(form, 'username', 'Use 3–30 letters, numbers, dots, underscores, or hyphens.');
      valid = false;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError(form, 'email', 'Enter a valid email address.');
      valid = false;
    }
    if (password.length < 8 || !/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
      setError(form, 'password', 'Password must be at least 8 characters and include letters and numbers.');
      valid = false;
    }
    if (password !== confirmPassword) {
      setError(form, 'confirmPassword', 'Passwords do not match.');
      valid = false;
    }
    if (!valid) return;

    setBusy(submitBtn, true, 'Creating Account…');
    try {
      const res = await registerAccount({ fullName, username, email, password });
      form.reset();
      switchAuthView('login');
      showBanner(
        res?.message ||
          'Registration submitted! A System Administrator must approve your account before you can access private family information.',
        'success'
      );
    } catch (error) {
      showBanner(error.message || 'Registration failed. Please try again.', 'error');
    } finally {
      setBusy(submitBtn, false, 'Create Family Member Account');
    }
  });
}

function initForgotForm() {
  const form = document.querySelector('[data-forgot-form]');
  const submitBtn = document.querySelector('[data-forgot-submit]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);
    hideBanner();

    const identifier = form.identifier.value.trim();
    if (!identifier) {
      setError(form, 'identifier', 'Enter your username or email address.');
      return;
    }

    setBusy(submitBtn, true, 'Sending…');
    try {
      const res = await requestPasswordReset({ identifier });
      form.reset();
      showBanner(
        res?.message ||
          'If an account matches that username or email, password reset instructions have been sent.',
        'success'
      );
    } catch (error) {
      showBanner(error.message || 'Unable to process reset request right now.', 'error');
    } finally {
      setBusy(submitBtn, false, 'Send Reset Instructions');
    }
  });
}

function initResetForm() {
  const form = document.querySelector('[data-reset-form]');
  const submitBtn = document.querySelector('[data-reset-submit]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(form);
    hideBanner();

    const token = form.token.value.trim();
    const newPassword = form.newPassword.value;
    const confirmPassword = form.confirmPassword.value;
    let valid = true;

    if (!token) {
      showBanner('Missing password reset token. Please request a new reset link.', 'error');
      return;
    }
    if (newPassword.length < 8 || !/[a-zA-Z]/.test(newPassword) || !/\d/.test(newPassword)) {
      setError(form, 'newPassword', 'Use at least 8 characters with letters and numbers.');
      valid = false;
    }
    if (newPassword !== confirmPassword) {
      setError(form, 'confirmPassword', 'Passwords do not match.');
      valid = false;
    }
    if (!valid) return;

    setBusy(submitBtn, true, 'Updating Password…');
    try {
      const res = await completePasswordReset({ token, newPassword });
      form.reset();
      switchAuthView('login');
      showBanner(res?.message || 'Password updated! You can now sign in.', 'success');
    } catch (error) {
      showBanner(error.message || 'Unable to reset password.', 'error');
    } finally {
      setBusy(submitBtn, false, 'Set New Password');
    }
  });
}

function showBanner(message, type = 'info') {
  if (!bannerEl) return;
  bannerEl.textContent = message;
  bannerEl.className = `auth-banner auth-banner--${type}`;
  bannerEl.hidden = false;
}

function hideBanner() {
  if (!bannerEl) return;
  bannerEl.hidden = true;
  bannerEl.textContent = '';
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
