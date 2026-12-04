import test from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import { buildMasterSalesInvoicePdf,amountInWords } from '../src/services/masterInvoicePdfService.js';
import {PDFParse} from 'pdf-parse';

const invoice = { invoiceNo: 'TEST-001', date: '2026-09-19', customerNameSnapshot: 'Test Buyer', grandTotal: 118, items: [] };
function assertPdf(buffer) {
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.subarray(0, 5).toString(), '%PDF-');
  assert.match(buffer.subarray(-32).toString(), /%%EOF/);
}
for (const [name, bank] of [['null bank', null], ['omitted bank', undefined], ['bank without UPI', { bankName: 'Test Bank', accountNumber: '12345', ifsc: 'TEST0000001' }]]) {
  test(`invoice PDF renders with ${name} and does not create a payment QR`, async (t) => {
    const qr = t.mock.method(QRCode, 'toBuffer');
    assertPdf(await buildMasterSalesInvoicePdf({ invoice, company: { companyName: 'Test Company' }, bank }));
    assert.equal(qr.mock.callCount(), 0);
  });
}
test('missing optional company and customer records retain invoice snapshot and render', async () => {
  assertPdf(await buildMasterSalesInvoicePdf({ invoice, company: null, customer: null, bank: null }));
});
test('configured UPI still generates the correct payment QR and valid PDF', async (t) => {
  const qr = t.mock.method(QRCode, 'toBuffer');
  assertPdf(await buildMasterSalesInvoicePdf({ invoice, company: { companyName: 'Test & Company' }, bank: { upiId: 'test@bank', bankName: 'Test Bank' } }));
  assert.equal(qr.mock.callCount(), 1);
  const url = new URL(qr.mock.calls[0].arguments[0]);
  assert.equal(url.protocol, 'upi:');
  assert.equal(url.searchParams.get('pa'), 'test@bank');
  assert.equal(url.searchParams.get('pn'), 'Test & Company');
  assert.equal(url.searchParams.get('am'), '118.00');
  assert.equal(url.searchParams.get('tn'), 'Invoice TEST-001');
});

test('amount in words preserves rupees, paise and Indian number groups',()=>{
  for(const [amount,words] of [
    [0,'Rupees Zero Only'],
    [118.49,'Rupees One Hundred Eighteen and Forty Nine Paise Only'],
    [12345678.5,'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Fifty Paise Only'],
    [1.999,'Rupees Two Only'],
  ])assert.equal(amountInWords(amount),words);
});

test('invoice PDF includes units, complete amount words and one bank payment QR without the GPay/MICR rows',async()=>{
  const items=['PCS','KG','MTR','ROLL'].map((unit,index)=>({nameSnapshot:`Product ${index+1}`,hsnSnapshot:'4819',qty:10,unit,rate:100,taxable:1000,gstRateSnapshot:18}));
  const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,grandTotal:4720.5,items},company:{companyName:'Sample Company',gpayNumber:'1234567890'},bank:{bankName:'Sample Bank',accountNumber:'000000000000',ifsc:'TEST0000001',micr:'123456789',upiId:'preview@bank'}});
  const parser=new PDFParse({data:buffer});
  try {
    const result=await parser.getText();
    assert.equal(result.total,1);
    assert.match(result.text,/QNTY\s+UNIT\s+PRICE/);
    for(const unit of ['PCS','KG','MTR','ROLL'])assert.ok(result.text.includes(`10.00 ${unit} 100.00`),unit);
    assert.ok(result.text.includes('Amount in words: Rupees Four Thousand Seven Hundred Twenty and Fifty Paise Only'));
    assert.equal((result.text.match(/Payment QR:/g)||[]).length,1);
    assert.ok(!/GPay|MICR No\.|UPI ID:/.test(result.text));
    assert.ok(result.text.includes('AUTHORIZED SIGNATORY'));
  } finally {await parser.destroy();}
});

