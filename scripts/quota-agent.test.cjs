const test=require('node:test'), assert=require('node:assert/strict');
const {quotaAgent, quotaGet}=require('../dist/main/quotaAgent');
const http=require('node:http'),https=require('node:https');
const { EventEmitter } = require('node:events');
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

test('a stalled proxy lookup times out without starting a late request', async t => {
  let finish;
  const lookup = new Promise(resolve => { finish = resolve; });
  const request = t.mock.method(https, 'request', () => { throw Error('unexpected GET'); });
  await assert.rejects(quotaGet(url, {}, { resolveProxy: () => lookup, timeoutMs: 20 }), /timeout/);
  finish('PROXY localhost:7997');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request.mock.callCount(), 0);
});

test('deadline closes the proxy socket while CONNECT is stalled', { timeout: 4000 }, async t => {
  const proxy = http.createServer();
  let tunnel;
  t.after(() => {
    tunnel?.destroy();
    proxy.close();
  });
  const disconnected = new Promise(resolve => {
    proxy.on('connect', (req, socket) => {
      tunnel = socket;
      assert.equal(req.url, 'quota.invalid:443');
      assert.equal(req.headers.authorization, undefined);
      socket.once('end', resolve);
      socket.resume();
    });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const resolveProxy = async () => 'PROXY 127.0.0.1:' + proxy.address().port + '; DIRECT';
  await assert.rejects(quotaGet(url, { Authorization: 'fixture' }, { resolveProxy, timeoutMs: 500 }), /timeout/);
  await disconnected;
});

test('a partial response cannot keep the request alive past its deadline', async t => {
  let signal;
  t.mock.method(https, 'request', (options, onResponse) => {
    signal = options.signal;
    const request = new EventEmitter();
    request.end = () => {
      const response = new EventEmitter();
      onResponse(response);
      response.emit('data', '{"usage":');
    };
    return request;
  });
  const resolveProxy = async () => 'PROXY localhost:7997';
  await assert.rejects(quotaGet(url, {}, { resolveProxy, timeoutMs: 20 }), /timeout/);
  assert.equal(signal.aborted, true);
});
