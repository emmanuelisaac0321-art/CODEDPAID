const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadContentFromMessage,
    makeCacheableSignalKeyStore,
    Browsers
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const ffmpeg = require('fluent-ffmpeg');
const webp = require('node-webpmux');
const { exec } = require('child_process');
const http = require('http');

// ==========================================
// 📌 CONFIGURATION
// ==========================================
const TARGET_PHONE_NUMBER = '2349018345636'; // Your WhatsApp number with country code (digits only)
const BOT_NAME = "Lil'sassistant";
const COMPANY_NAME = "Lil'stevan LTD";
const SESSION_DIR = path.join(__dirname, 'sessions', 'primary_session');

// AUTOMATIC BAD MAC RECOVERY SWITCH:
if (process.env.CLEAR_SESSION === 'true') {
    console.log('🧹 CLEAR_SESSION=true detected. Wiping corrupted session directory...');
    if (fs.existsSync(SESSION_DIR)) {
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    }
}

// Vaults for message caching and deletion recovery
const messageCache = new Map();         // Stores live incoming messages by ID
const deletedMessagesStore = new Map(); // Stores deleted messages per chat

// Global socket reference for memory alerts
let globalSock = null;
let memoryAlertSent = false;

// ==========================================
// 🛠️ BULLETPROOF MESSAGE CONTENT PARSER
// ==========================================
function parseMessageContent(raw) {
    if (!raw) return { type: 'none' };

    let content = raw.ephemeralMessage?.message ||
                  raw.viewOnceMessage?.message ||
                  raw.viewOnceMessageV2?.message ||
                  raw.viewOnceMessageV2Extension?.message ||
                  raw;

    if (content.imageMessage) {
        return { type: 'image', mediaObj: content.imageMessage, caption: content.imageMessage.caption || '' };
    }
    if (content.videoMessage) {
        return { type: 'video', mediaObj: content.videoMessage, caption: content.videoMessage.caption || '' };
    }
    if (content.audioMessage) {
        return { type: 'audio', mediaObj: content.audioMessage, ptt: content.audioMessage.ptt || false };
    }

    const text = content.conversation ||
                 content.extendedTextMessage?.text ||
                 content.imageMessage?.caption ||
                 content.videoMessage?.caption;

    if (text) {
        return { type: 'text', text: text };
    }

    return { type: 'none' };
}

// ==========================================
// 🧹 MANUAL CACHE & RAM CLEANER (.clp)
// ==========================================
function performCacheCleanup() {
    let cleanedCount = 0;
    try {
        const files = fs.readdirSync(__dirname);
        for (const file of files) {
            if (
                file.startsWith('tmp_') || 
                file.startsWith('vid_') || 
                file.startsWith('aud_') || 
                file.startsWith('raw_') || 
                file.startsWith('clean_') || 
                file.startsWith('final_')
            ) {
                try {
                    fs.unlinkSync(path.join(__dirname, file));
                    cleanedCount++;
                } catch (err) {}
            }
        }
        deletedMessagesStore.clear();
        messageCache.clear();
        if (global.gc) global.gc();
    } catch (e) {
        console.error('Cleanup error:', e);
    }
    return cleanedCount;
}

// ==========================================
// 📊 RENDER LOW MEMORY MONITOR (< 10% FREE)
// ==========================================
function startMemoryMonitor() {
    setInterval(async () => {
        if (!globalSock || !globalSock.user) return;

        const mem = process.memoryUsage();
        const totalMemMb = 512; // Render Free Tier Limit (512 MB RAM)
        const usedMemMb = mem.rss / 1024 / 1024;
        const freeMb = totalMemMb - usedMemMb;
        const freePercent = (freeMb / totalMemMb) * 100;

        if (freePercent < 10 && !memoryAlertSent) {
            const pairedNumber = globalSock.user.id.split(':')[0];
            const alertMsg = `🚨 *RENDER MEMORY CRITICAL WARNING*\n\n` +
                             `⚠️ Free RAM has dropped below 10%!\n` +
                             `📊 *Current Usage:* ${usedMemMb.toFixed(1)}MB / ${totalMemMb}MB (${freePercent.toFixed(1)}% free)\n` +
                             `🤖 *Paired Bot Number:* +${pairedNumber}\n` +
                             `🏢 *Company:* ${COMPANY_NAME}\n\n` +
                             `⚠️ *Action Required:* Send \`.clp\` in chat to clean cache and prevent crashing!`;

            try {
                await globalSock.sendMessage(`${TARGET_PHONE_NUMBER}@s.whatsapp.net`, { text: alertMsg });
                memoryAlertSent = true;
                setTimeout(() => { memoryAlertSent = false; }, 60 * 60 * 1000);
            } catch (err) {
                console.error('Failed to send memory alert:', err);
            }
        }
    }, 5 * 60 * 1000);
}

