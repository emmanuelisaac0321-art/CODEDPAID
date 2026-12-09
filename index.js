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
const fs = require('fs/promises');
const crypto = require('crypto');

// --- Configuration & Constants ---
const OWNER_NUMBER = '2349018345636'; // Your owner number
const KARABO_TARGET = '27619197655';  // Target number for .karabo command
let isPrivateMode = false;             // Private mode toggle state

// --- 1. Web Server for Render Health Checks ---
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('🤖 WhatsApp Baileys Bot is active on Render!');
});

app.post('/admin/reset-whatsapp', async (req, res) => {
  const expected = process.env.RESET_TOKEN || '';
  const supplied = req.get('x-reset-token') || '';

  if (
    !expected ||
    !supplied ||
    Buffer.byteLength(expected) !== Buffer.byteLength(supplied) ||
    !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    await fs.rm('./auth_info_baileys', { recursive: true, force: true });
    console.log('WhatsApp session reset. Restarting for fresh pairing.');
    res.status(202).json({ message: 'Session reset. Service restarting.' });
    setTimeout(() => process.exit(0), 1000);
  } catch (err) {
    console.error('Session reset failed:', err);
    res.status(500).json({ error: 'Reset failed' });
  }
});

app.listen(PORT, () => {
  console.log(`Render Web Service running on port ${PORT}`);
});

// --- 2. In-Memory Store for Deleted Messages ---
const deletedStore = new Map();
const MAX_DELETED_PER_CHAT = 20;

function storeDeletedMessage(jid, msg) {
  if (!deletedStore.has(jid)) {
    deletedStore.set(jid, []);
  }
  const chatLogs = deletedStore.get(jid);
  chatLogs.unshift(msg);
  if (chatLogs.length > MAX_DELETED_PER_CHAT) {
    chatLogs.pop();
  }
}

const messageCache = new Map();
const pairingSlotsInUse = new Set();

