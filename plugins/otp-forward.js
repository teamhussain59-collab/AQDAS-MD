// ═══════════════════════════════════════════════════════════════════
//  AQDAS MD — OTP Forward Plugin (Global1Tel + SMSPro + IVASMS)
// ═══════════════════════════════════════════════════════════════════

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import * as settings from '../lib/settings.js';
import crypto from 'crypto'; 

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG = {
  OTP_KEYWORDS: ['otp', 'code', 'verification', 'verify', 'pin', 'login', 'signin', '2fa', 'passcode', 'auth', 'authentication', 'one time', 'onetime', 'tac', 'security code'],
  GLOBAL1TEL_BASE: 'http://global1tel.org/crapi/viewstats',
  SMSPRO_BASE: 'https://smspro.tel/api/v1/sms-logs',
  IVASMS_BASE: 'https://www.ivasms.com/api/v1/sms', // ✅ Naya Panel
  SMS_POLL_INTERVAL_MS: 20_000, 
  SMS_FETCH_LENGTH: 50,
  STATE_DIR: path.join(__dirname, '..', 'data'),
  STATE_FILE: path.join(__dirname, '..', 'data', 'otp-state.json'),
  SEEN_FILE: path.join(__dirname, '..', 'data', 'seen-ids.json'),
  MAX_OTP_TEXT_LENGTH: 400,
};

if (!fs.existsSync(CONFIG.STATE_DIR)) fs.mkdirSync(CONFIG.STATE_DIR, { recursive: true });

const seenSmsIds = new Set();
function loadSeenIds() {
    try {
        const arr = JSON.parse(fs.readFileSync(CONFIG.SEEN_FILE, 'utf8'));
        arr.forEach(id => seenSmsIds.add(id));
    } catch {}
}
function saveSeenIds() {
    try {
        const arr = Array.from(seenSmsIds);
        if (arr.length > 3000) arr.splice(0, arr.length - 3000); 
        fs.writeFileSync(CONFIG.SEEN_FILE, JSON.stringify(arr));
    } catch {}
}
loadSeenIds();

function loadStore() {
  try { return JSON.parse(fs.readFileSync(CONFIG.STATE_FILE, 'utf8')); }
  catch { return {}; }
}
const store = loadStore();
const processedMsgIds = new Set();
const hookedSocks = new WeakSet();
let pollingStarted = false;
let activeSock = null;

function saveStore() {
  try { 
      fs.writeFileSync(CONFIG.STATE_FILE, JSON.stringify(store, null, 2)); 
      for (const [jid, s] of Object.entries(store)) {
          if (jid.startsWith('_')) continue;
          settings.set('otp_cfg_' + jid, JSON.stringify({
              otpChannels: s.otpChannels,
              numbersChannels: s.numbersChannels,
              panels: s.panels
          }));
      }
      settings.save();
  } catch (e) { }
}

async function deleteOldLists(sock, s, panelId) {
    if (!s.panels || !s.panels[panelId] || !s.panels[panelId].posted || s.panels[panelId].posted.length === 0) return;
    for (const item of s.panels[panelId].posted) {
        try {
            await sock.sendMessage(item.channelJid, {
                delete: { remoteJid: item.channelJid, fromMe: true, id: item.msgId }
            });
        } catch (e) { }
    }
    s.panels[panelId].posted = [];
    saveStore();
}

// ✅ RECURSIVE NUMBER FINDER
function findNumberInObject(obj) {
    if (!obj) return '';
    if (typeof obj === 'string') {
        const clean = obj.replace(/[^\d]/g, '');
        if (clean.length >= 8 && clean.length <= 15 && !obj.includes(' ') && !obj.includes('-')) return clean; 
        const match = obj.match(/(?:\+?\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}/);
        if (match) return match[0].replace(/[^\d]/g, '');
        return '';
    }
    if (typeof obj === 'number') {
        const clean = String(obj);
        if (clean.length >= 8 && clean.length <= 15) return clean;
    }
    if (Array.isArray(obj)) {
        for (const item of obj) {
            const found = findNumberInObject(item);
            if (found) return found;
        }
    }
    if (typeof obj === 'object') {
        for (const key of Object.keys(obj)) {
            if (['id', '_id', 'date', 'time', 'timestamp', 'created_at', 'updated_at'].includes(key.toLowerCase())) continue; 
            const found = findNumberInObject(obj[key]);
            if (found) return found;
        }
    }
    return '';
}

