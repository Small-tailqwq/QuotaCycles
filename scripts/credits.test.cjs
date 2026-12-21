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
 assert.equal(creditSummary([m,{model:'unknown'}],15).used,v.used);
 assert.equal(creditSummary([m,{model:'unknown'}],15).full,null);
 const s={model:'gpt-6.2-sol',input:1000000,cached:1000000,output:1000000};
 assert.equal(creditSummary([m,s],100).used,v.used+302.5);
});

test('credit subtotals only project when auto-review is the sole missing rate', () => {
  const priced = {model:'gpt-6.3-astra', input:1e6, cached:1e6, output:1e6};
  const review = {...priced, model:'codex-auto-review'};
  const unknown = {...priced, model:'unpriced'};
  const mixed = creditSummary([priced,review],20);
  assert.equal(mixed.used,1210);
  assert.equal(mixed.cachedTokens,1e6);
  assert.equal(mixed.cache,10);
  assert.equal(mixed.full,6050);
  assert.equal(mixed.remaining,4840);
  assert.equal(mixed.approximate,true);
  assert.deepEqual(mixed.skipped,[{model:review.model,issue:'missing-rate'}]);
  assert.equal(creditSummary([review],20),null);
  assert.equal(creditSummary([priced,review],4).full,null);
  assert.equal(creditSummary([priced,review],20,false).full,null);
  assert.equal(creditSummary([priced,review,unknown],20).full,null);
  assert.equal(creditSummary([priced,{...review,cached:undefined}],20).full,null);
  assert.equal(creditSummary([priced,{...unknown,output:NaN}],20).used,1210);
});
