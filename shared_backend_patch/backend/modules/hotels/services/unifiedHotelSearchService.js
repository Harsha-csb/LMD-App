import { PURPOSES, matchesPurpose, facility } from '../../app/lib/purpose.js';
import axios from 'axios';
import { HotelbedsStaticHotel } from '../models/HotelbedsStaticHotel.js';
import { searchAvailability } from './hotelbedsSearchService.js';
import { findThumbnailPathsByCodes } from './hotelbedsStaticRepository.js';
import { mapHotelbedsSearchResults } from '../../mappers/hotelbedsSearchMapper.js';
import mongoose from 'mongoose';
import Product from '../../retail/models/Product.js';
import { CityBoundary } from '../models/CityBoundary.js';
import { findStoredCityBoundary } from '../data/cityBoundaries.js';
import { nuiteeRatesClient, readNuiteeConfig } from '../../../Config/nuiteeClient.js';
import { searchFxPort } from './fxPortSearchService.js';
import { fetchBoundedRatehawkLiveHotels } from './eHotelService.js';
import { isSourceEnabled } from '../config/hotelProviders.js';
import { call as duffelCall } from '../../app/connectors/duffel.js';
import { convertToINR, applyMarkup } from '../utils/convertToINR.js';
import { cached, put } from '../../app/lib/cache.js';
import { kindMatches, guessKind, stayKind } from '../../app/lib/kind.js';
import {
  extractAmenityFlags,
  mapNuiteeHotelToNormalized,
  mapPartnerProductToNormalized,
} from '../mappers/nuiteeNormalizedMapper.js';

const DEFAULT_RADIUS_KM = 25;
const EXPAND_LADDER_KM = [25, 50, 100];
const MIN_RESULTS_BEFORE_EXPAND = 40;

const NUITEE_RATE_BATCH_SIZE = 75;
const NUITEE_BATCH_CONCURRENCY = 2;
const NUITEE_RATES_TTL_MS = Math.min(120000, Math.max(60000, Number(process.env.NUITEE_RATES_CACHE_MS) || 90000));
const NUITEE_CANDIDATE_TTL_MS = 10 * 60 * 1000;
const NUITEE_RATES_TIMEOUT_MS = Number(process.env.NUITEE_RATES_TIMEOUT_MS) || 6500;
const DEDUP_DISTANCE_KM = 0.1; // ~100 meters
const ALLOWED_CATEGORIES = new Set(['hotel', 'villa', 'luxury-villa', 'resort', 'camping', 'homestay', 'bnb', 'homestay-bnb']);
const ALLOWED_SORTS = new Set(['nearest', 'price_asc', 'price_desc', 'rating']);
const STOP_WORDS = new Set(['hotel', 'hotels', 'the', 'by', 'and', 'of', 'at', 'in', 'a', 'an']);
const UA = () => process.env.OSM_USER_AGENT || 'LastMinutesDeal/1.0 (info@lastminutessdeal.com)';

export class SearchError extends Error {
  constructor(message, code = 'INVALID_SEARCH_PARAMS', status = 400) {
    super(message);
    this.name = 'SearchError';
    this.code = code;
    this.status = status;
  }
}

export const round1 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10) / 10);

export function haversineKm(a, b) {
  const lat1 = Number(a?.lat ?? a?.latitude ?? a?.coordinates?.[1]);
  const lng1 = Number(a?.lng ?? a?.longitude ?? a?.coordinates?.[0]);
  const lat2 = Number(b?.lat ?? b?.latitude ?? b?.coordinates?.[1]);
  const lng2 = Number(b?.lng ?? b?.longitude ?? b?.coordinates?.[0]);
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite) || Math.abs(lat1) > 90 || Math.abs(lat2) > 90 || Math.abs(lng1) > 180 || Math.abs(lng2) > 180) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinLng * sinLng;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function pointInPolygon(lng, lat, ring = []) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function isInsideCityBoundary(point, city) {
  if (!city) return true;
  const lng = Number(point?.lng ?? point?.coordinates?.[0]);
  const lat = Number(point?.lat ?? point?.coordinates?.[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;

  if (city.polygon?.coordinates?.[0]?.length >= 3) {
    return pointInPolygon(lng, lat, city.polygon.coordinates[0]);
  }
  if (city.bbox) {
    const { south, north, west, east } = city.bbox;
    if ([south, north, west, east].every(Number.isFinite)) {
      return lat >= south && lat <= north && lng >= west && lng <= east;
    }
  }
  if (city.center) {
    const d = haversineKm(city.center, { lat, lng });
    return d != null && d <= (Number(city.radiusKm) || DEFAULT_RADIUS_KM);
  }
  return true;
}

const normalizeTokens = (str = '') =>
  String(str)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));

export function areNamesSimilar(nameA, nameB) {
  const a = normalizeTokens(nameA);
  const b = normalizeTokens(nameB);
  if (!a.length || !b.length) return false;
  if (a.join(' ') === b.join(' ')) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const longSet = new Set(long);
  const matches = short.filter((w) => longSet.has(w)).length;
  if (short.length === 1) return matches === 1 && long.length <= 2;
  return matches === short.length || matches / Math.max(a.length, b.length) >= 0.7;
}

const hasValidPrice = (item) =>
  typeof item?.price === 'number' && Number.isFinite(item.price) && item.price > 0;

function mergeTwoHotels(a, b) {
  const aPriced = hasValidPrice(a);
  const bPriced = hasValidPrice(b);

  let primary = a;
  let secondary = b;
  if (!aPriced && bPriced) {
    primary = b;
    secondary = a;
  } else if (aPriced && bPriced && b.price < a.price) {
    primary = b;
    secondary = a;
  }

  const amenities = [...new Set([...(primary.amenities || []), ...(secondary.amenities || [])])];

  return {
    ...primary,
    mrp: primary.mrp ?? secondary.mrp ?? null,
    rating: primary.rating ?? secondary.rating ?? null,
    reviewCount: primary.reviewCount ?? secondary.reviewCount ?? null,
    starRating: primary.starRating ?? secondary.starRating ?? null,
    freeCancellation: primary.freeCancellation ?? secondary.freeCancellation ?? null,
    payAtHotel: primary.payAtHotel ?? secondary.payAtHotel ?? null,
    breakfastIncluded: primary.breakfastIncluded ?? secondary.breakfastIncluded ?? null,
    pool: primary.pool ?? secondary.pool ?? null,
    parking: primary.parking ?? secondary.parking ?? null,
    wifi: primary.wifi ?? secondary.wifi ?? null,
    ac: primary.ac ?? secondary.ac ?? null,
    image: primary.image ?? secondary.image ?? null,
    address: primary.address ?? secondary.address ?? null,
    city: primary.city ?? secondary.city ?? null,
    amenities,
    isPartner: Boolean(primary.isPartner),
  };
}