const U = {
  strip(t) { return String(t || '').replace(/```/g, '').replace(/[*_~`]/g, '').replace(/[^\S\r\n]+/g, ' ').trim(); },
  isOtp(t) { 
    const c = this.strip(t).toLowerCase(); 
    if (c.includes('otp received')) return false;
    return CONFIG.OTP_KEYWORDS.some(k => c.includes(k)); 
  },
  code(t) {
    const c = this.strip(t);
    for (const p of [/(?:otp|code|pin|verification|passcode|tac)\D{0,20}(\d{4,8})/i, /\b(\d{3}[- ]\d{3})\b/, /\b(\d{4,8})\b/]) {
      const m = c.match(p); if (m) return m[1].replace(/[- ]/g, '');
    }
    return null;
  },
  pick(d) { if (Array.isArray(d)) return d; for (const k of ['data', 'logs', 'cdr', 'results', 'items', 'sms', 'records']) if (Array.isArray(d?.[k])) return d[k]; return []; },
  smsText(l) { if (typeof l === 'string') return l; if (!l || typeof l !== 'object') return ''; for (const k of ['message', 'text', 'body', 'content', 'msg', 'sms', 'sms_text', 'otp_message']) if (l[k] && typeof l[k] === 'string') return l[k]; return JSON.stringify(l); },
  smsSender(l) { if (!l || typeof l !== 'object') return ''; for (const k of ['sender', 'from', 'sender_id', 'sender_name', 'originator', 'app']) if (l[k] && typeof l[k] === 'string') return l[k]; return ''; },
  smsId(l, i) { 
      if (l && typeof l === 'object') {
          for (const k of ['id', '_id', 'message_id', 'sms_id', 'cdr_id', 'uid', 'uuid']) 
              if (l[k] != null) return String(l[k]);
      }
      const text = this.smsText(l);
      const sender = this.smsSender(l);
      const time = l?.time || l?.date || l?.created_at || l?.timestamp || i;
      return crypto.createHash('md5').update(String(text) + String(sender) + String(time)).digest('hex');
  },
  destNum(l) { 
      if (l && typeof l === 'object') {
          const keys = ['number', 'msisdn', 'to', 'recipient', 'destination', 'dst', 'phone', 'receiver', 'gsm', 'mobile', 'phone_number', 'dest', 'num', 'sms_number', 'mobile_no', 'phone_number']; 
          for (const objKey of Object.keys(l)) {
              if (keys.includes(objKey.toLowerCase())) {
                  const val = l[objKey];
                  if (val && typeof val !== 'object') {
                      const clean = String(val).replace(/[^\d]/g, '');
                      if (clean.length >= 8 && clean.length <= 15) return clean;
                  }
              }
          }
      }
      const found = findNumberInObject(l);
      if (found) return found;
      
      const msgTxt = this.smsText(l);
      const match = msgTxt.match(/\b(?:\+?\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}\b/);
      if (match) {
          const cleanFallback = match[0].replace(/[^\d]/g, '');
          if (cleanFallback.length >= 8) return cleanFallback;
      }
      return ''; 
  },
  async json(url, options = {}, t = 15000) {
    const ctrl = new AbortController(); const tim = setTimeout(() => ctrl.abort(), t);
    try { 
        const r = await fetch(url, { ...options, signal: ctrl.signal }); 
        if (!r.ok) throw new Error('HTTP ' + r.status); 
        return await r.json(); 
    } finally { clearTimeout(tim); }
  },
  mask(k) { if (!k) return '❌ not set'; return k.length <= 12 ? `✅ ${k.slice(0, 4)}...` : `✅ ${k.slice(0, 6)}...${k.slice(-4)}`; },
  isBotMsgId(id) { return /^(3EB0|BAE5)/.test(String(id || '')); },
  parseUrl(url) { const m = url.match(/channel\/([A-Za-z0-9@._-]+)\/([A-Za-z0-9_-]+)/); return m ? { channelJid: m[1], msgId: m[2] } : null; },
};

function extractNumbersFromText(text) {
  if (!text) return [];
  const trimmed = text.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { const data = JSON.parse(trimmed); const out = new Set(); const walk = (v) => { if (typeof v === 'string' && /^\d{8,15}$/.test(v.trim())) out.add(v.trim()); else if (typeof v === 'number' && String(v).length >= 8 && String(v).length <= 15) out.add(String(v)); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk); }; walk(data); if (out.size) return [...out]; } catch {}
  }
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const fromLines = [];
  for (const line of lines) { const m = line.match(/\b(\d{8,15})\b/); if (m) fromLines.push(m[1]); }
  if (fromLines.length > 0) return [...new Set(fromLines)];
  const matches = text.match(/\b\d{8,15}\b/g) || [];
  return [...new Set(matches)];
}

