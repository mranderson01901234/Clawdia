# Clawdia Monetization Setup Guide

This document outlines the complete setup for the download proxy system and Stripe integration.

## Architecture Overview

1. **Stripe Payment Link** → User pays $10
2. **Stripe Webhook** → Triggers on payment success
3. **Download Code Generation** → Unique code + email sent
4. **Download Proxy** → Validates code, streams binary from GitHub

## Environment Variables

Create a `.env.local` file in the project root with:

```
STRIPE_SECRET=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
STRIPE_WEBHOOK_SECRET=whsec_... (see setup below)
GITHUB_TOKEN=github_pat_... (Personal Access Token with repo read access)
SENDGRID_API_KEY=SG.... (SendGrid API key)
```

## Step-by-Step Setup

### 1. Stripe Webhook Configuration

**In Stripe Dashboard:**

1. Go to **Developers → Webhooks**
2. Click **Add endpoint**
3. **Endpoint URL:** `https://your-vercel-domain.vercel.app/api/webhook/stripe`
4. **Events to send:** Select only:
   - `checkout.session.completed`
5. **Test Mode:** Keep as is (creates test key)
6. **Copy the Signing Secret** (starts with `whsec_`)
7. Add this to `.env.local` as `STRIPE_WEBHOOK_SECRET`

### 2. GitHub Personal Access Token

**In GitHub:**

1. Go to **Settings → Developer Settings → Personal Access Tokens**
2. Click **Generate new token (classic)**
3. Name: `Clawdia Downloads`
4. **Scopes:** Check only `repo` (read access)
5. Generate and copy the token
6. Add to `.env.local` as `GITHUB_TOKEN`

### 3. SendGrid Email Setup

**In SendGrid:**

1. Create account at sendgrid.com
2. Go to **Settings → API Keys**
3. Create new API key with restricted access:
   - Mail Send: Full Access
4. Copy the key
5. Add to `.env.local` as `SENDGRID_API_KEY`

**From Email Address:** Currently hardcoded as `downloads@openclawlocal.com`
- Update this in `/api/webhook/stripe.js` if you use a different domain

### 4. Deploy to Vercel

```bash
cd ~/Desktop/clawdia

# Set environment variables in Vercel
vercel env add STRIPE_SECRET
vercel env add STRIPE_WEBHOOK_SECRET
vercel env add GITHUB_TOKEN
vercel env add SENDGRID_API_KEY

# Deploy
vercel --prod
```

### 5. Make GitHub Releases Private

Done! But remember: the release binaries must be accessible via your GitHub token for the proxy to work.

## API Endpoints

### `/api/webhook/stripe` (POST)

**What it does:**
- Receives Stripe webhook events
- On `checkout.session.completed`:
  - Generates unique download code
  - Sends email with download link
  - Stores code + metadata

**Example payload (Stripe sends this):**
```json
{
  "type": "checkout.session.completed",
  "data": {
    "object": {
      "id": "cs_123...",
      "customer_email": "user@example.com"
    }
  }
}
```

### `/api/download?code=CLAWDIA_ABC123XYZ` (GET)

**What it does:**
- Validates download code
- Returns binary file from GitHub release
- Logs download attempt

**Query Parameters:**
- `code` (required): Download code from email
- `platform` (optional): `dmg` | `exe` | default is `.AppImage`

**Usage:**
```bash
# Linux/macOS
curl https://releases.openclawlocal.com/api/download?code=CLAWDIA_ABC123XYZ -o Clawdia
chmod +x Clawdia
./Clawdia

# Windows
powershell -Command "Invoke-WebRequest -Uri 'https://releases.openclawlocal.com/api/download?code=CLAWDIA_ABC123XYZ&platform=exe' -OutFile 'Clawdia-setup.exe'; .\Clawdia-setup.exe"

# macOS
curl https://releases.openclawlocal.com/api/download?code=CLAWDIA_ABC123XYZ&platform=dmg -o Clawdia.dmg
open Clawdia.dmg
```

## Code Storage

Codes are stored in `.downloads.json` (created automatically in Vercel):

```json
{
  "CLAWDIA_ABC123XYZ": {
    "code": "CLAWDIA_ABC123XYZ",
    "email": "user@example.com",
    "createdAt": "2026-02-20T04:50:00Z",
    "expiresAt": "2026-02-27T04:50:00Z",
    "downloads": 1,
    "lastDownload": "2026-02-20T05:00:00Z",
    "stripeSessionId": "cs_123..."
  }
}
```

**Note:** This file persists in Vercel's `/tmp` directory but is cleared on redeploy. For production, consider migrating to a database (Supabase, MongoDB, etc.).

## Testing

### Test Payment Link

Use Stripe test card: `4242 4242 4242 4242`

```bash
# Visit the payment page
open https://buy.stripe.com/00w3cxcusbAR2Qqalc9ws00

# Use test card and any future date/CVC
# Should receive email with download code
```

### Test Download

```bash
curl 'https://releases.openclawlocal.com/api/download?code=TEST_CODE' -I
# Should return 401 if invalid code
# Should return binary headers if valid
```

## Monitoring

### View Download Logs

```bash
# In Vercel dashboard:
# Deployments → Logs → /api/download
```

### View Webhook Events

```bash
# In Stripe Dashboard:
# Developers → Webhooks → [your endpoint] → Event log
```

## Troubleshooting

### "Invalid or expired download code"
- Code has expired (7 days)
- Code was typed incorrectly
- Email wasn't sent (check SendGrid)

### "Failed to fetch release"
- GitHub token doesn't have access
- Release doesn't exist at that version
- Release is private but token lacks permission

### Webhook not triggering
- Check Stripe webhook signing secret matches
- Verify endpoint URL is correct
- Check Stripe event logs for errors

## Future Enhancements

- [ ] Move code storage to Supabase for persistence
- [ ] Add admin dashboard to view downloads/codes
- [ ] Support multiple release versions
- [ ] Rate limiting on downloads
- [ ] Analytics: track conversion funnel
- [ ] License key validation in-app
