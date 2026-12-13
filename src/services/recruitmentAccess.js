import {assert,text,normalizeIdentity} from './recruitmentRules.js';
import {validPassword} from './recruitmentPasswords.js';
// Missing access type on older campaigns intentionally means public.
export const accessType=l=>l.data.accessType||'PUBLIC';
export const privateAllowed=(l,a)=>accessType(l)==='PUBLIC'||!!(a?.data?.privateInvite&&!a.data.inviteRevoked);
export const campaignAccess=v=>{assert(['PUBLIC','PRIVATE'].includes(v),'Select Public or Private');return v;};
export function inviteFields(b,requirePassword=true){const name=text(b?.name),email=typeof b?.email==='string'?b.email.trim():'';assert(name,'Enter applicant name');assert(email.length<=254&&/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email),'Enter one valid email address');const identity=normalizeIdentity(email);assert((!requirePassword&&(b.password===undefined||b.password===''))||validPassword(b.password),'Password must contain 8–128 characters');return {name,identity,password:b.password};}
export const privateOtpPurposeAllowed=(l,purpose)=>accessType(l)==='PRIVATE'?['PRIVATE','RESET'].includes(purpose):purpose!=='PRIVATE';
