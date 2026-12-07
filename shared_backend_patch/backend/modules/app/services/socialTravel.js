import mongoose from 'mongoose';
import {randomBytes,createHash} from 'node:crypto';
import {AppError} from '../lib/inner.js';
import {recommend} from './travelDiscovery.js';
const db=()=>mongoose.connection.collection('web_social_trips');
const fail=(m,s=400)=>{throw new AppError(m,s)};
const str=(v,n=200)=>String(v??'').trim().slice(0,n);
const uid=u=>String(u._id), name=u=>str(u.firstName||u.userName||'Guest',80);
const oid=id=>{if(!/^[a-f0-9]{24}$/i.test(id))fail('Trip not found',404);return new mongoose.Types.ObjectId(id)};
const hash=t=>createHash('sha256').update(t).digest('hex');
const token=()=>randomBytes(32).toString('hex');
const member=(id,u)=>({_id:oid(id),'members.id':uid(u)});
const safe=t=>{const {inviteHash,...rest}=t;return {...rest,id:String(t._id)}};
async function read(id,u){const t=await db().findOne(member(id,u));if(!t)fail('Trip not found or access denied',404);return t;}
async function change(id,u,filter,update){const r=await db().updateOne({...member(id,u),...filter},update);if(!r.matchedCount)fail('Action unavailable or access denied',409);return safe(await read(id,u));}
export async function create(b,u){const title=str(b.title,80), category=str(b.category,80);if(!title||!category)fail('Trip name and experience required');const results=await recommend(b);const p=b.hotelId?results.items.find(x=>x.hotelId===b.hotelId):null;if(b.hotelId&&!p)fail('Stay changed. Search again.');if(!results.future&&!p)fail('Select a matching stay first.');const invite=token();const doc={title,category,origin:str(b.origin),destination:str(p?.city||b.destination||b.origin),date:b.date,checkout:b.checkout,people:Number(b.people),rooms:Number(b.rooms),budget:Number(b.budget),preferences:(Array.isArray(b.preferences)?b.preferences:[]).slice(0,20).map(x=>str(x,80)),notes:str(b.notes,600),who:str(b.who,80),surprise:!!b.surprise,owner:uid(u),members:[{id:uid(u),name:name(u),rsvp:'yes'}],searchPoint:b.point,radius:Number(b.radius),stay:p||null,votes:[],messages:[],inviteHash:hash(invite),createdAt:new Date(),status:'planning'};const r=await db().insertOne(doc);return {...safe({...doc,_id:r.insertedId}),invite};}
export async function mine(u){return (await db().find({'members.id':uid(u)},{projection:{messages:0,inviteHash:0}}).sort({createdAt:-1}).limit(100).toArray()).map(safe)}
export async function get(id,u){return safe(await read(id,u))}
export async function preview(id,t){if(!/^[a-f0-9]{64}$/.test(t||''))fail('Invalid invitation',404);const d=await db().findOne({_id:oid(id),inviteHash:hash(t),status:'planning'});if(!d)fail('Invitation expired or revoked',404);return {title:d.surprise?'Private celebration':d.title,category:d.surprise?'Private trip':d.category,date:d.date,checkout:d.checkout,destination:d.surprise?null:d.destination,people:d.people};}
export async function join(id,t,u){await preview(id,t);const key={_id:oid(id),inviteHash:hash(t),status:'planning'};const r=await db().updateOne({...key,'members.id':{$ne:uid(u)},$expr:{$lt:[{$size:'$members'},'$people']}},{$push:{members:{id:uid(u),name:name(u),rsvp:'yes'},messages:{$each:[{id:token().slice(0,24),system:true,text:name(u)+' joined the trip!',at:new Date()}],$slice:-500}}});if(!r.modifiedCount&&!await db().findOne({...key,'members.id':uid(u)}))fail('Trip full or invitation revoked',409);return get(id,u);}
export async function invite(id,u){const t=token();await change(id,u,{owner:uid(u),status:'planning'},{$set:{inviteHash:hash(t)}});return {invite:t};}
export async function message(id,b,u){const text=str(b.text,1000);if(!text)fail('Enter a message');return change(id,u,{status:'planning'},{$push:{messages:{$each:[{id:token().slice(0,24),by:uid(u),name:name(u),text,at:new Date()}],$slice:-500}}});}
export async function vote(id,b,u){if(!['yes','other'].includes(b.vote))fail('Invalid vote');return change(id,u,{status:'planning','stay.hotelId':b.hotelId},{$set:{['voteBy.'+uid(u)]:b.vote}});}
export async function rsvp(id,b,u){if(!['yes','maybe','no'].includes(b.rsvp))fail('Invalid response');return change(id,u,{},{$set:{'members.$.rsvp':b.rsvp}});}
export async function remove(id,b,u){const target=str(b.member,24);if(!/^[a-f0-9]{24}$/i.test(target))fail('Invalid member');if(target===uid(u))fail('Organiser cannot remove themselves');return change(id,u,{owner:uid(u)},{$pull:{members:{id:target}},$unset:{['voteBy.'+target]:''}});}
export async function leave(id,u){const r=await db().updateOne({...member(id,u),owner:{$ne:uid(u)}},{$pull:{members:{id:uid(u)}},$unset:{['voteBy.'+uid(u)]:''}});if(!r.matchedCount)fail('Organiser cannot leave or trip unavailable',409);return {ok:true};}

export async function options(id,b,u){const t=await read(id,u);return recommend({...t,point:t.searchPoint,date:b.date||t.date,checkout:b.checkout||t.checkout,offset:b.offset||0});}
export async function shortlist(id,b,u){const t=await read(id,u);if(t.owner!==uid(u))fail('Only organiser can select a stay',403);const date=b.date||t.date,checkout=b.checkout||t.checkout;const results=await options(id,b,u);const p=results.items.find(x=>x.hotelId===b.hotelId);if(!p)fail('Stay no longer available. Search again.');return change(id,u,{owner:uid(u),status:'planning'},{$set:{stay:p,destination:p.city||t.destination,date,checkout,voteBy:{}},$push:{messages:{$each:[{id:token().slice(0,24),system:true,text:name(u)+' shortlisted '+p.name,at:new Date()}],$slice:-500}}});}