/**
 * Deduplicate hotels by name similarity + coordinates within ~100 m (0.1 km).
 * Keeps one record, prefers valid live price, and preserves isPartner: true if partner matched.
 */
export function deduplicateAndMerge(records = []) {
  const out = [];
  for (const rec of records) {
    if (!rec || !rec.location?.coordinates || rec.location.coordinates.length < 2) continue;
    let mergedIndex = -1;
    for (let i = 0; i < out.length; i += 1) {
      const existing = out[i];
      if (existing.source === rec.source && existing.id === rec.id) {
        mergedIndex = i;
        break;
      }
      const d = haversineKm(existing.location, rec.location);
      if (d != null && d <= DEDUP_DISTANCE_KM && areNamesSimilar(existing.name, rec.name)) {
        mergedIndex = i;
        break;
      }
    }
    if (mergedIndex === -1) {
      out.push(rec);
    } else {
      out[mergedIndex] = mergeTwoHotels(out[mergedIndex], rec);
    }
  }
  return out;
}

const parseBool = (v) => {
  if (v === true || v === 'true' || v === '1' || v === 1) return true;
  if (v === false || v === 'false' || v === '0' || v === 0) return false;
  return null;
};

const dayIso = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

function parseGuests(rawGuests, rawOccupancies) {
  let parsed = rawOccupancies ?? rawGuests;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      const adults = Number(parsed);
      parsed = Number.isInteger(adults) && adults > 0 ? [{ adults, children: [] }] : null;
    }
  } else if (typeof parsed === 'number' && Number.isInteger(parsed) && parsed > 0) {
    parsed = [{ adults: parsed, children: [] }];
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    return [{ adults: 2, children: [] }];
  }
  return parsed.map((room) => ({
    adults: Math.max(1, Math.min(10, Number(room?.adults) || 2)),
    children: Array.isArray(room?.children)
      ? room.children.map(Number).filter((age) => Number.isInteger(age) && age >= 0 && age <= 17)
      : [],
  }));
}

function parseCoordinate(raw, min, max, label) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new SearchError(`Invalid ${label}: must be a number in [${min}, ${max}]`, 'INVALID_LOCATION', 400);
  }
  return num;
}

export function parseSearchParams(raw = {}) {
  const q = String(raw.q ?? '').trim();
  const requestedMode = raw.mode ? String(raw.mode).trim().toLowerCase() : '';
  const mode = q ? 'destination' : requestedMode === 'destination' ? 'destination' : 'nearby';

  const lat = parseCoordinate(raw.lat, -90, 90, 'lat');
  const lng = parseCoordinate(raw.lng, -180, 180, 'lng');
  const hasLat = lat !== null;
  const hasLng = lng !== null;

  if (hasLat !== hasLng) {
    throw new SearchError(
      'Both lat and lng must be provided together',
      mode === 'nearby' ? 'LOCATION_REQUIRED' : 'INVALID_LOCATION',
      400
    );
  }

  if (mode === 'nearby' && (!hasLat || !hasLng)) {
    throw new SearchError(
      'User lat and lng are required in nearby mode',
      'LOCATION_REQUIRED',
      400
    );
  }

  const rawCategory = String(raw.category ?? raw.type ?? '').trim().toLowerCase();
  const category = rawCategory && rawCategory !== 'all' ? rawCategory : null;
  if (category && !ALLOWED_CATEGORIES.has(category)) {
    throw new SearchError(`Unsupported category: ${rawCategory}`, 'INVALID_CATEGORY', 400);
  }

  const purpose = String(raw.purpose ?? raw.for ?? '').trim().toLowerCase();
  if (purpose && !PURPOSES.has(purpose)) throw new SearchError('Unsupported travel purpose', 'INVALID_PURPOSE', 400);
  let rawSort = String(raw.sort ?? 'nearest').trim().toLowerCase();
  if (rawSort === 'price') rawSort = 'price_asc';
  const sort = ALLOWED_SORTS.has(rawSort) ? rawSort : 'nearest';

  const parsedRadius = raw.radiusKm != null && raw.radiusKm !== '' ? Number(raw.radiusKm) : null;
  const radiusKm =
    parsedRadius != null && Number.isFinite(parsedRadius) && parsedRadius > 0
      ? Math.min(200, parsedRadius)
      : null;

  const minPrice = raw.minPrice != null && raw.minPrice !== '' ? Number(raw.minPrice) : null;
  const maxPrice = raw.maxPrice != null && raw.maxPrice !== '' ? Number(raw.maxPrice) : null;

  let jsonFilters = {};
  if (raw.filters && typeof raw.filters === 'object' && !Array.isArray(raw.filters)) {
    jsonFilters = raw.filters;
  } else if (typeof raw.filters === 'string' && raw.filters.trim()) {
    const trimmed = raw.filters.trim();
    if (trimmed.startsWith('{')) {
      try {
        jsonFilters = JSON.parse(trimmed);
      } catch {
        jsonFilters = {};
      }
    } else {
      for (const token of trimmed.split(',').map((s) => s.trim()).filter(Boolean)) {
        jsonFilters[token] = true;
      }
    }
  }

  const flag = (keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined) {
        const b = parseBool(raw[k]);
        if (b === true) return true;
      }
      if (jsonFilters[k] !== undefined) {
        const b = parseBool(jsonFilters[k]);
        if (b === true) return true;
      }
    }
    return false;
  };

  const starSource = raw.starRating ?? jsonFilters.starRating ?? raw.stars ?? null;
  let starRatings = [];
  if (Array.isArray(starSource)) {
    starRatings = starSource.map(Number).filter((n) => n >= 1 && n <= 5);
  } else if (starSource != null && starSource !== '') {
    starRatings = String(starSource)
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => n >= 1 && n <= 5);
  }

  const minRatingRaw = raw.minRating ?? jsonFilters.minRating ?? jsonFilters.reviewRating ?? null;
  const minRating = minRatingRaw != null && minRatingRaw !== '' && Number.isFinite(Number(minRatingRaw))
    ? Number(minRatingRaw)
    : null;

  const checkIn = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.checkIn || raw.checkin || ''))
    ? String(raw.checkIn || raw.checkin)
    : dayIso(0);
  const rawOut = String(raw.checkOut || raw.checkout || '');
  const checkOut = /^\d{4}-\d{2}-\d{2}$/.test(rawOut) && rawOut > checkIn
    ? rawOut
    : new Date(new Date(checkIn).getTime() + 86400000).toISOString().slice(0, 10);

  const page = Math.max(1, parseInt(raw.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(raw.limit ?? raw.size, 10) || 20));

  return {
    userLocation: hasLat && hasLng ? { lat, lng } : null,
    q,
    mode,
    category,
    purpose,
    sort,
    radiusKm,
    minPrice: Number.isFinite(minPrice) && minPrice >= 0 ? minPrice : null,
    maxPrice: Number.isFinite(maxPrice) && maxPrice >= 0 ? maxPrice : null,
    filters: {
      freeCancellation: flag(['freeCancellation', 'free_cancellation']),
      payAtHotel: flag(['payAtHotel', 'pay_at_hotel', 'pah']),
      breakfastIncluded: flag(['breakfast', 'breakfastIncluded', 'breakfast_included', 'bf']),
      pool: flag(['pool', 'has_pool']),
      parking: flag(['parking', 'has_parking']),
      wifi: flag(['wifi', 'has_internet']),
      ac: flag(['ac', 'air_conditioning']),
      pet: flag(['pet']), family: flag(['family']), couple: flag(['couple']),
      starRatings,
      minRating,
    },
    checkIn,
    checkOut,
    guests: parseGuests(raw.guests, raw.occupancies),
    residency: String(raw.residency || 'IN').toUpperCase().slice(0, 2) || 'IN',
    page,
    limit,
  };
}

