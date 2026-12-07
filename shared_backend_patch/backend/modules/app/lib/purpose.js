// Positive supplier evidence only; unknown and explicitly prohibited facilities do not qualify.
export const PURPOSES = new Set(['business','family','group','roadtrip','pet-friendly','special']);
const patterns = {
 wifi: /^(?:(?:free|high.speed|complimentary) )?(?:wi[ -]?fi|wireless internet)(?: access| available| in .*| throughout.*)?$/i,
 parking: /^(?:(?:free|private|public|onsite|on.site|valet|paid|secure) )?parking(?: available| on site| garage)?$/i,
 family: /^(?:family rooms?|family suites?|family friendly|child friendly|children welcome|kids club|children.s playground)$/i,
 pet: /^(?:pet friendly|pets allowed(?: on request)?|pets welcome|dogs allowed|pets permitted)$/i,
 couple: /^(?:couple friendly|unmarried couples allowed|couples welcome)$/i,
};
export function facility(h, key) {
 const labels = (Array.isArray(h.amenities) ? h.amenities : []).map(x => String(x).trim().replace(/[-_]/g,' '));
 const denied = {pet:/no pets|pets not allowed|pets prohibited|not pet friendly/i,couple:/unmarried couples not allowed|no unmarried couples/i,family:/adults only|children not allowed/i,wifi:/no wi.?fi|no internet/i,parking:/no parking|parking not available/i};
 if (labels.some(x=>denied[key]?.test(x)) || h[key] === false) return false;
 return h[key] === true || labels.some(x=>patterns[key]?.test(x));
}
export function matchesPurpose(h, purpose) {
 if (!purpose) return true;
 switch(purpose) {
 case 'business': return h.category === 'hotel' && facility(h,'wifi');
 case 'family': return facility(h,'family');
 case 'group': return ['villa','luxury-villa','resort'].includes(h.category) || facility(h,'family');
 case 'roadtrip': return facility(h,'parking');
 case 'pet-friendly': return facility(h,'pet');
 case 'special': return facility(h,'couple');
 default: return false;
 }
}
