import { AppError } from '../lib/inner.js';
import { ctxFrom, list } from './discovery.js';
const fail = m => { throw new AppError(m,400); };
export async function recommend(b) {
 const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
 const {lat,lng}=b.point||{}; const guests=Number(b.people), rooms=Number(b.rooms), budget=Number(b.budget), radius=Number(b.radius);
 if (![lat,lng].every(Number.isFinite)||lat<6||lat>38||lng<68||lng>98) fail('Select an Indian location.');
 if(!Number.isInteger(guests)||guests<1||guests>50||!Number.isInteger(rooms)||rooms<1||rooms>guests||rooms>20||!Number.isFinite(budget)||budget<=0||!Number.isFinite(radius)||radius<1||radius>350) fail('Check guests, rooms, budget and distance.');
 const date=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString().slice(0,10)===x;
 if(!date(b.date)||!date(b.checkout)||b.date<today||b.checkout<=b.date) fail('Select valid dates.');
 if(b.date!==today) return {future:true,items:[]};
 const nights=(Date.parse(b.checkout)-Date.parse(b.date))/86400000;
 if(nights>30) fail('Maximum stay is 30 nights.');
 const occupancies=Array.from({length:rooms},(_,i)=>({adults:Math.floor(guests/rooms)+(i<guests%rooms?1:0),children:[]}));
 const prefs=Array.isArray(b.preferences)?b.preferences:[];
 const filters=prefs.filter(x=>['pool','parking','wifi','bf'].includes(x)).join(',');
 const ctx=ctxFrom({lat,lng,checkin:b.date,checkout:b.checkout,occupancies});
 const data=await list(ctx,{maxKm:radius,maxPrice:budget/nights,filters,starList:b.category==='Luxury'?'5':undefined,sort:'nearest',size:20,offset:Math.max(0,Number(b.offset)||0)});
 return {...data,items:data.items.filter(h=>h.liveDeal&&Number(h.price)>0&&h.price*nights<=budget&&Number.isFinite(h.distanceKm)&&h.distanceKm<=radius).map(h=>({...h,matchReasons:['Within selected distance','Listed rate within budget',...(b.category==='Luxury'?['Five-star search filter']:[])],estimatedStay:h.price*nights,estimatedPerPerson:Math.ceil(h.price*nights/guests)}))};
}