async function defaultGeocodeCity(query) {
  const key = `geocode:city:${query.toLowerCase()}`;
  return cached(key, 24 * 3600 * 1000, async () => {
    try {
      const { data } = await axios.get('https://nominatim.openstreetmap.org/search', {
        params: { format: 'jsonv2', q: query, countrycodes: 'in', limit: 3, addressdetails: 1 },
        headers: { 'User-Agent': UA() },
        timeout: 4500,
      });
      if (!Array.isArray(data) || !data.length) return null;
      const place =
        data.find((d) => ['city', 'town', 'administrative', 'village', 'suburb', 'municipality'].includes(d.type));
      if (!place) return null;
      const lat = Number(place.lat);
      const lng = Number(place.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const bb = Array.isArray(place.boundingbox) && place.boundingbox.length === 4
        ? {
            south: Number(place.boundingbox[0]),
            north: Number(place.boundingbox[1]),
            west: Number(place.boundingbox[2]),
            east: Number(place.boundingbox[3]),
          }
        : null;
      const cityName =
        place.address?.city ||
        place.address?.town ||
        place.address?.municipality ||
        place.name ||
        query;
      return {
        name: String(cityName).trim(),
        slug: String(cityName).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        countryCode: String(place.address?.country_code || 'IN').toUpperCase(),
        center: { lat, lng },
        bbox: bb && Object.values(bb).every(Number.isFinite) ? bb : null,
        radiusKm: 25,
      };
    } catch (err) {
      console.warn('[unifiedSearch] Geocoding fallback failed:', err.message);
      return null;
    }
  });
}

async function lookupDbCityBoundary(query) {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const key = query.trim().toLowerCase();
    const doc = await CityBoundary.findOne({
      $or: [{ slug: key }, { aliases: key }, { name: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }],
    }).lean();
    if (!doc) return null;
    return {
      name: doc.name,
      slug: doc.slug,
      countryCode: doc.countryCode || 'IN',
      center: { lat: doc.center.coordinates[1], lng: doc.center.coordinates[0] },
      bbox: doc.bbox,
      polygon: doc.polygon,
      radiusKm: doc.radiusKm || DEFAULT_RADIUS_KM,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve destination string `q` into a city boundary and/or hotel name query.
 */
export async function resolveDestination(q, deps = {}) {
  const raw = String(q || '').trim();
  if (!raw) return { city: null, hotelNameQuery: null };

  // 1. Direct city match in MongoDB CityBoundary or stored CITY_BOUNDARIES
  const dbCity = deps.findCityBoundary ? await deps.findCityBoundary(raw) : await lookupDbCityBoundary(raw);
  if (dbCity) return { city: dbCity, hotelNameQuery: null };

  const stored = findStoredCityBoundary(raw);
  if (stored) return { city: stored, hotelNameQuery: null };

  // 2. Check if query contains a trailing/embedded known city (e.g., "Marriott Pune" or "Taj in Mumbai")
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    for (let split = tokens.length - 1; split >= 1; split -= 1) {
      const candidateCity = tokens.slice(split).join(' ');
      const matched = findStoredCityBoundary(candidateCity) || (deps.findCityBoundary ? await deps.findCityBoundary(candidateCity) : null);
      if (matched) {
        const hotelPart = tokens
          .slice(0, split)
          .filter((t) => !['in', 'at', 'near'].includes(t.toLowerCase()))
          .join(' ')
          .trim();
        return { city: matched, hotelNameQuery: hotelPart || null };
      }
    }
  }

  // 3. Fallback to geocoding (unless disabled)
  const geocode = deps.geocode || defaultGeocodeCity;
  const geoCity = await geocode(raw);
  if (geoCity) return { city: geoCity, hotelNameQuery: null };

  // 4. Unresolved as a city -> treat as hotel-name query inside eligible area
  return { city: null, hotelNameQuery: raw };
}

async function defaultPartnerProvider({ mode, origin, city, maxRadiusKm }) {
  if (mongoose.connection.readyState !== 1) return [];

  const lookupStages = [
    {
      $lookup: {
        from: 'productvariants',
        localField: '_id',
        foreignField: 'product_id',
        as: 'variants',
        pipeline: [
          { $match: { status: 'active', 'stock.quantity': { $gt: 0 } } },
          {
            $project: {
              price: 1,
              enquiry_pricing: 1,
              cancellation_policy: 1,
              type_specific: 1,
              meal_type: 1,
              google_rating: 1,
              google_user_rating_count: 1,
            },
          },
        ],
      },
    },
    { $match: { 'variants.0': { $exists: true } } },
    {
      $lookup: {
        from: 'vendorstores',
        localField: 'vendor_store_id',
        foreignField: '_id',
        as: 'vendorData',
        pipeline: [{ $match: { status: 'active' } }, { $project: { _id: 1, status: 1 } }],
      },
    },
    { $match: { 'vendorData.0': { $exists: true } } },
    {
      $lookup: {
        from: 'retailcategories',
        localField: 'category',
        foreignField: '_id',
        as: 'categoryData',
        pipeline: [{ $project: { slug: 1, name: 1 } }],
      },
    },
    {
      $lookup: {
        from: 'retailsubcategories',
        localField: 'subcategory',
        foreignField: '_id',
        as: 'subcategoryData',
        pipeline: [{ $project: { slug: 1, name: 1 } }],
      },
    },
    {
      $addFields: {
        category: { $arrayElemAt: ['$categoryData', 0] },
        subcategory: { $arrayElemAt: ['$subcategoryData', 0] },
      },
    },
    { $project: { vendorData: 0, categoryData: 0, subcategoryData: 0 } },
  ];

  const seenIds = new Set();
  const docs = [];

  if (mode === 'nearby' && origin) {
    try {
      const geoRows = await Product.aggregate([
        {
          $geoNear: {
            near: { type: 'Point', coordinates: [origin.lng, origin.lat] },
            distanceField: '_geoDistanceKm',
            distanceMultiplier: 0.001,
            maxDistance: maxRadiusKm * 1000,
            spherical: true,
            key: 'location',
            query: { product_type: 'hotel_booking', status: 'active' },
          },
        },
        ...lookupStages,
        ]);
      for (const d of geoRows) {
        seenIds.add(String(d._id));
        docs.push(d);
      }
    } catch (err) {
      console.warn('[unifiedSearch] Partner $geoNear fallback:', err.message);
    }

    // Also include legacy partner docs whose coordinates were stored only on type_specific.hotel.location
    const legacyRows = await Product.aggregate([
      {
        $match: {
          product_type: 'hotel_booking',
          status: 'active',
          'location.coordinates.1': { $exists: false },
          'type_specific.hotel.location.coordinates.1': { $exists: true },
        },
      },
      ...lookupStages,
    ]);
    for (const d of legacyRows) {
      if (!seenIds.has(String(d._id))) docs.push(d);
    }
    return docs;
  }

  // Destination mode: filter in MongoDB by city boundary / city name (never by user origin radius)
  const matchOr = [];
  if (city?.bbox) {
    const { west, south, east, north } = city.bbox;
    matchOr.push({ location: { $geoWithin: { $box: [[west, south], [east, north]] } } });
    matchOr.push({ 'type_specific.hotel.location.coordinates': { $geoWithin: { $box: [[west, south], [east, north]] } } });
  }
  if (city?.name) {
    const escaped = city.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cityRe = new RegExp(`^${escaped}$`, 'i');
    matchOr.push({ city: cityRe }, { 'type_specific.hotel.location.city': cityRe });
  }

  const destMatch = {
    product_type: 'hotel_booking',
    status: 'active',
    ...(matchOr.length ? { $or: matchOr } : {}),
  };

  return Product.aggregate([{ $match: destMatch }, ...lookupStages]);
}

const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

async function runBounded(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length || 1) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function defaultNuiteeProvider({
  mode,
  origin,
  city,
  hotelNameQuery,
  maxRadiusKm,
  checkIn,
  checkOut,
  guests,
  residency,
  filterKey,
}) {
  if (!(await isSourceEnabled('nuitee'))) return { hotels: [], nuiteeAvailable: true };
  if (!readNuiteeConfig().configured) {
    const err = new Error('Nuitee API key is not configured');
    console.error('[unifiedSearch] Nuitee error:', err.message);
    return { hotels: [], nuiteeAvailable: false };
  }

  // 1. Fetch candidate hotels via Nuitee /data/hotels
  const candidateParams =
    mode === 'nearby'
      ? {
          latitude: origin.lat,
          longitude: origin.lng,
          radius: Math.round(maxRadiusKm * 1000),
          limit: 500,
        }
      : city
        ? {
            cityName: city.name,
            countryCode: city.countryCode || 'IN',
            ...(hotelNameQuery ? { hotelName: hotelNameQuery } : {}),
            limit: 500,
          }
        : {
            latitude: origin.lat,
            longitude: origin.lng,
            radius: Math.round(maxRadiusKm * 1000),
            ...(hotelNameQuery ? { hotelName: hotelNameQuery } : {}),
            limit: 500,
          };

  const candKey = `nuitee:cand:${mode}:${city?.slug || `${origin.lat.toFixed(5)},${origin.lng.toFixed(5)}`}:${maxRadiusKm}:${hotelNameQuery || ''}`;
  let candidates = [];
  try {
    candidates = await cached(candKey, NUITEE_CANDIDATE_TTL_MS, async () => {
      const { data } = await nuiteeRatesClient.get('/data/hotels', {
        params: candidateParams,
        timeout: NUITEE_RATES_TIMEOUT_MS,
      });
      let rows = Array.isArray(data?.data) ? data.data : [];
      // If cityName returned nothing and city has coordinates, fall back to Nuitee geo lookup around city center
      if (!rows.length && mode === 'destination' && city?.center) {
        const geoRes = await nuiteeRatesClient.get('/data/hotels', {
          params: {
            latitude: city.center.lat,
            longitude: city.center.lng,
            radius: Math.round((city.radiusKm || DEFAULT_RADIUS_KM) * 1000),
            limit: 500,
          },
          timeout: NUITEE_RATES_TIMEOUT_MS,
        });
        rows = Array.isArray(geoRes.data?.data) ? geoRes.data.data : [];
      }
      return rows;
    });
  } catch (err) {
    console.error('[unifiedSearch] Nuitee /data/hotels failed:', err.message);
    return { hotels: [], nuiteeAvailable: false };
  }

  // Filter candidates to eligible boundary/name and sort nearest-first from ordering origin before capping
  const eligibleCandidates = candidates
    .map((c) => {
      const lat = Number(c?.location?.latitude ?? c?.latitude);
      const lng = Number(c?.location?.longitude ?? c?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
      if (mode === 'destination' && city && !isInsideCityBoundary({ lat, lng }, city)) return null;
      const dist = haversineKm(origin, { lat, lng });
      if (mode === 'nearby' && (dist == null || dist > maxRadiusKm)) return null;
      return { raw: c, id: String(c.id ?? c.hotelId), dist: dist ?? Infinity };
    })
    .filter(Boolean)
    .sort((a, b) => a.dist - b.dist);

  if (!eligibleCandidates.length) {
    return { hotels: [], nuiteeAvailable: true };
  }

  const candidateById = new Map(eligibleCandidates.map((c) => [c.id, c.raw]));
  const hotelIds = eligibleCandidates.map((c) => c.id);

  // 2. Fetch live rates in batches with 60-120s cache keyed by rounded lat/lng + dates + guests + filters
  const roundedOrigin = `${origin.lat.toFixed(5)},${origin.lng.toFixed(5)}`;
  const areaKey = mode === 'destination' ? `dest:${city?.slug || hotelNameQuery}` : `near:${maxRadiusKm}`;
  const ratesKey = `nuitee:rates:${roundedOrigin}:${areaKey}:${checkIn}:${checkOut}:${JSON.stringify(guests)}:${residency}:${filterKey}:${maxRadiusKm}:${hotelIds.join(",")}`;

  let ratePayload;
  try {
    ratePayload = await cached(ratesKey, NUITEE_RATES_TTL_MS, async () => {
      const batches = chunk(hotelIds, NUITEE_RATE_BATCH_SIZE);
      let failedBatches = 0;
      const rateRows = [];
      const hotelContent = [];

      const outcomes = await runBounded(batches, NUITEE_BATCH_CONCURRENCY, async (batch) => {
        try {
          const { data } = await nuiteeRatesClient.post(
            '/hotels/rates',
            {
              checkin: checkIn,
              checkout: checkOut,
              currency: 'INR',
              guestNationality: residency,
              occupancies: guests,
              hotelIds: batch,
              includeHotelData: true,
              roomMapping: false,
              maxRatesPerHotel: guests.length,
              timeout: 5,
            },
            { timeout: NUITEE_RATES_TIMEOUT_MS }
          );
          return data || { data: [], hotels: [] };
        } catch (err) {
          failedBatches += 1;
          console.error('[unifiedSearch] Nuitee rates batch failed:', err.message);
          return null;
        }
      });

      for (const out of outcomes) {
        if (!out) continue;
        if (Array.isArray(out.data)) rateRows.push(...out.data);
        if (Array.isArray(out.hotels)) hotelContent.push(...out.hotels);
      }

      if (failedBatches === batches.length) {
        const allFailed = new Error('All Nuitee rate batches failed');
        allFailed.nuiteeUnavailable = true;
        throw allFailed;
      }

      return { rateRows, hotelContent, partialFailure: failedBatches > 0 };
    });
  } catch (err) {
    console.error('[unifiedSearch] Nuitee /hotels/rates failed:', err.message);
    return { hotels: [], nuiteeAvailable: false };
  }

  const contentMap = new Map(candidateById);
  for (const h of ratePayload.hotelContent || []) {
    const id = h?.id ?? h?.hotelId;
    if (id != null) {
      const prev = contentMap.get(String(id)) || {};
      contentMap.set(String(id), { ...prev, ...h });
    }
  }

  const rateById = new Map();
  for (const r of ratePayload.rateRows || []) {
    if (r?.hotelId != null) rateById.set(String(r.hotelId), r);
  }

  // Map every available hotel returned by /hotels/rates (with metadata from /data/hotels)
  const normalized = [];
  for (const [id, rateEntry] of rateById.entries()) {
    const meta = contentMap.get(id);
    if (!meta) continue;
    normalized.push({ meta, rateEntry });
  }

  return { hotels: normalized, nuiteeAvailable: !ratePayload.partialFailure && candidates.length < 500 };
}

function matchesFilters(hotel, parsed, hotelNameQuery) {
  if (parsed.category && !kindMatches(parsed.category, hotel.category)) return false;

  if (hotelNameQuery) {
    const qNorm = normalizeTokens(hotelNameQuery);
    const hNorm = String(hotel.name || '')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase();
    if (!(qNorm.length ? qNorm.every((tok) => hNorm.includes(tok)) : hNorm.includes(String(hotelNameQuery).toLowerCase()))) return false;
  }

  if (parsed.minPrice != null) {
    if (!hasValidPrice(hotel) || hotel.price < parsed.minPrice) return false;
  }
  if (parsed.maxPrice != null) {
    if (!hasValidPrice(hotel) || hotel.price > parsed.maxPrice) return false;
  }

  const f = parsed.filters;
  for (const k of ['pet', 'family', 'couple']) if (f[k] && !facility(hotel,k)) return false;
  // null NEVER matches a truthy filter
  if (f.freeCancellation && hotel.freeCancellation !== true) return false;
  if (f.payAtHotel && hotel.payAtHotel !== true) return false;
  if (f.breakfastIncluded && hotel.breakfastIncluded !== true) return false;
  if (f.pool && hotel.pool !== true) return false;
  if (f.parking && hotel.parking !== true) return false;
  if (f.wifi && hotel.wifi !== true) return false;
  if (f.ac && hotel.ac !== true) return false;

  if (f.starRatings.length && !f.starRatings.includes(Math.round(hotel.starRating || 0))) {
    return false;
  }
  if (f.minRating != null && (hotel.rating == null || hotel.rating < f.minRating)) {
    return false;
  }
  return true;
}

function median(numbers) {
  if (!numbers.length) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function sortHotels(items, sort = 'nearest') {
  const cmpId = (a, b) => String(a.id).localeCompare(String(b.id));

  if (sort === 'price_asc' || sort === 'price_desc') {
    const priced = items.filter(hasValidPrice);
    return [...priced].sort((a, b) => {
      const diff = sort === 'price_asc' ? a.price - b.price : b.price - a.price;
      if (diff !== 0) return diff;
      const distDiff = (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
      if (distDiff !== 0) return distDiff;
      return cmpId(a, b);
    });
  }

  if (sort === 'rating') {
    return [...items].sort((a, b) => {
      const rDiff = (b.rating ?? -1) - (a.rating ?? -1);
      if (rDiff !== 0) return rDiff;
      const distDiff = (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
      if (distDiff !== 0) return distDiff;
      return cmpId(a, b);
    });
  }

  // Default: nearest (distanceKm asc, rating desc, price asc, id asc)
  return [...items].sort((a, b) => {
    const distDiff = (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
    if (distDiff !== 0) return distDiff;
    const rDiff = (b.rating ?? -1) - (a.rating ?? -1);
    if (rDiff !== 0) return rDiff;
    const pA = hasValidPrice(a) ? a.price : Infinity;
    const pB = hasValidPrice(b) ? b.price : Infinity;
    if (pA !== pB) return pA - pB;
    return cmpId(a, b);
  });
}

export function computePreFilterStats(geoRestricted = []) {
  const prices = geoRestricted.filter(hasValidPrice).map((h) => h.price);
  const priceRange = prices.length
    ? { min: Math.min(...prices), max: Math.max(...prices) }
    : { min: null, max: null };

  const categories = {};
  const starRatings = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const sources = { partner: 0, nuitee: 0, fxport: 0, duffel: 0, ratehawk: 0, hotelbeds: 0 };
  let freeCancellation = 0;
  let payAtHotel = 0;
  let breakfastIncluded = 0;
  let pool = 0;
  let parking = 0;
  let wifi = 0;
  let ac = 0;

  for (const h of geoRestricted) {
    if (h.category) categories[h.category] = (categories[h.category] || 0) + 1;
    const s = Math.round(h.starRating || 0);
    if (s >= 1 && s <= 5) starRatings[s] += 1;
    if (h.source) sources[h.source] = (sources[h.source] || 0) + 1;
    if (h.freeCancellation === true) freeCancellation += 1;
    if (h.payAtHotel === true) payAtHotel += 1;
    if (h.breakfastIncluded === true) breakfastIncluded += 1;
    if (h.pool === true) pool += 1;
    if (h.parking === true) parking += 1;
    if (h.wifi === true) wifi += 1;
    if (h.ac === true) ac += 1;
  }

  return {
    priceRange,
    facets: {
      categories,
      starRatings,
      freeCancellation,
      payAtHotel,
      breakfastIncluded,
      pool,
      parking,
      wifi,
      ac,
      sources,
      total: geoRestricted.length,
    },
  };
}

function buildRadiusSteps(requestedRadiusKm) {
  return requestedRadiusKm ? [requestedRadiusKm] : EXPAND_LADDER_KM;
}

/**
 * ONE unified search & ranking service function for ALL hotel listings,
 * nearby searches, destination searches, categories, filters, and sorts.
 */
function mapFxPortHotelToNormalized(h) {
  const lat = Number(h?.lat ?? h?.latitude);
  const lng = Number(h?.lng ?? h?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  const name = h?.hotelName ? String(h.hotelName).trim() : null;
  if (!name) return null;
  const amenities = Array.isArray(h?.amenities) ? h.amenities.map(String).filter(Boolean) : [];
  const flags = extractAmenityFlags(amenities);
  const price = h?.priceConverted !== false && h?.price != null && Number(h.price) > 0 ? Math.round(Number(h.price)) : null;
  const rawRating = Number(h?.guestRating ?? h?.rating);
  const rating = Number.isFinite(rawRating) && rawRating > 0 ? Math.round(rawRating * 10) / 10 : null;
  return {
    id: String(h.id),
    name,
    category: guessKind(name, h.propertyType || h.type || ''),
    location: { type: 'Point', coordinates: [lng, lat] },
    city: h.city || null,
    price,
    mrp: null,
    rating,
    reviewCount: Number.isFinite(Number(h?.reviewCount)) ? Number(h.reviewCount) : null,
    starRating: Number.isFinite(Number(h?.starRating)) && Number(h.starRating) > 0 ? Number(h.starRating) : null,
    freeCancellation: typeof h?.freeCancellation === 'boolean' ? h.freeCancellation : null,
    payAtHotel: null,
    breakfastIncluded: typeof h?.hasBreakfast === 'boolean' ? h.hasBreakfast : null,
    ...flags,
    amenities,
    isPartner: false,
    source: 'fxport',
    image: h.image || null,
    address: h.address || h.city || null,
  };
}

async function defaultFxPortProvider({ mode, origin, city, hotelNameQuery, maxRadiusKm, checkIn, checkOut, guests, residency }) {
  if (!(await isSourceEnabled('fxport').catch(() => false))) return [];
  const target = mode === 'destination' && city?.center ? city.center : origin;
  const radius = maxRadiusKm;
  const key = `fx:${mode}:${target.lat.toFixed(5)},${target.lng.toFixed(5)}:${radius}:${checkIn}:${checkOut}:${JSON.stringify(guests)}:${hotelNameQuery || ''}`;
  try {
    const r = await cached(key, NUITEE_RATES_TTL_MS, () =>
      searchFxPort({
        latitude: target.lat, longitude: target.lng, radius,
        checkin: checkIn,
        checkout: checkOut,
        guests,
        residency: residency.toLowerCase(),
      })
    );
    return (r?.hotels || []).map(mapFxPortHotelToNormalized).filter(Boolean);
  } catch (err) {
    console.error('[unifiedSearch] FX-Port query failed:', err.message);
    throw err;
  }
}

async function defaultDuffelProvider({ mode, origin, city, maxRadiusKm, checkIn, checkOut, guests }) {
  if (!process.env.DUFFEL_ACCESS_TOKEN || !(await isSourceEnabled('duffel').catch(() => false))) return [];
  const target = mode === 'destination' && city?.center ? city.center : origin;
  const rawRadius = maxRadiusKm;
  // Duffel Stays API enforces location.radius <= 100 km
  const radius = Math.min(100, Math.max(1, Number(rawRadius) || DEFAULT_RADIUS_KM));
  const nights = Math.max(1, Math.round((new Date(checkOut) - new Date(checkIn)) / 86400000));
  const duffelGuests = guests.flatMap((r) => [
    ...Array.from({ length: r.adults }, () => ({ type: 'adult' })),
    ...(r.children || []).map((age) => ({ type: 'child', age })),
  ]);
  const key = `du:${target.lat.toFixed(5)},${target.lng.toFixed(5)}:${radius}:${checkIn}:${checkOut}:${JSON.stringify(guests)}`;
  try {
    const results = await cached(key, NUITEE_RATES_TTL_MS, () =>
      duffelCall('POST', '/stays/search', {
        check_in_date: checkIn,
        check_out_date: checkOut,
        rooms: guests.length,
        guests: duffelGuests,
        location: { radius, geographic_coordinates: { latitude: target.lat, longitude: target.lng } },
      }).then((d) => d.results || [])
    );
    return results
      .map((r) => {
        const a = r.accommodation || {};
        const g = a.location?.geographic_coordinates || {};
        const lat = Number(g.latitude);
        const lng = Number(g.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || !a.name) return null;
        put(`du:sr:${a.id}:${checkIn}:${checkOut}:${JSON.stringify(guests)}`, r.id, 25 * 60e3);
        const total = applyMarkup(
          r.cheapest_rate_currency === 'INR'
            ? Number(r.cheapest_rate_total_amount)
            : convertToINR(Number(r.cheapest_rate_total_amount), r.cheapest_rate_currency)
        );
        const amenities = (a.amenities || []).map((x) => x.description || x.type).filter(Boolean);
        return {
          id: String(a.id),
          name: String(a.name).trim(),
          category: stayKind(a.type || '', a.name),
          location: { type: 'Point', coordinates: [lng, lat] },
          city: a.location?.address?.city_name || null,
          price: total > 0 ? Math.round(total / nights) : null,
          mrp: null,
          rating: a.review_score ? Math.round(Number(a.review_score) * 10) / 10 : null,
          reviewCount: null,
          starRating: a.rating || null,
          freeCancellation: null,
          payAtHotel: null,
          breakfastIncluded: null,
          ...extractAmenityFlags(amenities),
          amenities,
          isPartner: false,
          source: 'duffel',
          image: a.photos?.[0]?.url || null,
          address: a.location?.address?.line_one || a.location?.address?.city_name || null,
        };
      })
      .filter(Boolean);
  } catch (err) {
    console.error('[unifiedSearch] Duffel query failed:', err.message);
    throw err;
  }
}

async function defaultRatehawkProvider({ mode, origin, city, maxRadiusKm, checkIn, checkOut, guests, residency }) {
  if (mongoose.connection.readyState !== 1 || !(await isSourceEnabled('ratehawk').catch(() => false))) return [];
  const target = mode === 'destination' && city?.center ? city.center : origin;
  const radius = maxRadiusKm;
  try {
    const r = await fetchBoundedRatehawkLiveHotels({
      lat: target.lat,
      lng: target.lng,
      radiusKm: radius,
      skip: 0,
      targetLimit: 40,
      maxBatches: 2,
      searchParams: { checkin: checkIn, checkout: checkOut, guests, residency: residency.toLowerCase() },
    });
    return (r?.hotels || [])
      .map((item) => {
        const lat = Number(item.latitude);
        const lng = Number(item.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || !item.name) return null;
        const gRating = Number(item.google_rating);
        return {
          id: String(item.hid),
          name: String(item.name).trim(),
          category: stayKind(item.kind || '', item.name),
          location: { type: 'Point', coordinates: [lng, lat] },
          city: item.city || null,
          price: item.price != null && Number(item.price) > 0 ? Math.round(Number(item.price)) : null,
          mrp: null,
          rating: Number.isFinite(gRating) && gRating > 0 ? Math.round(gRating * 20) / 10 : null,
          reviewCount: item.google_user_rating_count ?? null,
          starRating: item.starRating ?? null,
          freeCancellation: null,
          payAtHotel: null,
          breakfastIncluded: null,
          pool: null,
          parking: null,
          wifi: null,
          ac: null,
          amenities: [],
          isPartner: false,
          source: 'ratehawk',
          image: null,
          address: item.city || null,
        };
      })
      .filter(Boolean);
  } catch (err) {
    console.error('[unifiedSearch] RateHawk query failed:', err.message);
    throw err;
  }
}

// Hotelbeds uses its synchronized local catalogue for geo candidates, then live rates.
async function defaultHotelbedsProvider({ origin, maxRadiusKm, checkIn, checkOut, guests, residency }) {
  if (!(await isSourceEnabled('hotelbeds'))) return [];
  if (mongoose.connection.readyState !== 1) throw new Error('Hotelbeds catalogue unavailable');
  const docs = await HotelbedsStaticHotel.find({ location: { $nearSphere: { $geometry: { type: 'Point', coordinates: [origin.lng, origin.lat] }, $maxDistance: maxRadiusKm * 1000 } } }).select('hotelCode hotelName city address location starRating accommodationTypeCode').lean();
  const byCode = new Map(docs.map(d => [String(d.hotelCode), d]));
  const params = { checkin: checkIn, checkout: checkOut, guests, residency };
  const batches = chunk([...byCode.keys()], 100);
  const rows = await runBounded(batches, 2, async (codes) => {
    const data = await searchAvailability(codes, params);
    const images = await findThumbnailPathsByCodes(codes);
    return mapHotelbedsSearchResults(data, params, images);
  });
  return rows.flat().filter(h => h.price > 0 && byCode.has(String(h.id))).map(h => {
    const d = byCode.get(String(h.id));
    return { id: String(h.id), source: 'hotelbeds', name: h.hotelName || d.hotelName, city: d.city, address: d.address, location: d.location, category: guessKind(d.hotelName, d.accommodationTypeCode), price: h.price, image: h.image, starRating: h.starRating || d.starRating, breakfastIncluded: h.hasBreakfast, isPartner: false, amenities: [] };
  });
}

export async function searchHotels(rawParams = {}, deps = {}) {
  const parsed = parseSearchParams(rawParams);
  const extraName = String(rawParams.name || '').trim().toLowerCase();

  let city = null;
  let hotelNameQuery = null;
  if (parsed.mode === 'destination') {
    const resolved = await resolveDestination(parsed.q, deps);
    city = resolved.city;
    hotelNameQuery = resolved.hotelNameQuery;
  }

  // Ordering origin is ALWAYS the user's lat/lng when available;
  // in destination mode without user coordinates, fall back to city center.
  let origin = city?.center || parsed.userLocation;
  let originType = city?.center ? 'city_center' : 'user';
  if (!origin) {
    if (parsed.mode === 'destination' && city?.center) {
      origin = { lat: city.center.lat, lng: city.center.lng };
      originType = 'city_center';
    } else {
      throw new SearchError(
        'User lat and lng are required when destination city cannot be resolved',
        'LOCATION_REQUIRED',
        400
      );
    }
  }

  const radiusSteps = buildRadiusSteps(parsed.radiusKm);
  const maxRadiusKm = radiusSteps[0];

  const filterKey = JSON.stringify({
    cat: parsed.category,
    f: parsed.filters,
    minP: parsed.minPrice,
    maxP: parsed.maxPrice,
  });

  const partnerProvider = deps.partnerProvider || defaultPartnerProvider;
  const nuiteeProvider = deps.nuiteeProvider || defaultNuiteeProvider;
  const isMockedTest = Boolean(deps.partnerProvider || deps.nuiteeProvider);
  const fxportProvider = deps.fxportProvider || (isMockedTest ? async () => [] : defaultFxPortProvider);
  const duffelProvider = deps.duffelProvider || (isMockedTest ? async () => [] : defaultDuffelProvider);
  const ratehawkProvider = deps.ratehawkProvider || (isMockedTest ? async () => [] : defaultRatehawkProvider);

  const hotelbedsProvider = deps.hotelbedsProvider || (isMockedTest ? async () => [] : defaultHotelbedsProvider);
  const queryCtx = {
    mode: parsed.mode,
    origin,
    city,
    hotelNameQuery,
    maxRadiusKm,
    checkIn: parsed.checkIn,
    checkOut: parsed.checkOut,
    guests: parsed.guests,
    residency: parsed.residency,
    filterKey,
  };

  const failedSources = [];
  const [partnerResult, nuiteeResult, fxportResult, duffelResult, ratehawkResult, hotelbedsResult] = await Promise.all([
    Promise.resolve()
      .then(() => partnerProvider(queryCtx))
      .catch((err) => {
        console.error('[unifiedSearch] Partner query failed:', err.message);
        failedSources.push('partner');
        return [];
      }),
    Promise.resolve()
      .then(() => nuiteeProvider(queryCtx))
      .catch((err) => {
        console.error('[unifiedSearch] Nuitee provider failed:', err.message);
        failedSources.push('nuitee');
        return { hotels: [], nuiteeAvailable: false };
      }),
    Promise.resolve()
      .then(() => fxportProvider(queryCtx))
      .catch((err) => {
        console.error('[unifiedSearch] FX-Port provider failed:', err.message);
        failedSources.push('fxport');
        return [];
      }),
    Promise.resolve()
      .then(() => duffelProvider(queryCtx))
      .catch((err) => {
        console.error('[unifiedSearch] Duffel provider failed:', err.message);
        failedSources.push('duffel');
        return [];
      }),
    Promise.resolve()
      .then(() => ratehawkProvider(queryCtx))
      .catch((err) => {
        console.error('[unifiedSearch] RateHawk provider failed:', err.message);
        failedSources.push('ratehawk');
        return [];
      }),
    Promise.resolve().then(() => hotelbedsProvider(queryCtx)).catch(err => { console.error('[unifiedSearch] Hotelbeds failed:', err.message); failedSources.push('hotelbeds'); return []; }),
  ]);

  const rawPartners = Array.isArray(partnerResult) ? partnerResult : [];
  const rawNuiteeRows = Array.isArray(nuiteeResult?.hotels) ? nuiteeResult.hotels : [];
  const nuiteeAvailable = nuiteeResult?.nuiteeAvailable !== false;

  // Normalize all sources into the single canonical schema
  const normalizedPartners = rawPartners
    .map((p) => (p?.source === 'partner' && p?.location?.coordinates ? p : mapPartnerProductToNormalized(p)))
    .filter(Boolean);

  const normalizedNuitee = rawNuiteeRows
    .map((entry) => {
      if (entry?.source === 'nuitee' && entry?.location?.coordinates) return entry;
      const meta = entry?.meta || entry?.hotelData || entry;
      const rateEntry = entry?.rateEntry || entry?.rates || null;
      return mapNuiteeHotelToNormalized(meta, rateEntry, parsed);
    })
    .filter(Boolean);

  const normalizedExtras = [
    ...(Array.isArray(fxportResult) ? fxportResult : []),
    ...(Array.isArray(duffelResult) ? duffelResult : []),
    ...(Array.isArray(ratehawkResult) ? ratehawkResult : []),
    ...(Array.isArray(hotelbedsResult) ? hotelbedsResult : []),
  ].filter((h) => h?.location?.coordinates?.length >= 2);

  // Merge & deduplicate across all sources
  const candidates = [...normalizedPartners, ...normalizedNuitee, ...normalizedExtras];
  // Category selection must precede deduplication: a cheaper conflicting supplier label
  // must not remove a matching property from the selected category.
  const merged = deduplicateAndMerge(candidates.filter(h => (!parsed.category || kindMatches(parsed.category, h.category)) && matchesPurpose(h, parsed.purpose) && (!parsed.purpose || hasValidPrice(h))));

  // Compute distanceKm from the ordering origin (ALWAYS user's lat/lng when provided)
  const withDistances = merged
    .map((hotel) => {
      const dist = haversineKm(origin, hotel.location);
      return {
        ...hotel,
        distanceKm: dist,
      };
    })
    .filter((hotel) => hotel.distanceKm != null);

  const radiusUsedKm = radiusSteps[0];
  const geoRestricted = withDistances.filter((h) => h.distanceKm <= radiusUsedKm && (!city || isInsideCityBoundary(h.location, city)));

  // Pre-filter stats from the merged, geo-restricted set
  const { priceRange, facets } = computePreFilterStats(geoRestricted);

  // Filter merged list -> deterministic sort -> paginate
  const filtered = geoRestricted.filter((h) => matchesFilters(h, parsed, hotelNameQuery) && (!extraName || String(h.name || '').toLowerCase().includes(extraName)));
  // Expand only automatic nearby searches, never an explicit radius or named destination.
  // A fixed threshold keeps the selected area consistent across pagination and sorts.
  if (parsed.mode === 'nearby' && !parsed.radiusKm && !extraName && !failedSources.length && nuiteeAvailable && filtered.length < MIN_RESULTS_BEFORE_EXPAND) {
    for (const radius of radiusSteps.slice(1)) {
      const expanded = await searchHotels({ ...rawParams, radiusKm: radius }, deps);
      if (expanded.partial) return { ...expanded, autoExpanded: true, initialRadiusKm: DEFAULT_RADIUS_KM };
      if (expanded.total >= MIN_RESULTS_BEFORE_EXPAND || radius === radiusSteps.at(-1)) {
        return { ...expanded, autoExpanded: true, initialRadiusKm: DEFAULT_RADIUS_KM };
      }
    }
  }
  const sorted = sortHotels(filtered, parsed.sort);

  const total = sorted.length;
  const start = (parsed.page - 1) * parsed.limit;
  const results = sorted.slice(start, start + parsed.limit);

  return {
    results,
    total,
    page: parsed.page,
    limit: parsed.limit,
    originType,
    radiusUsedKm,
    priceRange,
    facets,
    nuiteeAvailable,
    failedSources,
    partial: failedSources.length > 0 || !nuiteeAvailable,
  };
}
