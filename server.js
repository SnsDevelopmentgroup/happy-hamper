/**
 * Happy Hamper — backend
 * - POST /create-payment-intent : creates a Stripe PaymentIntent with capture_method:'manual' (PRE-AUTHORIZATION only)
 * - POST /finalize-order        : verifies the PI is authorized (requires_capture), saves order to the queue, emails staff + customer
 * - GET  /admin                  : password-protected staff page (session login)
 * - GET  /api/orders             : staff only — the order queue
 * - POST /api/orders/:id/complete: staff only — enter ACTUAL weight, recalculate, CAPTURE the final amount
 * - POST /api/orders/:id/cancel  : staff only — cancel with a reason (Rejected / Missed / Customer Request), release the card hold, email staff + customer
 * - POST /api/orders/:id/status  : staff only — queued -> washing -> ready -> completed
 * - POST /api/orders/manual      : staff only — manual order entry: phone (card via Stripe Elements in /admin) or another app like Poplin (no card, paid externally)
 * - POST /api/orders/:id/notes   : staff only — bag color (pickup), wash cost (during queue), free-form staff note
 *
 * Orders are stored in data/orders.json (simple, zero-setup). For higher volume,
 * swap the read/write helpers for SQLite/Postgres — the rest of the code won't change.
 */
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const Stripe = require('stripe');

const PORT = process.env.PORT || 3000;
const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;
const ORDERS_FILE = path.join(__dirname, 'data', 'orders.json');

const app = express();
app.set('trust proxy', 1); // Render/Cloudflare terminate HTTPS — without this, express-session withholds the secure session cookie and staff login can never persist
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-me-in-env',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' }
}));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- order store ----------
function readOrders(){ try { return JSON.parse(fs.readFileSync(ORDERS_FILE,'utf8')); } catch { return []; } }
function writeOrders(o){ fs.mkdirSync(path.dirname(ORDERS_FILE),{recursive:true}); fs.writeFileSync(ORDERS_FILE, JSON.stringify(o,null,2)); }
function saveOrder(order){ const all=readOrders(); all.push(order); writeOrders(all); return order; }
function updateOrder(id, patch){ const all=readOrders(); const i=all.findIndex(o=>o.id===id); if(i<0) return null; all[i]={...all[i],...patch}; writeOrders(all); return all[i]; }

// ---------- pricing (server is the source of truth — never trust client totals) ----------
const PRICES = { '48hr':1.40, '24hr':1.80, 'SameDay':2.50 };
// Minimum order $39 (was temporarily $1 during order-flow testing, 2026-12-02 → 2026-12-05).
const MIN_ORDER = 39;
// Delivery fee $7 (was temporarily $1 during testing, 2026-12-04 → 2026-12-05).
const DELIVERY_FEE = 7;
function priceOrder({ serviceLabel, pounds, detergentCustomerProvided, deliveryCharge, tip, addOns }){
  const perLb = PRICES[serviceLabel]; if(!perLb) throw new Error('Unknown service speed');
  const service = +(perLb * pounds).toFixed(2);
  const detergent = detergentCustomerProvided ? 0 : +(0.10 * pounds).toFixed(2);
  const addOnsCharge = +(0.10 * cleanAddOns(addOns).length * pounds).toFixed(2); // each add-on is $0.10/lb, like detergent
  const delivery = deliveryCharge ? DELIVERY_FEE : 0;
  let subtotal = service + detergent + addOnsCharge + delivery;
  const minimumApplied = subtotal < MIN_ORDER; if (minimumApplied) subtotal = MIN_ORDER;
  const tipAmt = +(tip||0).toFixed(2);
  return { serviceSubtotal:service, detergent, addOns:addOnsCharge, delivery, subtotalBeforeTip:subtotal, tip:tipAmt, total:+(subtotal+tipAmt).toFixed(2), minimumApplied };
}
const cents = n => Math.round(n*100);

// ---------- email ----------
let mailer = null;
if (process.env.SMTP_HOST) {
  mailer = nodemailer.createTransport({ host:process.env.SMTP_HOST, port:+process.env.SMTP_PORT||587, secure:process.env.SMTP_SECURE==='true',
    auth: process.env.SMTP_USER ? { user:process.env.SMTP_USER, pass:process.env.SMTP_PASS } : undefined });
}
async function sendMail(to, subject, text){
  if(!mailer || !to){ console.log(`[email skipped — SMTP not configured] To: ${to} | ${subject}`); return; }
  await mailer.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text });
}