async function getTextFromMsg(sock, msg) {
  const direct = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
  if (direct) return { text: direct, source: 'text' };
  const cap = msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || '';
  if (cap) return { text: cap, source: 'caption' };
  if (msg.message?.documentMessage) {
    try {
      const buffer = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
      return { text: buffer.toString('utf8'), source: 'file:' + (msg.message.documentMessage.fileName || 'file') };
    } catch (e) { return { text: '', source: 'file-error' }; }
  }
  return { text: '', source: 'none' };
}

function stylishOtp({ code, source, rawText, sender, destNum, serviceName }) {
  const time = new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
  let appName = serviceName || sender || 'Unknown App';
  const textLower = String(rawText).toLowerCase();
  if (textLower.includes('whatsapp')) appName = 'WhatsApp';
  else if (textLower.includes('imo')) appName = 'IMO';
  else if (textLower.includes('facebook') || textLower.includes('fb')) appName = 'Facebook';
  else if (textLower.includes('instagram') || textLower.includes('ig')) appName = 'Instagram';
  else if (textLower.includes('telegram')) appName = 'Telegram';
  else if (textLower.includes('google')) appName = 'Google';
  else if (textLower.includes('microsoft')) appName = 'Microsoft';
  else if (textLower.includes('tiktok')) appName = 'TikTok';
  else if (textLower.includes('truecaller')) appName = 'Truecaller';
  else if (sender && sender.length > 2) appName = sender;

  let cleanNum = (destNum || '').replace(/[^\d]/g, '');
  let countryName = 'Unknown'; let flag = '🌍'; let maskedNum = 'N/A';

  if (cleanNum && cleanNum.length >= 8) {
    const codes = { '92': { name: 'Pakistan', flag: '🇵🇰' }, '91': { name: 'India', flag: '🇮🇳' }, '49': { name: 'Germany', flag: '🇩🇪' }, '44': { name: 'UK', flag: '🇬🇧' }, '1': { name: 'USA', flag: '🇺🇸' }, '971': { name: 'UAE', flag: '🇦🇪' }, '966': { name: 'Saudi Arabia', flag: '🇸🇦' }, '62': { name: 'Indonesia', flag: '🇮🇩' }, '880': { name: 'Bangladesh', flag: '🇧🇩' }, '7': { name: 'Russia', flag: '🇷🇺' }, '33': { name: 'France', flag: '🇫🇷' }, '39': { name: 'Italy', flag: '🇮🇹' }, '90': { name: 'Turkey', flag: '🇹🇷' }, '20': { name: 'Egypt', flag: '🇪🇬' }, '27': { name: 'South Africa', flag: '🇿🇦' }, '84': { name: 'Vietnam', flag: '🇻🇳' } };
    for (const c of Object.keys(codes).sort((a,b) => b.length - a.length)) { if (cleanNum.startsWith(c)) { countryName = codes[c].name; flag = codes[c].flag; break; } }
    maskedNum = cleanNum.slice(0, 3) + '*****' + cleanNum.slice(-3); 
  } else { maskedNum = 'Unknown Number'; }

  const L = ['╭━━━〔 🔐 *OTP RECEIVED* 〕━━━╮'];
  L.push(`┃ 📱 *Category* : ${appName}`);
  L.push(`┃ 🌍 *Country*  : ${countryName} ${flag}`);
  L.push(`┃ 📞 *Number*   : ${maskedNum}`);
  L.push(`┃ 🔑 *OTP*      : *${code || 'N/A'}*`);
  L.push(`┃ 🕐 *Time*     : ${time}`);
  L.push('╰━━━━━━━━━━━━━━━━━━━━━━━━╯');
  L.push('');
  L.push('📝 *Original Message:*');
  L.push('```' + String(rawText || '').trim().slice(0, CONFIG.MAX_OTP_TEXT_LENGTH) + '```');
  return L.join('\n');
}

async function resolveChannelJid(sock, input) {
  const t = input.trim(); if (t.includes('@newsletter')) return t;
  const m = t.match(/channel\/([A-Za-z0-9@._-]+)/); const code = m ? m[1] : t;
  const meta = await sock.newsletterMetadata('invite', code); if (!meta?.id) throw new Error('Channel not found'); return meta.id;
}
async function getRole(sock, jid) { try { return (await sock.newsletterMetadata('jid', jid))?.viewer_metadata?.role || null; } catch { return null; } }