// ==========================================
// 🤖 GLOBAL COMMAND HANDLER
// ==========================================
async function handleBotCommands({ msg, sock }) {
    if (!msg.message) return;

    const jid = msg.key.remoteJid;
    const isFromMe = msg.key.fromMe;
    const isGroup = jid.endsWith('@g.us');

    const messageContent = msg.message.ephemeralMessage?.message || msg.message;
    const text = messageContent.conversation ||
                 messageContent.extendedTextMessage?.text ||
                 messageContent.imageMessage?.caption ||
                 messageContent.videoMessage?.caption ||
                 '';
    const trimmedText = text.trim();

    // 1. Strict Cache Cleanup Command (.clp)
    if (trimmedText.toLowerCase() === '.clp') {
        const removedFiles = performCacheCleanup();
        await sock.sendMessage(jid, { 
            text: `🧹 *CACHE CLEANED SUCCESSFULLY!*\n\n• Removed stale temp files: *${removedFiles}*\n• Cleared message vault RAM cache.\n• System storage optimized.` 
        }, { quoted: msg });
        return;
    }

    // 2. Developer Info Contact Card (@info or .info)
    if (trimmedText.toLowerCase() === '@info' || trimmedText.toLowerCase() === '.info') {
        const vcard = 'BEGIN:VCARD\n'
            + 'VERSION:3.0\n' 
            + `FN:${BOT_NAME} Developer\n`
            + `ORG:${COMPANY_NAME};\n`
            + `TEL;type=CELL;type=VOICE;waid=${TARGET_PHONE_NUMBER}:+${TARGET_PHONE_NUMBER}\n`
            + 'END:VCARD';

        await sock.sendMessage(jid, {
            contacts: {
                displayName: `${BOT_NAME} Developer`,
                contacts: [{ vcard }]
            }
        }, { quoted: msg });
        return;
    }

    // 3. Strict Deleted Message Recovery (.del1, .del2, etc.)
    const delMatch = trimmedText.toLowerCase().match(/^\.del(\d+)$/);
    if (delMatch) {
        const targetIndex = parseInt(delMatch[1], 10) - 1;
        const chatStore = deletedMessagesStore.get(jid) || [];

        if (chatStore.length === 0) {
            await sock.sendMessage(jid, { text: '⚠️ No recently deleted messages cached for this chat.' }, { quoted: msg });
            return;
        }

        if (targetIndex < 0 || targetIndex >= chatStore.length) {
            await sock.sendMessage(jid, { text: `⚠️ Invalid selection. Cached deleted messages count: *${chatStore.length}*. Use \`.del1\` to \`.del${chatStore.length}\`.` }, { quoted: msg });
            return;
        }

        const targetDeletedMsg = chatStore[targetIndex];
        const senderTag = targetDeletedMsg.participant ? `@${targetDeletedMsg.participant.split('@')[0]}` : 'Someone';

        try {
            const parsed = parseMessageContent(targetDeletedMsg.message);

            if (parsed.type === 'image' || parsed.type === 'video' || parsed.type === 'audio') {
                const stream = await downloadContentFromMessage(parsed.mediaObj, parsed.type === 'audio' ? 'audio' : parsed.type);
                let buffer = Buffer.from([]);
                for await (const chunk of stream) {
                    buffer = Buffer.concat([buffer, chunk]);
                }

                if (parsed.type === 'image') {
                    const caption = `🕵️‍♂️ *RECOVERED DELETED IMAGE #${targetIndex + 1}*\n👤 *Sender:* ${senderTag}` + (parsed.caption ? `\n💬 *Caption:* ${parsed.caption}` : '');
                    await sock.sendMessage(jid, { image: buffer, caption, mentions: [targetDeletedMsg.participant] }, { quoted: msg });
                } else if (parsed.type === 'video') {
                    const caption = `🕵️‍♂️ *RECOVERED DELETED VIDEO #${targetIndex + 1}*\n👤 *Sender:* ${senderTag}` + (parsed.caption ? `\n💬 *Caption:* ${parsed.caption}` : '');
                    await sock.sendMessage(jid, { video: buffer, caption, mentions: [targetDeletedMsg.participant] }, { quoted: msg });
                } else if (parsed.type === 'audio') {
                    await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mp4', ptt: true }, { quoted: msg });
                }
            } else if (parsed.type === 'text') {
                await sock.sendMessage(jid, { 
                    text: `🕵️‍♂️ *RECOVERED DELETED TEXT #${targetIndex + 1}*\n👤 *Sender:* ${senderTag}\n\n💬 *Message:* ${parsed.text}`,
                    mentions: [targetDeletedMsg.participant]
                }, { quoted: msg });
            } else {
                await sock.sendMessage(jid, { text: '⚠️ Unable to parse content of deleted message.' }, { quoted: msg });
            }
        } catch (recoverErr) {
            console.error('Error recovering deleted message:', recoverErr);
            await sock.sendMessage(jid, { text: '❌ Failed to recover deleted message content.' }, { quoted: msg });
        }
        return;
    }

    // 4. ViewOnce Media Unlocker (.vv or .viewonce)
    if (trimmedText.toLowerCase() === '.vv' || trimmedText.toLowerCase() === '.viewonce') {
        const contextInfo = messageContent.extendedTextMessage?.contextInfo;
        const quotedMessage = contextInfo?.quotedMessage;

        if (!quotedMessage) {
            await sock.sendMessage(jid, { text: '⚠️ Please reply directly to a View Once photo/video/audio with `.vv`' }, { quoted: msg });
            return;
        }

        const parsed = parseMessageContent(quotedMessage);

        if (parsed.type === 'none') {
            await sock.sendMessage(jid, { text: '⚠️ The replied message is not a valid View Once media file!' }, { quoted: msg });
            return;
        }

        await sock.sendMessage(jid, { react: { text: '🔓', key: msg.key } });

        try {
            const stream = await downloadContentFromMessage(parsed.mediaObj, parsed.type === 'audio' ? 'audio' : parsed.type);
            let buffer = Buffer.from([]);
            for await (const chunk of stream) {
                buffer = Buffer.concat([buffer, chunk]);
            }

            if (parsed.type === 'image') {
                const captionText = parsed.caption ? `🔓 *Extracted View Once*\n\n*Caption:* ${parsed.caption}` : '🔓 *Extracted View Once Image*';
                await sock.sendMessage(jid, { image: buffer, caption: captionText }, { quoted: msg });
            } else if (parsed.type === 'video') {
                const captionText = parsed.caption ? `🔓 *Extracted View Once*\n\n*Caption:* ${parsed.caption}` : '🔓 *Extracted View Once Video*';
                await sock.sendMessage(jid, { video: buffer, caption: captionText }, { quoted: msg });
            } else if (parsed.type === 'audio') {
                await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mp4', ptt: true }, { quoted: msg });
            }
        } catch (err) {
            console.error('Error extracting ViewOnce media:', err);
            await sock.sendMessage(jid, { text: '❌ Failed to extract View Once media.' }, { quoted: msg });
        }
        return;
    }

    if (!text.startsWith('!') && !text.startsWith('.')) return;

    const args = text.slice(1).trim().split(/ +/);
    const command = args.shift().toLowerCase();

    try {
        switch (command) {
            case 'ping':
            case 'status':
                const start = Date.now();
                await sock.sendMessage(jid, { text: '🏓 Testing...' }, { quoted: msg });
                const latency = Date.now() - start;
                const uptime = Math.floor(process.uptime());
                await sock.sendMessage(jid, { 
                    text: `🚀 *Pong!* \`${latency}ms\`\n⏱️ *Uptime:* ${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m ${uptime % 60}s` 
                }, { quoted: msg });
                break;

            case 'help':
            case 'menu':
                const menuText = `🤖 *${BOT_NAME.toUpperCase()}* (${COMPANY_NAME})\n\n` +
                    `*Active Features:* \n` +
                    `• *1. .vv* - Unlock View Once Photos, Videos & Voice Notes\n` +
                    `• *2. .del1, .del2...* - Recover deleted Voice Notes, Images, Videos, Text\n` +
                    `• *3. .clp* - Manually clean cache & free up RAM\n` +
                    `• *4. @info / .info* - Developer Contact Info Card\n` +
                    `• *5. .ping* - Check bot connection & uptime\n`;

                await sock.sendMessage(jid, { text: menuText }, { quoted: msg });
                break;
        }
    } catch (error) {
        console.error('Error handling command:', error);
        await sock.sendMessage(jid, { text: '❌ An error occurred.' }, { quoted: msg });
    }
}

