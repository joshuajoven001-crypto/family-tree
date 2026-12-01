# Our Family Heritage — Static Family Tree Website

A modern, minimalist, responsive Family Tree website built exclusively with **HTML, CSS, Vanilla JavaScript, and JSON**. It requires **no backend server, no external database, and no build step**, and is designed for free hosting on **GitHub Pages** with direct GitHub REST API publishing from the Admin Dashboard.

---

## Features

- **Homepage (`index.html`):** Elegant editorial layout in forest green, warm cream, white, and subtle gold with live heritage statistics from `database/*.json`.
- **Interactive Family Tree (`pages/tree.html`):** Native SVG multi-branch generational tree with non-overlapping card layout, marriage/partnership connectors, drag-to-pan, mouse-wheel & mobile pinch-to-zoom, zoom/reset controls, live member search, and a slide-over profile drawer.
- **Family Members Directory (`pages/members.html`):** Responsive member cards with name search, generation filters, individual profile modals (parents, spouses/partners, children, siblings), and direct **View in Family Tree** deep links.
- **Family Photo Gallery (`pages/gallery.html`):** Category-filtered photo archive with an accessible image preview lightbox, keyboard navigation (`←`, `→`, `Esc`), and clickable tagged member links.
- **Admin Dashboard (`pages/admin.html`):**
  - Add, edit, and delete family members with searchable parent, spouse, and child dropdowns (no manual ID entry).
  - Upload profile photographs directly to `assets/images/members/` in GitHub.
  - Manage marriages and partnerships and edit website title / family surname.
  - Built-in validation preventing duplicate records, invalid relationships, and circular ancestry.
  - Direct **GitHub REST API** commits with **SHA conflict detection** so newer changes are never accidentally overwritten.
  - **Portable Backup & Restore:** Download the complete database as a single JSON file, validate & restore previous backups, create automatic backups before destructive actions, and inspect GitHub database commit history.

---

## Project Structure

```text
family/
├── index.html                      # Homepage
├── pages/
│   ├── tree.html                   # Interactive SVG Family Tree
│   ├── members.html                # Family Members Directory & Profiles
│   ├── gallery.html                # Family Photo Gallery & Lightbox
│   └── admin.html                  # Admin Dashboard (GitHub API + Backup/Restore)
├── database/
│   ├── members.json                # Family member records
│   ├── relationships.json          # Marriages & partnerships
│   ├── gallery.json                # Photo gallery metadata
│   └── settings.json               # Website title, surname & display settings
├── assets/
│   ├── css/
│   │   ├── variables.css           # Design tokens (colors, typography, spacing)
│   │   ├── styles.css              # Shared layout, header, footer & homepage styles
│   │   ├── tree.css                # Interactive Family Tree & drawer styles
│   │   ├── members.css             # Directory & profile modal styles
│   │   ├── gallery.css             # Gallery grid & lightbox styles
│   │   └── admin.css               # Admin dashboard, searchable selects & toasts
│   ├── js/
│   │   ├── main.js                 # Mobile menu drawer, header scroll & footer year
│   │   ├── database.js             # Reusable JSON fetch() loader & query helpers
│   │   ├── home.js                 # Homepage live stats & settings hydration
│   │   ├── tree.js                 # Native SVG Family Tree layout & pan/zoom engine
│   │   ├── members.js              # Members directory, filters & profile modal
│   │   ├── gallery.js              # Gallery filters & lightbox preview
│   │   ├── github-api.js           # GitHub Contents API v3 client (SHA conflict checks)
│   │   └── admin.js                # Admin CRUD, validation & backup/restore controller
│   └── images/
│       ├── favicon.svg             # Minimalist family tree emblem
│       ├── avatar-placeholder.svg  # Default member portrait
│       └── gallery/                # Sample family memory artworks
└── README.md
```

---

## 1. Deploying to GitHub Pages

1. **Create a GitHub repository** (for example, `family-tree`).
2. **Upload or push all files** from this folder to the `main` branch of your repository:
   ```bash
   git init
   git add .
   git commit -m "Initial Family Tree website"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
3. In GitHub, open your repository and go to **Settings → Pages**.
4. Under **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` and folder `/ (root)`
   - Click **Save**.