test('multipage invoice retains units and places totals, terms and payment QR on the final page',async()=>{
  const items=Array.from({length:36},(_,index)=>({nameSnapshot:`Product ${index+1}`,hsnSnapshot:'4819',qty:1,unit:'NOS',rate:100,taxable:100,gstRateSnapshot:18}));
  const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,items,grandTotal:4248},company:{companyName:'Sample Company',gstin:'18ABCDE1234F1Z5',registeredAddress:'Full Company Road Address'},bank:{upiId:'preview@bank'}});
  const parser=new PDFParse({data:buffer});
  try {
    const result=await parser.getText();
    assert.ok(result.total>=2);
    assert.equal((result.text.match(/\bNOS\b/g)||[]).length,36);
    const final=result.pages.at(-1).text;
    assert.ok(final.includes('Full Company Road Address'));
    assert.ok(final.includes('Rupees Four Thousand Two Hundred Forty Eight Only'));
    assert.ok(final.includes('Terms & Conditions:'));assert.ok(final.includes('Payment QR:'));
    assert.equal((result.text.match(/Amount in words:/g)||[]).length,1);
  } finally {await parser.destroy();}
});

test('invoice prints ledger balance and separate billing and shipping addresses',async()=>{
  const buffer=await buildMasterSalesInvoicePdf({invoice,ledgerSigned:1450,customer:{addresses:[{type:'BILLING',address:'Billing Road',city:'Guwahati',state:'Assam',pincode:'781001'},{type:'SHIPPING',address:'Delivery Warehouse Road',city:'Jorhat',state:'Assam',pincode:'785001'}]}});
  const parser=new PDFParse({data:buffer});
  try {
    const result=await parser.getText();
    assert.ok(result.text.includes('CURRENT LEDGER BALANCE'));assert.ok(result.text.includes('INR 1,450.00 DR'));
    assert.ok(result.text.includes('Bill To'));assert.ok(result.text.includes('Ship To'));
    assert.ok(result.text.includes('Billing Road'));assert.ok(result.text.includes('Delivery Warehouse Road'));
  } finally {await parser.destroy();}
});

test('redesigned header preserves long company details and generated e-invoice references',async()=>{
  const companyName='Sample Industrial Packaging and Distribution Private Limited';
  const address='Plot 42, Second Floor, Industrial Complex, Business Development Park, Near Regional Transport Office';
  const irn='0123456789abcdef'.repeat(4);
  const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,eInvoice:{status:'GENERATED',irn,ackNo:'123456789012345',ackDate:'2026-11-26',signedQrPayload:'SAMPLE E-INVOICE TEST'}},companySalesValue:50000001,company:{companyName,registeredAddress:address,email:'accounts@example.test',mobile:'0000000000',gstin:'18ABCDE1234F1Z5'}});
  const parser=new PDFParse({data:buffer});
  try {
    const result=await parser.getText();const content=result.pages[0].text.replace(/\s+/g,' ');
    for(const value of [companyName,address,irn,'123456789012345','TAX INVOICE','INVOICE NUMBER','E-INVOICE QR','accounts@example.test','18ABCDE1234F1Z5'])assert.ok(content.includes(value),value);
  } finally {await parser.destroy();}
});

test('Performa invoice uses one clear document title without an empty e-invoice panel for a small customer',async()=>{
  const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,invoiceType:'PERFORMA',invoiceNo:'Performa Invoice-123'}});
  const parser=new PDFParse({data:buffer});
  try {
    const result=await parser.getText();
    assert.equal((result.text.match(/PERFORMA INVOICE/g)||[]).length,1);
    assert.ok(result.text.includes('Performa Invoice-123'));assert.ok(!result.text.includes('GST E-INVOICE'));
    assert.ok(!result.text.includes('IRP QR'));assert.ok(!result.text.includes('E-INVOICE QR'));
  } finally {await parser.destroy();}
});

