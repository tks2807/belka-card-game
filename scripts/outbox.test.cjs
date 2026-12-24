const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OutgoingQueue, installOutgoingQueue } = require('../dist/services/OutgoingQueue');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
 let now = 0; const timers = [];
 const clock = { now: () => now, sleep: ms => new Promise(resolve => timers.push({ at: now + ms, resolve })) };
 return { q: new OutgoingQueue(clock), now: () => now, async advance(ms) { now += ms; for (const t of timers.splice(0)) { if(t.at <= now) t.resolve(); else timers.push(t); } await tick(); } };
}
function transport(q, raw) {
 const bot = { telegram: { callApi: raw }, use() {} }; installOutgoingQueue(bot,q);
 return (method,payload={chat_id:-1})=>bot.telegram.callApi(method,payload);
}
const limited = seconds => Object.assign(new Error('429'), { response: { error_code: 429, parameters: { retry_after: seconds } } });
test('short group burst is bounded but three messages take 200ms rather than 6200ms', async () => {
 const {q,advance,now} = fixture(); const calls=[];
 const jobs = Array.from({length:4},()=>q.send(-1,async()=>calls.push(now())));
 await tick(); await advance(100); await advance(100);
 assert.deepEqual(calls,[0,100,200]);
 await advance(799); assert.equal(calls.length,3);
 await advance(1); await Promise.all(jobs); assert.deepEqual(calls,[0,100,200,1000]);
});
for (const method of ['editMessageText','deleteMessage']) test(`${method} 429 pauses the whole chat and retries without send tokens`, async () => {
 const {q,advance,now}=fixture(); const calls=[]; let first=true;
 const api=transport(q,async(method,payload)=>{ calls.push([method,payload.text,now()]); if(first){first=false;throw limited(2);} return {message_id:4}; });
 const op=api(method,{chat_id:-1,message_id:7,text:'old'}); op.catch(()=>{});
 await tick(); const send=api('sendMessage');
 await advance(1999); assert.equal(calls.length,1);
 await advance(1); await Promise.all([op,send]);
 assert.deepEqual(calls.map(c=>[c[0],c[2]]),[[method,0],[method,2000],['sendMessage',2000]]);
});
test('new edit replaces a 429 retry; pending deletes deduplicate; controls bypass cooldown', async()=>{
 const {q,advance}=fixture(); const calls=[]; let first=true;
 const api=transport(q,async(method,payload)=>{calls.push([method,payload.text]);if(first){first=false;throw limited(2);}return true;});
 const old=api('editMessageText',{chat_id:-1,message_id:7,text:'old'}); old.catch(()=>{}); await tick();
 const latest=api('editMessageText',{chat_id:-1,message_id:7,text:'latest'});
 const d1=api('deleteMessage',{chat_id:-1,message_id:8}), d2=api('deleteMessage',{chat_id:-1,message_id:8});
 await api('answerCallbackQuery',{}); await api('answerInlineQuery',{}); await api('getUpdates',{});
 await advance(2000); await Promise.all([old,latest,d1,d2]);
 assert.deepEqual(calls,[['editMessageText','old'],['answerCallbackQuery',undefined],['answerInlineQuery',undefined],['getUpdates',undefined],['editMessageText','latest'],['deleteMessage',undefined]]);
});
test('sendPhoto preserves binary/stream input while freezing plain transport fields',async()=>{
 const {q}=fixture();const binary=Buffer.from('image');let received;
 const api=transport(q,async(method,payload)=>{received=payload;return true;});
 const extra={caption:'before'};const job=api('sendPhoto',{chat_id:-1,photo:{source:binary},...extra});extra.caption='after';await job;
 assert.ok(Buffer.isBuffer(received.photo.source));assert.strictEqual(received.photo.source,binary);assert.equal(received.caption,'before');
});
test('reliable sends remain FIFO when an earlier bulk needs more budget than a later sticker',async()=>{
 const {q,advance}=fixture();const calls=[];const api=transport(q,async(method,payload)=>{calls.push(payload.label);return true;});
 const bulk=n=>Array.from({length:n},()=>({type:'photo',media:'id'}));
 await api('sendMediaGroup',{chat_id:-1,media:bulk(15),label:'first'});
 const second=api('sendMediaGroup',{chat_id:-1,media:bulk(10),label:'second'}),third=api('sendSticker',{chat_id:-1,sticker:'id',label:'third'});
 await advance(1000);assert.deepEqual(calls,['first']);await advance(59000);await second;await advance(1000);await third;assert.deepEqual(calls,['first','second','third']);
});
test('bulk media consumes the actual number of messages from the twenty-message window',async()=>{
 const {q,advance}=fixture();const calls=[];const api=transport(q,async(method,payload)=>{calls.push(method);return true;});
 const albums=Array.from({length:2},()=>api('sendMediaGroup',{chat_id:-1,media:Array.from({length:10},()=>({type:'photo',media:'id'}))}));
 await tick();await advance(1000);await Promise.all(albums);
 const extra=api('sendSticker',{chat_id:-1,sticker:'id'});await advance(1000);assert.equal(calls.length,2);
 await advance(58000);await extra;assert.equal(calls.length,3);
});
test('current table uses one message; latest update waits behind initial send then edits, no premature deletion',async()=>{
 const {q,advance}=fixture();assert.equal(typeof q.withTable,'function');const calls=[];let release;
 const api=transport(q,async(method,payload)=>{calls.push([method,payload]); if(calls.length===1)return new Promise(r=>release=()=>r({message_id:90}));return {message_id:90};});
 const generation={};const publish=text=>q.withTable(generation,()=>true,()=>api('sendMessage',{chat_id:-1,text}));
 const first=publish('first');await tick();const old=publish('old');const latest=publish('latest');
 assert.equal(calls.length,1);release();await tick();await advance(100);await Promise.all([first,old,latest]);
 assert.deepEqual(calls.map(c=>[c[0],c[1].text,c[1].message_id]),[['sendMessage','first',undefined],['editMessageText','latest',90]]);
 const next=publish('newest');await tick();await next;assert.equal(calls[2][0],'editMessageText');
});
test('new match generation creates a replacement before deleting old table, failures retain old table',async()=>{
 const {q,advance}=fixture();assert.equal(typeof q.withTable,'function');const calls=[];let failure=false;
 const api=transport(q,async(method,payload)=>{calls.push([method,payload]);if(failure)throw new Error('network');return {message_id:calls.length};});
 const publish=(generation,text)=>q.withTable(generation,()=>true,()=>api('sendMessage',{chat_id:-1,text}));
 await publish({},'first');failure=true;const bad=publish({},'failed');const rejected=assert.rejects(bad,/network/);await advance(100);await rejected;
 assert.ok(!calls.some(c=>c[0]==='deleteMessage'));failure=false;
 const next=publish({},'replacement');await advance(100);await next;await tick();
 assert.deepEqual(calls.map(c=>c[0]),['sendMessage','sendMessage','sendMessage','deleteMessage']);assert.equal(calls[3][1].message_id,1);
});
test('latest snapshots coalesce and get a fair slot among reliable FIFO events',async()=>{
 const {q,advance}=fixture();assert.equal(typeof q.withSnapshot,'function'); const calls=[];
 const jobs=Array.from({length:6},(_,i)=>q.send(-1,async()=>calls.push('event'+i)));
 const a=q.withSnapshot('table',()=>true,()=>q.send(-1,async()=>calls.push('old')));
 const b=q.withSnapshot('table',()=>true,()=>q.send(-1,async()=>calls.push('latest')));
 await tick(); for(let i=0;i<30;i++)await advance(100);
 await Promise.all([...jobs,a,b]); assert.deepEqual(calls,['event0','event1','event2','latest','event3','event4','event5']);
});
test('sliding group budget permits only twenty send attempts per sixty seconds',async()=>{
 const {q,advance,now}=fixture();const calls=[];
 const jobs=Array.from({length:21},()=>q.send(-1,async()=>calls.push(now())));
 await tick();for(let i=0;i<20;i++)await advance(1000);
 assert.equal(calls.length,20);await advance(39999);assert.equal(calls.length,20);
 await advance(1);await Promise.all(jobs);assert.equal(calls[20],60000);
});
test('telemetry contains only method/source/depth/timing and numeric error code',async()=>{
 const events=[];const q=new OutgoingQueue({now:()=>0,sleep:async()=>{}},e=>events.push(e));
 const api=transport(q,async()=>{throw Object.assign(new Error('SECRET'),{response:{error_code:403}});});
 await assert.rejects(api('sendMessage',{chat_id:-123,text:'PRIVATE',user_id:999}),/SECRET/);
 assert.deepEqual(events.map(e=>e.event),['enqueue','start','fail']);
 assert.ok(!JSON.stringify(events).match(/PRIVATE|SECRET|-123|999/));
});
test('edits run while send budget is sleeping, without adding send tokens',async()=>{
 const {q,advance}=fixture();const calls=[]; const api=transport(q,async m=>{calls.push(m);return true;});
 const sends=Array.from({length:4},()=>api('sendMessage'));await tick();await advance(100);await advance(100);
 await api('editMessageText',{chat_id:-1,message_id:2,text:'x'});
 assert.equal(calls.length,4); await advance(800);await Promise.all(sends); assert.equal(calls.length,5);
});
