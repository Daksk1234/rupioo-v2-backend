import {buildInvoiceTaxSummary} from "./invoiceMath.js";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";

const A4_W = 595.28;
const A4_H = 841.89;
const M = 30;
const W = A4_W - M * 2;

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const f2 = (v) => (Math.round(n(v) * 100) / 100).toFixed(2);
const text = (v) => String(v ?? "").trim();
const dateOnly = (v) => {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v).slice(0, 10);
  return d.toLocaleDateString("en-IN");
};
const first = (...values) => values.find((v) => v === 0 || (v !== undefined && v !== null && text(v))) ?? "";

const customerContact = (customer = {}) => {
  const contacts = Array.isArray(customer.contacts) ? customer.contacts : [];
  return contacts.find((x) => x?.primary) || contacts.find((x) => x?.email || x?.mobile) || {};
};
const customerAddress = (customer = {}, invoice = {}, shipping = false) => {
  const addresses = Array.isArray(customer.addresses) ? customer.addresses : [];
  const billing = addresses.find((x) => String(x?.type || "BILLING").toUpperCase() === "BILLING") || {};
  const destination = shipping ? addresses.find(row=>["SHIPPING","DELIVERY","SHIP_TO"].includes(String(row.type || "").toUpperCase())) || billing : billing;
  return {
    // Invoice print must always prefer the customer's principal/business (BILLING) address.
    // addressSnapshot is only a fallback for historical records that have no billing address.
    address: first(destination.address, customer.ownerAddress, invoice.addressSnapshot),
    city: first(destination.city, customer.ownerCity),
    state: first(destination.state, customer.ownerState),
    pincode: first(destination.pincode, customer.ownerPincode),
  };
};

const moneyWordsUnder1000 = (num) => {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  let x = Math.floor(num), out = [];
  if (x >= 100) { out.push(`${ones[Math.floor(x / 100)]} Hundred`); x %= 100; }
  if (x >= 20) { out.push(tens[Math.floor(x / 10)]); x %= 10; }
  if (x > 0) out.push(ones[x]);
  return out.join(" ");
};
const indianNumberWords = (value) => {
  let x = Math.floor(value);
  if (!x) return "Zero";
  const parts = [];
  const crore = Math.floor(x / 10000000); x %= 10000000;
  const lakh = Math.floor(x / 100000); x %= 100000;
  const thousand = Math.floor(x / 1000); x %= 1000;
  if (crore) parts.push(`${indianNumberWords(crore)} Crore`);
  if (lakh) parts.push(`${moneyWordsUnder1000(lakh)} Lakh`);
  if (thousand) parts.push(`${moneyWordsUnder1000(thousand)} Thousand`);
  if (x) parts.push(moneyWordsUnder1000(x));
  return parts.join(" ");
};
export const amountInWords = (value) => {
  const paise = Math.round(Math.abs(n(value)) * 100);
  const rupees = Math.floor(paise / 100), remainder = paise % 100;
  return `${n(value) < 0 ? "Minus " : ""}Rupees ${indianNumberWords(rupees)}${remainder ? ` and ${moneyWordsUnder1000(remainder)} Paise` : ""} Only`;
};

export function buildHsnRows(invoice = {}) {
  const items = (invoice.items || []).map((item, index) => ({
    productId: item.productId || `print-${index}`,
    hsnCode: first(item.hsnSnapshot, item.hsnCodeSnapshot, item.hsnCode),
    priceListDiscountShare: item.priceListDiscountShare,
    gstRate: n(first(item.gstRateSnapshot, item.gstRate)),
    taxable: n(first(item.taxable, item.taxableAmount, n(item.qty) * n(first(item.basicRate, item.rate)))),
  }));
  const summary = buildInvoiceTaxSummary(items, invoice.billDiscount, invoice.otherCharges, invoice.gstType);
  return { rows: summary.rows, basicTotal: summary.subtotal, discount: summary.discount,
    charges: summary.charges, isIGST: String(invoice.gstType || "").toUpperCase() === "IGST" };
}

