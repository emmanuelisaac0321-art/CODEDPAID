const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadContentFromMessage,
    makeCacheableSignalKeyStore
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
const TARGET_PHONE_NUMBER = '2349018345636'; // Your WhatsApp number with country code
const BOT_NAME = "Lil'sassistant";
const COMPANY_NAME = "Lil'stevan LTD";
const SESSION_DIR = path.join(__dirname, 'sessions', 'primary_session');

// AUTOMATIC BAD MAC RECOVERY SWITCH:
// If you ever get a Bad MAC error, set environment variable CLEAR_SESSION=true on Render and restart once.
if (process.env.CLEAR_SESSION === 'true') {
    console.log('🧹 CLEAR_SESSION=true detected. Wiping corrupted session directory...');
    if (fs.existsSync(SESSION_DIR)) {
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    }
}

// In-memory cache store for deleted messages: Map<jid, Array<msgObj>>
const deletedMessagesStore = new Map();

// Global Command Handler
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

    // Developer Info Contact Card (@info or .info)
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

    // Recover Deleted Messages (.del1, .del2, etc.)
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
        const delContent = targetDeletedMsg.message;
        const senderTag = targetDeletedMsg.participant ? `@${targetDeletedMsg.participant.split('@')[0]}` : 'Someone';

        try {
            const targetImage = delContent.imageMessage;
            const targetVideo = delContent.videoMessage;
            const targetAudio = delContent.audioMessage;
            const delText = delContent.conversation || delContent.extendedTextMessage?.text || delContent.imageMessage?.caption || delContent.videoMessage?.caption;

            if (targetImage || targetVideo || targetAudio) {
                let mediaType = 'image';
                let mediaObj = targetImage;

                if (targetVideo) {
                    mediaType = 'video';
                    mediaObj = targetVideo;
                } else if (targetAudio) {
                    mediaType = 'audio';
                    mediaObj = targetAudio;
                }

                const stream = await downloadContentFromMessage(mediaObj, mediaType);
                let buffer = Buffer.from([]);
                for await (const chunk of stream) {
                    buffer = Buffer.concat([buffer, chunk]);
                }

                const caption = `🕵️‍♂️ *RECOVERED DELETED MEDIA #${targetIndex + 1}*\n👤 *Sender:* ${senderTag}\n` + (mediaObj.caption ? `💬 *Caption:* ${mediaObj.caption}` : '');

                if (targetImage) {
                    await sock.sendMessage(jid, { image: buffer, caption, mentions: [targetDeletedMsg.participant] }, { quoted: msg });
                } else if (targetVideo) {
                    await sock.sendMessage(jid, { video: buffer, caption, mentions: [targetDeletedMsg.participant] }, { quoted: msg });
                } else if (targetAudio) {
                    await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mp4', ptt: true }, { quoted: msg });
                }
            } else if (delText) {
                await sock.sendMessage(jid, { 
                    text: `🕵️‍♂️ *RECOVERED DELETED TEXT #${targetIndex + 1}*\n👤 *Sender:* ${senderTag}\n\n💬 *Message:* ${delText}`,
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

    // ViewOnce Media Unlocker (.vv or .viewonce)
    if (trimmedText.toLowerCase() === '.vv' || trimmedText.toLowerCase() === '.viewonce') {
        const contextInfo = messageContent.extendedTextMessage?.contextInfo;
        const quotedMessage = contextInfo?.quotedMessage;

        if (!quotedMessage) {
            await sock.sendMessage(jid, { text: '⚠️ Please reply directly to a View Once photo/video/audio with `.vv`' }, { quoted: msg });
            return;
        }

        const viewOnceObj = quotedMessage.viewOnceMessageV2?.message ||
                           quotedMessage.viewOnceMessage?.message ||
                           quotedMessage.viewOnceMessageV2Extension?.message ||
                           quotedMessage;

        const targetImage = viewOnceObj.imageMessage;
        const targetVideo = viewOnceObj.videoMessage;
        const targetAudio = viewOnceObj.audioMessage;

        if (!targetImage && !targetVideo && !targetAudio) {
            await sock.sendMessage(jid, { text: '⚠️ The replied message is not a View Once photo, video, or audio!' }, { quoted: msg });
            return;
        }

        await sock.sendMessage(jid, { react: { text: '🔓', key: msg.key } });

        try {
            let mediaType = 'image';
            let targetMsg = targetImage;

            if (targetVideo) {
                mediaType = 'video';
                targetMsg = targetVideo;
            } else if (targetAudio) {
                mediaType = 'audio';
                targetMsg = targetAudio;
            }

            const stream = await downloadContentFromMessage(targetMsg, mediaType);
            let buffer = Buffer.from([]);
            for await (const chunk of stream) {
                buffer = Buffer.concat([buffer, chunk]);
            }

            if (targetImage) {
                const captionText = targetMsg.caption ? `🔓 *Extracted View Once*\n\n*Caption:* ${targetMsg.caption}` : '🔓 *Extracted View Once Media*';
                await sock.sendMessage(jid, { image: buffer, caption: captionText }, { quoted: msg });
            } else if (targetVideo) {
                const captionText = targetMsg.caption ? `🔓 *Extracted View Once*\n\n*Caption:* ${targetMsg.caption}` : '🔓 *Extracted View Once Media*';
                await sock.sendMessage(jid, { video: buffer, caption: captionText }, { quoted: msg });
            } else if (targetAudio) {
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
                    `• *1. .vv* - Reply to View Once photo/video/audio to unlock\n` +
                    `• *2. .del1, .del2...* - Recover deleted chat messages & media\n` +
                    `• *3. @info / .info* - Developer Contact Info Card\n` +
                    `• *4. .ping* - Check bot connection & uptime\n`;

                await sock.sendMessage(jid, { text: menuText }, { quoted: msg });
                break;
        }
    } catch (error) {
        console.error('Error handling command:', error);
        await sock.sendMessage(jid, { text: '❌ An error occurred.' }, { quoted: msg });
    }
}

// Bot Socket Factory
async function startSingleInstanceBot() {
    console.log(`🚀 Starting ${BOT_NAME} (${COMPANY_NAME})...`);

    if (!fs.existsSync(SESSION_DIR)) {
        fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        generateHighQualityLinkPreview: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000
    });

    sock.ev.on('creds.update', saveCreds);

    // Prompt for pairing code using the top configuration constant
    if (!sock.authState.creds.registered) {
        const cleanPhone = TARGET_PHONE_NUMBER.replace(/[^0-9]/g, '');
        console.log(`📱 Generating pairing code for ${cleanPhone}...`);

        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(cleanPhone);
                console.log(`\n========================================`);
                console.log(`🔑 YOUR PAIRING CODE: ${code}`);
                console.log(`👉 WhatsApp -> Linked Devices -> Link with Phone Number`);
                console.log(`========================================\n`);
            } catch (pErr) {
                console.error('Failed to request pairing code:', pErr);
            }
        }, 5000);
    }

    // Connection Handler
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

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

    // Message Upsert Handler
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            const jid = msg.key.remoteJid;

            // Cache incoming messages for deletion recovery
            if (msg.message && !msg.key.fromMe) {
                const chatStore = deletedMessagesStore.get(jid) || [];
                const messageParticipant = msg.key.participant || msg.key.remoteJid;

                chatStore.unshift({
                    key: msg.key,
                    message: msg.message.ephemeralMessage?.message || msg.message,
                    participant: messageParticipant,
                    timestamp: msg.messageTimestamp
                });

                if (chatStore.length > 15) chatStore.pop();
                deletedMessagesStore.set(jid, chatStore);
            }

            await handleBotCommands({ msg, sock });
        }
    });

    return sock;
}

// Dummy HTTP Server to keep cloud hosting awake
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${BOT_NAME} (${COMPANY_NAME}) is Active!\n`);
}).listen(PORT, () => {
    console.log(`🌐 HTTP server listening on port ${PORT}`);
});

startSingleInstanceBot();