// ---------- SMS (Twilio) — customer text updates, mirroring the customer emails ----------
// Dormant until TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER are set in env.
// Uses Twilio's REST API directly (no SDK). A failed or unconfigured text NEVER breaks an order.
function toE164(raw){
  if(!raw) return null;
  const s = String(raw).trim();
  const d = s.replace(/\D/g,'');
  if (s.startsWith('+') && d.length >= 11 && d.length <= 15) return '+'+d;
  if (d.length === 10) return '+1'+d;                    // plain US number
  if (d.length === 11 && d.startsWith('1')) return '+'+d; // US number with leading 1
  return null;
}
async function sendSms(toRaw, body){
  const to = toE164(toRaw);
  if(!to){ console.log(`[sms skipped — no usable phone number] ${body.slice(0,60)}…`); return; }
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM_NUMBER;
  if(!sid || !token || !from){ console.log(`[sms skipped — Twilio not configured] To: ${to} | ${body.slice(0,60)}…`); return; }
  try{
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method:'POST',
      headers:{ 'Authorization':'Basic '+Buffer.from(`${sid}:${token}`).toString('base64'), 'Content-Type':'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: from, Body: body })
    });
    if(!r.ok) console.error('[sms] Twilio error', r.status, (await r.text()).slice(0,300));
  }catch(e){ console.error('[sms] send failed', e.message); }
}
// Add-ons are $0.10/lb each (same rate as detergent), priced server-side in priceOrder.
// Only these names are accepted from the client; anything else is dropped.
const ADD_ONS = ['Bleach','Oxy Clean','Fabric Softener','Vinegar','Scent Beads','Degreaser','Dryer Sheets'];
function cleanAddOns(list){ return Array.isArray(list) ? [...new Set(list.filter(a=>ADD_ONS.includes(a)))] : []; }
function cleanInstructions(v){ return String(v||'').trim().slice(0,1000); }
// Staff notes on an order: bag color (assigned when the bag is picked up) and wash
// cost (assigned while the order is in the queue) plus a free-form staff note.
function cleanBagColor(v){ return String(v||'').trim().slice(0,50); }
function cleanStaffNotes(v){ return String(v||'').trim().slice(0,1000); }
function cleanWashCost(v){ const n = parseFloat(v); return (isFinite(n) && n >= 0) ? Math.round(n*100)/100 : null; }

async function notifyStaffNewOrder(o){
  const body = `New Happy Hamper order #${o.id}\n\nCustomer: ${o.customer.firstName} ${o.customer.lastName}\nPhone: ${o.customer.phone||'-'}\nEmail: ${o.customer.email}\nAddress: ${o.customer.address}${o.customer.city ? `, ${o.customer.city}` : ''}${o.customer.state ? `, ${o.customer.state}` : ''}${o.customer.zip ? ` ${o.customer.zip}` : ''}\n\nSource: ${o.source || 'website'}\nService: ${o.serviceLabel} — est. ${o.pounds} lb (${o.bags} bag(s) x ${o.lbsPerBag} lb)\nDetergent: ${o.detergent}\nAdd-ons: ${o.addOns && o.addOns.length ? o.addOns.join(', ') + ` ($${(o.amounts.addOns||0).toFixed(2)})` : 'None'}\nSpecial instructions: ${o.specialInstructions || '—'}${o.bagColor ? `\nBag color: ${o.bagColor}` : ''}\nDelivery charge: $${o.amounts.delivery.toFixed(2)}\nPre-authorized total: $${o.amounts.total.toFixed(2)}\nPaymentIntent: ${o.paymentIntentId} (authorized, NOT captured)\n\nOpen the staff queue to update status, enter the actual weight, and capture the final charge.`;
  await sendMail(process.env.STAFF_NOTIFY_EMAIL || 'happyhamperLA@gmail.com', `🧺 New order #${o.id} — ${o.customer.firstName} ${o.customer.lastName}`, body);
  await sendMail(o.customer.email, `Happy Hamper — order #${o.id} received`, `Hi ${o.customer.firstName}, thanks for ordering with Happy Hamper!\n\nYour order #${o.id} is in our queue and your card was pre-authorized for $${o.amounts.total.toFixed(2)} (not charged yet). The final charge will be based on the actual weight when your laundry arrives. We'll email you when it's ready.\n\nDetergent: ${o.detergent}\nAdd-ons: ${o.addOns && o.addOns.length ? o.addOns.join(', ') : 'None'}${o.specialInstructions ? `\nYour special instructions: ${o.specialInstructions}` : ''}\n\n— Happy Hamper`);
  if(o.smsOptIn) await sendSms(o.customer.phone, `Happy Hamper: Order #${o.id} received! Your card was pre-authorized for $${o.amounts.total.toFixed(2)} (not charged yet) — the final charge is based on the actual weight. We'll text you when it's ready. Questions? (323) 534-3409. Reply STOP to opt out.`);
}