// ==========================================
// 🚀 BOT SOCKET FACTORY
// ==========================================
async function startSingleInstanceBot() {
    console.log(`🚀 Starting ${BOT_NAME} (${COMPANY_NAME})...`);

    performCacheCleanup();

    if (!fs.existsSync(SESSION_DIR)) {
        fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.macOS('Chrome'), // 👈 Added browser profile to bypass device rejection
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        generateHighQualityLinkPreview: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000
    });

    globalSock = sock;
    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;

    // 👈 Event-driven connection and pairing trigger
    sock.ev.on('connection.update', async (update) => {
        const { connection, qr, lastDisconnect } = update;

        if (qr && !sock.authState.creds.registered && !pairingRequested) {
            pairingRequested = true;
            const cleanPhone = TARGET_PHONE_NUMBER.replace(/[^0-9]/g, '');
            console.log(`📱 Generating pairing code for ${cleanPhone}...`);

            try {
                await new Promise(resolve => setTimeout(resolve, 3000));
                const code = await sock.requestPairingCode(cleanPhone);
                console.log(`\n========================================`);
                console.log(`🔑 YOUR PAIRING CODE: ${code}`);
                console.log(`👉 WhatsApp -> Linked Devices -> Link with Phone Number`);
                console.log(`========================================\n`);
            } catch (pErr) {
                console.error('Failed to request pairing code:', pErr);
                pairingRequested = false;
            }
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;
            const isLoggedOut = statusCode === DisconnectReason.loggedOut;

            console.log(`Connection closed. Status code: ${statusCode}`);

            if (isLoggedOut) {
                console.log(`Logged out permanently. Cleaning session...`);
                if (fs.existsSync(SESSION_DIR)) {
                    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
                }
            } else {
                const delay = Math.floor(Math.random() * 10000) + 15000;
                console.log(`Reconnecting in ${delay / 1000}s...`);
                setTimeout(startSingleInstanceBot, delay);
            }
        } else if (connection === 'open') {
            console.log(`🟢 ${BOT_NAME} Successfully Connected!`);
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            const jid = msg.key.remoteJid;
            const content = msg.message;

            const protoMsg = content?.protocolMessage || content?.ephemeralMessage?.message?.protocolMessage;

            if (protoMsg && protoMsg.type === 0) { // REVOKE
                const targetId = protoMsg.key?.id;
                const originalMsg = messageCache.get(targetId);

                if (originalMsg) {
                    const chatStore = deletedMessagesStore.get(jid) || [];
                    chatStore.unshift({
                        key: originalMsg.key,
                        message: originalMsg.message,
                        participant: originalMsg.key.participant || originalMsg.key.remoteJid,
                        timestamp: originalMsg.messageTimestamp
                    });

                    if (chatStore.length > 15) chatStore.pop();
                    deletedMessagesStore.set(jid, chatStore);
                }
            } else if (content && !msg.key.fromMe) {
                messageCache.set(msg.key.id, msg);
                if (messageCache.size > 500) {
                    const oldestKey = messageCache.keys().next().value;
                    messageCache.delete(oldestKey);
                }
            }

            await handleBotCommands({ msg, sock });
        }
    });

    return sock;
}

// Dummy HTTP Server
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${BOT_NAME} (${COMPANY_NAME}) is Active!\n`);
}).listen(PORT, () => {
    console.log(`🌐 HTTP server listening on port ${PORT}`);
});

startSingleInstanceBot();
startMemoryMonitor();
