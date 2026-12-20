const test=require('node:test'), assert=require('node:assert/strict');
const {quotaAgent}=require('../dist/main/quotaAgent');
const http=require('node:http'),https=require('node:https');
const url='https://quota.invalid/usage';
test('reject missing, bypassed or unrecognized system proxy',async()=>{
 for(const route of ['','DIRECT','DIRECT; PROXY localhost:7997','SOCKS localhost:7997','PROXY localhost:0','PROXY 127.0.0.1:99999','PROXY example.invalid:443']){
   await assert.rejects(quotaAgent(url,async()=>route),/proxy-required/);
 }
 await assert.rejects(quotaAgent(url,async()=>{throw Error()}),/proxy-required/);
 await assert.rejects(quotaAgent(url),/proxy-required/);
});
test('CONNECT failure and closed proxy never fall through to DIRECT',async()=>{
 const proxy=http.createServer(); let connects=0,lookups=0;
 proxy.on('connect',(req,socket)=>{
   connects++;assert.equal(req.url,'quota.invalid:443');
   assert.equal(req.headers.authorization,undefined);
   socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
 });
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 const port=proxy.address().port;
 const attempt=async()=>{
   const agent=await quotaAgent(url,async()=>'PROXY 127.0.0.1:'+port+'; DIRECT');
   return new Promise(resolve=>https.get(url,{agent,lookup(){lookups++;throw Error('direct')}},res=>{res.resume();resolve(res.statusCode)}).on('error',e=>resolve(e.code)));
 };
 try{assert.equal(await attempt(),502)}finally{await new Promise(r=>proxy.close(r))}
 assert.equal(await attempt(),'ECONNREFUSED');
 assert.equal(connects,1);assert.equal(lookups,0);
});