function border(doc, x, y, w, h, width = 0.6) {
  doc.lineWidth(width).rect(x, y, w, h).stroke("#d6e0ed");
}
function vline(doc, x, y, h) { doc.moveTo(x, y).lineTo(x, y + h).stroke(); }
function hline(doc, x, y, w) { doc.moveTo(x, y).lineTo(x + w, y).stroke(); }
function cellText(doc, value, x, y, w, h, opts = {}) {
  const size = opts.size ?? 8;
  doc.font(opts.bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(opts.color || "#000");
  const align = opts.align || "left";
  const pad = opts.pad ?? 3;
  const tx = x + pad;
  const tw = Math.max(1, w - pad * 2);
  const textHeight = doc.heightOfString(text(value), { width: tw, align, lineGap: 0 });
  const ty = opts.middle === false ? y + pad : y + Math.max(pad, (h - textHeight) / 2);
  doc.text(text(value), tx, ty, { width: tw, height: Math.max(1, h - pad * 2), align, ellipsis: true, lineBreak: opts.wrap !== false });
}
function drawImageContain(doc, buffer, x, y, w, h) {
  if (!buffer) return false;
  try { doc.image(buffer, x, y, { fit: [w, h], align: "center", valign: "center" }); return true; } catch { return false; }
}

const RUPIO_FOOTER_TEXT = "THIS INVOICE IS GENERATED IN RUPIO  |  rupiooin@gmail.com";

function drawRupioFooter(doc) {
  const lineY = A4_H - 25;
  doc.save();
  doc.opacity(0.72).strokeColor("#777").lineWidth(0.4);
  doc.moveTo(M, lineY).lineTo(A4_W - M, lineY).stroke();
  doc.font("Helvetica-Bold").fontSize(6.8).fillColor("#444");
  doc.text(RUPIO_FOOTER_TEXT, M, lineY + 5, { width: W, align: "center", lineBreak: false });
  doc.restore();
}

function drawEInvoiceBlock(doc, ctx, y) {
  if (!ctx.showEInvoice) return y;
  const detailed=ctx.eInvoiceIrn || ctx.eInvoiceAckNo || ctx.eInvoiceAckDate || ctx.eInvoiceQrBuffer;
  const status=ctx.eInvoiceStatus || "NOT GENERATED";
  const h=detailed ? 88 : 24;
  const contentW=ctx.eInvoiceQrBuffer ? W-94 : W;
  doc.roundedRect(M,y,W,h,5).fill("#f1f5f9");
  cellText(doc,"GST E-INVOICE",M+8,y+3,contentW*.45,18,{size:6.8,bold:true,color:"#475569",middle:false});
  cellText(doc,`Status: ${status}`,M+contentW*.45,y+3,contentW*.55-10,18,{size:6.8,bold:true,color:"#475569",align:"right",middle:false});
  if (detailed) {
    cellText(doc,`Ack No: ${ctx.eInvoiceAckNo || "-"}`,M+8,y+25,contentW*.55-8,16,{size:7,color:"#334155",middle:false});
    cellText(doc,`Ack Date: ${ctx.eInvoiceAckDate || "-"}`,M+contentW*.55,y+25,contentW*.45-10,16,{size:7,color:"#334155",align:"right",middle:false});
    cellText(doc,"IRN",M+8,y+45,contentW-18,12,{size:6.3,bold:true,color:"#64748b",middle:false,pad:1});
    cellText(doc,ctx.eInvoiceIrn || "-",M+8,y+57,contentW-18,25,{size:7,color:"#172b4d",middle:false,pad:1});
    if (ctx.eInvoiceQrBuffer) {
      const qx=M+W-86;
      doc.roundedRect(qx,y+5,81,78,3).fill("#ffffff");
      drawImageContain(doc,ctx.eInvoiceQrBuffer,qx+9,y+8,63,63);
      cellText(doc,"E-INVOICE QR",qx,y+70,81,12,{size:5.6,bold:true,color:"#64748b",align:"center",pad:1});
    }
  }
  doc.strokeColor("#000").fillColor("#000");
  return y+h+6;
}

function drawTopNote(doc, appLogo) {
  const y = M - 4;
  const center = M + W / 2;
  doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#000");
  if (appLogo) {
    doc.text("THIS INVOICE IS GENERATED IN", M, y, { width: W / 2 - 25, align: "right", lineBreak: false });
    drawImageContain(doc, appLogo, center - 19, y - 1, 38, 10);
    doc.text("SOFT", center + 23, y, { width: 60, align: "left", lineBreak: false });
  } else {
    doc.text("THIS INVOICE IS GENERATED IN RUPIOO SOFT", M, y, { width: W, align: "center", lineBreak: false });
  }
}

function drawHeader(doc, ctx, y) {
  const panelW=158,panelX=M+W-panelW;
  const companyX=M+88,companyW=panelX-companyX-16;
  const address=[ctx.companyAddress,[ctx.companyCity,ctx.companyState,ctx.companyPincode].filter(Boolean).join(", ")].filter(Boolean).join("\n");
  const contact=[ctx.companyEmail,ctx.companyMobile].filter(Boolean).join("  |  ");
  const heightOf=(value,size,bold,width)=>{
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size);
    return value ? Math.ceil(doc.heightOfString(value,{width,lineGap:0}))+6 : 0;
  };
  const nameH=heightOf(ctx.companyName,14,true,companyW-6);
  const addressH=heightOf(address,7.6,false,companyW-6);
  const numberH=heightOf(ctx.invoiceNo,9,true,panelW-26);
  const bodyH=Math.max(104,nameH+addressH+18,numberH+87);
  const contactH=Math.max(21,heightOf(contact,7,false,W-220)+4);
  const h=bodyH+contactH;
  doc.lineWidth(.65).roundedRect(M,y,W,h,6).fillAndStroke("#ffffff","#d6e0ed");
  doc.save().roundedRect(M,y,W,h,6).clip();
  doc.rect(M,y,W*.76,4).fill("#172b4d");
  doc.rect(M+W*.76,y,W*.24,4).fill("#0d9488");
  doc.rect(M,y+bodyH,W,contactH).fill("#f1f5f9");
  doc.restore();

  const logoY=y+14;
  doc.roundedRect(M+12,logoY,64,60,5).fill("#f7f9fc");
  if (!drawImageContain(doc,ctx.companyLogo,M+17,logoY+5,54,50)) {
    const initials=ctx.companyName.split(/\s+/).filter(Boolean).slice(0,2).map(word=>word[0]).join("").toUpperCase();
    cellText(doc,initials,M+12,logoY,64,60,{size:20,bold:true,color:"#2457a7",align:"center"});
  }
  cellText(doc,ctx.companyName,companyX,y+13,companyW,nameH,{size:14,bold:true,color:"#172b4d",middle:false});
  if (address) cellText(doc,address,companyX,y+13+nameH,companyW,addressH,{size:7.6,color:"#475569",middle:false});

  doc.roundedRect(panelX,y+12,panelW-12,bodyH-23,5).fill("#edf4ff");
  cellText(doc,ctx.isPerforma ? "PROFORMA INVOICE" : "TAX INVOICE",panelX+6,y+18,panelW-24,20,{size:ctx.isPerforma ? 11 : 15,bold:true,color:"#172b4d",align:"right",middle:false});
  cellText(doc,"INVOICE NUMBER",panelX+6,y+44,panelW-24,12,{size:6.2,bold:true,color:"#64748b",align:"right",middle:false,pad:1});
  cellText(doc,ctx.invoiceNo || "-",panelX+6,y+57,panelW-24,numberH || 16,{size:9,bold:true,color:"#2457a7",align:"right",middle:false,pad:1});
  cellText(doc,`DATE  ${ctx.invoiceDate || "-"}`,panelX+6,y+60+(numberH || 16),panelW-24,16,{size:7.8,bold:true,color:"#334155",align:"right",middle:false,pad:1});
  cellText(doc,ctx.companyGstin ? `GSTIN: ${ctx.companyGstin}` : "",M+11,y+bodyH,187,contactH,{size:8,bold:true,color:"#172b4d"});
  cellText(doc,contact,M+202,y+bodyH,W-214,contactH,{size:7,color:"#475569",align:"right"});
  doc.strokeColor("#000").fillColor("#000");
  return y+h+6;
}

