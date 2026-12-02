import test from 'node:test';
import assert from 'node:assert/strict';
import {internal,startGateway} from './helpers.mjs';
const owner={sub:'owner-web',email:'web@example.com',email_verified:true};
const other={sub:'other'};
const start=(gw,fields={acknowledge_risk:true},who=owner,method='rubika.web_companion')=>internal(gw,'/internal/v1/connect/start',{method:'POST',body:{owner:who,method,fields}});
const poll=(gw,s,who=owner)=>internal(gw,'/internal/v1/connect/'+s+'?sub='+who.sub);
const relay=async(gw,route,body,token)=>{
  const r=await fetch(gw.base+'/companion/v1/'+route,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  return {status:r.status,json:await r.json()};
};
async function pair(gw,method){
  const s=await start(gw,undefined,owner,method);
  assert.equal(s.json.status,'pending');
  const code=s.json.message.en.match(/Pairing code: ([A-Za-z0-9_-]{32})/)[1];
  const p=await relay(gw,'pair',{code});
  assert.equal(p.status,200);
  assert.equal((await relay(gw,'pair',{code})).status,404);
  return {session:s.json.session,code,...p.json};
}
async function take(gw,token){
  for(let i=0;i<60;i++){
    const r=await relay(gw,'next',{},token);
    if(r.json.job)return r.json.job;
    await new Promise(r=>setTimeout(r,10));
  }
  throw new Error('No relay job');
}
const settings=(gw,key,fields,who=owner)=>internal(gw,'/internal/v1/accounts/'+key+'/settings',{method:'POST',body:{owner:who,...fields}});
const send=(gw,key,fields,who=owner)=>internal(gw,'/internal/v1/accounts/'+key+'/send',{method:'POST',body:{owner:who,kind:'text',chat_id:'chat-42',text:'Test message',...fields}});
test('browser companion is opt-in, with five distinct methods',async()=>{
  const off=await startGateway();
  try{assert.equal((await internal(off,'/internal/v1/connect/methods')).json.methods.length,5);assert.equal((await relay(off,'pair',{code:'x'.repeat(32)})).status,404)}finally{await off.close()}
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try{
    const methods=(await internal(gw,'/internal/v1/connect/methods')).json.methods;
    assert.equal(methods.length,10);
    assert.deepEqual(methods.filter(m=>m.mode==='web').map(m=>m.key),['bale','eitaa','rubika','soroushplus','gap'].map(x=>x+'.web_companion'));
    assert.equal((await start(gw,{})).json.status,'error');
  }finally{await gw.close()}
});
test('pairing is single-use, owner scoped, and completes only after local approval',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try{
    const p=await pair(gw);
    assert.equal((await poll(gw,p.session,other)).status,404);
    assert.equal((await relay(gw,'heartbeat',{signed_in:true},p.token)).status,400);
    assert.equal((await poll(gw,p.session)).json.status,'pending');
    assert.equal((await relay(gw,'heartbeat',{signed_in:true,approved:true,label:'My account'},p.token)).status,200);
    assert.equal((await poll(gw,p.session)).json.account.mode,'web');
    const a=gw.store.account(p.account_key);
    assert.equal(a.send_enabled,false);assert.deepEqual(a.allowed_chats,[]);
    assert.ok(!JSON.stringify(gw.store.data).includes(p.token));
    assert.ok(!gw.lines.join('\n').includes(p.code));
    const discovery=()=>internal(gw,'/internal/v1/owners/accounts?sub='+owner.sub);
    assert.equal((await discovery()).json.accounts[0].publish_ready,false);
    assert.equal((await discovery()).json.accounts[0].status,'connected');
    await relay(gw,'heartbeat',{signed_in:false},p.token);
    assert.equal((await discovery()).json.accounts[0].status,'offline');
    await relay(gw,'heartbeat',{signed_in:true},p.token);
    assert.equal((await discovery()).json.accounts[0].status,'connected');
  }finally{await gw.close()}
});
test('chat relay, send locks, one-time local authorization and revocation',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try{
    const p=await pair(gw,'bale.web_companion'),key=p.account_key,token=p.token;
    await relay(gw,'heartbeat',{signed_in:true,approved:true},token);
    assert.equal((await settings(gw,key,{allowed_chats:['chat-42']},other)).status,404);
    assert.equal((await send(gw,key,{confirm:true})).status,400);
    assert.equal((await settings(gw,key,{allowed_chats:['*']})).status,400);
    assert.equal((await settings(gw,key,{allowed_chats:['chat-42'],send_enabled:true})).status,200);
    assert.equal((await send(gw,key,{confirm:false})).status,400);
    assert.equal((await send(gw,key,{confirm:true,chat_id:'other'})).status,400);
    assert.equal((await internal(gw,'/internal/v1/accounts/'+key+'/publish',{method:'POST',body:{text:'no'}})).status,400);
    const reading=internal(gw,'/internal/v1/accounts/'+key+'/updates?sub='+owner.sub);
    const j=await take(gw,token);assert.equal(j.op,'listChats');
    assert.equal((await relay(gw,'next',{},token)).json.job,null);
    await relay(gw,'result',{id:j.id,ok:true,result:{chats:[{chatId:'chat-42',title:'Sample'}]}},token);
    assert.equal((await reading).json.chats[0].chat_id,'chat-42');
    const writing=send(gw,key,{confirm:true}),job=await take(gw,token);
    assert.equal(job.op,'sendMessage');
    assert.deepEqual(job.args,{chatId:'chat-42',text:'Test message',confirm:true});
    assert.equal((await relay(gw,'authorize',{id:job.id},'x'.repeat(43))).status,401);
    assert.equal((await relay(gw,'authorize',{id:job.id},token)).status,200);
    assert.equal((await relay(gw,'authorize',{id:job.id},token)).status,409);
    await relay(gw,'result',{id:job.id,ok:true,result:{messageId:'sent-id'}},token);
    assert.equal((await writing).json.message_id,'sent-id');
    const rate=await send(gw,key,{confirm:true});
    assert.equal(rate.status,429);
    assert.equal(rate.json.detail,'WEB_SEND_RATE_LIMIT');
    assert.ok(rate.json.retry_after_seconds>0);
    assert.equal((await relay(gw,'next',{},token)).json.job,null);
    assert.equal((await internal(gw,'/internal/v1/accounts/'+key+'/remove',{method:'POST',body:{owner}})).status,200);
    assert.equal((await relay(gw,'heartbeat',{signed_in:true},token)).status,401);
    assert.ok(!gw.lines.join('\n').includes('Test message'));
  }finally{await gw.close()}
});
test('cancellation invalidates pending companion credentials',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try{
    const p=await pair(gw,'gap.web_companion');
    assert.equal((await internal(gw,'/internal/v1/connect/'+p.session+'/cancel',{method:'POST',body:{owner:other}})).status,404);
    assert.equal((await internal(gw,'/internal/v1/connect/'+p.session+'/cancel',{method:'POST',body:{owner}})).status,200);
    assert.equal((await relay(gw,'heartbeat',{signed_in:true,approved:true},p.token)).status,401);
  }finally{await gw.close()}
});

