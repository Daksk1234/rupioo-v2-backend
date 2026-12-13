import mongoose from 'mongoose';
const {Schema}=mongoose;
// One shared collection for all tenants, including document blobs and OTP state.
const schema=new Schema({kind:{type:String,required:true,enum:['LINK','APPLICATION','DOCUMENT','PROFILE','QUESTION_BANK','AREA','ENQUIRY']},tenantKey:{type:String,required:true},key:{type:String,required:true,unique:true},linkKey:String,applicantNumber:{type:String,immutable:true},identity:String,stage:String,data:{type:Schema.Types.Mixed,default:{}},passwordHash:{type:String,select:false},pendingPasswordHash:{type:String,select:false},invitePasswordCipher:{type:String,select:false},otp:{purpose:String,hash:String,expiresAt:Date,sentAt:Date,attempts:Number,windowAt:Date,sends:Number},blob:{type:Buffer,select:false}}, {timestamps:true,collection:'recruitment_portal'});
schema.pre('validate',function(){if(this.kind==='APPLICATION'&&!this.applicantNumber)this.applicantNumber='APP-'+String(this._id).toUpperCase();});
schema.index({tenantKey:1,kind:1,stage:1,updatedAt:-1});
schema.index({tenantKey:1,linkKey:1,identity:1},{unique:true,partialFilterExpression:{kind:'APPLICATION'}});
export const RecruitmentPortal=mongoose.model('RecruitmentPortal',schema);
