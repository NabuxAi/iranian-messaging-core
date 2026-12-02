import test from 'node:test';
import assert from 'node:assert/strict';
import { internal, startGateway } from './helpers.mjs';

const owner = {sub:'owner-web',email:'web@example.com',email_verified:true};
const other = {sub:'other'};
const start = (gw,fields={acknowledge_risk:true},who=owner,method='rubika.web_companion') =>
  internal(gw,'/internal/v1/connect/start',{method:'POST',body:{owner:who,method,fields}});
const poll = (gw,s,who=owner) => internal(gw,'/internal/v1/connect/'+s+'?sub='+who.sub);
const companion = async (gw,route,body,token) => {
  const res = await fetch(gw.base+'/companion/v1/'+route,{method:'POST',
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  return {status:res.status,json:await res.json()};
};
const codeOf = r => r.json.message.en.match(/Pairing code: ([A-Za-z0-9_-]{32})/)[1];
async function pair(gw,method='rubika.web_companion') {
  const started=await start(gw,undefined,owner,method);
  assert.equal(started.json.status,'pending');
  const code=codeOf(started);
  const p=await companion(gw,'pair',{code});
  assert.equal(p.status,200);
  assert.equal((await companion(gw,'pair',{code})).status,404);
  return {session:started.json.session,code,...p.json};
}
async function connect(gw,method) {
  const p=await pair(gw,method);
  assert.equal((await companion(gw,'heartbeat',{signed_in:true,approved:true,label:'Test account'},p.token)).status,200);
  return p;
}
const delay = ms => new Promise(r=>setTimeout(r,ms));
async function takeJob(gw,token) {
  for(let i=0;i<50;i++) {
    const r=await companion(gw,'next',{},token);
    if(r.json.job) return r.json.job;
    await delay(10);
  }
  throw new Error('No relay job');
}
const settings=(gw,key,fields,who=owner)=>internal(gw,'/internal/v1/accounts/'+key+'/settings',{method:'POST',body:{owner:who,...fields}});
const send=(gw,key,fields,who=owner)=>internal(gw,'/internal/v1/accounts/'+key+'/send',{method:'POST',body:{owner:who,kind:'text',chat_id:'chat-42',text:'Test message',...fields}});

test('browser mode is opt-in and each messenger has a distinct connection method',async()=>{
  const off=await startGateway();
  try {
    assert.equal((await internal(off,'/internal/v1/connect/methods')).json.methods.length,5);
    assert.equal((await companion(off,'pair',{code:'x'.repeat(32)})).status,404);
  } finally {await off.close();}
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try {
    const methods=(await internal(gw,'/internal/v1/connect/methods')).json.methods;
    assert.equal(methods.length,10);
    assert.deepEqual(methods.filter(m=>m.mode==='web').map(m=>m.key),
      ['bale','eitaa','rubika','soroushplus','gap'].map(m=>m+'.web_companion'));
    assert.equal((await start(gw,{})).json.status,'error');
  } finally {await gw.close();}
});

test('pairing requires consent, is single use, owner scoped and only completes after local approval',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try {
    const p=await pair(gw);
    assert.equal(p.messenger,'rubika');
    assert.equal((await poll(gw,p.session,other)).status,404);
    assert.equal((await internal(gw,'/internal/v1/connect/'+p.session+'/cancel',{method:'POST',body:{owner:other}})).status,404);
    assert.equal((await companion(gw,'heartbeat',{signed_in:true},p.token)).status,400);
    assert.equal((await poll(gw,p.session)).json.status,'pending');
    assert.equal((await internal(gw,'/internal/v1/owners/accounts?sub='+owner.sub)).json.accounts.length,0);
    assert.equal((await companion(gw,'heartbeat',{signed_in:true,approved:true,label:'My account'},p.token)).status,200);
    const done=await poll(gw,p.session);
    assert.equal(done.json.status,'done');
    assert.equal(done.json.account.account_key,p.account_key);
    assert.equal(done.json.account.mode,'web');
    assert.equal(done.json.account.kind,'profile');
    const account=gw.store.account(p.account_key);
    assert.equal(account.send_enabled,false);
    assert.deepEqual(account.allowed_chats,[]);
    assert.ok(!JSON.stringify(gw.store.data).includes(p.token));
    assert.ok(!JSON.stringify(gw.store.data).includes(p.code));
    assert.ok(!gw.lines.join('\n').includes(p.token));
    assert.ok(!gw.lines.join('\n').includes(p.code));
    const discovery=await internal(gw,'/internal/v1/owners/accounts?sub='+owner.sub);
    assert.equal(discovery.json.accounts[0].publish_ready,false);
    assert.equal(discovery.json.accounts[0].status,'connected');
    assert.equal((await companion(gw,'heartbeat',{signed_in:false},p.token)).status,200);
    assert.equal((await internal(gw,'/internal/v1/owners/accounts?sub='+owner.sub)).json.accounts[0].status,'offline');
    assert.equal((await companion(gw,'heartbeat',{signed_in:true},p.token)).status,200);
    assert.equal((await internal(gw,'/internal/v1/owners/accounts?sub='+owner.sub)).json.accounts[0].status,'connected');
  } finally {await gw.close();}
});

test('the companion relays read and one confirmed text; bot publish cannot silently write as a user',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try {
    const p=await connect(gw,'bale.web_companion');
    const key=p.account_key,token=p.token;
    assert.equal((await settings(gw,key,{send_enabled:true,allowed_chats:['chat-42']},other)).status,404);
    assert.equal((await send(gw,key,{confirm:true})).status,400);
    assert.equal((await settings(gw,key,{allowed_chats:['*']})).status,400);
    assert.equal((await settings(gw,key,{send_enabled:true,allowed_chats:['chat-42']})).status,200);
    assert.equal((await send(gw,key,{confirm:false})).status,400);
    assert.equal((await send(gw,key,{confirm:true,chat_id:'not-allowed'})).status,400);
    assert.equal((await internal(gw,'/internal/v1/accounts/'+key+'/publish',{method:'POST',body:{text:'no'}})).status,400);
    assert.equal((await companion(gw,'next',{},token)).json.job,null);
    const recent=internal(gw,'/internal/v1/accounts/'+key+'/updates?sub='+owner.sub);
    const read=await takeJob(gw,token);
    assert.equal(read.op,'listChats');
    assert.equal((await companion(gw,'next',{},token)).json.job,null);
    assert.equal((await companion(gw,'result',{id:read.id,ok:true,result:{chats:[{chatId:'chat-42',title:'Sample'}]}},token)).status,200);
    const chats=(await recent).json.chats;
    assert.deepEqual(chats.map(c=>c.chat_id),['chat-42']);
    assert.equal(chats[0].allowed,true);
    const writing=send(gw,key,{confirm:true});
    const job=await takeJob(gw,token);
    assert.equal(job.op,'sendMessage');
    assert.deepEqual(job.args,{chatId:'chat-42',text:'Test message',confirm:true});
    assert.equal((await companion(gw,'authorize',{id:job.id},'x'.repeat(43))).status,401);
    assert.equal((await companion(gw,'authorize',{id:job.id},token)).status,200);
    assert.equal((await companion(gw,'authorize',{id:job.id},token)).status,409);
    assert.equal((await companion(gw,'result',{id:job.id,ok:true,result:{messageId:'sent-id'}},token)).status,200);
    assert.equal((await writing).json.message_id,'sent-id');
    assert.equal((await send(gw,key,{confirm:true})).status,400,'rate limit');
    const removal=await internal(gw,'/internal/v1/accounts/'+key+'/remove',{method:'POST',body:{owner}});
    assert.equal(removal.status,200);
    assert.equal((await companion(gw,'heartbeat',{signed_in:true},token)).status,401);
    assert.equal(gw.store.account(key),null);
    assert.ok(!gw.lines.join('\n').includes('Test message'));
  } finally {await gw.close();}
});

test('cancelling a pending connection revokes its companion token',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try {
    const p=await pair(gw,'gap.web_companion');
    assert.equal((await internal(gw,'/internal/v1/connect/'+p.session+'/cancel',{method:'POST',body:{owner}})).status,200);
    assert.equal((await companion(gw,'heartbeat',{signed_in:true,approved:true},p.token)).status,401);
  } finally {await gw.close();}
});