5. Wait 1–2 minutes for GitHub Pages to publish your site at:
   `https://<your-username>.github.io/<your-repo>/`

> All links and asset paths in this project are strictly relative (`./` and `../`), so the site works cleanly on both custom domains and GitHub Pages project subpaths.

---

## 2. Configuring a Fine-Grained GitHub Personal Access Token

The Admin Dashboard uses the GitHub REST API directly from your browser—no backend server is required.

1. On GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens**.
2. Click **Generate new token**.
3. Give it a clear name (e.g., `Family Tree Admin`) and set an expiration date.
4. Under **Repository access**, select **Only select repositories** and choose your Family Tree repository.
5. Under **Permissions → Repository permissions**, set:
   - **Contents:** `Read and write`
   - *(Leave all other permissions at `No access`.)*
6. Click **Generate token** and copy the token (`github_pat_...`).
7. Open your live site's **Admin** page (`pages/admin.html`), switch to the **GitHub Connection** tab, and enter:
   - **GitHub Username**
   - **Repository Name**
   - **Branch Name** (usually `main`)
   - **Fine-Grained Personal Access Token**
8. Click **Test Connection**. When verified, the dashboard syncs the latest JSON files and their current GitHub SHAs.

### Security & Public Data Notice

- **Token storage:** Your Personal Access Token is **never hardcoded** and **never saved in `localStorage` or `sessionStorage`**. It exists only in browser memory during your editing session and is cleared automatically when you close or reload the tab.
- **Public repository:** GitHub Pages websites and their repository contents (`database/*.json` and `assets/images/`) are **public**. Treat all published family records and photos as public information—do not store sensitive private data (such as addresses, phone numbers, or government IDs).

---

## 3. Managing Family Records

1. Connect to GitHub on the **GitHub Connection** tab (`Test Connection`).
2. **Family Members tab:**
   - Fill out the form to add a new member or click **Edit** on any existing row.
   - Upload a profile picture (`JPG`, `PNG`, `WebP`, or `SVG`, up to 2 MB)—it is committed directly to `assets/images/members/`.
   - Use the **searchable dropdowns** to assign Father, Mother, Spouse/Partner, and Children (no manual ID typing).
   - Click **Save Member to GitHub**. Success notifications appear only after GitHub confirms the commit.
3. **Relationships tab:**
   - Add, edit, or delete marriages and partnerships with start/end dates, status, location, and notes.
4. **Site Settings tab:**
   - Update the Website Title, Family Surname, Tagline, Founded Year, and display preferences.
5. **Conflict Protection:**
   - Before every commit, the dashboard fetches the latest file SHA from GitHub. If someone else updated the repository while you were editing, the save is blocked with a conflict warning—click **Reload from GitHub** to sync first.

---

## 4. Backing Up, Restoring & Transferring Hosts

Open the **Backup & Restore** tab in `pages/admin.html`:

- **Download Complete JSON Backup:** Exports `members`, `relationships`, and `settings` into a single portable file (`family-archive-backup-YYYY-MM-DD.json`).
- **Automatic Pre-Delete / Pre-Restore Backups:** Every destructive delete or restore confirmation dialog includes a checked option to download a portable JSON backup immediately before modifying GitHub.
- **Import & Validate Backup:** Select any previous `.json` backup file. The dashboard validates JSON syntax, required fields, duplicate IDs/records, parent/partner references, and circular ancestry before enabling the **Restore Backup to GitHub** button.
- **GitHub Database Commit History:** View recent commits to the `database/` folder with author, timestamp, and direct links to each commit on GitHub.
- **Transferring to Another Hosting Platform:** Because the site uses only static HTML, CSS, Vanilla JS, and JSON, you can copy this repository (along with your portable backup JSON and `assets/images/`) to Netlify, Vercel, Cloudflare Pages, or any static web server (including local XAMPP) with zero code changes.
