# Happy Hamper — Wash & Fold Website + Backend

Single-page site with Stripe pre-authorization, a password-protected staff queue,
email notifications, and final capture after the real weight is known.

## What's in here
- `public/index.html` — the customer site
  - Top: hero / exciting description of Happy Hamper, pricing badges, 3-step explainer
  - Middle: order form (your example code, kept intact in logic) — service speed
    48hr $1.40/lb, 24hr $1.80/lb, Same day $2.50/lb; detergent +$0.10/lb or customer-provided free;
    drop-off free / delivery +$7; tip $5/$10/$15/custom; $39 minimum on service+detergent+delivery
  - Bottom: direct contact footer (phone + email, driven by CONTACT_PHONE / CONTACT_EMAIL in .env)
- `public/admin.html` — staff page at `/admin`
- `server.js` — backend (Node 18+ / Express)
- `.env.example` — copy to `.env` and fill in
- `data/orders.json` — the order queue (starts empty)

## How an order flows
1. Customer fills the form. The **server** recalculates the total (never trust the browser's math).
2. Server creates a Stripe PaymentIntent with `capture_method: manual` — this is a
   **pre-authorization / hold only, not a charge**.
3. Customer confirms the card in the browser (Stripe Elements — card numbers never touch your server).
4. `/finalize-order` verifies Stripe says `requires_capture` (authorized), saves the order
   to the queue with status `queued`, and emails:
   - staff at STAFF_NOTIFY_EMAIL ("New order #...")
   - the customer (confirmation, "pre-authorized, not charged yet")
5. Staff logs in at `/admin` with the staff password, moves the order through
   queued → received → washing → ready.
6. When it's weighed, staff enters the **actual lbs** and clicks
   "Weigh & Capture Final Charge":
   - Final total is recalculated at actual weight (same pricing + $39 minimum rule).
   - If final ≤ authorized: captures just the final amount; Stripe automatically
     releases the rest of the hold.
   - If final > authorized: Stripe manual capture **cannot** capture above the hold,
     so it captures the full authorized amount and flags the difference as still owed —
     send the customer a Stripe Payment Link for the difference before delivery.
     (Tip: this is rare if estimates are honest; you can also pad estimates slightly.)
   - Customer gets a "ready" email with actual weight and final charge.
7. Cancel button cancels the PaymentIntent and releases the hold in full.

Authorizations expire — Stripe card holds typically last up to 7 days for most cards.
Complete or cancel orders within that window.

## Setup (local test)
```bash
npm install
cp .env.example .env      # fill in TEST Stripe keys first: pk_test_ / sk_test_
npm run make-password-hash -- "YourStaffPassword"   # paste output into STAFF_PASSWORD_HASH in .env
npm start                 # http://localhost:3000  |  staff: http://localhost:3000/admin
```
Test card: 4242 4242 4242 4242, any future date, any CVC.

## Email
Any SMTP provider works. Easiest options:
- **Resend** or **SendGrid** — sign up, create SMTP credentials, put them in .env.
- **Gmail** — use an App Password (not your normal password) with smtp.gmail.com:587.
Without SMTP configured, orders still work — notifications are logged to the server
console instead of sent. Configure SMTP before real launch.

## Hosting — recommended path (you already own a domain)

**Easiest reliable option: Render (or Railway) — ~$7/mo**
1. Push this folder to a private GitHub repo (do NOT commit `.env`).
2. Render → New Web Service → connect the repo → Build: `npm install`, Start: `npm start`.
3. In Render's Environment tab, add every variable from `.env.example` with real values.
4. Render → Settings → Custom Domains → add your domain (e.g. `www.yourdomain.com`
   and the root domain). Render gives you DNS records to add at your domain registrar
   (usually a CNAME for www and an A/ALIAS record for the root). HTTPS is automatic/free.
5. Switch Stripe keys from test to live in the environment variables when you're ready.

**Alternatives**
- **Railway** — same flow, similar pricing, custom domain in Settings → Networking.
- **A VPS (DigitalOcean/Hetzner, ~$6/mo)** — more control, more work: Node + PM2 +
  Nginx reverse proxy + free Let's Encrypt HTTPS via Certbot. Only choose this if
  you're comfortable with servers.
- **Not recommended for this site:** plain static hosting (Netlify/Vercel static, Wix, etc.)
  alone — the order form needs the backend for Stripe secret keys, the staff queue,
  and email. Your Stripe secret key must never live in browser code.

Note: `data/orders.json` works fine for a single small service instance. On Render,
add a Persistent Disk mounted at `data/` or orders reset on redeploy — or ask to
upgrade the store to Postgres/SQLite before launch if you expect volume.

## Go-live checklist
- [ ] Real phone + email (CONTACT_PHONE / CONTACT_EMAIL + footer check)
- [ ] Your domain name pointed at the host (DNS step above)
- [ ] Stripe live keys (after a full test order with test keys)
- [ ] SMTP configured and a test notification received
- [ ] Staff password set (strong, shared only with staff)
- [ ] SESSION_SECRET set to a long random string
- [ ] Test: place order → staff email arrives → order in /admin → weigh & capture → customer "ready" email arrives
