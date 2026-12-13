import {createHash} from 'node:crypto';
export const applicantNumber=a=>'APP-'+String(a._id).toUpperCase();
export const validEmail=v=>typeof v==='string'&&v.length<=254&&/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(v);
export const applicantName=a=>a.data?.steps?.[1]?.name||a.data?.invitedName||'Applicant';
export const contactEmail=a=>String(a.identity?.includes('@')?a.identity:a.data?.steps?.[1]?.email||'').trim().toLowerCase();
export const invitationTokens=[/<name>/i,/<app?licant (?:number|id)>/i,/<campaign(?: name)?>/i,/<link>/i,/<email>/i,/<password>/i];
export function mailContent(input,{personalized=false,credentials=false}={}){
 const subject=String(input?.subject||'').trim(),body=String(input?.body||'').trim();
 if(!subject||subject.length>200||/[\r\n]/.test(subject))throw Object.assign(new Error('Enter a single-line subject (max 200 characters)'),{status:400});
 if(!body||body.length>12000)throw Object.assign(new Error('Enter a message (max 12000 characters)'),{status:400});
 if(personalized&&(!/<name>/i.test(body)||!/<app?licant (?:number|id)>/i.test(body)))throw Object.assign(new Error('Body must contain <name> and <applicant number>'),{status:400});
 if(credentials&&(!invitationTokens.every(re=>re.test(body))||/<password>/i.test(subject)))throw Object.assign(new Error('Body must contain name, applicant number or ID, campaign, link, email and password. Password is not allowed in the subject.'),{status:400});
 return {subject,body};
}
export function personalize(value,a,url,title,password='[password hidden]'){return value.replace(/<name>|<app?licant (?:number|id)>|<link>|<campaign(?: name)?>|<email>|<password>/gi,m=>{const k=m.toLowerCase();return k==='<name>'?applicantName(a):k==='<link>'?url:k.startsWith('<campaign')?title:k==='<email>'?contactEmail(a):k==='<password>'?password:applicantNumber(a)});}
export const mailId=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
export function enquiryFields(input){const number=String(input?.applicantNumber||'').trim().toUpperCase(),email=String(input?.email||'').trim().toLowerCase(),message=String(input?.message||'').trim();if(number&&!/^APP-[A-F0-9]{24}$/.test(number))throw Object.assign(new Error('Enter a valid applicant number or leave it blank if not assigned'),{status:400});if(!validEmail(email))throw Object.assign(new Error('Enter a valid email address'),{status:400});if(!message||message.length>3000)throw Object.assign(new Error('Enter an enquiry up to 3000 characters'),{status:400});return {number,email,message};}
export function plainHtml(text){return '<div style="white-space:pre-wrap">'+String(text).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))+'</div>';}
