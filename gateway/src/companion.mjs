// Opt-in local browser relay. No cookies, OTPs or browser profiles are sent to the gateway.
import express from 'express';
import { randomToken, randomString, sha256, safeEqual } from './crypto.mjs';

const PAIR_TTL = 10 * 60_000;
const ONLINE_TTL = 15_000;
const JOB_TTL = 55_000;
const fail = code => Object.assign(new Error(code), { status: 400 });
const t = (fa, en) => ({ fa, en });

export function createCompanion({ config, store }) {
  const enabled = config.webCompanionEnabled === true;
  const sessions = new Map(), jobs = new Map(), online = new Map(), lastSend = new Map();
  const now = () => Date.now();
  const router = express.Router();
  const sweep = () => {
    for (const [id, s] of sessions) if (s.expires <= now()) sessions.delete(id);
    for (const key of online.keys()) if (!store.account(key)) online.delete(key);
    for (const key of lastSend.keys()) if (!store.account(key)) lastSend.delete(key);
  };
  const status = a => enabled && (online.get(a.key) || 0) > now() - ONLINE_TTL ? 'connected' : 'offline';
  function methods(messengers) {
    return enabled ? messengers.map(m => ({
      id: 'web_companion', key: m.id + '.web_companion', messenger: m.id, mode: 'web',
      label: t('حساب شخصی ' + m.fa + ' (مرورگر)', m.label + ' personal account (browser)'),
      help: t('با برنامه همراه Nabux روی کامپیوتر خود وارد نسخه وب شوید. رمز و نشست مرورگر به سرور منتقل نمی‌شود.',
        'Use the Nabux companion on your computer to sign in to the web app. Passwords and browser sessions stay local.'),
      risk: t('روش غیررسمی است؛ ممکن است پیام‌رسان حساب را محدود کند. فقط حساب خودتان را وصل کنید.',
        'Unofficial; the messenger may restrict the account. Link only your own account.'),
      fields: [{ name: 'acknowledge_risk', type: 'checkbox', required: true,
        label: t('مالک حساب هستم و اتصال مرورگری را می‌پذیرم.', 'I own the account and consent to browser access.') }]
    })) : [];
  }
  function pending(s) {
    if (s.done) {
      const a = store.account(s.key);
      if (!a) return { status: 'error', reason: 'account_removed', error: t('حساب حذف شد.', 'Account removed.'), retry: false };
      return { status: 'done', account: { account_key: a.key, label: a.custom_label, kind: 'profile', mode: 'web', status: status(a) } };
    }
    const instructions = s.code
      ? 'Pairing code: ' + s.code + ' — On your computer follow https://github.com/NabuxAi/iranian-messaging-core/tree/main/gateway#local-browser-companion and enter this code in the companion.'
      : 'Open the messenger in the companion and complete sign-in. The account appears here after you approve.';
    return { status: 'pending', session: s.id, poll_after: 3,
      message: t(s.code ? 'کد اتصال: ' + s.code + ' — راهنمای برنامه همراه: https://github.com/NabuxAi/iranian-messaging-core/tree/main/gateway#local-browser-companion' : 'ورود در مرورگر و تأیید اتصال را کامل کنید.', instructions) };
  }
  function start(owner, messenger, fields) {
    sweep();
    if (!enabled) throw fail('WEB_COMPANION_DISABLED');
    if (fields.acknowledge_risk !== true) throw fail('EXPLICIT_CONFIRMATION_REQUIRED');
    if (store.accountsOf(owner.id).length >= config.maxAccountsPerOwner) throw fail('TOO_MANY_ACCOUNTS');
    if ([...sessions.values()].filter(s => s.owner === owner.id && !s.done).length >= 3 || sessions.size >= 200) throw fail('TOO_MANY_PAIRINGS');
    const code = randomToken(24);
    const s = { id: randomToken(24), key: 'irm_' + messenger + '_' + randomString(32), owner: owner.id,
      messenger, code, codeHash: sha256(code), expires: now() + PAIR_TTL };
    sessions.set(s.id, s);
    return pending(s);
  }
  function session(id, sub) {
    sweep();
    const s = sessions.get(id);
    return s && store.ownerBySub(sub)?.id === s.owner ? s : null;
  }
  function cancel(s) { if (!s.done) sessions.delete(s.id); }
  function auth(req, res, next) {
    const token = String(req.get('Authorization') || '').match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!token) return res.status(401).json({ detail: 'unauthorized' });
    sweep();
    const hash = sha256(token);
    const s = [...sessions.values()].find(x => x.tokenHash && safeEqual(x.tokenHash, hash) && !x.done);
    const a = store.data.accounts.find(x => x.mode === 'web' && x.companion_hash && safeEqual(x.companion_hash, hash));
    if (!s && !a) return res.status(401).json({ detail: 'unauthorized' });
    req.companion = { s, a, key: a?.key || s.key };
    next();
  }
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return res.status(404).json({ detail: 'not_found' });
    if (!req.is('application/json')) return res.status(415).json({ detail: 'json_required' });
    next();
  }, express.json({ limit: '512kb' }));
  router.post('/pair', (req, res) => {
    sweep();
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (!/^[A-Za-z0-9_-]{32}$/.test(code)) return res.status(404).json({ detail: 'pairing_not_found' });
    const s = [...sessions.values()].find(x => x.code && safeEqual(x.codeHash, sha256(code)));
    if (!s) return res.status(404).json({ detail: 'pairing_not_found' });
    const token = randomToken(32);
    s.code = null; s.codeHash = null; s.tokenHash = sha256(token);
    res.json({ token, account_key: s.key, messenger: s.messenger });
  });
  router.use(auth);
  router.post('/heartbeat', (req, res) => {
    const { s, a, key } = req.companion;
    const ready = req.body?.signed_in === true;
    if (!a && s && ready) {
      if (req.body?.approved !== true) return res.status(400).json({ detail: 'approval_required' });
      if (store.accountsOf(s.owner).length >= config.maxAccountsPerOwner) return res.status(409).json({ detail: 'account_limit' });
      const label = String(req.body?.label || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) || s.messenger + ' Web';
      store.insertAccount({ key, owner_id: s.owner, messenger: s.messenger, kind: 'profile', mode: 'web',
        companion_hash: s.tokenHash, custom_label: label, status: 'offline', verified: false,
        default_chat: '', default_chat_title: null, allowed_chats: [], send_enabled: false,
        created_at: Math.floor(now()/1000), updated_at: Math.floor(now()/1000) });
      s.done = true; s.tokenHash = null;
    }
    if (ready && store.account(key)) online.set(key, now()); else online.delete(key);
    res.json({ ok: true });
  });
  router.post('/next', (req, res) => {
    const { a, key } = req.companion;
    if (!a || status(a) !== 'connected') return res.json({ job: null });
    const j = jobs.get(key);
    if (!j || j.delivered || j.expires <= now()) return res.json({ job: null });
    j.delivered = true;
    res.json({ job: { id: j.id, op: j.op, args: j.args, expires: j.expires } });
  });
  function writeAllowed(a, args) {
    return a.send_enabled === true && args.confirm === true && a.allowed_chats.includes(args.chatId) &&
      args.chatId !== '*';
  }
  router.post('/authorize', (req, res) => {
    const { a, key } = req.companion;
    const j = jobs.get(key);
    if (!a || !j || j.id !== req.body?.id || !j.delivered || j.authorized || j.expires <= now() ||
      j.op !== 'sendMessage' || !writeAllowed(a, j.args)) return res.status(409).json({ detail: 'job_not_authorized' });
    j.authorized = true;
    res.json({ ok: true });
  });
  router.post('/result', (req, res) => {
    const { key } = req.companion;
    const j = jobs.get(key);
    if (!j || j.id !== req.body?.id || !j.delivered || j.expires <= now()) return res.status(409).json({ detail: 'job_expired' });
    if (req.body.ok === true && (j.op !== 'sendMessage' || j.authorized)) j.finish(null, req.body.result ?? {});
    else j.finish(fail('WEB_OPERATION_FAILED_OR_DECLINED'));
    res.json({ ok: true });
  });
  async function run(a, op, args) {
    if (!enabled || status(a) !== 'connected') throw fail('WEB_COMPANION_OFFLINE');
    if (jobs.has(a.key)) throw fail('WEB_COMPANION_BUSY');
    if (op === 'sendMessage') {
      if (!writeAllowed(a, args)) throw fail('EXPLICIT_CONFIRMATION_OR_CHAT_ALLOWLIST_REQUIRED');
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 4000) throw fail('INVALID_MESSAGE');
      const recent = (lastSend.get(a.key) || []).filter(x => x > now() - 3600_000);
      if (recent.length >= 12 || (recent.length && now() - recent.at(-1) < 20_000)) throw fail('WEB_SEND_RATE_LIMIT');
      lastSend.set(a.key, [...recent, now()]);
    }
    return new Promise((resolve, reject) => {
      const j = { id: randomToken(24), op, args, expires: now() + JOB_TTL, delivered: false, authorized: false };
      j.finish = (err, data) => { clearTimeout(timer); jobs.delete(a.key); err ? reject(err) : resolve(data); };
      const timer = setTimeout(() => j.finish(fail('WEB_OPERATION_TIMEOUT_CHECK_BEFORE_RETRY')), JOB_TTL);
      jobs.set(a.key, j);
    });
  }
  function revoke(a) {
    jobs.get(a.key)?.finish(fail('WEB_ACCOUNT_REVOKED'));
    online.delete(a.key); lastSend.delete(a.key);
    for (const [id,s] of sessions) if (s.key === a.key) sessions.delete(id);
  }
  const preview = (a, {chatId,text}) => ({ approvedRecipient: chatId !== '*' && a.allowed_chats.includes(chatId),
    sendEnabled: a.send_enabled === true, willSend: false, text });
  function ops(a) {
    return {
      preview: args => preview(a, args),
      listChats: ({limit = 30,query = ''} = {}) => run(a, 'listChats', {limit: Math.min(50, Math.max(1, Number(limit)||30)), query: String(query).slice(0,100)}),
      readChat: ({chatId,limit = 20}) => run(a, 'readChat', {chatId: String(chatId).slice(0,128),limit: Math.min(50, Math.max(1, Number(limit)||20))}),
      sendMessage: ({chatId,text,confirm}) => run(a, 'sendMessage', {chatId: String(chatId),text,confirm}),
      sendFile: () => { throw fail('WEB_FILE_NOT_SUPPORTED'); }
    };
  }
  return { enabled, router, methods, start, pending, session, cancel, status, revoke, ops };
}
