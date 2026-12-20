const test=require('node:test'),assert=require('node:assert/strict');
const {creditSummary,addCodexCounts}=require('../dist/shared/codexCredits');
const {estimateUsageCost}=require('../dist/main/modelPricing');
test('Standard billing distinguishes API long context from credits',()=>{
 const m={model:'gpt-6.3-astra'};
 const call={model:m.model,inputTokens:100000,cacheReadTokens:900000,outputTokens:10000,cacheCreationTokens:0,timestampMs:Date.now()};
 addCodexCounts(m,call);
 const v=creditSummary([m],20);
 assert.equal(v.used,39);assert.equal(v.cache,9);assert.equal(v.share,900/39);
 assert.equal(v.full,195);assert.equal(v.remaining,156);
 assert.ok(Math.abs(estimateUsageCost(call).costUSD-2.92)<1e-8);
});
test('historical usage, mixed models, unsupported and small samples',()=>{
 const m={model:'gpt-6.3-astra',input:1000000,cached:12000000,output:300000};
 const v=creditSummary([m],16);
 assert.ok(Math.abs(v.used-620)<1e-8);
 assert.equal(creditSummary([m],3).full,null);
 assert.equal(creditSummary([m],88,false).full,null);
 assert.equal(creditSummary([m,{model:'unknown'}],15),null);
 const s={model:'gpt-6.2-sol',input:1000000,cached:1000000,output:1000000};
 assert.equal(creditSummary([m,s],100).used,v.used+302.5);
});