// --- 3. WhatsApp Baileys Bot Connection ---
async function startBot(authDir = './auth_info_baileys', pairingNumber = OWNER_NUMBER, onPairingCode = null, allowPairingCode = authDir === './auth_info_baileys') {
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state
  });

  if (allowPairingCode && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(pairingNumber);
        console.log(`\n========================================`);
        console.log(`🔑 WHATSAPP PAIRING CODE: ${code}`);
        console.log(`========================================\n`);
        if (onPairingCode) await onPairingCode(code);
      } catch (err) {
        console.error('Failed to request pairing code:', err);
      }
    }, 3000);
  }

  sock.ev.process(async (events) => {
    if (events['creds.update']) {
      await saveCreds();
    }

    if (events['connection.update']) {
      const { connection, lastDisconnect } = events['connection.update'];

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(`Connection closed (${statusCode}). Reconnecting: ${shouldReconnect}`); console.error('Disconnect details:', lastDisconnect?.error?.message, lastDisconnect?.error?.output?.payload);

        if (shouldReconnect && reconnectTimer === null) {
          const delay = Math.min(2000 * (2 ** reconnectAttempts), 30000);
          reconnectAttempts++;

          console.log(`Reconnecting in ${delay / 1000} seconds...`);

          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot(authDir, pairingNumber, onPairingCode, allowPairingCode).catch(err => console.error('Reconnect failed:', err));
          }, delay);
        }
      } else if (connection === 'open') {
        reconnectAttempts = 0;
        console.log('✅ Bot successfully connected to WhatsApp!');
      }
    }

    if (events['messages.upsert']) {
      const { messages } = events['messages.upsert'];
      for (const msg of messages) {
        if (!msg.message) continue;

        const chatJid = msg.key.remoteJid;
        const isFromMe = msg.key.fromMe;

        // Extract sender number correctly whether it's from someone else or from your own self-chat
        let senderNumber = '';
        if (isFromMe) {
          // If message is sent by the bot account itself (e.g. you texting the bot in a self-chat)
          senderNumber = sock.user?.id ? sock.user.id.split(':')[0].split('@')[0] : OWNER_NUMBER;
        } else {
          const realSenderJid = msg.key.participant || chatJid;
          senderNumber = realSenderJid.split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
        }

        const msgId = msg.key.id;

        // Cache incoming messages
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
        const isOwner = (senderNumber === OWNER_NUMBER || senderNumber.includes(OWNER_NUMBER));

        // PAIR COMMAND - OWNER ONLY
        if (authDir === './auth_info_baileys' && trimmedText.toLowerCase().startsWith('.pair')) {
          if (!isOwner) {
            await sock.sendMessage(chatJid, {
              text: '❌ Only the bot owner can pair additional accounts.'
            }, { quoted: msg });
            continue;
          }

          const number = trimmedText.split(/\s+/)[1]?.replace(/[^0-9]/g, '');

          if (!number || number.length < 10 || number.length > 15) {
            await sock.sendMessage(chatJid, {
              text: '⚠️ Use: .pair 234XXXXXXXXXX'
            }, { quoted: msg });
            continue;
          }

          const accountDirs = [
            './auth_info_account_2',
            './auth_info_account_3',
            './auth_info_account_4'
          ];

          let selectedDir = null;

          for (const dir of accountDirs) {
            if (pairingSlotsInUse.has(dir)) continue;

            try {
              await fs.access(dir);
              const { state } = await useMultiFileAuthState(dir);

              if (state.creds.registered) continue;

              await fs.rm(dir, { recursive: true, force: true });
            } catch (err) {
              if (err.code !== 'ENOENT') {
                console.error('Could not inspect account slot:', dir, err);
                continue;
              }
            }

            selectedDir = dir;
            break;
          }

          if (!selectedDir) {
            await sock.sendMessage(chatJid, {
              text: '❌ Maximum of 4 WhatsApp accounts reached.'
            }, { quoted: msg });
            continue;
          }

          try {
            pairingSlotsInUse.add(selectedDir);
            await sock.sendMessage(chatJid, {
              text: '⏳ Preparing your additional WhatsApp account...'
            }, { quoted: msg });

            await startBot(selectedDir, number, async (code) => {
              await sock.sendMessage(chatJid, {
                text: '🔑 *YOUR WHATSAPP PAIRING CODE*\n\n' +
                  '*' + code + '*\n\n' +
                  'Open WhatsApp on the new phone → Linked Devices → Link a Device → Link with phone number.\n\n' +
                  'This is account slot: ' + selectedDir.replace('./auth_info_account_', '')
              });
            }, true);
          } catch (err) {
            if (selectedDir) pairingSlotsInUse.delete(selectedDir);
            console.error('Additional account pairing failed:', err);
            await sock.sendMessage(chatJid, {
              text: '❌ Could not start pairing: ' + err.message
            }, { quoted: msg });
          }

          continue;
        }


        console.log(`Incoming message from: ${senderNumber} | Is Owner: ${isOwner} | Text: ${trimmedText}`);

        // ----------------------------------------------------
        // Feature C: Hidden .karabo <message> Command (Exclusive to OWNER_NUMBER)
        // ----------------------------------------------------
        if (trimmedText.toLowerCase().startsWith('.karabo')) {
          if (senderNumber === OWNER_NUMBER || senderNumber.includes(OWNER_NUMBER)) {
            const args = trimmedText.slice(7).trim();
            const targetJid = `${KARABO_TARGET}@s.whatsapp.net`;

            if (!args) {
              await sock.sendMessage(chatJid, { text: '⚠️ Please provide a message: `.karabo <message>`' }, { quoted: msg });
              continue;
            }

            try {
              await sock.sendMessage(targetJid, { text: args });
              await sock.sendMessage(chatJid, { text: `✅ Message sent successfully to Karabo target!` }, { quoted: msg });
            } catch (err) {
              console.error('Failed to send Karabo message:', err);
              await sock.sendMessage(chatJid, { text: `❌ Failed to send message to target: ${err.message}` }, { quoted: msg });
            }
          }
          continue;
        }

        // ----------------------------------------------------
        // Feature A: .private Toggle Command (Owner Only)
        // ----------------------------------------------------
        if (trimmedText.toLowerCase() === '.private') {
          if (!isOwner) {
            await sock.sendMessage(chatJid, { text: '❌ Only the bot owner can toggle private mode.' }, { quoted: msg });
            continue;
          }

          isPrivateMode = !isPrivateMode;
          await sock.sendMessage(chatJid, { text: `🔒 Private mode is now: *${isPrivateMode ? 'ON (Owner Only)' : 'OFF (Public)'}*` }, { quoted: msg });
          continue;
        }

        // Enforce Private Mode restriction for all other commands
        if (isPrivateMode && !isOwner) {
          continue;
        }

        // ----------------------------------------------------

        // ----------------------------------------------------
        // CODEDPAID NEW GROUP FEATURES
        // ----------------------------------------------------

        // .menu - Display bot picture and commands
        if (trimmedText.toLowerCase() === '.menu') {
          const menuImage = 'https://raw.githubusercontent.com/emmanuelisaac0321-art/CODEDPAID/main/file_00000000be8c81f4886f4b4e80933e45.png';

          const menuCaption =
            '👑 *CODEDPAID WHATSAPP BOT*\n' +
            '━━━━━━━━━━━━━━━━━━\n' +
            '📌 *BOT COMMANDS*\n\n' +
            '🎯 .menu - Show this menu\n' +
            '👁️ .vv - Retrieve quoted view-once media\n' +
            '🗑️ .del - Retrieve deleted messages\n' +
            '🔐 .private - Toggle private mode\n' +
            '📢 .tagall - Mention all group members\n' +
            '👮 .tagadmins - Mention group admins\n' +
            '🔒 .lockgrp - Lock group (owner only)\n' +
            '🔓 .unlockgrp - Unlock group (owner only)\n' +
            '📸 .pfp - Get a WhatsApp profile picture\n' +
            '🔗 .pair 234XXXXXXXXXX - Link another WhatsApp account (owner only)\n' +
            '━━━━━━━━━━━━━━━━━━\n' +
            '⚡ *Powered by CODEDPAID*';

          try {
            await sock.sendMessage(chatJid, {
              image: { url: menuImage },
              caption: menuCaption
            }, { quoted: msg });
          } catch (err) {
            console.error('Menu image error:', err);
            await sock.sendMessage(chatJid, {
              text: menuCaption + '\n\n⚠️ Menu picture could not be loaded.'
            }, { quoted: msg });
          }
          continue;
        }

        // Group commands require a group chat
        const isGroupCommand = [
          '.lockgrp', '.unlockgrp', '.tagall', '.tagadmins'
        ].includes(trimmedText.toLowerCase());

        if (isGroupCommand) {
          if (!chatJid.endsWith('@g.us')) {
            await sock.sendMessage(chatJid, {
              text: '⚠️ This command can only be used inside a group.'
            }, { quoted: msg });
            continue;
          }

          let groupMetadata;

          try {
            groupMetadata = await sock.groupMetadata(chatJid);
          } catch (err) {
            await sock.sendMessage(chatJid, {
              text: '❌ Could not get group information.'
            }, { quoted: msg });
            continue;
          }

          const cleanJid = (jid) =>
            (jid || '').split(':')[0].split('@')[0];

          const senderJid = msg.key.participant ||
            (isFromMe ? sock.user?.id : chatJid);

          const botJid = sock.user?.id;

          const senderParticipant = groupMetadata.participants.find(
            p => cleanJid(p.id) === cleanJid(senderJid)
          );

          const normalizeJid = (jid) =>
            (jid || '').split(':')[0].toLowerCase();

          const botIds = [
            sock.user?.id,
            sock.user?.lid
          ].filter(Boolean).map(normalizeJid);

          const botParticipant = groupMetadata.participants.find(p => {
            const participantIds = [
              p.id,
              p.phoneNumber,
              p.lid
            ].filter(Boolean).map(normalizeJid);

            return participantIds.some(id => botIds.includes(id));
          });

          const botIsAdmin = !!botParticipant &&
            (botParticipant.admin === 'admin' ||
             botParticipant.admin === 'superadmin' ||
             botParticipant.isAdmin === true ||
             botParticipant.isSuperAdmin === true);

          // .lockgrp - Owner only
          if (trimmedText.toLowerCase() === '.lockgrp') {
            if (!isOwner) {
              await sock.sendMessage(chatJid, {
                text: '❌ Only the bot owner can lock this group.'
              }, { quoted: msg });
              continue;
            }

            if (!botIsAdmin) {
              await sock.sendMessage(chatJid, {
                text: '⚠️ CODEDPAID must be a group admin first.'
              }, { quoted: msg });
              continue;
            }

            try {
              await sock.groupSettingUpdate(chatJid, 'announcement');
              await sock.sendMessage(chatJid, {
                text: '🔒 Group locked! Only admins can send messages.'
              }, { quoted: msg });
            } catch (err) {
              await sock.sendMessage(chatJid, {
                text: '❌ Could not lock the group: ' + err.message
              }, { quoted: msg });
            }
            continue;
          }

          // .unlockgrp - Owner only
          if (trimmedText.toLowerCase() === '.unlockgrp') {
            if (!isOwner) {
              await sock.sendMessage(chatJid, {
                text: '❌ Only the bot owner can unlock this group.'
              }, { quoted: msg });
              continue;
            }

            if (!botIsAdmin) {
              await sock.sendMessage(chatJid, {
                text: '⚠️ CODEDPAID must be a group admin first.'
              }, { quoted: msg });
              continue;
            }

            try {
              await sock.groupSettingUpdate(chatJid, 'not_announcement');
              await sock.sendMessage(chatJid, {
                text: '🔓 Group unlocked! Everyone can now send messages.'
              }, { quoted: msg });
            } catch (err) {
              await sock.sendMessage(chatJid, {
                text: '❌ Could not unlock the group: ' + err.message
              }, { quoted: msg });
            }
            continue;
          }

          // .tagall - Mention every group member
          if (trimmedText.toLowerCase() === '.tagall') {
            const participants = groupMetadata.participants;

            const mentions = participants.map(p => p.id);
            const tagText = participants.map(
              p => '@' + cleanJid(p.id)
            ).join(' ');

            await sock.sendMessage(chatJid, {
              text: '📢 *ATTENTION EVERYONE!*\n\n' + tagText,
              mentions
            }, { quoted: msg });
            continue;
          }

          // .tagadmins - Mention group admins only
          if (trimmedText.toLowerCase() === '.tagadmins') {
            const admins = groupMetadata.participants.filter(
              p => p.admin === 'admin' || p.admin === 'superadmin'
            );

            if (admins.length === 0) {
              await sock.sendMessage(chatJid, {
                text: '⚠️ No group admins found.'
              }, { quoted: msg });
              continue;
            }

            const mentions = admins.map(p => p.id);
            const tagText = admins.map(
              p => '@' + cleanJid(p.id)
            ).join(' ');

            await sock.sendMessage(chatJid, {
              text: '👮 *GROUP ADMINS*\n\n' + tagText,
              mentions
            }, { quoted: msg });
            continue;
          }
        }

        // PFP COMMAND
        if (trimmedText.toLowerCase().startsWith('.pfp')) {
          const args = trimmedText.trim().split(/\s+/);
          const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
          const quotedParticipant = contextInfo?.participant;
          const mentionedJid = contextInfo?.mentionedJid?.[0];

          let targetJid = null;

          if (quotedParticipant) {
            targetJid = quotedParticipant;
          } else if (mentionedJid) {
            targetJid = mentionedJid;
          } else if (args[1]) {
            const number = args[1].replace(/[^0-9]/g, '');
            if (number.length < 7 || number.length > 15) {
              await sock.sendMessage(chatJid, {
                text: '⚠️ Enter a valid phone number with country code.'
              }, { quoted: msg });
              continue;
            }
            targetJid = number + '@s.whatsapp.net';
          } else if (!chatJid.endsWith('@g.us')) {
            targetJid = chatJid;
          } else {
            await sock.sendMessage(chatJid, {
              text: '📸 Reply to a person, mention them, or use:\n.pfp 234XXXXXXXXXX'
            }, { quoted: msg });
            continue;
          }

          try {
            const pictureUrl = await sock.profilePictureUrl(targetJid, 'image');

            await sock.sendMessage(chatJid, {
              image: { url: pictureUrl },
              caption: '📸 *WHATSAPP PROFILE PICTURE*'
            }, { quoted: msg });
          } catch (err) {
            await sock.sendMessage(chatJid, {
              text: '❌ No profile picture found, or this person’s privacy settings prevent access.'
            }, { quoted: msg });
          }

          continue;
        }

        // Feature .vv (ViewOnce Extractor)
        // ----------------------------------------------------
        if (trimmedText.toLowerCase() === '.vv') {
          const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
          const quotedMsg = contextInfo?.quotedMessage;

          if (!quotedMsg) {
            await sock.sendMessage(chatJid, { text: '⚠️ Please reply to a ViewOnce message with `.vv`' }, { quoted: msg });
            continue;
          }

          const voMsg = quotedMsg.viewOnceMessage?.message ||
                        quotedMsg.viewOnceMessageV2?.message ||
                        quotedMsg.viewOnceMessageV2Extension?.message ||
                        quotedMsg;

          const mediaType = voMsg.imageMessage ? 'image' :
                            voMsg.videoMessage ? 'video' :
                            voMsg.audioMessage ? 'audio' : null;

          if (!mediaType) {
            await sock.sendMessage(chatJid, { text: '⚠️ Quoted message is not a valid ViewOnce media file.' }, { quoted: msg });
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
              await sock.sendMessage(chatJid, { image: buffer, caption }, { quoted: msg });
            } else if (mediaType === 'video') {
              await sock.sendMessage(chatJid, { video: buffer, caption }, { quoted: msg });
            } else if (mediaType === 'audio') {
              await sock.sendMessage(chatJid, { audio: buffer, ptt: voMsg.audioMessage?.ptt || false }, { quoted: msg });
            }
          } catch (err) {
            console.error('Failed to extract ViewOnce media:', err);
            await sock.sendMessage(chatJid, { text: '❌ Failed to extract ViewOnce media.' }, { quoted: msg });
          }
        }

        // ----------------------------------------------------
        // Feature B: .del <index> (Retrieve Deleted Messages with Deleter Tag)
        // ----------------------------------------------------
        if (trimmedText.toLowerCase().startsWith('.del')) {
          const args = trimmedText.split(/\s+/);
          const index = parseInt(args[1], 10) || 1;

          const chatLogs = deletedStore.get(chatJid) || [];

          if (chatLogs.length === 0) {
            await sock.sendMessage(chatJid, { text: '⚠️ No recently deleted messages found in this chat.' }, { quoted: msg });
            continue;
          }

          if (index < 1 || index > chatLogs.length) {
            await sock.sendMessage(chatJid, { text: `⚠️ Invalid index. Saved deleted messages available: 1 to ${chatLogs.length}` }, { quoted: msg });
            continue;
          }

          const targetMsg = chatLogs[index - 1];
          const rawMsg = targetMsg.message;
          const originalSender = targetMsg.key.participant || targetMsg.key.remoteJid;

          const deletedText = rawMsg.conversation ||
                              rawMsg.extendedTextMessage?.text ||
                              rawMsg.imageMessage?.caption ||
                              rawMsg.videoMessage?.caption;

          const mediaType = rawMsg.imageMessage ? 'image' :
                            rawMsg.videoMessage ? 'video' :
                            rawMsg.audioMessage ? 'audio' :
                            rawMsg.documentMessage ? 'document' : null;

          const headerInfo = `🔄 *Retrieved Deleted Message #${index}*\n👤 *Deleted by:* @${originalSender.split('@')[0]}\n`;

          if (mediaType) {
            try {
              const stream = await downloadContentFromMessage(rawMsg[`${mediaType}Message`], mediaType);
              let buffer = Buffer.from([]);
              for await (const chunk of stream) {
                buffer = Buffer.concat([buffer, chunk]);
              }

              const caption = `${headerInfo}${deletedText ? `Caption: ${deletedText}` : ''}`;

              if (mediaType === 'image') {
                await sock.sendMessage(chatJid, { image: buffer, caption, mentions: [originalSender] }, { quoted: msg });
              } else if (mediaType === 'video') {
                await sock.sendMessage(chatJid, { video: buffer, caption, mentions: [originalSender] }, { quoted: msg });
              } else if (mediaType === 'audio') {
                await sock.sendMessage(chatJid, { audio: buffer, ptt: rawMsg.audioMessage?.ptt || false }, { quoted: msg });
              } else if (mediaType === 'document') {
                await sock.sendMessage(chatJid, { document: buffer, mimetype: rawMsg.documentMessage.mimetype, fileName: rawMsg.documentMessage.fileName || 'file', caption: headerInfo, mentions: [originalSender] }, { quoted: msg });
              }
            } catch (err) {
              console.error('Failed to retrieve deleted media:', err);
              await sock.sendMessage(chatJid, { text: `${headerInfo} (Media expired)\nText: ${deletedText || 'N/A'}`, mentions: [originalSender] }, { quoted: msg });
            }
          } else if (deletedText) {
            await sock.sendMessage(chatJid, { text: `${headerInfo}\n${deletedText}`, mentions: [originalSender] }, { quoted: msg });
          } else {
            await sock.sendMessage(chatJid, { text: `${headerInfo}\n[Unsupported message type]`, mentions: [originalSender] }, { quoted: msg });
          }
        }
      }
    }

    // Capture Revoked / Deleted Messages
    if (events['messages.update']) {
      const updates = events['messages.update'];
      for (const update of updates) {
        if (update.update?.message === null || update.update?.protocolMessage?.type === 0) {
          const cachedMsg = messageCache.get(update.key.id);
          if (cachedMsg) {
            storeDeletedMessage(update.key.remoteJid, cachedMsg);
          }
        }
      }
    }
  });
}

async function bootBots() {
  await startBot();

  const accountDirs = [
    './auth_info_account_2',
    './auth_info_account_3',
    './auth_info_account_4'
  ];

  for (const dir of accountDirs) {
    try {
      await fs.access(dir);
      const { state } = await useMultiFileAuthState(dir);

      if (state.creds.registered) {
        console.log('Restoring additional WhatsApp account:', dir);
        startBot(dir, OWNER_NUMBER, null, false)
          .catch(err => console.error('Account restore failed:', dir, err));
      } else {
        console.log('Skipping unregistered account folder:', dir);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('Could not inspect account folder:', dir, err);
      }
    }
  }
}

bootBots().catch(err => console.error('Bot startup failed:', err));
