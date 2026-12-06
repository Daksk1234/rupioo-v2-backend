import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBookDate,requireBookDate} from '../src/utils/bookDate.js';
test('all supported text date variants normalize to the same calendar date',()=>{
 const examples=['06 Apr 2026','6 April 2026','06 April 2026','06 Apr 26','06 April 26','06/04/26','6/4/26','6/4/2026','06-04-2026','06-04-26','6-4-2026','6-4-26','2026-04-06','2026/4/6','6.4.26','6-Apr-26','April 6, 2026','2026-04-06T00:00:00.000Z','06/APR/26'];
 for(const value of examples)assert.equal(requireBookDate(value).toISOString().slice(0,10),'2026-04-06',value);
});
test('invalid dates do not silently roll over or become today; Excel US date accepted only if unambiguous',()=>{
 for(const value of ['31/4/26','29/2/26','2026-02-30','not a date','',46000,'6 abc 26','2026-13-01'])assert.equal(parseBookDate(value),null,String(value));
 assert.equal(requireBookDate('29 Feb 2024').toISOString().slice(0,10),'2024-02-29');
 assert.equal(requireBookDate('5/31/2025').toISOString().slice(0,10),'2025-05-31');
});
