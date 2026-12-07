// LMD app module: the API the new website (Next.js) and the Flutter app use.
// Mounted in app.js:  app.use('/lmd/api/v1/app', appRoutes);
// It does not replace anything: admin portal, seller portal, partner onboarding, retail orders, Cashfree,
// pay-at-partner, Nuitée, RateHawk and Hotelbeds keep working exactly as today. This module only reads
// and calls them. Listing rule: NEAREST FIRST across all suppliers, no supplier boost (lib/stream.js).
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { authenticate } from '../../common/middlewares/auth.js';
import Customer from '../../common/models/customer.js';
import { tokenOf, ipOf } from './lib/inner.js';
import * as D from './services/discovery.js';
import * as S from './services/socialTravel.js';
import {recommend} from './services/travelDiscovery.js';
import * as HT from './services/hotel.js';
import * as B from './services/booking.js';
import * as A from './services/auth.js';
import * as CUR from './services/currency.js';
import * as CM from './services/community.js';
import { makeTriplanner } from './services/triplanner.js';
import { makeSeo } from './services/seo.js';
import './lib/statusWatcher.js';

const router = Router();
const C = (req) => D.ctxFrom({ ...req.query, ...(req.body || {}) }, ipOf(req));
const h = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    const status = e.status && e.status < 600 ? e.status : 500;
    if (status >= 500) console.error('[app]', req.method, req.path, e.message);
    res.status(status).json({ error: status < 500 ? e.message : 'Something went wrong. Please try again.', code: e.code });
  }
};
const me = (req) => ({ user: req.user, token: tokenOf(req) });
async function optionalUser(req, _res, next) {
  try {
    const t = tokenOf(req);
    if (t) { const d = jwt.verify(t, process.env.JWT_SECRET_KEY); req.user = await Customer.findById(d.userId).select('-password'); }
  } catch { /* guest */ }
  next();
}

// Website social travel: all private reads and mutations require existing customer auth.
router.use('/social', (req,res,next)=>{res.set('Cache-Control','private, no-store');next()});
router.post('/social/recommend', h(req=>recommend(req.body)));
router.get('/social/mine', authenticate,h(req=>S.mine(req.user)));
router.post('/social/trips', authenticate,h(req=>S.create(req.body,req.user)));
router.get('/social/trips/:id/preview',h(req=>S.preview(req.params.id,req.query.invite)));
router.post('/social/trips/:id/join',authenticate,h(req=>S.join(req.params.id,req.body.invite,req.user)));
router.get('/social/trips/:id',authenticate,h(req=>S.get(req.params.id,req.user)));
for(const action of ['message','vote','rsvp','remove','options','shortlist']) router.post('/social/trips/:id/'+action,authenticate,h(req=>S[action](req.params.id,req.body,req.user)));
router.post('/social/trips/:id/invite',authenticate,h(req=>S.invite(req.params.id,req.user)));
router.post('/social/trips/:id/leave',authenticate,h(req=>S.leave(req.params.id,req.user)));