function partyCardLayout(doc, party, width) {
  const sections = [
    {value:party.name || "Customer",size:8.5,bold:true,color:"#172b4d"},
    {value:[party.address,[party.city,party.state,party.pincode].filter(Boolean).join(", ")].filter(Boolean).join("\n") || "-",size:7.3,color:"#475569"},
    {value:[party.mobile,party.email].filter(Boolean).join(" | "),size:6.8,color:"#64748b"},
  ].filter(section=>section.value);
  for (const section of sections) {
    doc.font(section.bold ? "Helvetica-Bold" : "Helvetica").fontSize(section.size);
    section.height=Math.ceil(doc.heightOfString(section.value,{width:width-18,lineGap:0}))+7;
  }
  return {sections,height:Math.max(92,24+sections.reduce((sum,section)=>sum+section.height,0)+22)};
}

function drawPartyCard(doc, party, layout, x, y, width, height, title, color, tint) {
  doc.lineWidth(.65).roundedRect(x,y,width,height,6).fillAndStroke("#ffffff","#d6e0ed");
  doc.roundedRect(x+1,y+1,width-2,21,5).fill(tint);
  doc.rect(x+1,y+12,width-2,10).fill(tint);
  cellText(doc,title,x+7,y+3,width-14,16,{size:7.4,bold:true,color,middle:false});
  let textY=y+24;
  for (const section of layout.sections) {
    cellText(doc,section.value,x+6,textY,width-12,section.height,{...section,middle:false});
    textY+=section.height;
  }
  doc.roundedRect(x+8,y+height-22,width-16,16,3).fill("#f4f7fb");
  cellText(doc,`GSTIN: ${party.gstin || "Not registered"}`,x+8,y+height-22,width-16,16,{size:6.8,bold:true,color:"#334155",pad:1});
}