async function forwardAll(sock, rawText, source, sender, destNum = '', panelId = 'global') {
  try {
    const code = U.code(rawText);
    let activeName = 'Unknown';
    
    for (const s of Object.values(store)) {
        if (s.panels && s.panels[panelId] && s.panels[panelId].name) { activeName = s.panels[panelId].name; break; }
    }

    const msg = stylishOtp({ code, source, rawText, sender, destNum, serviceName: activeName });
    
    let posted = 0;
    for (const [jid, o] of Object.entries(store)) {
        if (jid.startsWith('_') || !o || typeof o !== 'object') continue;
        if (o.otpChannels && o.otpChannels.length > 0) {
            for (const ch of o.otpChannels) {
                try { await sock.sendMessage(ch, { text: msg }); posted++; } 
                catch (e) { }
            }
        }
    }
    return posted;
  } catch (e) { return 0; }
}

async function pollGlobal1Tel(sock) {
  const key = settings.get('otp_key_global'); if (!key) return;
  try {
    const url = `${CONFIG.GLOBAL1TEL_BASE}?key=${encodeURIComponent(key)}`; 
    const logs = U.pick(await U.json(url));
    let hasNew = false;
    for (let i = 0; i < logs.length; i++) {
      const sid = `global_${U.smsId(logs[i], i)}`; 
      if (seenSmsIds.has(sid)) continue;
      
      const raw = U.smsText(logs[i]); 
      if (!raw || !U.isOtp(raw)) { seenSmsIds.add(sid); continue; }
      
      await forwardAll(sock, raw, 'Global1Tel', U.smsSender(logs[i]), U.destNum(logs[i]), 'global');
      seenSmsIds.add(sid);
      hasNew = true;
    }
    if (hasNew) saveSeenIds();
  } catch (e) { }
}

async function pollSmsPro(sock) {
  const key = settings.get('otp_key_pro'); if (!key) return;
  try {
    const url = `${CONFIG.SMSPRO_BASE}?key=${encodeURIComponent(key)}&start=0&length=${CONFIG.SMS_FETCH_LENGTH}`; 
    const logs = U.pick(await U.json(url));
    let hasNew = false;
    for (let i = 0; i < logs.length; i++) {
      const sid = `pro_${U.smsId(logs[i], i)}`; 
      if (seenSmsIds.has(sid)) continue;
      
      const raw = U.smsText(logs[i]); 
      if (!raw || !U.isOtp(raw)) { seenSmsIds.add(sid); continue; }
      
      await forwardAll(sock, raw, 'SMSPro', U.smsSender(logs[i]), U.destNum(logs[i]), 'pro');
      seenSmsIds.add(sid);
      hasNew = true;
    }
    if (hasNew) saveSeenIds();
  } catch (e) { }
}

