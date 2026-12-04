const accountKey=value=>String(value||"").replace(/^SYS[-_]?/i,"").replace(/[^a-z0-9]/gi,"").toLowerCase();
export function accountTypeLabel(value,heads=[]){
  if(!value)return "";
  const key=accountKey(value),head=heads.find(h=>accountKey(h.systemCode)===key||accountKey(h.name)===key);
  return head?.name||String(value).replace(/^SYS[-_]?/i,"").replace(/[-_]+/g," ").replace(/\b\w/g,char=>char.toUpperCase());
}