function drawPartyMeta(doc, ctx, y) {
  const gap=6,cardW=(W-gap*2)/3;
  const billing={name:ctx.partyName,address:ctx.partyAddress,city:ctx.partyCity,state:ctx.partyState,pincode:ctx.partyPincode,email:ctx.partyEmail,mobile:ctx.partyMobile,gstin:ctx.partyGstin};
  const shipping={...billing,address:ctx.shipAddress,city:ctx.shipCity,state:ctx.shipState,pincode:ctx.shipPincode};
  const billLayout=partyCardLayout(doc,billing,cardW),shipLayout=partyCardLayout(doc,shipping,cardW);
  const accountSections=[
    {value:"CURRENT LEDGER BALANCE",size:6.2,bold:true,color:"#64748b"},
    {value:ctx.ledgerStr,size:9,bold:true,color:ctx.ledgerStr.endsWith("CR")?"#087f6e":"#2457a7"},
    {value:`Salesperson: ${ctx.salespersonName || "Unassigned"}`,size:7.2,color:"#334155"},
    ...(ctx.outsideTransport ? [
      {value:`Transporter: ${ctx.transporterName || "Unavailable"}`,size:7.2,bold:true,color:"#172b4d"},
      {value:`Address: ${ctx.transporterAddress || "Unavailable"}`,size:7,color:"#475569"},
      {value:`Mobile: ${ctx.transporterMobile || "Unavailable"}`,size:7,color:"#475569"},
    ] : []),
  ];
  for(const section of accountSections){
    doc.font(section.bold?"Helvetica-Bold":"Helvetica").fontSize(section.size);
    section.height=Math.ceil(doc.heightOfString(section.value,{width:cardW-18,lineGap:0}))+7;
  }
  const cardH=Math.max(billLayout.height,shipLayout.height,28+accountSections.reduce((sum,section)=>sum+section.height,0));
  drawPartyCard(doc,billing,billLayout,M,y,cardW,cardH,"Bill To", "#2457a7", "#edf4ff");
  drawPartyCard(doc,shipping,shipLayout,M+cardW+gap,y,cardW,cardH,"Ship To", "#087f6e", "#eaf8f3");
  const accountX=M+(cardW+gap)*2;
  doc.lineWidth(.65).roundedRect(accountX,y,cardW,cardH,6).fillAndStroke("#f7f9fc","#d6e0ed");
  cellText(doc,"Account & Dispatch",accountX+7,y+3,cardW-14,17,{size:7.4,bold:true,color:"#475569",middle:false});
  let accountY=y+24;
  for(const section of accountSections){
    cellText(doc,section.value,accountX+6,accountY,cardW-12,section.height,{...section,middle:false});
    accountY+=section.height;
  }
  const details=[ctx.biltyNo && `CN / Bilty: ${ctx.biltyNo}`,ctx.ewayBill && `E-Way Bill: ${ctx.ewayBill}`,ctx.lastPaymentText && `Last payment: ${ctx.lastPaymentText}`].filter(Boolean).join("  |  ");
  doc.font("Helvetica").fontSize(7);
  const dispatchH=details ? Math.max(18,Math.ceil(doc.heightOfString(details,{width:W-16,lineGap:0}))+8) : 0;
  const dispatchY=y+cardH+4;
  if(details){
    doc.roundedRect(M,dispatchY,W,dispatchH,4).fill("#f7f9fc");
    cellText(doc,details,M+4,dispatchY,W-8,dispatchH,{size:7,color:"#475569"});
  }
  doc.strokeColor("#000").fillColor("#000");
  return dispatchY+dispatchH+4;
}

const ITEM_COLS = [0.045, 0.345, 0.10, 0.08, 0.09, 0.07, 0.115, 0.155];
const ITEM_HEADERS = ["S.NO", "PARTICULARS", "HSN/SAC", "TAX RATE", "QNTY", "UNIT", "PRICE", "AMOUNT"];
function drawItemHeader(doc, y) {
  const h = 21;
  doc.rect(M,y,W,h).fill("#172b4d");
  let x = M;
  ITEM_COLS.forEach((p, i) => { const cw = W * p; cellText(doc, ITEM_HEADERS[i], x, y, cw, h, { size: 6.8, bold:true,color:"#ffffff",align: i===1?"left":"center" }); x += cw; });
  return y + h;
}
function itemRowHeight(doc,item) {
  doc.font("Helvetica").fontSize(7.2);
  const name=first(item.nameSnapshot,item.productNameSnapshot,item.sku,"-");
  const hsn=first(item.hsnSnapshot,item.hsnCodeSnapshot,item.hsnCode,"-");
  return Math.max(18,Math.ceil(doc.heightOfString(text(name),{width:W*ITEM_COLS[1]-8,lineGap:0}))+8,
    Math.ceil(doc.heightOfString(text(hsn),{width:W*ITEM_COLS[2]-6,lineGap:0}))+8);
}
function drawItemRows(doc, items, y, startIndex = 0) {
  for (let i = 0; i < items.length; i++) {
    const item = items[i],rowH=itemRowHeight(doc,item);
    if((startIndex+i)%2===1)doc.rect(M,y,W,rowH).fill("#f7f9fc");
    border(doc, M, y, W, rowH);
    const name = first(item.nameSnapshot, item.productNameSnapshot, item.sku, "-");
    const hsn = first(item.hsnSnapshot, item.hsnCodeSnapshot, item.hsnCode, "-");
    const rate = n(first(item.gstRateSnapshot, item.gstRate));
    const qty = n(item.qty);
    const price = n(first(item.effectiveRate, item.basicRate, item.rate));
    const amount = n(first(item.taxable, item.taxableAmount, qty * price));
    const unit = first(item.unit, item.netUnit, item.unitSnapshot, item.uqc, "PCS");
    const vals = [startIndex + i + 1, name, hsn, rate ? `${f2(rate)}%` : "0", f2(qty), unit, f2(price), f2(amount)];
    let x = M;
    ITEM_COLS.forEach((p, c) => { const cw = W * p; if (c) vline(doc, x, y, rowH); cellText(doc, vals[c], x, y, cw, rowH, { size: 7.2,bold:c===7,color:c===1?"#172b4d":"#334155",align:c===1?"left":[4,6,7].includes(c)?"right":"center" }); x += cw; });
    y += rowH;
  }
  return y;
}

