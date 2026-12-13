import {randomInt} from 'node:crypto';
export const PROFILES=['RECEPTIONIST','PRODUCTION MANAGEMENT','BILLING AND WAREHOUSE MANAGEMENT','ACCOUNTS','CLIENT ONBOARDING','SALES COMMUNICATION','HOUSEKEEPING','GUARD','SALES PERSON','MANAGER','OFFICE STAFF'];
export const TYPES=['MCQ','BLANK','PARAGRAPH'];
export const DOCUMENT_CHOICES={'IDENTITY PROOF':['AADHAAR','PAN','DRIVING LICENCE'],'ADDRESS PROOF':['AADHAAR','BANK PASSBOOK','ELECTRICITY BILL'],'EDUCATION CERTIFICATE':['10TH','12TH','GRADUATION','DIPLOMA','OTHERS'],'FINANCIAL CERTIFICATE':['CHEQUE LEAF','LAST 6 MONTHS BANK STATEMENT']};
export const DOC_TYPES=['IDENTITY PROOF','ADDRESS PROOF','EDUCATION CERTIFICATE','RESUME','EXPERIENCE CERTIFICATE','FINANCIAL CERTIFICATE'];
export const text=(v,max=250)=>typeof v==='string'?v.trim().slice(0,max):'';
export function assert(test,message,status=400){if(!test)throw Object.assign(new Error(message),{status,statusCode:status});}
export function normalizeIdentity(v){const s=text(v,254).toLowerCase();if(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))return s;const n=s.replace(/[\s()-]/g,'');if(/^[6-9]\d{9}$/.test(n))return '+91'+n;if(/^\+[1-9]\d{7,14}$/.test(n))return n;assert(false,'Enter a valid email or mobile number with country code');}
export const profileNameKey=value=>typeof value==='string'?value.normalize('NFKC').trim().replace(/\s+/gu,' ').toUpperCase():'';
export const uniqueList=(v,max=40)=>Array.isArray(v)?[...new Set(v.map(x=>text(x,120)).filter(Boolean))].slice(0,max):[];
export const MAX_QUESTIONS_PER_PROFILE=1200, MAX_QUESTIONS_PER_LINK=12000;
export function cleanBankQuestions(qs,profile='Question bank'){
 assert(Array.isArray(qs)&&qs.length<=MAX_QUESTIONS_PER_PROFILE,'Maximum 1200 questions per profile');
 const questions=qs.map((q,i)=>{
   const where=`${profile}, question ${i+1}`;
   assert(q&&typeof q==='object',`${where}: invalid question`);
   const type=q.type,prompt=text(q.prompt,2000);
   assert(TYPES.includes(type)&&prompt,`${where}: choose a type and enter a question`);
   const options=type==='MCQ'?uniqueList(q.options,4):[];
   const correct=text(q.correct,type==='PARAGRAPH'?5000:500);
   if(type==='MCQ')assert(options.length===4&&options.includes(correct),`${where}: four distinct options and a correct option required`);
   if(type==='BLANK')assert(correct,`${where}: enter the correct answer`);
   return {type,prompt,options,correct,enabled:q.enabled!==false};
  });
 assert(Buffer.byteLength(JSON.stringify(questions))<4*1024*1024,'Question bank exceeds 4 MB');
 return questions;
}
// Campaign dates are calendar days in India; the end day is inclusive.
export function campaignPeriod(fromDate,toDate){
 const parse=v=>{assert(typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v),'Enter valid campaign dates');const d=new Date(v+'T00:00:00.000Z');assert(Number.isFinite(+d)&&d.toISOString().slice(0,10)===v,'Invalid campaign date');return +d;};
 const from=parse(fromDate),to=parse(toDate);assert(from<=to,'Campaign end date must not precede start date');
 return {fromDate,toDate,opensAt:new Date(from-19800000).toISOString(),closesAt:new Date(to+86400000-19800000).toISOString()};
}
export function campaignStatus(link,now=Date.now()){
 if(link.stage!=='OPEN')return 'CLOSED';
 if(link.data?.closesAt&&now>=Date.parse(link.data.closesAt))return 'EXPIRED';
 if(link.data?.opensAt&&now<Date.parse(link.data.opensAt))return 'SCHEDULED';
 return 'OPEN';
}
// New links store independent papers as an array, not arbitrary MongoDB object keys.
export function validateLink(body){
 const profiles=uniqueList(body.profiles),areas=uniqueList(body.areas),documents=uniqueList(body.documents,5);
 const period=body.fromDate||body.toDate?campaignPeriod(body.fromDate,body.toDate):{};
 assert(profiles.length&&areas.length,'Select at least one job profile and area');
 assert(documents.length&&documents.every(d=>DOC_TYPES.includes(d)),'Choose at least one document type');
 assert(Array.isArray(body.papers)&&body.papers.length===profiles.length,'Create a question paper for each selected job profile');
 const papers=profiles.map((profile,pi)=>{
  const matching=body.papers.filter(p=>p?.profile===profile);
  assert(matching.length===1,`Exactly one question paper is required for ${profile}`);
  const qs=matching[0].questions;
  assert(Array.isArray(qs)&&qs.length>0&&qs.length<=MAX_QUESTIONS_PER_PROFILE,`${profile}: add 1 to ${MAX_QUESTIONS_PER_PROFILE} questions`);
  const questions=cleanBankQuestions(qs,profile).sort((a,b)=>TYPES.indexOf(a.type)-TYPES.indexOf(b.type)).map((q,i)=>({...q,id:`p${pi+1}-${i+1}`}));
  if(period.fromDate)questions.forEach(q=>{q.enabled=true});
  const available=questions.filter(q=>q.enabled), counts={};
  for(const type of TYPES){const n=available.filter(q=>q.type===type).length;const requested=matching[0].counts?.[type]??n;assert(Number.isInteger(requested)&&requested>=0&&requested<=n,`${profile}: invalid ${type} test count`);counts[type]=requested;}
  assert(Object.values(counts).some(n=>n>0),`${profile}: select at least one test question`);
  return {profile,questions,counts};
 });
 assert(papers.reduce((n,p)=>n+p.questions.length,0)<=MAX_QUESTIONS_PER_LINK,`Maximum ${MAX_QUESTIONS_PER_LINK} questions per recruitment link`);
 const areaProfiles=Array.isArray(body.areaProfiles)?body.areaProfiles.map(row=>({area:text(row.area,120),profiles:uniqueList(row.profiles)})):areas.map(area=>({area,profiles:[...profiles]}));
 assert(areaProfiles.length===areas.length&&areas.every(a=>areaProfiles.filter(r=>r.area===a).length===1)&&areaProfiles.every(r=>r.profiles.length&&r.profiles.every(p=>profiles.includes(p)))&&profiles.every(p=>areaProfiles.some(r=>r.profiles.includes(p))),'Assign available job profiles to every area');
 const result={title:text(body.title)||'Recruitment',profiles,areas,documents,papers,areaProfiles,...period};assert(Buffer.byteLength(JSON.stringify(result))<4*1024*1024,'Question bank exceeds 4 MB; split into more recruitment links');return result;
}
// Existing campaigns retain their original common nine-question paper.
export function questionsForProfile(link,profile){
 assert(Array.isArray(link.profiles)&&link.profiles.includes(profile),'Select a listed job profile first');
 const qs=Array.isArray(link.papers)?link.papers.find(p=>p.profile===profile)?.questions:link.questions;
 assert(Array.isArray(qs)&&qs.length>0,'Question paper is unavailable',409);
 return qs;
}
export const profilesForArea=(link,area)=>link.areas.includes(area)?(link.areaProfiles?.find(r=>r.area===area)?.profiles??(link.areaProfiles?[]:link.profiles)):[];
export function drawQuestions(link,profile,previous=[]){
 const all=questionsForProfile(link,profile).filter(q=>q.enabled!==false), counts=link.papers?.find(p=>p.profile===profile)?.counts;
 const shuffle=arr=>{const a=[...arr];for(let i=a.length-1;i>0;i--){const j=randomInt(i+1);[a[i],a[j]]=[a[j],a[i]];}return a;};
 return TYPES.flatMap(type=>{const pool=all.filter(q=>q.type===type),n=counts?.[type]??pool.length;const fresh=shuffle(pool.filter(q=>!previous.includes(q.id))),used=shuffle(pool.filter(q=>previous.includes(q.id)));return shuffle([...fresh,...used].slice(0,n));});
}
export const publicQuestions=questions=>questions.map(({id,type,prompt,options})=>({id,type,prompt,options}));
export function assessmentCounts(link,profile){const q=questionsForProfile(link,profile);return {maxScore:q.length,objectiveMax:q.filter(x=>x.type!=='PARAGRAPH').length};}
export function cleanStep(n,b,identity){assert(b&&typeof b==='object','Invalid form');if(n===1){const p={name:text(b.name),mobile:text(b.mobile,40),email:text(b.email,254).toLowerCase(),address:text(b.address,1000),city:text(b.city),pincode:text(b.pincode,6),education:text(b.education),dateOfBirth:text(b.dateOfBirth,10),consent:b.consent===true};if(identity.includes('@'))p.email=identity;else p.mobile=identity;assert(p.name&&p.city&&p.address&&p.education&&p.consent,'Complete personal details and consent');if(p.mobile)p.mobile=normalizeIdentity(p.mobile);assert(!p.mobile||!p.mobile.includes('@'),'Enter a valid mobile');assert(!p.email||normalizeIdentity(p.email).includes('@'),'Enter a valid email');if(p.pincode)assert(/^\d{6}$/.test(p.pincode),'Invalid pincode');if(p.dateOfBirth)assert(/^\d{4}-\d{2}-\d{2}$/.test(p.dateOfBirth)&&Number.isFinite(Date.parse(p.dateOfBirth))&&Date.parse(p.dateOfBirth)<Date.now(),'Invalid birth date');return p;}
if(n===2){const e={experience:text(b.experience,1000),currentCompany:text(b.currentCompany),lastProfile:text(b.lastProfile),companyAddress:text(b.companyAddress,1000),companyContact:text(b.companyContact,40),skills:text(b.skills,1000),noticePeriod:text(b.noticePeriod),expectedSalary:text(b.expectedSalary,20)};assert(e.experience,'Enter experience or Fresher');if(e.expectedSalary)assert(/^\d+(\.\d{1,2})?$/.test(e.expectedSalary)&&Number(e.expectedSalary)<=100000000,'Invalid expected salary');return e;}
if(n===3){const f={fatherName:text(b.fatherName),fatherMobile:text(b.fatherMobile,40),motherName:text(b.motherName),motherMobile:text(b.motherMobile,40),referenceConsent:b.referenceConsent===true,references:[]};assert(!b.references||Array.isArray(b.references),'Invalid references');f.references=(b.references||[]).slice(0,2).filter(r=>r&&typeof r==='object').map(r=>({name:text(r.name),relation:text(r.relation),mobile:text(r.mobile,40)})).filter(r=>r.name||r.mobile||r.relation);assert(f.references.every(r=>r.name&&r.relation&&r.mobile),'Complete each reference or leave it blank');assert(!f.references.length||b.referenceConsent===true,'Confirm permission to share reference contacts');return f;}assert(false,'Invalid step');}
const norm=v=>text(v,500).normalize('NFKC').replace(/\s+/g,' ').toLowerCase();
export function gradeObjective(questions,answers){assert(answers&&typeof answers==='object'&&!Array.isArray(answers),'Answers are required');assert(Object.keys(answers).length===questions.length&&questions.every(q=>Object.hasOwn(answers,q.id)),'Answer the current job profile question paper');const clean={},objective={};for(const q of questions){const a=text(answers[q.id],q.type==='PARAGRAPH'?5000:500);assert(a,`Answer question ${q.id}`);if(q.type==='MCQ')assert(q.options.includes(a),`Invalid option for question ${q.id}`);clean[q.id]=a;if(q.type!=='PARAGRAPH')objective[q.id]=(q.type==='MCQ'?a===q.correct:norm(a)===norm(q.correct))?1:0;}return {answers:clean,objective,objectiveScore:Object.values(objective).reduce((a,b)=>a+b,0)};}
export function gradeParagraph(questions,scores){assert(scores&&typeof scores==='object'&&!Array.isArray(scores),'Paragraph marks required');const clean={};for(const q of questions.filter(q=>q.type==='PARAGRAPH')){assert(Number.isInteger(scores[q.id])&&scores[q.id]>=0&&scores[q.id]<=1,`Question ${q.id}: paragraph mark must be 0 or 1`);clean[q.id]=scores[q.id];}assert(Object.keys(scores).length===Object.keys(clean).length,'Marks must match this question paper');return clean;}
export function gradeSubmission(questions,answers){const graded=gradeObjective(questions,answers);const maxScore=questions.length,objectiveMax=questions.filter(q=>q.type!=='PARAGRAPH').length;return {...graded,maxScore,objectiveMax,...(objectiveMax===maxScore?{paragraphs:{},totalScore:graded.objectiveScore}:{})};}
