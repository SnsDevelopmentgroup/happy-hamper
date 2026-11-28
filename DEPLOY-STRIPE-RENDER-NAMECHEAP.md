# Happy Hamper — Step-by-step: Stripe + Render + Namecheap
Domain: HappyHamperLA.com (Namecheap) · Public email: Info@HappyHamperLA.com
Phone: (323) 534-3409 · Staff alerts: happyhamperLA@gmail.com

Do these in order. Use TEST Stripe keys first, run one full test order, then swap in live keys.

## Part 1 — Stripe (you're doing this now)
1. stripe.com → sign up / log in → create (or select) your Happy Hamper account.
2. Complete business activation as far as Stripe asks (business details, bank account for payouts).
   You can still test before activation is fully finished.
3. Top-right toggle: make sure you're in **Test mode** for the first run.
4. Go to **Developers → API keys**. You will see:
   - Publishable key: starts `pk_test_`  (safe to put in the browser, but we still serve it from the server config)
   - Secret key: starts `sk_test_`  (SECRET — never paste it in chat, email, or GitHub)
5. Keep that tab open — you'll paste both keys into Render in Part 3, directly in Render's website.
6. Later, for live: switch Stripe to Live mode, repeat step 4, and you'll get `pk_live_` / `sk_live_` keys.

## Part 2 — Put the code on GitHub (Render deploys from there)
1. github.com → sign up / log in → **New repository** → name it `happy-hamper` → set it to **Private** → Create.
2. Unzip `happy-hamper.zip`, and upload/commit the folder contents to that repo
   (GitHub web upload works: "uploading an existing file").
   - Include: server.js, package.json, package-lock.json, public/, data/, README.md, .env.example
   - Do NOT upload: any file named `.env` — that's where secrets live, and it must never go on GitHub.
3. If you use GitHub Desktop / git instead, same rule: `.env` is already listed in `.gitignore`.

## Part 3 — Render hosting
1. render.com → sign up (you can sign in with GitHub) → **New → Web Service**.
2. Connect the `happy-hamper` GitHub repo.
3. Settings Render asks for:
   - Name: `happy-hamper`
   - Runtime: Node
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Starter (~$7/mo) — the free tier sleeps and loses the order file, don't use it for real orders.
4. **Environment variables** — add each of these in Render (Environment → Add Environment Variable).
   Paste Stripe keys straight from the Stripe tab; nobody else needs to see them:
   - `NODE_ENV` = `production`
   - `SESSION_SECRET` = a long random string you invent (30+ characters)
   - `STRIPE_PUBLISHABLE_KEY` = your `pk_test_...` key
   - `STRIPE_SECRET_KEY` = your `sk_test_...` key
   - `CONTACT_PHONE` = `(323) 534-3409`
   - `CONTACT_EMAIL` = `Info@HappyHamperLA.com`
   - `STAFF_NOTIFY_EMAIL` = `happyhamperLA@gmail.com`
   - `STAFF_PASSWORD_HASH` = see Part 4
   - Email/SMTP (Part 5): `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`
5. **Persistent disk (important for the order queue):** Render → your service → Disks →
   Add Disk → Mount path: `/opt/render/project/src/data`. Without a disk (or switching
   the queue to a database), orders in data/orders.json can be lost on a redeploy.
6. Click **Create Web Service**. First deploy takes a few minutes. You'll get a test
   address like `happy-hamper.onrender.com` — open it and check the site loads and the
   footer shows (323) 534-3409 and Info@HappyHamperLA.com.

## Part 4 — Staff password (you've already chosen it — do NOT send it to anyone, including in chat)
The server never stores the plain password, only a scrambled "hash" of it.
1. On your own computer, in the unzipped happy-hamper folder, run:
   `npm install` once, then:
   `npm run make-password-hash -- "YourChosenPassword"`
2. It prints a long string starting `$2a$10$...` — copy that whole string.
3. Paste it into Render as `STAFF_PASSWORD_HASH`. That's the only place it goes.
4. Staff then log in at HappyHamperLA.com/admin using the plain password you chose.

## Part 5 — Email sending (so order alerts actually arrive)
Pick one:
- **Resend (easiest):** resend.com → create API/SMTP credentials → SMTP host `smtp.resend.com`,
  port 587, user `resend`, pass = your Resend API key. Verify your domain in Resend so
  mail can come from Info@HappyHamperLA.com.
- **Gmail:** SMTP host `smtp.gmail.com`, port 587, user `happyhamperLA@gmail.com`,
  pass = a Google **App Password** (Google Account → Security → App passwords — not your normal password).
Set `MAIL_FROM` = `Happy Hamper <Info@HappyHamperLA.com>` (with Gmail, mail may show as sent from the Gmail address).
Put the four SMTP values into Render's environment variables.

## Part 6 — Point HappyHamperLA.com (Namecheap) at Render
1. In Render: your service → **Settings → Custom Domains → Add Custom Domain**.
   Add BOTH `happyhamperla.com` and `www.happyhamperla.com`. Render will show you the
   exact DNS values it wants — copy exactly what it shows on your screen.
2. In Namecheap: log in → Domain List → HappyHamperLA.com → **Manage → Advanced DNS**.
3. Add what Render told you, typically:
   - For `www`: a **CNAME Record**, Host `www`, Value = your Render address
     (something like `happy-hamper.onrender.com`), TTL Automatic.
   - For the root `@`: Render will give either an A record value or tell you to use a
     redirect — follow Render's on-screen value for the root exactly. If Namecheap shows
     old parking records (A / CNAME / URL redirect) for @ or www, delete those old ones so they don't conflict.
   - Leave any MX / email records alone — deleting those can break Info@HappyHamperLA.com email.
4. Wait for DNS: usually 15 minutes to a few hours. Render shows the domain as "Verified"
   and issues the free HTTPS certificate automatically.
5. Check: https://www.happyhamperla.com loads with a padlock, footer contact info is right.

## Part 7 — Test the whole thing BEFORE going live (still on test keys)
1. On the live site, place an order with test card `4242 4242 4242 4242`, any future
   expiry, any CVC. Use your own email as the customer.
2. Confirm: customer confirmation email arrives; staff alert arrives at happyhamperLA@gmail.com.
3. Go to /admin, log in with your staff password — the order should be in the queue as "queued".
4. Enter a different actual weight and click "Weigh & Capture Final Charge".
5. In Stripe (Test mode → Payments) confirm the payment shows the FINAL amount captured,
   not just authorized.
6. If all five pass: in Render, replace the two Stripe keys with the LIVE `pk_live_` / `sk_live_`
   keys from Stripe (Live mode → Developers → API keys). Render redeploys automatically.
   You're live — do one tiny real order yourself to be sure.

## Troubleshooting quick hits
- Site loads but card box never appears → publishable key missing/wrong in Render env.
- Order submits but no emails → SMTP vars missing or wrong; orders still save to the queue.
- /admin says "staff password not configured" → STAFF_PASSWORD_HASH missing in Render.
- Domain not verified after a few hours → re-check the Namecheap records character-for-character
  against Render's Custom Domains screen, and make sure old Namecheap parking records are gone.