function totalsLayout(doc, ctx) {
  const words = `Amount in words: ${amountInWords(ctx.grandTotal)}`;
  doc.font("Helvetica-Bold").fontSize(8);
  const wordsH = Math.max(24, Math.ceil(doc.heightOfString(words,{width:W-18,lineGap:0}))+12);
  const bankH = ctx.qrBuffer ? 82 : 42;
  const rowH = 17, headerH = 22;
  const summaryRows = 4 + (ctx.hsn.discount > 0 ? 1 : 0) + (ctx.hsn.charges > 0 ? 1 : 0) + (ctx.hsn.isIGST ? 1 : 2);
  const bodyH = Math.max(headerH + rowH*(ctx.hsn.rows.length+1) + bankH,summaryRows*17+10);
  return {words,wordsH,bankH,rowH,headerH,bodyH,height:wordsH+bodyH};
}

function drawTotals(doc, ctx, y) {
  const leftW = W * .70, rightW = W * .30;
  const { rows, basicTotal, discount, charges, isIGST } = ctx.hsn;
  const {words,wordsH,bankH,rowH,headerH,bodyH:h,height} = totalsLayout(doc,ctx);
  const top = y;
  border(doc, M, y, W, height);
  cellText(doc, words, M+4, y, W-8, wordsH, {bold:true,size:8,middle:false,pad:5});
  y += wordsH;
  hline(doc,M,y,W);
  vline(doc, M + leftW, y, h);

  const cols = [0.25, 0.18, 0.12, 0.10, 0.10, 0.10, 0.15];
  const heads = ["HSN/SAC", "TAXABLE VALUE", "TAX RATE", "CGST", "SGST", "IGST", "TOTAL"];
  let hy = y, x = M;
  doc.rect(M,hy,leftW,headerH).fill("#f1f5f9");
  doc.strokeColor("#d6e0ed");
  cols.forEach((p, i) => { const cw = leftW * p; if (i) vline(doc, x, hy, headerH); cellText(doc, heads[i], x, hy, cw, headerH, { bold: true, size: 6.5, align: "center" }); x += cw; });
  hline(doc, M, hy + headerH, leftW); hy += headerH;

  let taxSum = { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 };
  for (const row of rows) {
    x = M; const vals = [row.hsn, f2(row.taxable), `${f2(row.rate)}%`, row.cgst ? f2(row.cgst) : "", row.sgst ? f2(row.sgst) : "", row.igst ? f2(row.igst) : "", f2(row.total)];
    cols.forEach((p, i) => { const cw = leftW * p; if (i) vline(doc, x, hy, rowH); cellText(doc, vals[i], x, hy, cw, rowH, { size: 6.6, align: "center" }); x += cw; });
    hline(doc, M, hy + rowH, leftW); hy += rowH;
    taxSum.taxable += n(row.taxable); taxSum.cgst += n(row.cgst); taxSum.sgst += n(row.sgst); taxSum.igst += n(row.igst); taxSum.total += n(row.total);
  }
  x = M; const tvals = ["TOTAL", f2(taxSum.taxable), "", isIGST ? "" : f2(taxSum.cgst), isIGST ? "" : f2(taxSum.sgst), isIGST ? f2(taxSum.igst) : "", f2(taxSum.total)];
  cols.forEach((p, i) => { const cw = leftW * p; if (i) vline(doc, x, hy, rowH); cellText(doc, tvals[i], x, hy, cw, rowH, { bold: true, size: 6.8, align: "center" }); x += cw; });
  hline(doc, M, hy + rowH, leftW); hy += rowH;

  const bankY = y + h - bankH;
  hline(doc, M, bankY, leftW);
  const bankCols = ["Bank Name", "A/C No.", "IFSC Code", "Payment QR"];
  const bankVals = [ctx.bankName || "-", ctx.accountNumber || "-", ctx.ifsc || "-"];
  for (let i = 0; i < 4; i++) {
    const bx = M + i * (leftW / 4); if (i) vline(doc, bx, bankY, bankH);
    cellText(doc, `${bankCols[i]}:`, bx + 2, bankY + 2, leftW / 4 - 4, 14, { bold: true, size: 6.8, middle: false });
    if (i < 3) cellText(doc, bankVals[i], bx + 2, bankY + 18, leftW / 4 - 4, bankH-20, { size: 6.8, middle: false });
    else if (!drawImageContain(doc,ctx.qrBuffer,bx+(leftW/4-62)/2,bankY+16,62,62)) cellText(doc,"Not configured",bx,bankY+16,leftW/4,24,{size:6.5,align:"center"});
  }

  let sy = y + 3;
  const sx = M + leftW + 5, sw = rightW - 10;
  const summary = [["Basic", f2(basicTotal)]];
  if (discount > 0) summary.push(["Discounts", `-${f2(discount)}`]);
  if (charges > 0) summary.push(["Charges", f2(charges)]);
  summary.push(["Taxable Value", f2(taxSum.taxable)]);
  if (isIGST) summary.push(["IGST", f2(taxSum.igst)]); else { summary.push(["CGST", f2(taxSum.cgst)]); summary.push(["SGST", f2(taxSum.sgst)]); }
  summary.push(["RoundOff", f2(ctx.roundOff)]);
  summary.push(["Grand Total", f2(ctx.grandTotal)]);
  for (let i = 0; i < summary.length; i++) {
    const last = i === summary.length - 1;
    if(last)doc.rect(sx,sy,sw,21).fill("#edf4ff");
    if (i) hline(doc, sx, sy, sw);
    cellText(doc, summary[i][0], sx, sy, sw * .54, last?21:17, { bold: last, size: 7.2,color:"#172b4d" });
    cellText(doc, summary[i][1], sx + sw * .54, sy, sw * .46, last?21:17, { bold: last, size: last?8.4:7.2,color:"#172b4d",align: "right",pad:2 });
    sy += 17;
  }
  return top + height;
}

