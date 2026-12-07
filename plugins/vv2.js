// ═══════════════════════════════════════════════════════════════════
//  AQDAS MD — View Once (.vv2) — fixed unwrap, waLogger, cache fallback
//  Command: .vv2 (Reply to any View Once Image/Video/Audio)
// ═══════════════════════════════════════════════════════════════════

import { downloadMediaMessage, getContentType } from '@whiskeysockets/baileys'
import { waLogger } from '../lib/logger.js'
import { recallViewOnce, unwrapMedia, hasViewOnce } from '../lib/handler.js'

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

    const cached = recallViewOnce(ctx.bot?.id || 'main', ctx.quoted.key?.id)
    const candidates = [
      { key: ctx.quoted.key, raw: ctx.quoted.message },
      ...(cached?.message ? [{ key: cached.key || ctx.quoted.key, raw: cached.message }] : [])
    ]

    let chosen = null
    let buffer = null
    let lastErr = null
    const isVO = candidates.some(c => hasViewOnce(c.raw))

    await ctx.react('⏳')

    for (const c of candidates) {
      const inner = unwrapMedia(c.raw)
      const type = getContentType(inner)
      if (!['imageMessage', 'videoMessage', 'audioMessage'].includes(type)) continue
      const m = inner?.[type]
      const cleanMsg = { [type]: { ...m, viewOnce: false } }
      chosen = { type, m }
      try {
        buffer = await downloadMediaMessage(
          { key: c.key, message: cleanMsg },
          'buffer',
          {},
          { logger: waLogger, reuploadRequest: ctx.sock.updateMediaMessage }
        )
        if (buffer && buffer.length > 0) break
      } catch (e) {
        lastErr = e
      }
    }

    if (!chosen) {
      await ctx.react('❌')
      return ctx.reply(isVO
        ? '❌ View-once media is device pe nahi aaya (WhatsApp aksar linked devices ko view-once nahi bhejta).'
        : '❌ Ye koi Photo, Video ya Audio nahi hai. Sahi message ko reply karein.')
    }

    if (!buffer || buffer.length === 0) {
      await ctx.react('❌')
      const msg = String(lastErr?.message || '')
      if (/No valid media URL|directPath|404|410|expired/i.test(msg)) {
        return ctx.reply('⚠️ *Download Fail:* WhatsApp ne is media ka link expire/block kar diya hai.\n\n👉 Media aane ke *foran baad* `.vv2` reply karein.')
      }
      return ctx.reply(`⚠️ Media download fail: ${msg || 'file download nahi hui'}`)
    }

    const { type, m } = chosen
    let payload
    if (type === 'imageMessage') {
      payload = { image: buffer, caption: '👁️ *View Once Photo Saved!*' + (m?.caption ? '\n\n' + m.caption : '') + '\n\n_Powered by AQDAS MD_' }
    } else if (type === 'videoMessage') {
      payload = { video: buffer, caption: '👁️ *View Once Video Saved!*' + (m?.caption ? '\n\n' + m.caption : '') + '\n\n_Powered by AQDAS MD_' }
    } else {
      payload = { audio: buffer, mimetype: m?.mimetype || 'audio/ogg; codecs=opus', ptt: !!m?.ptt }
    }

    await ctx.sock.sendMessage(ctx.jid, payload)
    await ctx.react('✅')
  }
}
