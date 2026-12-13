import {MailQueue} from '../models/mailQueue.model.js';
import {processMailQueueItem} from './mail/mailQueue.service.js';
const scope={'metadata.purpose':{$in:['RECRUITMENT_INVITATION','RECRUITMENT_ENQUIRY_REPLY']}};
let timer,busy=false;
export async function processRecruitmentMail(){if(busy)return;busy=true;try{const now=new Date();await MailQueue.updateMany({...scope,status:'sending',lastAttemptAt:{$lte:new Date(Date.now()-15*60*1000)}},{$set:{status:'retry',nextAttemptAt:now}});const jobs=await MailQueue.find({...scope,status:{$in:['queued','retry']},nextAttemptAt:{$lte:now}}).sort({nextAttemptAt:1,_id:1}).limit(20).select('_id').lean();for(const job of jobs)await processMailQueueItem(job._id);}catch(e){console.error('[Recruitment mail worker]',e?.name||'Error');}finally{busy=false;}}
export function startRecruitmentMailWorker(){if(timer)return timer;const configured=Number(process.env.RECRUITMENT_MAIL_INTERVAL_MS||60000),interval=Number.isFinite(configured)?Math.max(15000,configured):60000;timer=setInterval(processRecruitmentMail,interval);timer.unref?.();setTimeout(processRecruitmentMail,3000).unref?.();return timer;}
