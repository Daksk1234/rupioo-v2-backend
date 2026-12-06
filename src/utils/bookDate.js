// Bank and Cashbook calendar dates. Numeric dates use Indian day-first order.
// Two-digit years use a fixed 1970–2069 window, never the current date.
const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const names = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const yearOf = value => value.length === 2 ? Number(value) + (Number(value) >= 70 ? 1900 : 2000) : Number(value);
function calendar(y,m,d){
 y=Number(y);m=Number(m);d=Number(d);
 if(![y,m,d].every(Number.isInteger)||y<1900||y>2100||m<1||m>12||d<1||d>31)return null;
 const date=new Date(Date.UTC(y,m-1,d));
 return date.getUTCFullYear()===y&&date.getUTCMonth()+1===m&&date.getUTCDate()===d?date:null;
}
const monthOf = text => {const v=text.toLowerCase().replace(/\.$/,'');return (v==='sept'?8:Math.max(months.indexOf(v),names.indexOf(v)))+1;};
export function parseBookDate(value){
 if(value instanceof Date)return calendar(value.getUTCFullYear(),value.getUTCMonth()+1,value.getUTCDate());
 if(typeof value!=='string')return null;
 const text=value.trim().replace(/,/g,' ').replace(/\s+/g,' ');
 let m=/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$)/i.exec(text);
 if(m)return calendar(m[1],m[2],m[3]);
 m=/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})$/.exec(text);
 if(m){const date=calendar(yearOf(m[3]),m[2],m[1]);return date|| (text.includes('/')&&Number(m[2])>12&&Number(m[1])<=12?calendar(yearOf(m[3]),m[1],m[2]):null);}
 m=/^(\d{1,2})(?:st|nd|rd|th)?[ /.-]+([a-z]+\.?)[ /.-]+(\d{4}|\d{2})$/i.exec(text);
 if(m)return calendar(yearOf(m[3]),monthOf(m[2]),m[1]);
 m=/^([a-z]+\.?)[ /.-]+(\d{1,2})(?:st|nd|rd|th)?[ /.-]+(\d{4}|\d{2})$/i.exec(text);
 if(m)return calendar(yearOf(m[3]),monthOf(m[1]),m[2]);
 return null;
}
export function requireBookDate(value){
 const date=parseBookDate(value);
 if(!date)throw Object.assign(new Error('Invalid date. Use a valid calendar date such as 6 Apr 2026, 6/4/26 or 2026-04-06.'),{statusCode:400});
 return date;
}
