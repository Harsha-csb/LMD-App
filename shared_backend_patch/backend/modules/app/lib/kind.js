// Stay type shared by partner products, RateHawk kinds, Nuitée and FX-Port.
// Homestay is decided before villa and resort so a homestay, guesthouse, apartment, lodge or inn
// is not captured by a later "villa" or "resort" word in the same name.
const HOMESTAY_RE = /\b(home ?stays?|guest ?houses?|guesthouses?|hostels?|bnbs?|b&b|bed and breakfasts?|apartments?|aparthotels?|serviced apartments?|vacation homes?|holiday homes?|lodges?|inns?|pg|ryokans?|riads?)\b/i;

const RULES = [
  ['bnb', /\b(bnbs?|b&b|bed and breakfasts?)\b/i],
  ['homestay', HOMESTAY_RE],
  ['camping', /\b(camps?|camping|campsites?|campgrounds?|glamping|tents?|holiday parks?)\b/i],
  ['luxury-villa', /\bluxury\s+villas?|\bpool\s+villas?\b/i],
  ['villa', /\b(villas?|bungalows?|bunglows?|farm ?houses?|farm ?stays?|cottages?|chalets?|country houses?)\b/i],
  ['resort', /\b(resorts?|spa resorts?|retreats?|beach resorts?)\b/i],
];

// Raw RateHawk `kind` values. apart-hotel sits with homestay (apartment), not with generic hotels.
export const RATEHAWK_KIND_GROUPS = {
  hotel: ['hotel', 'mini-hotel'],
  villa: ['villa_and_bungalows'],
  resort: ['resort'],
  camping: ['camping'],
  luxuryVilla: ['luxury_villa'],
  bnb: ['bnb', 'bed_and_breakfast', 'bed-and-breakfast'],
  homestay: [
    'homestay',
    'guesthouse',
    'guest-house',
    'guest_house',
    'apartment',
    'apartments',
    'apart-hotel',
    'apart_hotel',
    'lodge',
    'inn',
    'hostel',
  ],
};

// Stored RateHawk values for a bed-and-breakfast. "BNB" is not a stored kind.
export const BNB_RAW_KINDS = RATEHAWK_KIND_GROUPS.bnb;

const RAW_TO_FRIENDLY = {};
for (const [group, raws] of Object.entries(RATEHAWK_KIND_GROUPS)) {
  const friendly = group === 'luxuryVilla' ? 'luxury-villa' : group;
  for (const raw of raws) RAW_TO_FRIENDLY[raw] = friendly;
}

// Homestay is checked on the type and the name before any other rule.
// A villa or resort category must not hide a homestay, guesthouse, apartment, lodge or inn.
export function guessKind(name = '', hint = '') {
  const sources = [hint, name].filter(Boolean);
  if (sources.some((src) => RULES[0][1].test(src))) return 'bnb';
  if (sources.some((src) => HOMESTAY_RE.test(src))) return 'homestay';
  for (const src of sources) {
    for (const [k, re] of RULES) if (k !== 'homestay' && re.test(src)) return k;
  }
  return 'hotel';
}

// Map a stored supplier kind, then the property name, onto hotel | villa | luxury-villa | resort | camping | homestay.
export function stayKind(raw = '', name = '') {
  const key = String(raw || '').trim().toLowerCase();
  if (key && RAW_TO_FRIENDLY[key]) return RAW_TO_FRIENDLY[key];
  return guessKind(name, key.replace(/[_-]+/g, ' '));
}

// null means "do not filter by kind" (missing kind, or "all").
// An unknown kind returns [] so the query matches nothing instead of the whole catalogue.
export function ratehawkKindsFor(kind) {
  if (kind == null || kind === '' || String(kind).toLowerCase() === 'all') return null;
  const key = String(kind).trim();
  const alias = key === 'luxury-villa' || key.toLowerCase() === 'luxuryvilla' ? 'luxuryVilla' : key;
  const mapped = RATEHAWK_KIND_GROUPS[alias] || RATEHAWK_KIND_GROUPS[alias.toLowerCase()];
  return mapped?.length ? mapped : [];
}

export const kindMatches = (want, k) => !want || k === want || (want === 'homestay-bnb' && (k === 'homestay' || k === 'bnb'));
