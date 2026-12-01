# Our Family Heritage — Family Tree Website

A modern, minimalist, responsive Family Tree website with a **pure HTML, CSS, and Vanilla JavaScript** frontend hosted on **GitHub Pages**, a **Private GitHub repository** for protected family JSON records and photographs, and a **Cloudflare Workers + Cloudflare D1** backend for secure authentication, role-based access control, and sessions.

---

## Architecture Overview

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Frontend** | HTML, CSS, Vanilla JS (GitHub Pages) | Homepage, Interactive SVG Family Tree, Members Directory, Photo Gallery, Unified Sign In, My Account, System Administrator Dashboard |
| **Auth & Sessions** | Cloudflare Workers + Cloudflare D1 | PBKDF2-SHA256 password hashing, `HttpOnly` cookies, login rate limiting, role-based access control (`admin` / `member`), admin approval, password reset |
| **Data & Photos** | Private GitHub Repository | Stores `database/*.json` and `assets/images/` securely using a Cloudflare Worker Secret (`GITHUB_TOKEN` — never exposed to browser JS) |

---

## Account Roles & Permissions

- **System Administrator (`admin`):** Full access to `pages/admin.html` — manage family members, relationships, site settings, user accounts (create, approve/reject registrations, assign roles, link profiles, enable/disable, initiate password resets), and portable JSON backups/restores.
- **Approved Family Member (`member`):** Access to `pages/member-dashboard.html`, `pages/my-account.html`, Family Tree, Members Directory, and Photo Gallery. Can view own profile, edit permitted personal fields (nickname, email, biography, avatar), submit family photos for review, request relationship corrections, and change own password. Cannot access `admin.html`, edit other profiles, delete records, or manage accounts.
- **Pending / Unauthenticated Users:** Blocked from private records and all administrator endpoints (`401`/`403` server-side + automatic redirect to `pages/login.html`).

---

## Setup Instructions

### 1. Deploy the Frontend to GitHub Pages
1. Push this repository (frontend files) to GitHub (e.g. `family-tree`).
2. Open **Settings → Pages**, set **Branch** to `main` and folder `/ (root)`, and click **Save**.

### 2. Deploy Cloudflare Workers + D1 + Private GitHub Storage
Full step-by-step commands are in [`worker/SETUP_CLOUDFLARE.md`](./worker/SETUP_CLOUDFLARE.md):
1. Create a **Private** GitHub repository (`family-tree-data`) and copy `database/` and `assets/images/` into it.
2. Create a Fine-Grained GitHub PAT scoped **only** to `family-tree-data` (`Contents: Read and write`).
3. Create and migrate the Cloudflare D1 database:
   ```powershell
   cd worker
   wrangler login
   wrangler d1 create family-tree-auth
   # Paste the returned database_id into worker/wrangler.toml
   wrangler d1 execute family-tree-auth --remote --file=./migrations/0001_init.sql
   ```
4. Set Worker secrets and deploy:
   ```powershell
   wrangler secret put GITHUB_TOKEN
   wrangler secret put INITIAL_ADMIN_SETUP_SECRET
   wrangler deploy
   ```
5. Create the initial System Administrator via one-time `POST /api/auth/setup-admin` (see `worker/SETUP_CLOUDFLARE.md`), then delete `INITIAL_ADMIN_SETUP_SECRET`.
6. Set `API_ORIGIN` in `assets/js/config.js` to your deployed Worker URL (`https://family-tree-api.<subdomain>.workers.dev`) and push to GitHub Pages.

### 3. Portable Backups & Host Portability
- A pre-migration backup is stored locally in `backups/pre-cloudflare-migration-2026-12-02.json` (excluded from Git via `.gitignore`).
- Administrators can download a complete portable JSON backup anytime from **Admin Dashboard → Backup & Restore**, and destructive delete/restore dialogs include a checked pre-operation backup option.

---

## Automated Tests & Verification

Run the Cloudflare Worker + D1 security & RBAC integration test suite locally (requires Node.js 22+):

```powershell
node --test worker/test/worker.test.mjs
```

### Tested & Verified Locally
- **Worker Auth & RBAC (`worker/test/worker.test.mjs` against real SQLite + `0001_init.sql`):**
  - Initial System Administrator creation + permanent lock after first admin exists (`403`)
  - Login rate limiting (5 failed attempts → `429 Too Many Requests`)
  - Administrator login, `HttpOnly; Secure; SameSite=None` cookie, session check, and Logout invalidation
  - Family Member registration (`pending`), blocked login prior to approval (`403`), admin approval, and approved login (`200`)
  - Strict RBAC: unauthenticated (`401`) and Family Member (`403`) blocked from `/api/admin/users`, `/api/family/database`, `/api/family/uploads`, `/api/family/commits`
  - Approved Family Member own-profile edit, photo submission, relationship correction request, and password reset (with old session revocation)
  - Admin GitHub database write + SHA conflict rejection (`409 Conflict`)
- **Frontend & Mobile QA (`http://localhost/family/`):**
  - All 7 pages (`index.html`, `tree.html`, `members.html`, `gallery.html`, `login.html`, `my-account.html`, `admin.html`) verified with 0 JS console errors and mobile responsiveness (`390×844`) with zero horizontal overflow.

### Requires Real Cloudflare & GitHub Credentials to Test Live
- Deploying `worker/` via `wrangler deploy` and applying `0001_init.sql` on your live Cloudflare D1 instance.
- Live cross-origin `HttpOnly; Secure; SameSite=None` cookies between your `github.io` domain and your live `workers.dev` URL.
- Live reads/commits/photo uploads against your **private** `family-tree-data` GitHub repository using your real `GITHUB_TOKEN` Worker secret.
- Email delivery for password reset tokens (connect your preferred email provider such as Resend or Postmark inside `handleForgotPassword` in `worker/src/index.js`).