// Manual orders from another app (e.g. Poplin) carry no card — the customer already
// paid (or pays) through that app, so there is no pre-authorization and nothing to
// capture later. Staff still get the order email, and the customer gets one too if
// staff entered an email address.
async function notifyStaffExternalOrder(o){
  const body = `New Happy Hamper order #${o.id} — from ${o.source}\n\nCustomer: ${o.customer.firstName} ${o.customer.lastName}\nPhone: ${o.customer.phone||'-'}\nEmail: ${o.customer.email||'-'}\nAddress: ${o.customer.address||'-'}${o.customer.city ? `, ${o.customer.city}` : ''}${o.customer.state ? `, ${o.customer.state}` : ''}${o.customer.zip ? ` ${o.customer.zip}` : ''}\n\nSource: ${o.source} (no card on file — paid through ${o.source})\nService: ${o.serviceLabel} — est. ${o.pounds} lb (${o.bags} bag(s) x ${o.lbsPerBag} lb)\nDetergent: ${o.detergent}\nAdd-ons: ${o.addOns && o.addOns.length ? o.addOns.join(', ') + ` ($${(o.amounts.addOns||0).toFixed(2)})` : 'None'}\nSpecial instructions: ${o.specialInstructions || '—'}${o.bagColor ? `\nBag color: ${o.bagColor}` : ''}\nOrder total: $${o.amounts.total.toFixed(2)} (settled through ${o.source}, do NOT charge a card)\n\nOpen the staff queue to update status and enter the actual weight when the order is weighed.`;
  await sendMail(process.env.STAFF_NOTIFY_EMAIL || 'happyhamperLA@gmail.com', `🧺 New ${o.source} order #${o.id} — ${o.customer.firstName} ${o.customer.lastName}`, body);
  if(o.customer.email) await sendMail(o.customer.email, `Happy Hamper — order #${o.id} received`, `Hi ${o.customer.firstName}, thanks for ordering with Happy Hamper!\n\nYour order #${o.id} is in our queue. The total will be based on the actual weight when your laundry arrives — it is settled through ${o.source}, so no card charge comes from us. We'll email you when it's ready.\n\nDetergent: ${o.detergent}\nAdd-ons: ${o.addOns && o.addOns.length ? o.addOns.join(', ') : 'None'}${o.specialInstructions ? `\nYour special instructions: ${o.specialInstructions}` : ''}\n\n— Happy Hamper`);
}

// ---------- public config (publishable key + contact info only — never secrets) ----------
app.get('/api/config', (req,res)=> res.json({
  stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
  contactPhone: process.env.CONTACT_PHONE || '(323) 534-3409',
  contactEmail: process.env.CONTACT_EMAIL || 'Info@HappyHamperLA.com'
}));