function termsSignatureLayout(doc,ctx) {
  const terms = ctx.terms || "GOODS ONCE SOLD CANNOT BE TAKEN BACK, TRANSPORTATION RISK AT BUYER SIDE";
  doc.font("Helvetica").fontSize(6.8);
  const termsH=Math.ceil(doc.heightOfString(terms,{width:W*.70-16,lineGap:0}));
  doc.font("Helvetica").fontSize(7);
  const nameH=Math.max(14,Math.ceil(doc.heightOfString(`For ${ctx.companyName}`,{width:W*.30-14,lineGap:0}))+6);
  return {terms,nameH,height:Math.max(58,termsH+30,nameH+42)};
}

function drawTermsSignature(doc, ctx, y) {
  const {terms,nameH,height:h} = termsSignatureLayout(doc,ctx);
  const leftW = W * .70, rightW = W * .30;
  border(doc, M, y, W, h); vline(doc, M + leftW, y, h);
  cellText(doc, "Terms & Conditions:", M + 4, y + 3, leftW - 8, 14, { bold: true, size: 7.2, middle: false });
  cellText(doc, terms, M + 4, y + 17, leftW - 8, h-21, { size: 6.8, middle: false });

  const sx = M + leftW;
  cellText(doc, `For ${ctx.companyName}`, sx + 4, y + 3, rightW - 8, nameH, { size: 7, align: "center",middle:false });
  if (!drawImageContain(doc, ctx.signature, sx + 15, y + nameH + 4, rightW - 30, 22)) hline(doc,sx+25,y+h-17,rightW-50);
  cellText(doc, "AUTHORIZED SIGNATORY", sx + 4, y + h-14, rightW - 8, 12, { size: 6.8, align: "center" });
  return y + h;
}

function continuationLayout(doc, ctx, pageNo) {
  const leftW=W*.59,rightW=W*.36;
  const details=[ctx.companyGstin && `GSTIN: ${ctx.companyGstin}`,ctx.companyAddress].filter(Boolean).join("\n");
  const reference=`Invoice No: ${ctx.invoiceNo}\nDate: ${ctx.invoiceDate}\nPage: ${pageNo}`;
  doc.font("Helvetica-Bold").fontSize(10);
  const nameH=Math.ceil(doc.heightOfString(ctx.companyName,{width:leftW-6}))+6;
  doc.font("Helvetica").fontSize(7);
  const detailsH=Math.ceil(doc.heightOfString(details,{width:leftW-6}))+6;
  doc.font("Helvetica-Bold").fontSize(7.5);
  const referenceH=Math.ceil(doc.heightOfString(reference,{width:rightW-6}))+6;
  const height=Math.max(52,nameH+detailsH+14,referenceH+14);
  return {leftW,rightW,details,reference,nameH,detailsH,referenceH,height};
}

