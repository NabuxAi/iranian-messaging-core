#!/usr/bin/env node
// Run on the account owner's computer, never on the hosted gateway.
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createWebOps } from '@nabuxai/iranian-messaging-core';

const base = 'https://ir.nabuxai.ir/companion/v1';
const root = path.join(os.homedir(), '.nabuxai', 'iranian-social');
const rl = createInterface({ input: stdin, output: stdout });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const validKey = key => /^irm_(bale|eitaa|rubika|soroushplus|gap)_[a-z0-9]{32}$/.test(key);
const messengerIds = ['bale','eitaa','rubika','soroushplus','gap'];
let credentials, ops, interrupted = false;
for (const sig of ['SIGINT','SIGTERM']) process.on(sig, () => { interrupted = true; rl.close(); });
async function api(route, data = {}, token = credentials?.token) {
  const response = await fetch(base + route, {method:'POST', redirect:'error',
    headers:{'Content-Type':'application/json', ...(token ? {Authorization:'Bearer '+token} : {})},
    body: JSON.stringify(data), signal: AbortSignal.timeout(12_000)});
  if (!response.ok) throw Object.assign(new Error('Gateway HTTP '+response.status), {status:response.status});
  return response.json();
}
function folder(key) {
  if (!validKey(key)) throw new Error('Invalid account key');
  return path.join(root,key);
}
async function save(c) {
  await mkdir(folder(c.account_key), {recursive:true,mode:0o700});
  await writeFile(path.join(folder(c.account_key),'connection.json'),JSON.stringify(c),{mode:0o600,flag:'wx'});
}
async function main() {
  if (!stdin.isTTY) throw new Error('Use an interactive terminal on your own computer.');
  const resume = process.argv[2] === 'resume';
  if (resume) credentials = JSON.parse(await readFile(path.join(folder(process.argv[3] || ''),'connection.json'),'utf8'));
  else {
    console.log('Nabux browser companion. Your sign-in and browser profile stay on this computer.');
    console.log('Only link your own account. Chat data requested from Social or MCP is sent to the gateway over HTTPS.');
    const code = (await rl.question('Pairing code from Social MCP: ')).trim();
    credentials = await api('/pair',{code},null);
    if (!validKey(credentials.account_key) || !messengerIds.includes(credentials.messenger) ||
        !credentials.account_key.startsWith('irm_'+credentials.messenger+'_') ||
        !/^[A-Za-z0-9_-]{43}$/.test(credentials.token)) throw new Error('Invalid pairing response');
    await save(credentials);
  }
  if (!validKey(credentials.account_key) || !messengerIds.includes(credentials.messenger) ||
      !credentials.account_key.startsWith('irm_'+credentials.messenger+'_') ||
      !/^[A-Za-z0-9_-]{43}$/.test(credentials.token)) throw new Error('Invalid saved connection');
  // An independent profile per connected account. No headless login and no shared session.
  process.env.NABU_BROWSER_ENABLE = '1';
  process.env.NABU_BROWSER_HEADLESS = '0';
  process.env.NABU_BROWSER_PROFILE_DIR = path.join(folder(credentials.account_key),'browser');
  process.env.NABU_MESSAGING_ENABLE_SEND = '0';
  process.env.NABU_WEB_ALLOW_ACCOUNT_CHANGES = '0';
  const {webDriver} = await import('@nabuxai/'+credentials.messenger+'-mcp');
  if (webDriver.id !== credentials.messenger) throw new Error('Unexpected driver');
  ops = createWebOps(webDriver);
  await ops.open();
  console.log('Sign in directly in Chrome. Never type your password or OTP into this terminal.');
  await rl.question('After sign-in, press Enter to verify the connection. ');
  const state = await ops.status();
  if (state.signedIn !== true) throw new Error('The messenger does not report a signed-in account.');
  console.log('You are granting this Social account access to list and read chats on this device. Sending is disabled by default and additionally requires your confirmation here.');
  if ((await rl.question('Type YES to connect this account: ')).trim() !== 'YES') return;
  const label = credentials.messenger+' Web';
  await api('/heartbeat',{signed_in:true,approved:true,label});
  console.log('Connected. Keep this terminal and Chrome open. To resume: npm run companion -- resume '+credentials.account_key);
  while (!interrupted) {
    try {
      const signedIn = (await ops.status()).signedIn === true;
      await api('/heartbeat',{signed_in:signedIn});
      if (!signedIn) { console.log('Browser signed out. Sign in again in Chrome.'); await sleep(5000); continue; }
      const {job} = await api('/next');
      if (job && Date.now() < job.expires) {
        let result, ok = false;
        try {
          if (job.op === 'listChats' || job.op === 'readChat') {
            result = await ops[job.op](job.args); ok = true;
          } else if (job.op === 'sendMessage') {
            const {chatId,text,confirm} = job.args || {};
            if (confirm !== true || typeof chatId !== 'string' || !chatId || chatId === '*' ||
                typeof text !== 'string' || !text.trim() || text.length > 4000) throw new Error('Invalid send');
            // Untrusted message text is printed as JSON, not terminal escape sequences.
            console.log('Requested recipient: '+JSON.stringify(chatId));
            console.log('Requested message: '+JSON.stringify(text));
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(),Math.max(1,job.expires-Date.now()-2000));
            let answer;
            try { answer = await rl.question('Type SEND to approve this exact message: ',{signal:controller.signal}); }
            finally { clearTimeout(timer); }
            if (answer === 'SEND' && Date.now() < job.expires-1000 && !interrupted) {
              // Re-check revocation, exact chat permission and expiration immediately before writing.
              await api('/authorize',{id:job.id});
              const envKey = credentials.messenger.toUpperCase()+'_WEB_ALLOWED_CHATS';
              process.env[envKey] = chatId;
              process.env.NABU_MESSAGING_ENABLE_SEND = '1';
              try { result = await ops.sendMessage({chatId,text,confirm:true}); ok = result?.ok === true; }
              finally { process.env.NABU_MESSAGING_ENABLE_SEND = '0'; delete process.env[envKey]; }
            }
          }
        } catch { ok = false; }
        await api('/result',{id:job.id,ok,result:ok ? result : undefined});
      }
    } catch (err) {
      if (err.status === 401 || err.status === 404) { console.log('Connection revoked or expired. Remove it from Social and pair again.'); break; }
      if (!interrupted) console.log('Connection unavailable. Retrying without replaying any message.');
      await sleep(3000);
    }
    await sleep(1500);
  }
}
try { await main(); }
catch (err) { console.error('Companion stopped: '+(err.status ? 'HTTP '+err.status : 'Check the browser, pairing code and connection.')); process.exitCode=1; }
finally {
  if (credentials?.token) await api('/heartbeat',{signed_in:false}).catch(()=>{});
  await ops?.close().catch(()=>{});
  rl.close();
}
