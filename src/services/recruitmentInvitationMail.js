import {encryptSecret,decryptSecret} from './mail/crypto.js';
export const invitationStyles={
 formal:{title:'Invitation to apply',eyebrow:'RECRUITMENT INVITATION',accent:'#183B58',background:'#EDF3F7'},
 welcome:{title:'Your next opportunity starts here',eyebrow:'WELCOME TO OUR RECRUITMENT PROCESS',accent:'#255D45',background:'#EDF5EF'},
 steps:{title:'Your application checklist',eyebrow:'GETTING STARTED',accent:'#3658D4',background:'#EEF2FF'},
 reminder:{title:'Complete your application',eyebrow:'APPLICATION REMINDER',accent:'#805324',background:'#FBF5E9'}
};
export const escapeHtml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function invitationHtml(body,{style='formal',company='',url=''}={}){
 const s=invitationStyles[style];if(!s)throw new Error('Invalid invitation style');
 const link=/^https:\/\/[^\s]+$/i.test(url)||/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s]*$/i.test(url)?`<p style="margin:24px 0 8px"><a href="${escapeHtml(url)}" style="display:inline-block;background:${s.accent};color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:bold">Open application portal</a></p>`:'';
 return `<html><body style="margin:0;background:#f4f5f7;font-family:Arial,sans-serif;color:#202734"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f5f7"><tr><td align="center" style="padding:24px 10px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:white;border:1px solid #e4e7eb;border-radius:8px;overflow:hidden"><tr><td style="padding:24px 28px;background:${s.background};border-top:5px solid ${s.accent}"><div style="font-size:12px;font-weight:bold;letter-spacing:1px;color:${s.accent}">${s.eyebrow}</div><h1 style="font-size:25px;line-height:1.25;margin:12px 0 8px;color:#202734">${s.title}</h1><div style="font-size:14px;color:#516070">${escapeHtml(company)}</div></td></tr><tr><td style="padding:24px 28px;font-size:15px;line-height:1.65;overflow-wrap:anywhere"><div style="white-space:pre-wrap">${escapeHtml(body)}</div>${link}</td></tr><tr><td style="padding:16px 28px;border-top:1px solid #e4e7eb;font-size:12px;color:#687386">Recruitment team · ${escapeHtml(company)}<br>For assistance, use Submit Enquiry in the applicant portal.</td></tr></table></td></tr></table></body></html>`;
}
// Bind encrypted invitation credentials to the exact application. Never include in API views.
export const sealInvitePassword=(key,password)=>process.env.MAIL_TOKEN_ENCRYPTION_KEY||process.env.STORAGE_TOKEN_ENCRYPTION_KEY?encryptSecret(JSON.stringify({key,password})):null;
export function openInvitePassword(key,secret){const v=JSON.parse(decryptSecret(secret));if(v.key!==key||typeof v.password!=='string')throw new Error('Invalid invitation credential');return v.password;}
export const sealQueueContent=(id,content)=>encryptSecret(JSON.stringify({id,...content}));
export function openQueueContent(id,secret){const v=JSON.parse(decryptSecret(secret));if(v.id!==String(id)||typeof v.text!=='string'||typeof v.html!=='string')throw new Error('Invalid invitation mail content');return v;}
export function invitationStillValid(a,metadata,to){return !!(a&&a.data?.privateInvite&&!a.data.inviteRevoked&&a.identity===to&&a.linkKey===metadata.recruitmentLink&&(!metadata.containsPassword||(!a.data.verifiedAt&&String(a.data.passwordChangedAt?+new Date(a.data.passwordChangedAt):0)===String(metadata.passwordVersion))));}
