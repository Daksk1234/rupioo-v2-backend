import {sendBusinessEmail} from './mailService.js';
// SMS adapter: Twilio REST API. Configure a sender approved for the destination country.
export async function sendRecruitmentMessage(identity,message,subject='Rupioo recruitment'){
 if(identity.includes('@'))return sendBusinessEmail({to:identity,subject,text:message});
 const {RECRUITMENT_TWILIO_ACCOUNT_SID:sid,RECRUITMENT_TWILIO_AUTH_TOKEN:token,RECRUITMENT_TWILIO_FROM:from,RECRUITMENT_TWILIO_MESSAGING_SERVICE_SID:service}=process.env;
 if(!sid||!token||(!from&&!service))throw new Error('Recruitment SMS provider is not configured');
 const form=new URLSearchParams({To:identity,Body:message,...(service?{MessagingServiceSid:service}:{From:from})});
 const res=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,{method:'POST',headers:{Authorization:'Basic '+Buffer.from(`${sid}:${token}`).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:form,signal:AbortSignal.timeout(15000)});
 if(!res.ok)throw new Error('SMS provider did not accept the message');
}