// ✅ NAYA IVASMS POLLER
async function pollIvasms(sock) {
  const cookie = settings.get('otp_key_ivas'); 
  if (!cookie) return;
  try {
    const today = new Date();
    const dateStr = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth()+1).padStart(2, '0')}/${today.getFullYear()}`;
    const url = `${CONFIG.IVASMS_BASE}?date=${encodeURIComponent(dateStr)}&limit=50`;
    
    const data = await U.json(url, { headers: { 'Cookie': cookie } });
    const logs = data.otp_messages || [];
    
    let hasNew = false;
    for (let i = 0; i < logs.length; i++) {
      const sid = `ivas_${U.smsId(logs[i], i)}`; 
      if (seenSmsIds.has(sid)) continue;
      
      const raw = U.smsText(logs[i]); 
      if (!raw || !U.isOtp(raw)) { seenSmsIds.add(sid); continue; }
      
      await forwardAll(sock, raw, 'IVASMS', U.smsSender(logs[i]), U.destNum(logs[i]), 'ivas');
      seenSmsIds.add(sid);
      hasNew = true;
    }
    if (hasNew) saveSeenIds();
  } catch (e) { }
}

async function pollTick() {
  if (!activeSock?.user) return;
  try { await pollGlobal1Tel(activeSock); await pollSmsPro(activeSock); await pollIvasms(activeSock); } catch (e) { }
}

function activate(sock) {
  activeSock = sock;
  if (!pollingStarted) { 
      pollingStarted = true; 
      setTimeout(pollTick, 3000); 
      setInterval(pollTick, CONFIG.SMS_POLL_INTERVAL_MS); 
  }
}

async function autoDelete(sock, msgKey, jid) { try { await sock.sendMessage(jid, { delete: msgKey }); } catch (e) { } }

function markProcessed(id) {
  processedMsgIds.add(id);
  if (processedMsgIds.size > 5000) { const it = processedMsgIds.values(); for (let i = 0; i < 2500; i++) processedMsgIds.delete(it.next().value); }
}

async function handleChannelOtp(sock, msg) {
  const jid = msg.key.remoteJid; if (msg.key.fromMe) return; 
  let session = null;
  for (const key of Object.keys(store)) { if (key.startsWith('_')) continue; const s = getSession(key); if (s.otpChannels.includes(jid)) { session = s; break; } }
  if (!session) return;
  const raw = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || msg.message.videoMessage?.caption || '';
  if (!raw || !U.isOtp(raw) || raw.includes('OTP RECEIVED')) return;
  const numMatch = raw.match(/(?:\+?\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}/);
  await forwardAll(sock, raw, 'Channel', msg.key.participant || msg.pushName || jid, numMatch ? numMatch[0].replace(/[^\d]/g, '') : '', 'global');
}

async function handleStateInput(sock, selfJid, text, opts = {}) {
  const s = store[selfJid]; if (!s || !s.step || s.step === 'idle') return;
  const reply = (t) => sock.sendMessage(selfJid, { text: t }).catch(() => {});
  const panelMap = { '1': 'global', '2': 'pro', '3': 'ivas', 'global': 'global', 'pro': 'pro', 'smspro': 'pro', 'global1tel': 'global', 'ivas': 'ivas', 'ivasms': 'ivas' };

  if (s.step === 'await_range_panel') {
      const pid = panelMap[text.toLowerCase().trim()];
      if (!pid) return reply('⚠️ Galat option. Sirf `1` (Global), `2` (SMSPro) ya `3` (IVASMS) likhein.');
      s.temp_panel = pid; s.step = 'await_name'; saveStore();
      return reply(`✅ Panel: *${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'}*\n\n📱 Ab Service Name? (e.g. WhatsApp, IMO)`);
  }

  if (s.step === 'await_name') {
      s.temp_name = text; s.step = 'await_country'; saveStore();
      return reply('🌍 *Country?*');
  }

  if (s.step === 'await_country') {
      const pid = s.temp_panel;
      if (!s.panels[pid]) s.panels[pid] = { numbers: [], posted: [] };
      s.panels[pid].name = s.temp_name;
      s.panels[pid].country = text;
      s.step = 'idle'; s.temp_panel = null; s.temp_name = null; saveStore();
      return reply(`✅ *Saved for ${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'}!*\n\n📱 Service: ${s.panels[pid].name}\n🌍 Country: ${s.panels[pid].country}\n\n_Ab *.add* se numbers dalein._`);
  }

  if (s.step === 'await_add_panel') {
      const pid = panelMap[text.toLowerCase().trim()];
      if (!pid) return reply('⚠️ Galat option. Sirf `1` (Global), `2` (SMSPro) ya `3` (IVASMS) likhein.');
      if (!s.panels[pid] || !s.panels[pid].name) return reply(`⚠️ Pehle is panel ki *.range* set karein.`);
      s.temp_panel = pid; s.step = 'await_numbers'; saveStore();
      return reply(`📞 *Numbers list bhejo* (Panel: ${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'})`);
  }

  if (s.step === 'await_numbers') {
    const pid = s.temp_panel;
    const nums = extractNumbersFromText(text); 
    if (!nums.length) return reply('⚠️ Koi valid number nahi mila (8-15 digits).');
    
    await deleteOldLists(sock, s, pid); 
    s.panels[pid].numbers = [...new Set(nums)]; 
    const added = s.panels[pid].numbers.length; 
    s.step = 'idle'; s.temp_panel = null; saveStore();
    
    const headerText = `📱 *Panel:* ${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'}\n📦 *Service*: ${s.panels[pid].name}\n🌍 *Country*: ${s.panels[pid].country}\n\n📞 *Total Numbers:* ${s.panels[pid].numbers.length}`;
    
    let posted = 0; 
    let errMessage = '';

    for (const ch of s.numbersChannels) { 
        try { 
            const sentHeader = await sock.sendMessage(ch, { text: headerText }); 
            s.panels[pid].posted.push({ channelJid: ch, msgId: sentHeader.key.id, at: Date.now() });
            await new Promise(r => setTimeout(r, 3000));

            const chunkSize = 100;
            for (let i = 0; i < s.panels[pid].numbers.length; i += chunkSize) {
                const chunk = s.panels[pid].numbers.slice(i, i + chunkSize);
                const chunkText = chunk.map((n, idx) => `${i + idx + 1}. ${n}`).join('\n');
                
                const sentChunk = await sock.sendMessage(ch, { text: chunkText });
                s.panels[pid].posted.push({ channelJid: ch, msgId: sentChunk.key.id, at: Date.now() });
                
                await new Promise(r => setTimeout(r, 3000)); 
            }
            posted++; 
        } catch (e) { 
            console.error('[OTP] Post fail:', e);
            errMessage = e.message || 'Admin nahi hai ya text lamba hai'; 
        } 
    }
    saveStore();
    
    if (posted > 0) await reply(`✅ *${added}* numbers add + list posted successfully.`); 
    else await reply(`⚠️ Numbers save (${added}), par post fail.\n\n*Wajah:* ${errMessage}`); 
    return;
  }
}