for(const [companySalesValue,visible] of [[undefined,false],[0,false],[49999999,false],[50000000,false],[50000000.01,true],[90000000,true]]){
  test(`GST e-invoice print details use company sales ${companySalesValue}, regardless of customer turnover`,async(t)=>{
    const qr=t.mock.method(QRCode,'toBuffer');
    const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,gstinSnapshot:'18ABCDE1234F1Z5',eInvoice:{irn:'TEST-IRN',signedQrPayload:'TEST-SIGNED-QR'}},companySalesValue,customer:{annualTurnover:visible?0:90000000},company:{gstin:'18AAAAA0000A1Z1'}});
    const parser=new PDFParse({data:buffer});
    try{
      const {text}=await parser.getText();
      assert.equal(text.includes('GST E-INVOICE'),visible);
      assert.equal(text.includes('TEST-IRN'),visible);
      assert.equal(qr.mock.callCount(),visible?1:0);
      assert.ok(text.includes('18ABCDE1234F1Z5'));assert.ok(text.includes('18AAAAA0000A1Z1'));
    }finally{await parser.destroy();}
  });
}

test('third card prints salesperson and outside transporter snapshots; local transport details are omitted',async()=>{
  for(const mode of ['OUTSIDE','LOCAL']){
    const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,transportAssignment:{mode,transporterNameSnapshot:'Snapshot Carrier',transporterAddressSnapshot:'Carrier Booking Road',transporterMobileSnapshot:'9876543210'},consignmentNote:{cnNumber:'CN-123'}},ledgerSigned:-1234.5,salespersonName:'Salesperson Example',transporter:{name:'Changed Carrier',address:'Changed Address',mobile:'0000000000'}});
    const parser=new PDFParse({data:buffer});
    try{
      const {text}=await parser.getText();
      for(const value of ['Account & Dispatch','INR 1,234.50 CR','Salesperson Example','CN-123','DATE','19/9/2026'])assert.ok(text.includes(value),value);
      for(const value of ['Snapshot Carrier','Carrier Booking Road','9876543210'])assert.equal(text.includes(value),mode==='OUTSIDE',value);
      assert.ok(!text.includes('Changed Carrier'));
      assert.ok(!text.includes('INVOICE DATE'));
    }finally{await parser.destroy();}
  }
});

test('twelve normal lines fit on one page and long product names wrap without losing content',async()=>{
  const longName='Industrial packaging product with a long descriptive name and a fully wrapped specification';
  const items=Array.from({length:12},(_,i)=>({nameSnapshot:i===0?longName:`Product ${i+1}`,hsnSnapshot:'48191010',qty:10,unit:'PCS',rate:100,taxable:1000,gstRateSnapshot:18}));
  const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,items,grandTotal:14160},company:{companyName:'Sample Company'}});
  const parser=new PDFParse({data:buffer});
  try{
    const result=await parser.getText();
    assert.equal(result.total,1);
    assert.ok(result.text.replace(/\s+/g,' ').includes(longName));
    for(let i=2;i<=12;i++)assert.ok(result.text.includes(`Product ${i}`));
  }finally{await parser.destroy();}
});

test('three-column cards retain complete multiline party and carrier details',async()=>{
  const address='Booking Office, Plot 24, Regional Transport Complex, National Highway, Guwahati, Assam 781034';
  const name='North East Logistics Private Limited';
  const buffer=await buildMasterSalesInvoicePdf({invoice:{...invoice,transportAssignment:{mode:'OUTSIDE'}},customer:{localName:'Buyer Company',addresses:[{type:'BILLING',address:'Main Market, Commercial Complex',city:'Guwahati',state:'Assam',pincode:'781001'},{type:'SHIPPING',address:'Warehouse 2, Industrial Road',city:'Jorhat',state:'Assam',pincode:'785001'}]},salespersonName:'A salesperson with a longer full name',transporter:{name,address,mobile:'9876543210'}});
  const parser=new PDFParse({data:buffer});
  try{
    const result=await parser.getText(),content=result.text.replace(/\s+/g,' ');
    for(const value of [name,address,'Guwahati, Assam, 781001','Jorhat, Assam, 785001','A salesperson with a longer full name','9876543210'])assert.ok(content.includes(value),value);
  }finally{await parser.destroy();}
});
