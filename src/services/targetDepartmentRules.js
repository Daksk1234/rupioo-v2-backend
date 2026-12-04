// Department Role Assignment is the source of sales ranks (not a fixed list).
import {isSalesCustomer} from '../utils/salesCustomer.js';
export const idOf=value=>String(value?._id||value||'');
export function salesDepartmentRoles(roles){
  const sp=roles.find(role=>role.code==='SALES_PERSON');
  const departmentId=idOf(sp?.departmentId);
  const ranked=departmentId?roles.filter(role=>role.code!=='CUSTOMER'&&idOf(role.departmentId)===departmentId&&Number(role.hierarchyOrder)>0).sort((a,b)=>a.hierarchyOrder-b.hierarchyOrder):[];
  const valid=Boolean(departmentId&&ranked.at(-1)?.code==='SALES_PERSON'&&ranked.every((role,index)=>Number(role.hierarchyOrder)===index+1));
  return {departmentId,valid,error:valid?'':'Set SALES_PERSON as the final rank in Department Role Assignment. Customers are assigned from Customer Master, not as roles.',roles:ranked.map(role=>({id:idOf(role),code:role.code,name:role.name,rank:role.hierarchyOrder}))};
}
export function validateTargetOwners(customers,users,department){
  if(!department.valid)throw new Error(department.error);
  const byId=new Map(users.map(user=>[idOf(user),user]));
  const code=user=>user?.roleId?.code||user?.role;
  for(const customer of customers.filter(isSalesCustomer)){
    let user=byId.get(idOf(customer.salespersonId));
    if(code(user)!=='SALES_PERSON'||idOf(user?.departmentId||user?.roleId?.departmentId)!==department.departmentId)throw new Error(`${customer.localName||customer.globalCustomerId}: assign an active Salesperson in the ranked sales department.`);
    const seen=new Set();
    while(user){
      if(seen.has(idOf(user)))throw new Error('Reporting hierarchy contains a cycle');seen.add(idOf(user));
      const role=department.roles.find(row=>row.code===code(user));
      if(!role||role.rank===1)break;
      const parent=byId.get(idOf(user.assignedToUserId||user.reportsTo));
      if(!parent||idOf(parent.departmentId||parent.roleId?.departmentId)!==department.departmentId||department.roles.find(row=>row.code===code(parent))?.rank!==role.rank-1)throw new Error(`${user.name}: assign a reporting user in the immediately higher department rank.`);
      user=parent;
    }
  }
}
export const indiaMonth=(now=new Date())=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).formatToParts(now).reduce((out,p)=>(out[p.type]=p.value,out),{});
export function currentTargetMonth(now=new Date()){const parts=indiaMonth(now);return `${parts.year}-${parts.month}`;}
export function assertNewYearStart(body,now=new Date()){
  if(String(body.targetPeriod||'').toUpperCase()==='YEARLY'&&String(body.startsOn||'').slice(0,7)<currentTargetMonth(now))throw new Error('New yearly targets must start in the current month or later. Completed months cannot be created.');
}
