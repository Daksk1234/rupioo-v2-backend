import {randomBytes,scrypt as derive,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
const scrypt=promisify(derive);
export const validPassword=p=>typeof p==='string'&&p.length>=8&&p.length<=128&&Buffer.byteLength(p,'utf8')<=512;
export async function hashPassword(p){if(!validPassword(p))throw new Error('Use a password of 8–128 characters');const salt=randomBytes(16).toString('hex');return `s1:${salt}:${(await scrypt(p,salt,64)).toString('hex')}`;}
export async function verifyPassword(p,h){if(!validPassword(p))return false;const parts=typeof h==='string'?h.split(':'):[];const valid=parts.length===3&&parts[0]==='s1'&&/^[a-f0-9]{32}$/.test(parts[1])&&/^[a-f0-9]{128}$/.test(parts[2]);const actual=await scrypt(p,valid?parts[1]:'00000000000000000000000000000000',64);return valid&&timingSafeEqual(actual,Buffer.from(parts[2],'hex'));}