test('owner sets a permitted default channel, rolling quota and interval; limits cannot be bypassed',async()=>{
  const gw=await startGateway({env:{IRAN_WEB_COMPANION_ENABLED:'1'}});
  try{
    const p=await pair(gw),key=p.account_key,token=p.token;
    await relay(gw,'heartbeat',{signed_in:true,approved:true},token);
    const a=gw.store.account(key);
    assert.deepEqual(gw.accounts.view(a).web_send_policy,{max_per_hour:12,min_interval_seconds:20});
    for(const fields of [{web_send_max_per_hour:13},{web_send_max_per_hour:0},{web_send_max_per_hour:1.5},{web_send_max_per_hour:'2'},{web_send_min_interval_seconds:19},{web_send_min_interval_seconds:3601},{default_chat:'*',allow_default_chat:true},{allow_default_chat:'yes'}]){
      assert.equal((await settings(gw,key,fields)).status,400,JSON.stringify(fields));
    }
    assert.equal((await settings(gw,key,{web_send_max_per_hour:2},other)).status,404);
    const configured=await settings(gw,key,{default_chat:'channel-1',allow_default_chat:true,send_enabled:true,web_send_max_per_hour:2,web_send_min_interval_seconds:120});
    assert.equal(configured.status,200);
    assert.deepEqual(configured.json.account.web_send_policy,{max_per_hour:2,min_interval_seconds:120});
    assert.deepEqual(a.allowed_chats,['channel-1']);
    assert.equal(a.default_chat,'channel-1');
    assert.equal((await send(gw,key,{confirm:true,chat_id:'other'})).status,400);
    const first=gw.accounts.ops(a).sendMessage({text:'Test default',confirm:true});
    const j=await take(gw,token);
    assert.equal(j.args.chatId,'channel-1');
    assert.equal((await relay(gw,'authorize',{id:j.id},token)).status,200);
    await relay(gw,'result',{id:j.id,ok:true,result:{messageId:'first'}},token);
    assert.equal((await first).messageId,'first');
    const early=await send(gw,key,{confirm:true,chat_id:''});
    assert.equal(early.status,429);
    assert.ok(early.json.retry_after_seconds>=119);
    gw.store.updateAccount(key,{web_send_attempts:[Date.now()-121000]});
    const second=send(gw,key,{confirm:true,chat_id:''});
    const j2=await take(gw,token);
    assert.equal(j2.args.chatId,'channel-1');
    assert.equal((await relay(gw,'authorize',{id:j2.id},token)).status,200);
    await relay(gw,'result',{id:j2.id,ok:true,result:{messageId:'second'}},token);
    assert.equal((await second).json.message_id,'second');
    gw.store.updateAccount(key,{web_send_attempts:[Date.now()-242000,Date.now()-121000]});
    const quota=await send(gw,key,{confirm:true,chat_id:''});
    assert.equal(quota.status,429);
    assert.ok(quota.json.retry_after_seconds>3000);
    // Changing settings does not clear persisted attempts.
    assert.equal((await settings(gw,key,{web_send_min_interval_seconds:20})).status,200);
    assert.equal(a.web_send_attempts.length,2);
    assert.equal((await send(gw,key,{confirm:true,chat_id:''})).status,429);
    // Recheck changed settings at local authorization, not just enqueue.
    gw.store.updateAccount(key,{web_send_attempts:[Date.now()-121000]});
    const racing=send(gw,key,{confirm:true,chat_id:''});
    const j3=await take(gw,token);
    assert.equal((await settings(gw,key,{web_send_max_per_hour:1})).status,200);
    assert.equal((await relay(gw,'authorize',{id:j3.id},token)).status,429);
    await relay(gw,'result',{id:j3.id,ok:false},token);
    assert.equal((await racing).status,400);
  }finally{await gw.close()}
});
