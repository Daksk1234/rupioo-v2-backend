import mongoose from 'mongoose';
const {Schema}=mongoose;
const schema=new Schema({
  tenantKey:{type:String,required:true,index:true},financialYear:{type:String,index:true},
  targetName:{type:String,required:true},targetType:{type:String,enum:['AMOUNT','PRODUCT','PERCENTAGE'],required:true},
  startsOn:{type:String,required:true,index:true},endsOn:{type:String,required:true,index:true},
  allocationMode:{type:String,enum:['HISTORY','EQUAL','CAPACITY'],default:'HISTORY'},
  config:{type:Schema.Types.Mixed,required:true},activeRevision:String,
  version:{type:Number,default:0},status:{type:String,enum:['DRAFT','PUBLISHED','CANCELLED'],default:'DRAFT',index:true},
  history:[{actorId:String,at:Date,nodeKey:String,action:String,beforeAmount:Number,afterAmount:Number,note:String}],
  createdBy:String,updatedBy:String,
},{timestamps:true});
schema.index({tenantKey:1,status:1,startsOn:1,endsOn:1});
export const CompanyTargetPlan=mongoose.model('CompanyTargetPlan',schema);
