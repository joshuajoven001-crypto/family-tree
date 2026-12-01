# Cloudflare Workers + D1 + Private GitHub Storage Setup Guide

This guide walks you through every manual step to deploy the secure authentication backend on **Cloudflare Workers + Cloudflare D1**, store protected family records in a **Private GitHub repository**, and connect your existing **GitHub Pages** frontend.

---

## Step 1: Create a Private GitHub Repository for Family Data

1. Go to [github.com/new](https://github.com/new).
2. Name the repository **`family-tree-data`**.
3. Select **Private** (this protects your family JSON records and photographs from public browsing).
4. Click **Create repository**.
5. Copy the existing `database/` and `assets/images/` folders into `family-tree-data` (all member IDs, relationships, and photos from your pre-migration backup in `backups/pre-cloudflare-migration-2026-12-02.json` are preserved) and push to `main`.

---

## Step 2: Create a Fine-Grained GitHub Token (For the Worker Secret Only)

1. Open [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new).
2. Name it `Family Tree Cloudflare Worker` and set an expiration date.
3. Under **Repository access**, select **Only select repositories** → **`family-tree-data`** (your **private** data repo).
4. Under **Repository permissions**, set **Contents** to **Read and write**.
5. Click **Generate token** and copy it. *(You will store this in Cloudflare Secrets in Step 4—never paste it into frontend JS or `wrangler.toml`.)*

---

## Step 3: Create & Migrate the Cloudflare D1 Database

Install Wrangler if you don't have it yet (`npm install -g wrangler`) and sign in:

```powershell
cd C:\xampp\htdocs\family\worker
wrangler login
wrangler d1 create family-tree-auth
```

1. Copy the **`database_id`** printed by `wrangler d1 create`.
2. Open `worker/wrangler.toml` and replace `REPLACE_WITH_YOUR_D1_DATABASE_ID` with that ID.
3. Verify `ALLOWED_ORIGIN`, `GITHUB_DATA_OWNER`, `GITHUB_DATA_REPO` (`family-tree-data`), and `GITHUB_DATA_BRANCH` (`main`) in `worker/wrangler.toml`.
4. Apply the SQL schema to your D1 database:

```powershell
wrangler d1 execute family-tree-auth --remote --file=./migrations/0001_init.sql
```

---

## Step 4: Set Cloudflare Worker Secrets & Deploy

Store your GitHub token and a one-time setup secret securely inside Cloudflare:

```powershell
wrangler secret put GITHUB_TOKEN
# Paste your github_pat_... token when prompted

wrangler secret put INITIAL_ADMIN_SETUP_SECRET
# Enter a long random passphrase (used once to create the first admin)

wrangler deploy
```

Note the deployed Worker URL printed at the end, e.g.:
`https://family-tree-api.<your-subdomain>.workers.dev`

---

## Step 5: Create the Initial System Administrator Account (One-Time)

Run this one-time request from PowerShell (replace the URL, setup secret, and your chosen admin details):

```powershell
$headers = @{
  "Content-Type"   = "application/json"
  "X-Setup-Secret" = "YOUR_INITIAL_ADMIN_SETUP_SECRET"
}
$body = @{
  fullName = "Joshua Admin"
  username = "admin"
  email    = "you@example.com"
  password = "YourStrongPassword123"
} | ConvertTo-Json

Invoke-RestMethod -Uri "https://family-tree-api.<your-subdomain>.workers.dev/api/auth/setup-admin" -Method Post -Headers $headers -Body $body
```

Once created, `/api/auth/setup-admin` **permanently locks itself** (it returns `403` whenever an admin already exists). For extra hygiene, you can also delete the setup secret:

```powershell
wrangler secret delete INITIAL_ADMIN_SETUP_SECRET
```

---

## Step 6: Connect Your GitHub Pages Frontend

1. Open `assets/js/config.js` and set `API_ORIGIN` to your deployed Worker URL:
   ```js
   export const API_ORIGIN = 'https://family-tree-api.<your-subdomain>.workers.dev';
   ```
2. Push your updated frontend to your GitHub Pages repository (`family-tree`):
   ```powershell
   cd C:\xampp\htdocs\family
   git add .
   git commit -m "Connect frontend to Cloudflare Workers + D1 backend"
   git push
   ```
3. Open `https://joshuajoven001-crypto.github.io/family-tree/pages/login.html` and sign in with your System Administrator username and password!