// ---- location & discovery (nearest first) ----
router.get('/where', h((req) => D.where(C(req))));
router.get('/places', h((req) => D.places(req.query.q)));
router.get('/stay-types', h(async (req) => D.stayTypes(await D.ensurePoint(C(req)))));
// App/website filter extras: radius (5 or 20 km chips) or maxKm, stars "4,5" (lowest counts), minPrice.
const extra = (q) => {
  const r = Number(q.radius || q.maxKm || q.radiusKm) || undefined;
  const st = String(q.stars || '').split(',').map(Number).filter((n) => n >= 1 && n <= 5);
  return { radiusKm: r, stars: st.length ? st.join(',') : undefined };
};
router.get('/nearby', h(async (req) => D.list(await D.ensurePoint(C(req)), { ...req.query, ...extra(req.query) })));
router.get('/search', h(async (req) => D.list((req.query.q || req.query.text) ? C(req) : await D.ensurePoint(C(req)), {
  ...req.query, ...extra(req.query), filters: [req.query.filters, { family: 'family', 'pet-friendly': 'pet', couple: 'couple', pet: 'pet', business: 'business', late: 'late', roadtrip: 'parking', group: 'family', corporate: 'business' }[req.query.for]].filter(Boolean).join(','),
})));
router.get('/popular-city', h(async (req) => D.popularCity(await D.ensurePoint(C(req)))));
router.get('/getaways', h(async (req) => D.getaways(await D.ensurePoint(C(req)))));
router.get('/destinations', h(async (req) => D.destinations(await D.ensurePoint(C(req)))));
router.get('/near/:need', h(async (req) => D.near(req.params.need, await D.ensurePoint(C(req)), req.query)));
router.get('/guest-reviews', h(async (req) => D.guestReviews(await D.ensurePoint(C(req)))));
router.get('/recent-bookings', h(async (req) => B.recentNear(C(req).point)));
// All world currencies with live display rates (1 INR = rate units). Prices are charged in INR;
// apps and website convert only for display. Rates come from CurrencyService (EXCHANGE_RATE_API_URL, refreshed every 4 h).
router.get('/currencies', h(async () => CUR.list()));
// All languages the apps offer. Hotel content (Nuitée) and Travox replies follow the chosen language.
router.get('/languages', h(async () => CUR.languages()));
router.get('/impact', h(async () => ({
  nights: process.env.APP_IMPACT_NIGHTS || '5,000+', travellers: process.env.APP_IMPACT_TRAVELLERS || '25,000+',
  // Optional red score card on Home (set from your review numbers): APP_REVIEW_SCORE=8, APP_REVIEW_COUNT=3889 …
  ...(process.env.APP_REVIEW_SCORE ? {
    reviewScore: process.env.APP_REVIEW_SCORE, reviewLabel: process.env.APP_REVIEW_LABEL || 'Very good', reviewCount: process.env.APP_REVIEW_COUNT || null,
    bookAgain: process.env.APP_REVIEW_BOOK_AGAIN || null,
    reviewScores: Object.fromEntries(String(process.env.APP_REVIEW_SCORES || '').split(',').map((x) => x.split(':')).filter((x) => x.length === 2).map(([k, v]) => [k.trim(), v.trim()])),
  } : {}),
})));

// ---- hotel ----
router.get('/hotels/:id', h((req) => HT.hotel(req.params.id, C(req))));
router.get('/hotels/:id/rates', h((req) => HT.rates(req.params.id, C(req))));
router.get('/hotels/:id/reviews', h((req) => HT.reviews(req.params.id, C(req))));