// ---------- payments: pre-authorize ----------
app.post('/create-payment-intent', async (req,res)=>{
  try{
    if(!stripe) return res.status(500).json({ error:'Stripe is not configured on the server (STRIPE_SECRET_KEY missing).' });
    const { order } = req.body||{};
    if(!order?.customer?.email) return res.status(400).json({ error:'Customer email is required.' });
    const amounts = priceOrder(order); // recomputed server-side
    // Find-or-create a Stripe customer so the card can be saved (with the customer's
    // consent at checkout) for the final weighed charge — see setup_future_usage below.
    let customerId = null;
    const existing = await stripe.customers.list({ email: order.customer.email, limit: 1 });
    if (existing.data.length) customerId = existing.data[0].id;
    else {
      const c = await stripe.customers.create({ email: order.customer.email, name: `${order.customer.firstName||''} ${order.customer.lastName||''}`.trim() || undefined });
      customerId = c.id;
    }
    const pi = await stripe.paymentIntents.create({
      amount: cents(amounts.total), currency:'usd', capture_method:'manual', // <-- PRE-AUTHORIZATION
      customer: customerId,
      setup_future_usage: 'off_session', // save the card so the final weighed amount can be charged later with no customer step
      receipt_email: order.customer.email,
      description: `Happy Hamper wash & fold — ${order.serviceLabel}, est. ${order.pounds} lb`,
      metadata: { serviceLabel:order.serviceLabel, estimatedPounds:String(order.pounds), customerEmail:order.customer.email }
    });
    res.json({ clientSecret: pi.client_secret, amounts });
  }catch(e){ console.error(e); res.status(500).json({ error:e.message }); }
});

app.post('/finalize-order', async (req,res)=>{
  try{
    if(!stripe) return res.status(500).json({ error:'Stripe is not configured.' });
    const { order, paymentIntentId } = req.body||{};
    if(!paymentIntentId) return res.status(400).json({ error:'Missing paymentIntentId.' });
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    // For manual capture, a successful authorization sits in 'requires_capture'
    if(pi.status !== 'requires_capture') return res.status(400).json({ error:`Payment not authorized (status: ${pi.status}).` });
    const amounts = priceOrder(order);
    if(pi.amount !== cents(amounts.total)) return res.status(400).json({ error:'Authorized amount does not match the server-calculated total.' });
    order.addOns = cleanAddOns(order.addOns);
    order.specialInstructions = cleanInstructions(order.specialInstructions);
    order.smsOptIn = order.smsOptIn === true; // texts go only to customers who checked the SMS consent box
    if(order.customer){ for(const k of ['city','state','zip']) order.customer[k] = String(order.customer[k]||'').trim().slice(0,100); }
    const saved = saveOrder({
      id: Date.now().toString(36).toUpperCase(), createdAt:new Date().toISOString(), status:'queued',
      ...order, amounts, paymentIntentId, authorizedAmount: amounts.total, actualPounds:null, finalAmounts:null,
      source: order.source || 'website', bagColor: cleanBagColor(order.bagColor), washCost: null, staffNotes: cleanStaffNotes(order.staffNotes),
      stripeCustomerId: pi.customer || null, paymentMethodId: pi.payment_method || null // saved card, for charging a weighed total above the hold
    });
    await notifyStaffNewOrder(saved);
    res.json({ ok:true, orderId:saved.id, message:'Order authorized, queued, and staff notified by email.' });
  }catch(e){ console.error(e); res.status(500).json({ error:e.message }); }
});

// ---------- staff auth ----------
function requireStaff(req,res,next){ if(req.session?.staff) return next(); return res.status(401).json({ error:'Staff login required.' }); }
app.get('/admin', (req,res)=> res.sendFile(path.join(__dirname,'public','admin.html')));
app.post('/api/staff/login', async (req,res)=>{
  const { password } = req.body||{};
  // bcryptjs rejects $2y$ hashes (some generators produce them); $2y$ and $2b$ are the same algorithm
  const hash = (process.env.STAFF_PASSWORD_HASH || '').replace(/^\$2y\$/, '$2b$');
  if(!hash) return res.status(500).json({ error:'Staff password is not configured (STAFF_PASSWORD_HASH missing in .env).' });
  if(password && await bcrypt.compare(password, hash)){ req.session.staff = true; return res.json({ ok:true }); }
  res.status(401).json({ error:'Wrong password.' });
});
app.post('/api/staff/logout', (req,res)=>{ req.session.destroy(()=>res.json({ok:true})); });

// ---------- staff queue ----------
app.get('/api/orders', requireStaff, (req,res)=> res.json(readOrders().sort((a,b)=> new Date(b.createdAt)-new Date(a.createdAt))));

