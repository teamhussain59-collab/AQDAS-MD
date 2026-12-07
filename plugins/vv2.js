// ═══════════════════════════════════════════════════════════════════
//  AQDAS MD — View Once (.vv2) — directPath + cache + reupload fix
//  Command: .vv2 (Reply to any View Once Image/Video/Audio)
// ═══════════════════════════════════════════════════════════════════

import { downloadViewOnce } from '../lib/handler.js'

export default {
  name: 'vv2',
  alias: ['vvo'],
  category: 'tools',
  usage: '(view-once pe reply)',
  desc: 'View-once photo/video/audio isi chat mein kholo',

  async run (ctx) {
    if (!ctx.quoted) {
      return ctx.reply(`⚠️ *Kaise use karein?*\n\nKisi bhi *View Once* (One-time) photo, video ya audio ko reply karein aur *${ctx.prefix}vv2* likh kar bhejein.`)
    }
    await ctx.react('⏳')
    const { isVO, chosen, buf, lastErr, hadMediaFields } = await downloadViewOnce(ctx)

    if (!chosen) {
      await ctx.react('❌')
      return ctx.reply(isVO
        ? '❌ View-once media is device pe nahi aaya (WhatsApp aksar linked devices ko view-once nahi bhejta).'
        : '❌ Ye koi Photo, Video ya Audio nahi hai. Sahi message ko reply karein.')
    }

    if (!buf || buf.length === 0) {
      await ctx.react('❌')
      if (!hadMediaFields) {
        return ctx.reply('❌ WhatsApp ne is view-once media ki file/key linked device ko nahi bheji (WhatsApp privacy restriction).')
      }
      const msg = String(lastErr?.message || '')
      return ctx.reply(`⚠️ Media download fail: ${msg || 'link expire/block ho gaya'}`)
    }

    const { type, m } = chosen
    let payload
    if (type === 'imageMessage') {
      payload = { image: bufferOr(buf), caption: '👁️ *View Once Photo Saved!*' + (m?.caption ? '\n\n' + m.caption : '') + '\n\n_Powered by AQDAS MD_' }
    } else if (type === 'videoMessage') {
      payload = { video: bufferOr(buf), caption: '👁️ *View Once Video Saved!*' + (m?.caption ? '\n\n' + m.caption : '') + '\n\n_Powered by AQDAS MD_' }
    } else {
      payload = { audio: bufferOr(buf), mimetype: m?.mimetype || 'audio/ogg; codecs=opus', ptt: !!m?.ptt }
    }

    await ctx.sock.sendMessage(ctx.jid, payload)
    await ctx.react('✅')
  }
}

function bufferOr (b) { return Buffer.isBuffer(b) ? b : Buffer.from(b) }