// ---- checkout (login needed: your reserve-now, orders and Cashfree all need a customer) ----
router.post('/prebook', authenticate, h((req) => B.prebook(req.body, me(req))));
router.post('/prebook/accept-price', authenticate, h((req) => B.acceptPrice(req.body, me(req))));
router.post('/pay', authenticate, h((req) => B.pay(req.body, me(req))));
router.post('/book', authenticate, h((req) => B.book(req.body, me(req))));
router.get('/bookings', authenticate, h((req) => B.myBookings(me(req))));
router.get('/bookings/:id', authenticate, h((req) => B.bookingOf(req.params.id, me(req))));
router.put('/bookings/:id/cancel', authenticate, h((req) => B.cancel(req.params.id, me(req))));
router.get('/bookings/:id/invoice', authenticate, async (req, res) => {
  try {
    const pdf = await B.invoicePdf(req.params.id, me(req));
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="LMD-invoice-${String(req.params.id).replace(/[^\w-]/g, '')}.pdf"`, 'Cache-Control': 'private, no-store' }).send(pdf);
  } catch (e) {
    const status = e.status && e.status < 600 ? e.status : 500;
    res.status(status).json({ error: status < 500 ? e.message : 'Could not create the invoice. Please try again.' });
  }
});
router.put('/bookings/:id/amend', authenticate, h((req) => B.amend(req.params.id, req.body, me(req))));

// ---- login: your OTP service + Customer + JWT ----
router.post('/auth/otp', h((req) => A.start(req.body.to)));
router.post('/auth/verify', h((req) => A.verify(req.body.to, req.body.code, req.body)));

// ---- leads & contact (also shown in Mongo: app_leads, app_messages). Partners self-onboard at admin.lastminutessdeal.com ----
const save = (name) => h(async (req) => {
  const body = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => !['currency', 'lang'].includes(k)).map(([k, v]) => [k, String(v).slice(0, 2000)]));
  await mongoose.connection.collection(name).insertOne({ ...body, at: new Date(), ip: ipOf(req) });
  return { ok: true };
});
router.post('/partners/leads', save('app_leads'));
router.post('/contact', save('app_messages'));

// ---- travel together (Join travel), moments and travel ideas ----
router.get('/ideas/:kind', h(async (req) => {
  const c = await D.ensurePoint(C(req));
  const priceFn = async (point, dates) => {
    const r = await D.list({ ...c, point, checkin: dates.checkin, checkout: dates.checkout }, { size: 8, radiusKm: 25 });
    const p = (r.items || []).map((x) => x.price).filter((x) => x != null);
    return p.length ? Math.min(...p) : null;
  };
  return CM.ideas(c, req.params.kind, priceFn);
}));
router.get('/community/trips', optionalUser, h(async (req) => CM.listTrips(await D.ensurePoint(C(req)), req.query, req.user)));
router.get('/community/trips/:id', optionalUser, h((req) => CM.getTrip(req.params.id, C(req), req.user)));
router.post('/community/trips', authenticate, h((req) => CM.createTrip(req.body, req.user, C(req), D.places)));
router.post('/community/trips/:id/join', authenticate, h((req) => CM.joinTrip(req.params.id, req.user, C(req))));
router.post('/community/trips/:id/leave', authenticate, h((req) => CM.leaveTrip(req.params.id, req.user, C(req))));
router.post('/community/trips/:id/messages', authenticate, h((req) => CM.tripMessage(req.params.id, req.body?.text, req.user, C(req))));
router.post('/community/trips/:id/report', authenticate, h((req) => CM.reportTrip(req.params.id, req.body?.reason, req.user)));
router.get('/moments', authenticate, h((req) => CM.listMoments(req.user)));
router.post('/moments', authenticate, h((req) => CM.addMoment(req.body || {}, req.user)));
router.delete('/moments/:id', authenticate, h((req) => CM.deleteMoment(req.params.id, req.user)));

// ---- Triplanner (AI) ----
const triplanner = makeTriplanner({
  ctxFrom: (q) => D.ctxFrom(q), places: D.places, list: D.list, near: D.near, getaways: D.getaways, destinations: D.destinations,
  hotel: HT.hotel, rates: HT.rates, reviews: HT.reviews,
  prebook: B.prebook, myBookings: B.myBookings, bookingOf: B.bookingOf, cancel: B.cancel, amend: B.amend,
  trips: CM.listTrips, addMoment: CM.addMoment, ideas: CM.ideas,
});
router.post('/triplanner', optionalUser, h((req) => triplanner(req.body, req.user ? me(req) : null)));
router.post('/travox', optionalUser, h((req) => triplanner(req.body, req.user ? me(req) : null)));

// ---- SEO landing pages (city, area, city+need, near a place, tonight/weekend) ----
const seo = makeSeo();
router.get('/seo/page', h((req) => seo.page(req.query, C(req))));
router.get('/seo/cities', h(() => seo.cityList()));
router.get('/seo/sitemap', h(() => seo.sitemap()));
router.get('/sitemap/hotels', h(async () => (await mongoose.connection.collection('app_bookings').distinct('hotel.hotelId')).slice(0, 50000)));

// Speed: warm the supplier caches (and the live hotel-name list) for the main cities, so the first guest there
// gets results at once. Runs 60 s after start and every 30 min. APP_WARM_CITIES="Pune:18.52:73.86,..." to change.
const WARM = (process.env.APP_WARM_CITIES || 'Pune:18.5204:73.8567,Mumbai:19.0760:72.8777,Lonavala:18.7537:73.4086,Pimpri-Chinchwad:18.6298:73.7997,Goa:15.4909:73.8278')
  .split(',').map((x) => x.split(':')).filter((x) => x.length === 3);
async function warmUp() {
  for (const [, lat, lng] of WARM) {
    try { await D.list(D.ctxFrom({ lat, lng }), { size: 20 }); } catch (e) { console.warn('[app] warm-up', e.message); }
  }
}
if (process.env.APP_WARM_UP !== 'false') {
  setTimeout(() => { warmUp(); setInterval(warmUp, 30 * 60e3).unref?.(); }, 60e3).unref?.();
}

export default router;
