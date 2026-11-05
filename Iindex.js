const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadContentFromMessage,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const express = require('express');

// --- 1. Web Server for Render Health Checks ---
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('🤖 WhatsApp Baileys Bot is active on Render!');
});

app.listen(PORT, () => {
  console.log(`Render Web Service running on port ${PORT}`);
});

// --- 2. In-Memory Store for Deleted Messages ---
// Stores deleted messages per chat/jid
const deletedStore = new Map();
const MAX_DELETED_PER_CHAT = 20;

function storeDeletedMessage(jid, msg) {
  if (!deletedStore.has(jid)) {
    deletedStore.set(jid, []);
  }
  const chatLogs = deletedStore.get(jid);
  chatLogs.unshift(msg); // Add new deleted message to top (index 1 is most recent)
  if (chatLogs.length > MAX_DELETED_PER_CHAT) {
    chatLogs.pop(); // Keep array size bounded
  }
}

// Active message cache to match deleted message protocol keys
const messageCache = new Map();

// --- 3. WhatsApp Baileys Bot Connection ---
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false, // Turned off for Pairing Code flow
    auth: state
  });

  // Request Pairing Code if app is not registered yet
  if (!sock.authState.creds.registered) {
    const phoneNumber = "2349018345636";
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        console.log(`\n========================================`);
        console.log(`🔑 YOUR WHATSAPP PAIRING CODE: ${code}`);
        console.log(`========================================\n`);
      } catch (err) {
        console.error('Failed to request pairing code:', err);
      }
    }, 3000);
  }

  sock.ev.process(async (events) => {
    // Handle Credentials update
    if (events['creds.update']) {
      await saveCreds();
    }

    // Connection Events
    if (events['connection.update']) {
      const { connection, lastDisconnect } = events['connection.update'];

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error instanceof Boom)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log(`Connection closed (${statusCode}). Reconnecting: ${shouldReconnect}`);
        if (shouldReconnect) {
          startBot();
        } else {
          console.log('Session logged out. Clear auth_info_baileys and restart.');
        }
      } else if (connection === 'open') {
        console.log('✅ Bot successfully connected to WhatsApp!');
      }
    }

    // Cache incoming messages & handle Commands
    if (events['messages.upsert']) {
      const { messages } = events['messages.upsert'];
      for (const msg of messages) {
        if (!msg.message) continue;

        const sender = msg.key.remoteJid;
        const msgId = msg.key.id;

        // Store in local cache for deletion recovery
        messageCache.set(msgId, msg);
        if (messageCache.size > 1000) {
          const firstKey = messageCache.keys().next().value;
          messageCache.delete(firstKey);
        }

        const text = msg.message.conversation ||
                     msg.message.extendedTextMessage?.text ||
                     msg.message.imageMessage?.caption ||
                     msg.message.videoMessage?.caption || '';

        const trimmedText = text.trim();

        // ----------------------------------------------------
        // Feature A: .vv (Unlock & Extract ViewOnce Media)
        // ----------------------------------------------------
        if (trimmedText.toLowerCase() === '.vv') {
          const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
          const quotedMsg = contextInfo?.quotedMessage;

          if (!quotedMsg) {
            await sock.sendMessage(sender, { text: '⚠️ Please reply to a ViewOnce message with `.vv`' }, { quoted: msg });
            continue;
          }

          // Unwrap ViewOnce container if present
          const voMsg = quotedMsg.viewOnceMessage?.message ||
                        quotedMsg.viewOnceMessageV2?.message ||
                        quotedMsg.viewOnceMessageV2Extension?.message ||
                        quotedMsg;

          const mediaType = voMsg.imageMessage ? 'image' :
                            voMsg.videoMessage ? 'video' :
                            voMsg.audioMessage ? 'audio' : null;

          if (!mediaType) {
            await sock.sendMessage(sender, { text: '⚠️ Quoted message is not a valid ViewOnce media file.' }, { quoted: msg });
            continue;
          }

          try {
            const stream = await downloadContentFromMessage(voMsg[`${mediaType}Message`], mediaType);
            let buffer = Buffer.from([]);
            for await (const chunk of stream) {
              buffer = Buffer.concat([buffer, chunk]);
            }

            const caption = voMsg[`${mediaType}Message`]?.caption || 'Extracted ViewOnce Media';

            if (mediaType === 'image') {
              await sock.sendMessage(sender, { image: buffer, caption }, { quoted: msg });
            } else if (mediaType === 'video') {
              await sock.sendMessage(sender, { video: buffer, caption }, { quoted: msg });
            } else if (mediaType === 'audio') {
              await sock.sendMessage(sender, { audio: buffer, ptt: voMsg.audioMessage?.ptt || false }, { quoted: msg });
            }
          } catch (err) {
            console.error('Failed to extract ViewOnce media:', err);
            await sock.sendMessage(sender, { text: '❌ Failed to extract ViewOnce media.' }, { quoted: msg });
          }
        }

        // ----------------------------------------------------
        // Feature B: .del <index> (Retrieve Deleted Messages)
        // ----------------------------------------------------
        if (trimmedText.toLowerCase().startsWith('.del')) {
          const args = trimmedText.split(/\s+/);
          const index = parseInt(args[1], 10) || 1;

          const chatLogs = deletedStore.get(sender) || [];

          if (chatLogs.length === 0) {
            await sock.sendMessage(sender, { text: '⚠️ No recently deleted messages found in this chat.' }, { quoted: msg });
            continue;
          }

          if (index < 1 || index > chatLogs.length) {
            await sock.sendMessage(sender, { text: `⚠️ Invalid index. Saved deleted messages available: 1 to ${chatLogs.length}` }, { quoted: msg });
            continue;
          }

          const targetMsg = chatLogs[index - 1]; // 1-indexed
          const rawMsg = targetMsg.message;

          const deletedText = rawMsg.conversation ||
                              rawMsg.extendedTextMessage?.text ||
                              rawMsg.imageMessage?.caption ||
                              rawMsg.videoMessage?.caption;

          const mediaType = rawMsg.imageMessage ? 'image' :
                            rawMsg.videoMessage ? 'video' :
                            rawMsg.audioMessage ? 'audio' :
                            rawMsg.documentMessage ? 'document' : null;

          const headerInfo = `🔄 *Retrieved Deleted Message #${index}*\n`;

          if (mediaType) {
            try {
              const stream = await downloadContentFromMessage(rawMsg[`${mediaType}Message`], mediaType);
              let buffer = Buffer.from([]);
              for await (const chunk of stream) {
                buffer = Buffer.concat([buffer, chunk]);
              }

              const caption = `${headerInfo}${deletedText ? `Caption: ${deletedText}` : ''}`;

              if (mediaType === 'image') {
                await sock.sendMessage(sender, { image: buffer, caption }, { quoted: msg });
              } else if (mediaType === 'video') {
                await sock.sendMessage(sender, { video: buffer, caption }, { quoted: msg });
              } else if (mediaType === 'audio') {
                await sock.sendMessage(sender, { audio: buffer, ptt: rawMsg.audioMessage?.ptt || false }, { quoted: msg });
              } else if (mediaType === 'document') {
                await sock.sendMessage(sender, { document: buffer, mimetype: rawMsg.documentMessage.mimetype, fileName: rawMsg.documentMessage.fileName || 'file' }, { quoted: msg });
              }
            } catch (err) {
              console.error('Failed to retrieve deleted media:', err);
              await sock.sendMessage(sender, { text: `${headerInfo} (Media expired or un-retrievable)\nText: ${deletedText || 'N/A'}` }, { quoted: msg });
            }
          } else if (deletedText) {
            await sock.sendMessage(sender, { text: `${headerInfo}\n${deletedText}` }, { quoted: msg });
          } else {
            await sock.sendMessage(sender, { text: `${headerInfo}\n[Unsupported message type]` }, { quoted: msg });
          }
        }
      }
    }

    // ----------------------------------------------------
    // Protocol Update Handling (Detect Revoked/Deleted Messages)
    // ----------------------------------------------------
    if (events['messages.update']) {
      const updates = events['messages.update'];
      for (const update of updates) {
        // Detect revoked (deleted for everyone) message
        if (update.update?.message === null || update.update?.protocolMessage?.type === 0) {
          const cachedMsg = messageCache.get(update.key.id);
          if (cachedMsg) {
            storeDeletedMessage(update.key.remoteJid, cachedMsg);
            console.log(`Stored deleted message ${update.key.id} for chat ${update.key.remoteJid}`);
          }
        }
      }
    }
  });
}

startBot().catch(err => console.error('Bot Error:', err));
