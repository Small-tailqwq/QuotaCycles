const test=require('node:test');
const assert=require('node:assert/strict');
const {estimatePlan,normalizePlan}=require('../dist/shared/accountEstimate');
const {creator,groupAccounts}=require('../dist/main/providers/codex/accountEstimates');
const {observeWeek,newHistory,addHistoryUsage}=require('../dist/main/providers/codex/cycleHistory');
const week=7*86400000, now=100*week;
function history(key,values,scoped=true){
 const h=newHistory();
 values.forEach((v,i)=>{
   const end=now-i*week;
   const tick=(delta,used_percent)=>observeWeek(h,{rate_limits:{plan_type:'prolite',
     primary:{window_minutes:10080,resets_at:end/1000,used_percent}}},end-week+delta);
   tick(1000,0);tick(5000,50);
   addHistoryUsage(h,{model:'gpt-6.3-astra',timestampMs:end-week+3000,speed:'Standard',
    inputTokens:v*2500,cacheReadTokens:0,outputTokens:0,costUSD:1});
 });
 return {owner:key?creator({creator_account_id:key,account_scoped:scoped}):undefined,history:h};
}
test('same reset across accounts keeps estimates separate and hides raw IDs',()=>{
 const a=history('account-alpha',[27000,28000,29000]),b=history('account-beta',[30000,31000,32000]);
 const r=groupAccounts([a,b],b.owner.key,now);
 assert.equal(r.accounts.length,2);
 assert.equal(r.accounts[0].current,true);
 assert.equal(r.accounts[0].optimistic,31500);
 assert.equal(r.accounts[1].optimistic,28500);
 assert.equal(r.accounts[1].median,28000);
 assert.equal(normalizePlan('Pro 100'),'pro100');
 assert.doesNotMatch(JSON.stringify(r),/account-alpha|account-beta/);
});
test('unverified sources do not get assigned to the active account',()=>{
 const a=history('user',[28000,28000,28000]);
 const r=groupAccounts([a,history(null,[90000])],a.owner.key,now);
 assert.equal(r.unknown,1);assert.equal(r.accounts[0].count,2);
 assert.equal(r.accounts[0].optimistic,null);
 assert.equal(r.accounts[0].weeks[0].reason,'归属不明');
 const unscoped=groupAccounts([history('user',[25000,25000,25000],false)],null,now);
 assert.equal(unscoped.accounts[0].count,0);
});
test('current, small, incomplete, unknown-rate and duplicate periods do not inflate the estimate',()=>{
 const valid={key:'codex.account.7d',reset:now,start:now-week,end:now,pct:50,full:1,
   models:[{model:'gpt-6.3-astra',input:70000000,cached:0,output:0,speed:'Standard'}]};
 const bad=[{partial:true},{pct:20},{models:[...valid.models,{model:'missing'}]}];
 const r=estimatePlan([valid,valid,{...valid,end:now+100,reset:now+100,start:now-50},
   ...bad.map((v,i)=>({...valid,...v,reset:now-(i+1)*week,end:now-(i+1)*week,start:now-(i+2)*week}))],now);
 assert.equal(r.count,1);assert.equal(r.median,28000);assert.equal(r.optimistic,null);
});

test('rolling index excludes the observation, skipped periods and older samples',()=>{
 const source=history('A',[36000,35000,34000,33000,32000,31000,30000,29000]);
 const a=groupAccounts([source],null,now).accounts[0];
 assert.equal(a.count,6);
 assert.equal(a.average,33500);
 assert.equal(a.weeks[0].prior,32500);
 assert.equal(a.weeks[0].index,100*36000/32500);
 assert.equal(a.weeks.at(-2).index,null);
 const open=groupAccounts([source],null,now-1000).accounts[0];
 assert.equal(open.average,32500);
 assert.equal(open.weeks[0].active,true);
 assert.equal(open.weeks[0].index,a.weeks[0].index);
});
test('model mix uses credits across speeds and never merges two model baselines',()=>{
 const src=history('A',[28000,27000,12000,11000,8000]);
 const rows=Object.values(src.history.usage);
 rows[2].model=rows[3].model=rows[4].model='gpt-6.2-astra';
 addHistoryUsage(src.history,{model:'gpt-6.3-astra',timestampMs:rows[4].timestampMs,speed:'Fast',
    inputTokens:10000000,cacheReadTokens:0,outputTokens:0,costUSD:1});
 const series=groupAccounts([src],null,now).accounts;
 assert.equal(series.find(s=>s.model==='gpt-6.3-astra').average,27500);
 assert.equal(series.find(s=>s.model==='gpt-6.2-astra').average,11500);
 assert.equal(series.find(s=>s.model==='mixed').average,null);
 const {modelMix}=require('../dist/shared/accountEstimate');
 const m={model:'gpt-6.3-astra',input:1000000,cached:0,output:0};
 assert.equal(modelMix({models:[m,{...m,speed:'Fast'},{...m,model:'gpt-6-luna',input:20000000}]}).model,m.model);
});

test('Skydive correction belongs to the matching account only and never changes a closed baseline twice',()=>{
  const a=history('a',[27000,28000,29000]), b=history('b',[27000,28000,29000]);
  const sky={[a.owner.key]:[[now-week,now-week+4000]]};
  const stats=groupAccounts([a,b],a.owner.key,now,undefined,sky).accounts;
  assert.equal(stats[0].weeks[0].skySeconds,4);
  assert.equal(stats[0].weeks[0].skyShare,4/180);
  assert.ok(stats[0].average>stats[1].average);
  assert.equal(stats[1].weeks[0].skyShare,null);
  assert.equal(stats[1].average,28000);
  assert.deepEqual(groupAccounts([a,b],a.owner.key,now,undefined,sky).accounts,stats);
});