function ensureHook(ctx) {
  const sock = ctx.sock; if (!sock || hookedSocks.has(sock)) return; hookedSocks.add(sock);
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      try {
        if (!msg?.message || !msg.key?.remoteJid) continue;
        if (processedMsgIds.has(msg.key.id)) continue;
        const jid = msg.key.remoteJid;

        if (jid.endsWith('@newsletter')) { await handleChannelOtp(sock, msg); markProcessed(msg.key.id); continue; }
        if (!msg.key.fromMe || jid.endsWith('@g.us')) continue;
        if (U.isBotMsgId(msg.key.id)) continue;

        const { text, source } = await getTextFromMsg(sock, msg); if (!text) continue;
        const isFile = source.startsWith('file:'); if (!isFile && /^[./!#]/.test(text.trim())) continue;

        const s = getSession(jid); const inState = s.step && s.step !== 'idle'; if (!inState) continue;
        if (isFile && s.step !== 'await_numbers') continue;

        let inputText = text.trim(); if (!isFile && /^[./!#]/.test(inputText)) inputText = inputText.replace(/^[./!#]\s*/, '');
        await handleStateInput(sock, jid, inputText, { msg, source, isFile }); markProcessed(msg.key.id);
      } catch (e) { console.error('[OTP] hook:', e.message); }
    }
  });
}

async function reply(ctx, text) { try { return await ctx.reply(text); } catch (e) { } }

function getSession(selfJid) {
  let s = store[selfJid];
  if (!s) s = { step: 'idle', otpChannels: [], numbersChannels: [], panels: {} };
  
  if (!s.panels) s.panels = {};
  if (!s.panels.global) s.panels.global = { numbers: [], posted: [] };
  if (!s.panels.pro) s.panels.pro = { numbers: [], posted: [] };
  if (!s.panels.ivas) s.panels.ivas = { numbers: [], posted: [] };

  const cloudCfg = settings.get('otp_cfg_' + selfJid);
  if (cloudCfg) {
      try {
          const cfg = JSON.parse(cloudCfg);
          if ((!s.otpChannels || s.otpChannels.length === 0) && cfg.otpChannels) s.otpChannels = cfg.otpChannels;
          if ((!s.numbersChannels || s.numbersChannels.length === 0) && cfg.numbersChannels) s.numbersChannels = cfg.numbersChannels;
          if (cfg.panels) {
              if (!s.panels.global.name && cfg.panels.global) s.panels.global = cfg.panels.global;
              if (!s.panels.pro.name && cfg.panels.pro) s.panels.pro = cfg.panels.pro;
              if (!s.panels.ivas.name && cfg.panels.ivas) s.panels.ivas = cfg.panels.ivas;
          }
      } catch(e){}
  }

  if (!s.otpChannels) s.otpChannels = []; 
  if (!s.numbersChannels) s.numbersChannels = [];
  
  store[selfJid] = s; 
  return s;
}

function makeCmd(name, aliases = []) {
  return {
    name, alias: aliases, category: 'otp',
    async run(ctx) {
      ensureHook(ctx); activate(ctx.sock);
      if (!(ctx.msg.key.fromMe && !ctx.isGroup)) return;
      const selfJid = ctx.jid; const rest = (ctx.text || '').trim(); const s = getSession(selfJid);

      switch (name) {
        case 'setkeyglobal': {
          if (!rest) return reply(ctx, '📝 Use: *.setkeyglobal <key>*');
          settings.set('otp_key_global', rest); settings.save(); activate(ctx.sock);
          await autoDelete(ctx.sock, ctx.msg.key, ctx.jid);
          return ctx.sock.sendMessage(ctx.jid, { text: '✅ *Global1Tel Key* saved.\n\n🔒 _Key deleted._' });
        }
        case 'setkeypro': {
          if (!rest) return reply(ctx, '📝 Use: *.setkeypro <key>*');
          settings.set('otp_key_pro', rest); settings.save(); activate(ctx.sock);
          await autoDelete(ctx.sock, ctx.msg.key, ctx.jid);
          return ctx.sock.sendMessage(ctx.jid, { text: '✅ *SMSPro Key* saved.\n\n🔒 _Key deleted._' });
        }
        // ✅ NAYA COMMAND: IVASMS COOKIE
        case 'setkeyivas': {
          if (!rest) return reply(ctx, '📝 Use: *.setkeyivas <cookie_string>*');
          settings.set('otp_key_ivas', rest); settings.save(); activate(ctx.sock);
          await autoDelete(ctx.sock, ctx.msg.key, ctx.jid);
          return ctx.sock.sendMessage(ctx.jid, { text: '✅ *IVASMS Cookie* saved.\n\n🔒 _Cookie deleted._' });
        }
        case 'keys': {
          const kG = settings.get('otp_key_global'); const kP = settings.get('otp_key_pro'); const kI = settings.get('otp_key_ivas');
          return reply(ctx, `🔑 *API Keys*\n\n┃ Global1Tel : ${U.mask(kG)}\n┃ SMSPro     : ${U.mask(kP)}\n┃ IVASMS     : ${U.mask(kI)}\n\n_Poll: ${CONFIG.SMS_POLL_INTERVAL_MS / 1000}s_`);
        }
        case 'setotp': {
          if (!rest) return reply(ctx, '📝 Use: *.setotp <channel_link>*');
          try { const chJid = await resolveChannelJid(ctx.sock, rest); s.otpChannels = [chJid]; saveStore(); return reply(ctx, `✅ *OTP Channel Set!*`); } catch (e) { return reply(ctx, `❌ Error: ${e.message}`); }
        }
        case 'setnum': {
          if (!rest) return reply(ctx, '📝 Use: *.setnum <channel_link>*');
          try { const chJid = await resolveChannelJid(ctx.sock, rest); s.numbersChannels = [chJid]; saveStore(); return reply(ctx, `✅ *Numbers Channel Set!*`); } catch (e) { return reply(ctx, `❌ Error: ${e.message}`); }
        }
        case 'testotp': {
          if (!s.otpChannels || !s.otpChannels.length) return reply(ctx, '❌ Pehle *.setotp* se OTP channel set karein.');
          const testMsg = stylishOtp({ code: '123456', source: 'Test System', rawText: 'Your OTP code is 123456. Test karein.', sender: 'AQDAS BOT', destNum: '923001234567', serviceName: s.panels['global'].name });
          try { for (const ch of s.otpChannels) await ctx.sock.sendMessage(ch, { text: testMsg }); return reply(ctx, '✅ Test OTP bhej diya gaya.'); } catch (e) { return reply(ctx, `❌ Send fail: ${e.message}`); }
        }
        case 'jd': {
          if (rest) return handleStateInput(ctx.sock, selfJid, rest);
          s.step = 'await_ch1'; s.ch1 = null; s.ch2 = null; saveStore();
          return reply(ctx, '📥 *Channel link #1* bhejo:\n_(OTP channel)_');
        }
        case 'jd2': {
          if (rest) return handleStateInput(ctx.sock, selfJid, rest);
          s.step = 'await_ch_single'; saveStore();
          return reply(ctx, '📥 *Channel link bhejo:*');
        }
        case 'range': {
          if (rest) {
            const parts = rest.split(/\s+/);
            const pid = parts[0].toLowerCase();
            if (pid === 'global' || pid === 'pro' || pid === 'ivas') {
                if (parts.length >= 3) { 
                    s.panels[pid] = { name: parts[1], country: parts.slice(2).join(' '), numbers: [], posted: [] }; s.step = 'idle'; saveStore(); 
                    return reply(ctx, `✅ Saved for *${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'}*:\n📱 ${parts[1]}\n🌍 ${parts.slice(2).join(' ')}\n\n_Purani list delete. Ab *.add ${pid}*._`); 
                }
            }
          }
          s.step = 'await_range_panel'; saveStore();
          return reply(ctx, `Kis panel ki range set karni hai?\n\n1️⃣ Global1Tel\n2️⃣ SMSPro\n3️⃣ IVASMS\n\n_Sirf 1, 2 ya 3 likh kar bhejein._`);
        }
        case 'delrange': { 
          const pid = rest.toLowerCase().trim();
          if (pid !== 'global' && pid !== 'pro' && pid !== 'ivas') return reply(ctx, '📝 Use: *.delrange global* ya *.delrange pro* ya *.delrange ivas*');
          await deleteOldLists(ctx.sock, s, pid);
          s.panels[pid] = { name: null, country: null, numbers: [], posted: [] }; saveStore(); 
          return reply(ctx, `🗑️ *Range ${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'} delete ho gayi.*`); 
        }
        case 'add': {
          const pid = rest.toLowerCase().split(' ')[0];
          if (pid === 'global' || pid === 'pro' || pid === 'ivas') {
              if (!s.panels[pid] || !s.panels[pid].name) return reply(ctx, `⚠️ Pehle *.range ${pid}* complete karein.`);
              const numsText = rest.slice(pid.length).trim();
              if (numsText) return handleStateInput(ctx.sock, selfJid, numsText, { opts: { panel: pid } }); 
              s.temp_panel = pid; s.step = 'await_numbers'; saveStore();
              return reply(ctx, `📞 *Numbers bhejo* (Panel: ${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'})`);
          }
          s.step = 'await_add_panel'; saveStore();
          return reply(ctx, `Kis panel mein numbers add karne hain?\n\n1️⃣ Global1Tel\n2️⃣ SMSPro\n3️⃣ IVASMS\n\n_Sirf 1, 2 ya 3 likh kar bhejein._`);
        }
        case 'listing': {
          let posted = 0; 
          for (const pid of ['global', 'pro', 'ivas']) {
              if (s.panels[pid] && s.panels[pid].name) {
                  await deleteOldLists(ctx.sock, s, pid);
                  for (const ch of s.numbersChannels) { 
                      try { 
                          const headerText = `📱 *Panel:* ${pid === 'global' ? 'Global1Tel' : pid === 'pro' ? 'SMSPro' : 'IVASMS'}\n📦 *Service*: ${s.panels[pid].name}\n🌍 *Country*: ${s.panels[pid].country}\n\n📞 *Total Numbers:* ${s.panels[pid].numbers.length}`;
                          const sentHeader = await ctx.sock.sendMessage(ch, { text: headerText }); 
                          s.panels[pid].posted.push({ channelJid: ch, msgId: sentHeader.key.id, at: Date.now() }); 
                          await new Promise(r => setTimeout(r, 3000));

                          const chunkSize = 100;
                          for (let i = 0; i < s.panels[pid].numbers.length; i += chunkSize) {
                              const chunk = s.panels[pid].numbers.slice(i, i + chunkSize);
                              const chunkText = chunk.map((n, idx) => `${i + idx + 1}. ${n}`).join('\n');
                              const sentChunk = await ctx.sock.sendMessage(ch, { text: chunkText });
                              s.panels[pid].posted.push({ channelJid: ch, msgId: sentChunk.key.id, at: Date.now() });
                              await new Promise(r => setTimeout(r, 3000));
                          }
                          posted++; 
                      } catch (e) { } 
                  }
              }
          }
          saveStore();
          return reply(ctx, `✅ *Lists posted* to ${posted} channel(s).`);
        }
        case 'status': {
          const kG = settings.get('otp_key_global'); const kP = settings.get('otp_key_pro'); const kI = settings.get('otp_key_ivas');
          const otpList = s.otpChannels.length ? s.otpChannels.map(j => j.split('@')[0]).join(', ') : '—'; 
          const numList = s.numbersChannels.length ? s.numbersChannels.map(j => j.split('@')[0]).join(', ') : '—';
          return reply(ctx, `📊 *Status*\n\n📥 OTP Ch: ${otpList}\n📤 Num Ch: ${numList}\n\n*Global1Tel:* ${s.panels['global'].numbers.length} nums\n*SMSPro:* ${s.panels['pro'].numbers.length} nums\n*IVASMS:* ${s.panels['ivas'].numbers.length} nums\n\n🔑 Global: ${kG ? '✅' : '❌'}\n🔑 SMSPro: ${kP ? '✅' : '❌'}\n🔑 IVASMS: ${kI ? '✅' : '❌'}`);
        }
        case 'otphelp': {
          return reply(ctx, `╭━━━〔 🤖 *OTP BOT* 〕━━━╮\n\n*🔑 API Setup*\n┃ .setkeyglobal <key>\n┃ .setkeypro <key>\n┃ .setkeyivas <cookie>\n┃ .keys\n\n*📡 Channels*\n┃ .jd / .jd2\n\n*📱 Service Range*\n┃ .range — (Bot poochega panel)\n┃ .add — (Bot poochega panel)\n┃ .delrange global/pro/ivas\n\n*📋 Lists*\n┃ .listing — post all active lists\n\n*ℹ️ Info*\n┃ .status\n┃ .otphelp\n\n╰━━━━━━━━━━━━━━━━━━━━━━━━━╯`);
        }
      }
    },
  };
}

export default [
  makeCmd('setkeyglobal'), makeCmd('setkeypro'), makeCmd('setkeyivas'), makeCmd('keys'),
  makeCmd('setotp'), makeCmd('setnum'), makeCmd('testotp'),
  makeCmd('jd'), makeCmd('jd2'), makeCmd('range'), makeCmd('delrange'),
  makeCmd('add'), makeCmd('listing'), makeCmd('remove'),
  makeCmd('status'), makeCmd('otphelp', ['otpmenu']),
];
