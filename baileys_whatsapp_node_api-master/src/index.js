const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, getAggregateVotesInPollMessage } = require("baileys");
const express = require("express");
const QRCode = require("qrcode");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());
let sock = null;

const PORT = 3000;

// Configuración del logger
const logFile = path.join(__dirname, 'whatsapp_bot.log');
const logStream = fs.createWriteStream(logFile, { flags: 'a' });

function log(message, level = 'info') {
    const timestamp = new Date().toISOString();
    const logMessage = `[${timestamp}] [${level.toUpperCase()}] ${typeof message === 'object' ? JSON.stringify(message) : message}\n`;
    logStream.write(logMessage);
    console.log(logMessage);
}

// Almacén para mensajes
const messageStore = new Map();

async function storeMessage(key, message) {
    messageStore.set(key.id, { key, message });
    log(`Mensaje almacenado: ${key.id}`, 'debug');
}

async function getMessage(key) {
    const message = messageStore.get(key.id)?.message;
    if (!message) log(`Mensaje no encontrado: ${key.id}`, 'warn');
    return message;
}

// Configuración de Express
app.get("/", (req, res) => {
    res.json({ status: "API activa", logs: "/logs" });
});

app.get("/logs", (req, res) => {
    res.sendFile(logFile);
});

let lecturaQR = null;

app.get("/qr", (req, res) => {
    lecturaQR ? res.send(`<img src="${lecturaQR}" style="max-width: 300px;" />`) :
        res.send("QR no disponible. Espera a que se genere o verifica tu conexión.");
});

// Función principal de conexión
async function connectToWhatsApp() {
    log("Iniciando conexión con WhatsApp...");

    try {
        const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
        log("Estado de autenticación cargado");

        sock = makeWASocket({
            auth: state,
            printQRInTerminal: false,
            logger: {
                level: 'silent', // Desactivamos logs internos de Baileys
                trace: () => { },
                debug: () => { },
                info: () => { },
                warn: () => { },
                error: () => { },
                fatal: () => { }
            }
        });

        log("Socket de WhatsApp creado");

        // Manejo de conexión
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                lecturaQR = await QRCode.toDataURL(qr);
                log(`QR generado: http://localhost:${PORT}/qr`);
            }

            if (connection === 'open') {
                log("✅ Conexión exitosa con WhatsApp");
                lecturaQR = null;
            }

            if (connection === 'close') {
                const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
                log(`Conexión cerrada. ${shouldReconnect ? 'Reconectando...' : 'Sesión terminada'}`);
                shouldReconnect && setTimeout(connectToWhatsApp, 5000);
            }
        });

        sock.ev.on('creds.update', saveCreds);

        // Control de estado de encuestas
        const userPollState = new Map();

        // Función para enviar encuesta
        async function sendPollToUser(userId, userName) {
            try {
                if (userPollState.has(userId)) {
                    log(`Encuesta ya enviada a ${userName}`, 'debug');
                    return;
                }

                userPollState.set(userId, true);

                log(`Enviando encuesta a ${userName}`);
                const pollMsg = await sock.sendMessage(userId, {
                    poll: {
                        name: '¿Qué información necesitas?',
                        values: ['VIDEOS', 'CATALOGOS', 'DESCUENTOS'],
                        selectableCount: 1
                    }
                });

                await storeMessage(pollMsg.key, pollMsg);
                log(`Encuesta enviada. ID: ${pollMsg.key.id}`);

                setTimeout(() => userPollState.delete(userId), 300000);
            } catch (error) {
                log(`Error enviando encuesta: ${error.message}`, 'error');
                userPollState.delete(userId);
            }
        }

        // Manejador de mensajes entrantes MEJORADO
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;

            const message = messages[0];
            if (!message || message.key.fromMe) return;

            const id = message.key.remoteJid;
            if (id.includes('@g.us') || id.includes('@broadcast')) return;

            const user = message.pushName || 'Usuario';
            const messageType = Object.keys(message.message)[0];

            log(`Mensaje de ${user} (${messageType})`);

            // Enviar encuesta solo para mensajes de texto
            if (messageType === 'conversation' || messageType === 'extendedTextMessage') {
                await sendPollToUser(id, user);
            }
        });

        // Manejador de respuestas a encuestas - VERSIÓN MEJORADA
        sock.ev.on('messages.update', async (event) => {
            for (const { key, update } of event) {
                if (!update.pollUpdates) continue;

                try {
                    log("Actualización de encuesta detectada", 'debug');

                    const originalPoll = await getMessage(key);
                    if (!originalPoll) {
                        log("No se encontró encuesta original", 'warn');
                        continue;
                    }

                    const votes = getAggregateVotesInPollMessage({
                        message: originalPoll,
                        pollUpdates: update.pollUpdates,
                    });

                    log(`Votos: ${JSON.stringify(votes)}`, 'debug');

                    const selectedOption = Object.keys(votes).find(k => votes[k] > 0);
                    if (!selectedOption) continue;

                    const sender = key.participant || key.remoteJid;
                    const contact = await sock.onWhatsApp(sender);
                    const userName = contact[0]?.exists ? contact[0].pushName : sender.split('@')[0];

                    log(`RESPUESTA: ${userName} eligió ${selectedOption}`);

                    // Respuesta automática
                    await sock.sendMessage(key.remoteJid, {
                        text: `*${userName}*, seleccionaste: *${selectedOption}*`
                    });

                } catch (error) {
                    log(`Error procesando encuesta: ${error.message}`, 'error');
                }
            }
        });

    } catch (error) {
        log(`Error en connectToWhatsApp: ${error.message}`, 'error');
    }
}

// Iniciar servidor
app.listen(PORT, () => {
    log(`Servidor en http://localhost:${PORT}`);
    connectToWhatsApp().catch(err => log(`Error inicial: ${err.message}`, 'error'));
});