// Manual order entry (staff only). Two kinds:
//  - source 'poplin' (or another app): the customer already paid through that app,
//    so NO card is entered and nothing is pre-authorized or captured later.
//  - source 'phone' orders normally go through /create-payment-intent + /finalize-order
//    from the admin page (Stripe Elements takes the card, same as the public checkout);
//    this endpoint also accepts them with a paymentIntentId if staff ever need it.
app.post('/api/orders/manual', requireStaff, async (req,res)=>{
  try{
    const { order, source } = req.body||{};
    const src = String(source||'poplin').trim().toLowerCase();
    if(!['poplin','other','phone'].includes(src)) return res.status(400).json({ error:"Unknown order source — use 'poplin', 'phone' or 'other'." });
    if(!order?.customer?.firstName || !order?.customer?.lastName) return res.status(400).json({ error:'Customer first and last name are required.' });
    const pounds = parseFloat(order.pounds);
    if(!(pounds>0)) return res.status(400).json({ error:'Enter the estimated weight in lbs (bags x lbs per bag).' });
    if(order.deliveryCharge && !order.customer.address) return res.status(400).json({ error:'Delivery orders need a street address.' });
    const amounts = priceOrder({ serviceLabel:order.serviceLabel, pounds, detergentCustomerProvided:!!order.detergentCustomerProvided, deliveryCharge:!!order.deliveryCharge, tip:parseFloat(order.tip)||0, addOns:order.addOns });
    order.addOns = cleanAddOns(order.addOns);
    order.specialInstructions = cleanInstructions(order.specialInstructions);
    if(order.customer){ for(const k of ['city','state','zip']) order.customer[k] = String(order.customer[k]||'').trim().slice(0,100); }
    const saved = saveOrder({
      id: Date.now().toString(36).toUpperCase(), createdAt:new Date().toISOString(), status:'queued',
      ...order, pounds, amounts, source:src,
      paymentIntentId: null, authorizedAmount: 0, paymentStatus:'external',
      actualPounds:null, finalAmounts:null, stripeCustomerId:null, paymentMethodId:null,
      bagColor: cleanBagColor(order.bagColor), washCost: null, staffNotes: cleanStaffNotes(order.staffNotes),
      smsOptIn:false
    });
    await notifyStaffExternalOrder(saved);
    res.json({ ok:true, orderId:saved.id, message:`Manual ${src} order queued — no card was charged.` });
  }catch(e){ console.error(e); res.status(500).json({ error:e.message }); }
});

// Staff notes on an order: bag color (pickup), wash cost (during queue), free-form note.
// Any of the three may be sent; omitted fields are left unchanged. Sending an empty
// string clears bag color / staff notes; wash cost can only be set to a number >= 0.
app.post('/api/orders/:id/notes', requireStaff, (req,res)=>{
  const o = readOrders().find(x=>x.id===req.params.id); if(!o) return res.status(404).json({ error:'Order not found.' });
  const patch = {};
  if(req.body.bagColor !== undefined) patch.bagColor = cleanBagColor(req.body.bagColor);
  if(req.body.staffNotes !== undefined) patch.staffNotes = cleanStaffNotes(req.body.staffNotes);
  if(req.body.washCost !== undefined && req.body.washCost !== '' && req.body.washCost !== null){
    const w = cleanWashCost(req.body.washCost);
    if(w === null) return res.status(400).json({ error:'Wash cost must be a number, $0 or more.' });
    patch.washCost = w;
  }
  if(!Object.keys(patch).length) return res.status(400).json({ error:'Nothing to save — send bagColor, washCost or staffNotes.' });
  res.json(updateOrder(o.id, patch));
});
app.post('/api/orders/:id/status', requireStaff, (req,res)=>{
  const allowed=['queued','received','washing','ready','completed','cancelled'];
  if(!allowed.includes(req.body.status)) return res.status(400).json({ error:'Invalid status.' });
  const o=updateOrder(req.params.id,{ status:req.body.status }); if(!o) return res.status(404).json({ error:'Order not found.' });
  res.json(o);
});