function addContinuationPage(doc, ctx, pageNo) {
  drawRupioFooter(doc);
  doc.addPage({ size: "A4", margin: 0 });
  const y = M;
  const {leftW,rightW,details,reference,nameH,detailsH,referenceH,height}=continuationLayout(doc,ctx,pageNo);
  doc.lineWidth(.65).roundedRect(M,y,W,height,5).fillAndStroke("#f7f9fc","#d6e0ed");
  cellText(doc,ctx.companyName,M+8,y+7,leftW,nameH,{bold:true,size:10,color:"#172b4d",middle:false});
  cellText(doc,details,M+8,y+7+nameH,leftW,detailsH,{size:7,color:"#475569",middle:false});
  cellText(doc,reference,M+W-rightW-8,y+7,rightW,referenceH,{bold:true,size:7.5,color:"#172b4d",align:"right",middle:false});
  doc.strokeColor("#000").fillColor("#000");
  return y+height+8;
}

export async function buildMasterSalesInvoicePdf({ invoice = {}, company = {}, customer = {}, bank = {}, ledgerSigned = null, companySalesValue = 0, salespersonName = "", transporter = null, lastPayment = null, companyLogo = null, signature = null, appLogo = null } = {}) {
  // Database lookups return null when optional profile/bank records are absent.
  // Parameter defaults only handle undefined, so normalize before reading fields.
  company = company ?? {};
  customer = customer ?? {};
  bank = bank ?? {};
  const companyName = first(company.companyName, company.tradeName, "Company");
  const upiId = text(bank.upiId);
  let qrBuffer = null;
  if (upiId) {
    const payload = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(companyName)}&am=${encodeURIComponent(f2(invoice.grandTotal))}&cu=INR&tn=${encodeURIComponent(`Invoice ${invoice.invoiceNo || ""}`)}`;
    try { qrBuffer = await QRCode.toBuffer(payload, { type: "png", width: 240, margin: 1, errorCorrectionLevel: "M" }); } catch { qrBuffer = null; }
  }
  const eInvoice = invoice.eInvoice && typeof invoice.eInvoice === "object" ? invoice.eInvoice : {};
  // The company setting controls the same fields as the invoice form.
  const showEInvoice = company.eInvoiceEnabled !== false && String(invoice.invoiceType || "").toUpperCase() !== "PERFORMA" && !/^(?:Performa|Proforma)\s+Invoice-/i.test(String(invoice.invoiceNo || ""));
  let eInvoiceQrBuffer = null;
  if (showEInvoice && text(eInvoice.signedQrPayload)) {
    try { eInvoiceQrBuffer = await QRCode.toBuffer(text(eInvoice.signedQrPayload), { type: "png", width: 180, margin: 1, errorCorrectionLevel: "M" }); } catch { eInvoiceQrBuffer = null; }
  }
  const c = customerContact(customer);
  const a = customerAddress(customer, invoice);
  const shipping = customerAddress(customer, invoice, true);
  const ledgerStr = ledgerSigned === null || ledgerSigned === undefined || !Number.isFinite(Number(ledgerSigned)) ? "Unavailable" : `INR ${Math.abs(Number(ledgerSigned)).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2})} ${Number(ledgerSigned) >= 0 ? "DR" : "CR"}`;
  const lastPaymentText = lastPayment ? `${dateOnly(lastPayment.date)}${n(lastPayment.amount) ? ` — INR ${f2(lastPayment.amount)}` : ""}` : "";
  const transport = invoice.transportAssignment || {};
  const bookingStation = transport.bookingStationId ? transporter?.stations?.find(row => String(row._id || row.stationId || "") === String(transport.bookingStationId)) : null;
  const isPerforma =
    String(invoice.invoiceType || "").toUpperCase() === "PERFORMA" ||
    /^(?:Performa|Proforma)\s+Invoice-/i.test(String(invoice.invoiceNo || ""));
  const ctx = {
    invoice,
    isPerforma,
    companyName,
    companyAddress: company.registeredAddress || "",
    companyCity: company.city || "",
    companyState: company.state || "",
    companyPincode: company.pincode || "",
    companyEmail: company.email || "",
    companyMobile: company.mobile || "",
    companyGstin: company.gstin || "",
    companyLogo,
    signature,
    appLogo,
    qrBuffer,
    invoiceNo: String(invoice.invoiceNo || "").replace(/^Performa(?=\s+Invoice-)/i,"Proforma"),
    invoiceDate: dateOnly(invoice.date),
    ewayBill: first(invoice.arn, invoice.ARN),
    eInvoiceStatus: text(eInvoice.status || "NOT_GENERATED").replaceAll("_", " "),
    eInvoiceIrn: text(eInvoice.irn),
    eInvoiceAckNo: text(eInvoice.ackNo),
    eInvoiceAckDate: dateOnly(eInvoice.ackDate),
    eInvoiceQrBuffer,
    showEInvoice,
    partyName: first(invoice.customerNameSnapshot, customer.localName, customer.companyName),
    partyAddress: a.address,
    shipAddress:shipping.address,shipCity:shipping.city,shipState:shipping.state,shipPincode:shipping.pincode,
    partyCity: a.city,
    partyState: a.state,
    partyPincode: a.pincode,
    partyEmail: c.email || customer.email || "",
    partyMobile: c.mobile || customer.companyContactNumber || customer.ownerMobile || "",
    partyGstin: first(invoice.gstinSnapshot, customer.displayIdentifier && String(customer.displayIdentifier).length === 15 ? customer.displayIdentifier : ""),
    ledgerStr,
    salespersonName: first(invoice.salespersonNameSnapshot,salespersonName),
    lastPaymentText,
    outsideTransport: String(transport.mode || "").toUpperCase() === "OUTSIDE",
    transporterName: first(transport.transporterNameSnapshot,transporter?.name),
    transporterAddress: first(transport.transporterAddressSnapshot,transport.bookingStationAddressSnapshot,bookingStation?.address,transporter?.address),
    transporterMobile: first(transport.transporterMobileSnapshot,bookingStation?.contacts?.find(row=>row.active!==false && row.phone)?.phone,transporter?.mobile),
    biltyNo: first(invoice.consignmentNote?.cnNumber, invoice.delivery?.biltyNo, invoice.CNNumber),
    bankName: bank.bankName || "",
    accountNumber: bank.accountNumber || "",
    ifsc: bank.ifsc || "",
    upiId,
    terms: company.invoiceTerms || "",
    grandTotal: n(invoice.grandTotal),
    roundOff: n(invoice.roundOff),
    hsn: buildHsnRows(invoice),
  };

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 0,
        autoFirstPage: true,
        info: {
          Title: ctx.isPerforma ? `Proforma Invoice ${ctx.invoiceNo}` : `Invoice ${ctx.invoiceNo}`,
          Author: ctx.companyName,
          Subject: ctx.isPerforma ? "Proforma Invoice" : "Tax Invoice",
        },
      });
      const chunks = [];
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      if (["CANCELLED", "DELETED"].includes(String(invoice.status || invoice.workflowStatus || "").toUpperCase())) {
        doc.save();
        doc.opacity(0.12).fillColor("#555").font("Helvetica-Bold").fontSize(62);
        doc.rotate(-18, { origin: [A4_W / 2, A4_H / 2] });
        doc.text("CANCELLED", 110, A4_H / 2 - 30, { width: 380, align: "center" });
        doc.restore();
      }

      let y = M;
      y = drawHeader(doc, ctx, y);
      y = drawEInvoiceBlock(doc, ctx, y);
      y = drawPartyMeta(doc, ctx, y);
      y = drawItemHeader(doc, y);

      const items = Array.isArray(invoice.items) ? invoice.items : [];
      const totalsEstimate = totalsLayout(doc,ctx).height;
      const termsEstimate = termsSignatureLayout(doc,ctx).height;
      const summaryHeight=6+totalsEstimate+termsEstimate;
      const rowHeights=items.map(item=>itemRowHeight(doc,item));
      const remainingHeights=Array(items.length+1).fill(0);
      for(let i=items.length-1;i>=0;i--)remainingHeights[i]=remainingHeights[i+1]+rowHeights[i];
      let index=0,pageNo=1;
      while(index<items.length){
        const available=A4_H-M-y;
        if(remainingHeights[index]+summaryHeight<=available){
          y=drawItemRows(doc,items.slice(index),y,index);
          index=items.length;
          break;
        }
        let end=index,used=0;
        // Leave the final item with its totals when they fit on a fresh page.
        const freshY=M+continuationLayout(doc,ctx,pageNo+1).height+8+21;
        const keepLastWithTotals=rowHeights.at(-1)+summaryHeight < A4_H-M-freshY;
        while(end<items.length && used+rowHeights[end]<=available-16){
          if(keepLastWithTotals && end===items.length-1)break;
          used+=rowHeights[end++];
        }
        if(end===index && pageNo>1 && rowHeights[index]>available-16){
          throw new Error(`Invoice item ${index+1} is too tall for a page. Shorten its description before printing.`);
        }
        if(end>index){y=drawItemRows(doc,items.slice(index,end),y,index);index=end;}
        if(index>=items.length)break;
        cellText(doc,"Continued on next page",M,y,W,16,{size:6.5,color:"#64748b",align:"right"});
        pageNo += 1;
        y = addContinuationPage(doc, ctx, pageNo);
        y = drawItemHeader(doc, y);
      }
      if (y + summaryHeight > A4_H - M) {
        pageNo += 1;
        y = addContinuationPage(doc, ctx, pageNo);
      }
      y += 6;
      y = drawTotals(doc, ctx, y);
      drawTermsSignature(doc, ctx, y);
      drawRupioFooter(doc);

      doc.end();
    } catch (error) { reject(error); }
  });
}