// Final charge: staff enters the ACTUAL weight after the order is weighed
app.post('/api/orders/:id/complete', requireStaff, async (req,res)=>{
  try{
    const o = readOrders().find(x=>x.id===req.params.id); if(!o) return res.status(404).json({ error:'Order not found.' });
    if(o.status==='completed') return res.status(400).json({ error:'Order already completed/charged.' });
    // External orders (Poplin etc.) have no card on file — Stripe is not needed at all.
    if(o.paymentIntentId && !stripe) return res.status(500).json({ error:'Stripe is not configured.' });
    const actualPounds = parseFloat(req.body.actualPounds);
    if(!(actualPounds>0)) return res.status(400).json({ error:'Enter the actual weight in lbs.' });
    const finalAmounts = priceOrder({ serviceLabel:o.serviceLabel, pounds:actualPounds, detergentCustomerProvided:o.detergentCustomerProvided, deliveryCharge:o.deliveryCharge, tip:o.tip, addOns:o.addOns });
    const finalC = cents(finalAmounts.total), authC = cents(o.authorizedAmount||0);

    let note=''; let balanceDue=0;
    if(!o.paymentIntentId){
      // Paid through another app (Poplin etc.) — weigh it, mark it done, charge nothing.
      note = `Order total $${finalAmounts.total.toFixed(2)} — settled through ${o.source||'external app'}, no card was charged.`;
    } else if(finalC <= authC){
      // Normal case: capture the (lower or equal) final amount, the rest of the hold is released automatically
      await stripe.paymentIntents.capture(o.paymentIntentId, { amount_to_capture: finalC });
      note = `Captured $${finalAmounts.total.toFixed(2)} of the $${o.authorizedAmount.toFixed(2)} authorization. The remaining hold was released.`;
    } else {
      // Final weight costs MORE than the hold. A manual-capture hold can never capture
      // above its authorized amount, so: capture the full hold, then charge ONLY the
      // difference to the card the customer saved at checkout (off-session, no customer
      // approval step — that is exactly what they consented to on the order form).
      await stripe.paymentIntents.capture(o.paymentIntentId, { amount_to_capture: authC });
      const diffC = finalC - authC;
      let diffOk = false, diffNote = '';
      if (o.paymentMethodId && o.stripeCustomerId) {
        try {
          const diffPi = await stripe.paymentIntents.create({
            amount: diffC, currency:'usd', customer:o.stripeCustomerId, payment_method:o.paymentMethodId,
            off_session:true, confirm:true,
            description: `Happy Hamper order #${o.id} — balance for actual weight (${actualPounds} lb)`
          });
          diffOk = diffPi.status === 'succeeded';
          if (!diffOk) diffNote = ` Difference charge returned status "${diffPi.status}".`;
        } catch (e) { diffNote = ` Difference charge failed: ${e.message}`; }
      } else {
        diffNote = ' This order was placed before saved-card charging was enabled, so there is no card on file to charge.';
      }
      if (diffOk) {
        note = `Charged the full $${finalAmounts.total.toFixed(2)}: $${o.authorizedAmount.toFixed(2)} from the pre-authorization + $${(diffC/100).toFixed(2)} charged to the customer's saved card for the actual weight. No customer step was needed.`;
      } else {
        balanceDue = +(diffC/100).toFixed(2);
        note = `Captured the authorized $${o.authorizedAmount.toFixed(2)}, but the remaining $${balanceDue.toFixed(2)} could NOT be auto-charged.${diffNote} Contact the customer to collect it before delivery.`;
      }
    }
    const updated = updateOrder(o.id, { status:'completed', actualPounds, finalAmounts, completedAt:new Date().toISOString(), captureNote:note, balanceDue });
    if(o.paymentIntentId){
      await sendMail(o.customer.email, `Happy Hamper — order #${o.id} ready`, `Hi ${o.customer.firstName}, your laundry is washed, folded and ready!\n\nActual weight: ${actualPounds} lb\nFinal charge: $${finalAmounts.total.toFixed(2)}${balanceDue>0 ? `\nOf that total, $${balanceDue.toFixed(2)} is still outstanding — we'll contact you about it.` : ''}\n\nThanks for using Happy Hamper!`);
    } else if(o.customer.email){
      await sendMail(o.customer.email, `Happy Hamper — order #${o.id} ready`, `Hi ${o.customer.firstName}, your laundry is washed, folded and ready!\n\nActual weight: ${actualPounds} lb\nOrder total: $${finalAmounts.total.toFixed(2)} — already settled through ${o.source||'the app you booked with'}, so no card charge comes from us.\n\nThanks for using Happy Hamper!`);
    }
    if(o.smsOptIn) await sendSms(o.customer.phone, `Happy Hamper: Order #${o.id} is ready! Actual weight ${actualPounds} lb — final charge $${finalAmounts.total.toFixed(2)}.${balanceDue>0 ? ` $${balanceDue.toFixed(2)} of that is still outstanding — we'll contact you about it.` : ''} Thanks for using Happy Hamper! Reply STOP to opt out.`);
    res.json({ ok:true, order:updated, note });
  }catch(e){ console.error(e); res.status(500).json({ error:e.message }); }
});

// Cancel reasons staff pick in /admin (single-select checkboxes on the order card)
const CANCEL_REASONS = ['Rejected','Missed','Customer Request'];
const CANCEL_REASON_NOTES = {
  'Rejected': 'the laundry was too soiled to wash',
  'Missed': 'the pickup was not available at the pickup site',
  'Customer Request': 'you asked us to cancel'
};

app.post('/api/orders/:id/cancel', requireStaff, async (req,res)=>{
  try{
    const o = readOrders().find(x=>x.id===req.params.id); if(!o) return res.status(404).json({ error:'Order not found.' });
    if(o.status==='cancelled') return res.status(400).json({ error:'Order is already cancelled.' });
    if(o.status==='completed') return res.status(400).json({ error:'Order is already completed and charged — it cannot be cancelled.' });
    const reason = req.body?.reason;
    if(!CANCEL_REASONS.includes(reason)) return res.status(400).json({ error:'Pick a cancellation reason: Rejected, Missed, or Customer Request.' });
    let holdReleased = false;
    if(stripe && o.paymentIntentId){
      try{ const pi = await stripe.paymentIntents.cancel(o.paymentIntentId); holdReleased = pi.status === 'canceled'; }
      catch(e){ /* already captured/cancelled — the status checks above should have caught it */ }
    }
    const updated = updateOrder(o.id,{ status:'cancelled', cancelReason:reason, cancelledAt:new Date().toISOString() });
    const why = CANCEL_REASON_NOTES[reason];
    const holdLine = !o.paymentIntentId
      ? `No card hold existed — this order was paid through ${o.source||'an external app'}, so nothing to release.`
      : `Card hold: ${holdReleased ? 'released — customer was NOT charged.' : 'could not be confirmed released from here — check Stripe if the hold was already captured.'}`;
    const customerHoldLine = !o.paymentIntentId
      ? `Your payment was through ${o.source||'the app you booked with'}, so no card charge comes from us.`
      : (holdReleased ? 'Your card was only pre-authorized, so the hold has been released and you were not charged.' : 'If your card was pre-authorized, the hold will be released and you will not be charged.');
    await sendMail(process.env.STAFF_NOTIFY_EMAIL || 'happyhamperLA@gmail.com', `🚫 Order #${o.id} cancelled — ${reason}`, `Order #${o.id} (${o.customer.firstName} ${o.customer.lastName}, ${o.serviceLabel}, est. ${o.pounds} lb, ${o.paymentIntentId ? `pre-authorized $${o.amounts.total.toFixed(2)}` : `total $${o.amounts.total.toFixed(2)} via ${o.source||'external app'}`}) was cancelled.\nReason: ${reason}\n${holdLine}`);
    if(o.customer.email) await sendMail(o.customer.email, `Happy Hamper — order #${o.id} cancelled`, `Hi ${o.customer.firstName}, your Happy Hamper order #${o.id} has been cancelled because ${why}.\n\n${customerHoldLine}\n\nQuestions? Call (323) 534-3409.\n\n— Happy Hamper`);
    if(o.smsOptIn) await sendSms(o.customer.phone, `Happy Hamper: Order #${o.id} was cancelled (${reason}). ${holdReleased ? 'Your card hold was released — you were not charged.' : 'Your card hold will be released — you will not be charged.'} Questions? (323) 534-3409. Reply STOP to opt out.`);
    res.json({ ok:true, order:updated, holdReleased });
  }catch(e){ console.error(e); res.status(500).json({ error:e.message }); }
});

app.listen(PORT, ()=> console.log(`Happy Hamper running on http://localhost:${PORT}  |  Staff: http://localhost:${PORT}/admin`));
