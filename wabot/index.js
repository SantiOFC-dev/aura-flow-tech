const http = require("http");
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { execFile, execSync } = require("child_process");
const pino = require("pino");
const QRCode = require("qrcode");
const sharp = require("sharp");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  prepareWAMessageMedia,
  generateMessageIDV2,
  generateWAMessageFromContent,
  proto,
  Browsers,
} = require("@whiskeysockets/baileys");

const { MENU_TEXT, VALID_COMMANDS, AI_COMMAND_CATALOG, inferCommandIntent, handleBotCommand, loadBotData, saveBotData, runAiHelper, runMemoryEngine, createTextSticker, imageToSticker } = require("./commands");

// Gateway unificado: agentes OpenClaw vía Framework (8200) con respaldo directo a 8095
function getAuraAdminSecret() {
  try {
    return fs.readFileSync("/root/.aura-admin-secret", "utf8").trim();
  } catch (_) {
    return "";
  }
}

const DEFAULT_AGENT_REQUEST_TIMEOUT_MS = 15_000;

const OPENCODE_API_BASE = (process.env.OPENCODE_API_BASE || "http://127.0.0.1:49374").replace(/\/+$/, "");
const OPENCODE_SERVICE_CONFIG = process.env.OPENCODE_SERVICE_CONFIG || "/root/.config/opencode/service.json";
const OPENCODE_DEFAULT_DIRECTORY = process.env.OPENCODE_DEFAULT_DIRECTORY || "/root";
const OPENCODE_APPROVAL_FILE = process.env.OPENCODE_APPROVAL_FILE || "/root/.config/opencode/whatsapp-approvals.json";
const WABOT_PUBLIC_URL = (process.env.WABOT_PUBLIC_URL || "https://bot.auraflowtech.lat").replace(/\/+$/, "");
const OPENCODE_APPROVAL_TTL_MS = 10 * 60 * 1000;
const pendingOpenCodeApprovals = new Map();

function loadPendingOpenCodeApprovals() {
  try {
    const records = JSON.parse(fs.readFileSync(OPENCODE_APPROVAL_FILE, "utf8"));
    for (const item of Array.isArray(records) ? records : []) {
      if (item && /^[a-f0-9]{32}$/.test(item.id) && typeof item.task === "string" && item.expiresAt > Date.now()) {
        pendingOpenCodeApprovals.set(item.id, item);
      }
    }
  } catch (_) {}
}

function savePendingOpenCodeApprovals() {
  try {
    const dir = path.dirname(OPENCODE_APPROVAL_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${OPENCODE_APPROVAL_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...pendingOpenCodeApprovals.values()]), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, OPENCODE_APPROVAL_FILE);
    fs.chmodSync(OPENCODE_APPROVAL_FILE, 0o600);
  } catch (error) {
    console.error(`No se pudo guardar la cola de aprobaciones OpenCode: ${error.message}`);
  }
}

function createPendingOpenCodeApproval(task, directory, jid) {
  const now = Date.now();
  for (const [id, item] of pendingOpenCodeApprovals) {
    if (item.expiresAt <= now) pendingOpenCodeApprovals.delete(id);
  }
  let id;
  do { id = crypto.randomBytes(16).toString("hex"); } while (pendingOpenCodeApprovals.has(id));
  const approval = { id, task, directory, jid, createdAt: now, expiresAt: now + OPENCODE_APPROVAL_TTL_MS };
  pendingOpenCodeApprovals.set(id, approval);
  savePendingOpenCodeApprovals();
  return approval;
}

async function sendOpenCodeApproval(sock, jid, task, directory, quoted) {
  const approval = createPendingOpenCodeApproval(task, directory, jid);
  const approvalUrl = `${WABOT_PUBLIC_URL}/api/opencode/approval/${approval.id}`;
  const sent = await sock.sendMessage(jid, {
    interactive: {
      body: `🔐 OpenCode solicita permiso para la VPS.\n\n📁 Carpeta: ${directory}\n📝 Tarea: ${task.slice(0, 1100)}${task.length > 1100 ? "…" : ""}\n\nVence en 10 minutos. Abrir la página no ejecuta la tarea; debes aprobarla allí.`,
      footer: `AuraFlow · ${approvalUrl}`,
      nativeFlow: {
        buttons: [
          { type: "cta_url", text: "Revisar y decidir", url: approvalUrl },
        ],
      },
    },
  }, quoted ? { quoted } : undefined);
  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
  return approval;
}

function getOpenCodeOwnerJid(sock) {
  const lid = String(sock?.user?.lid || "").split(":")[0].split("@")[0];
  if (lid) return `${lid}@lid`;
  const id = String(sock?.user?.id || "").split(":")[0].split("@")[0];
  return id ? `${id}@s.whatsapp.net` : "";
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
}

loadPendingOpenCodeApprovals();

function getOpenCodeAuthHeader() {
  const service = JSON.parse(fs.readFileSync(OPENCODE_SERVICE_CONFIG, "utf8"));
  if (!service.password) throw new Error("Falta la contraseña del servidor OpenCode");
  return `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`;
}

async function openCodeRequest(pathname, options = {}) {
  const { timeoutMs = 30_000, ...requestOptions } = options;
  const response = await fetch(`${OPENCODE_API_BASE}${pathname}`, {
    ...requestOptions,
    headers: {
      Authorization: getOpenCodeAuthHeader(),
      ...(requestOptions.body ? { "Content-Type": "application/json" } : {}),
      ...(requestOptions.headers || {}),
    },
    signal: requestOptions.signal || AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`OpenCode HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
  return body ? JSON.parse(body) : null;
}

async function runOpenCodeTask(prompt, directory) {
  const created = await openCodeRequest("/api/session", {
    method: "POST",
    body: JSON.stringify({
      title: `WhatsApp: ${prompt.slice(0, 70)}`,
      agent: "wa-bridge",
      location: { directory },
    }),
  });
  const sessionID = created?.data?.id;
  if (!sessionID) throw new Error("OpenCode no devolvió el ID de sesión");

  await openCodeRequest(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    method: "POST",
    body: JSON.stringify({
      text: `${prompt}\n\nResponde en español, sencillo y directo. Empieza con el resultado. Usa como máximo 5 viñetas y unas 150 palabras, salvo que el propietario pida más detalle. El propietario aprobó esta tarea con el botón de WhatsApp: ejecuta solo lo necesario dentro del alcance solicitado y no hagas cambios ajenos. No uses preguntas interactivas ni esperes otra confirmación por esta integración. Si falta un detalle, adopta una suposición segura y declárala brevemente. Resume qué hiciste y menciona archivos o servicios afectados.`,
    }),
  });
  await openCodeRequest(`/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, {
    method: "POST",
    // Coding and image-generation tasks can legitimately run longer than the old 5-minute cap.
    timeoutMs: 30 * 60_000,
  });

  const result = await openCodeRequest(
    `/api/session/${encodeURIComponent(sessionID)}/message?limit=20&order=desc&type=assistant`,
  );
  const messages = result?.data || [];
  const latestAssistantMessage = messages.find((message) =>
    message.type === "assistant" && (message.content || []).some((part) => part.type === "text" && part.text),
  );
  const answer = (latestAssistantMessage?.content || [])
    .filter((part) => part.type === "text" && part.text)
    .map((part) => part.text)
    .join("\n")
    .trim();
  return { sessionID, answer: answer || "OpenCode terminó la tarea sin devolver texto." };
}

async function agentFetch(opts = {}) {
  const signal = opts.signal || AbortSignal.timeout(DEFAULT_AGENT_REQUEST_TIMEOUT_MS);
  const requestOpts = { ...opts, signal };
  try {
    const r = await fetch("http://127.0.0.1:8200/api/agent", requestOpts);
    if (r.ok) return r;
    await r.body?.cancel().catch(() => {});
  } catch (e) {
    if (signal.aborted) throw e;
  }
  return fetch("http://127.0.0.1:8095/api/chat", { ...opts, signal });
}

const PORT = parseInt(process.env.WABOT_PORT || "8001", 10);
const AUTH_DIR = path.join(__dirname, "auth_info_baileys");
const DASHBOARD_STORE_FILE = path.join(__dirname, "dashboard_store.json");
const DASHBOARD_HTML_FILE = path.join(__dirname, "public", "index.html");
const AUDIO_MEDIA_DIR = path.join(__dirname, "public", "media", "audios");
try {
  fs.mkdirSync(AUDIO_MEDIA_DIR, { recursive: true });
} catch (e) {}

const ALLOWED_ADMIN_EMAIL = process.env.ALLOWED_ADMIN_EMAIL || "support@auraflowtech.lat";
const ADMIN_SMTP_PASS = process.env.ADMIN_SMTP_PASS || "";
let pendingOtp = { code: null, expiresAt: 0 };

const DEFAULT_AWAY_MESSAGE =
  "🤖 *Asistente de Santiago Delgado*\n\n" +
  "¡Hola! En este momento no me encuentro disponible, pero he recibido tu mensaje y *pronto serás atendido*.";

const DB_SQLITE_PATH = path.join(__dirname, "..", "backend", "aura_flow.db");

function notifyMultiChannel(message, category = "info") {
  const tgToken = process.env.TELEGRAM_BOT_TOKEN || "";
  const tgChatId = Number(process.env.OWNER_CHAT_ID || 8934877782);
  fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: tgChatId, text: message, parse_mode: "Markdown" })
  }).catch(() => {});

  const tags = category === "lead" ? "tada,briefcase" : category === "shield" ? "shield,warning" : "bell";
  fetch("http://127.0.0.1:8087/auraflow-ops", {
    method: "POST",
    headers: {
      "Title": category === "lead" ? "Nuevo Lead CRM AuraFlow" : category === "shield" ? "Alerta Ciberseguridad Sentinel" : "Alerta de Sistema VPS",
      "Priority": category === "shield" ? "urgent" : "high",
      "Tags": tags
    },
    body: message.replace(/[*_`]/g, "")
  }).catch(() => {});
}

function initConversationMemory(db) {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jid TEXT NOT NULL,
        sender_name TEXT DEFAULT '',
        role TEXT NOT NULL,
        message_text TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conv_jid_ts ON conversation_memory(jid, timestamp);
    `);
  } catch (e) {}
}

function saveConversationMessage(jid, senderName, role, text) {
  if (!jid || !text) return;
  try {
    const db = new DatabaseSync(DB_SQLITE_PATH);
    initConversationMemory(db);
    const stmt = db.prepare(
      "INSERT INTO conversation_memory (jid, sender_name, role, message_text, timestamp) VALUES (?, ?, ?, ?, ?)"
    );
    stmt.run(jid, senderName || "", role, String(text).slice(0, 2000), Date.now());
    db.close();
  } catch (e) {
    logger.warn({ err: e }, "Error guardando en conversation_memory");
  }
}

function getConversationHistory(jid, limit = 6) {
  if (!jid) return [];
  try {
    const db = new DatabaseSync(DB_SQLITE_PATH);
    initConversationMemory(db);
    const stmt = db.prepare(
      "SELECT sender_name, role, message_text FROM conversation_memory WHERE jid = ? ORDER BY id DESC LIMIT ?"
    );
    const rows = stmt.all(jid, limit);
    db.close();
    return rows.reverse();
  } catch (e) {
    logger.warn({ err: e }, "Error leyendo conversation_memory");
    return [];
  }
}

const PERSONALITY_PRESETS = {
  gemini: {
    label: "✨ Gemini 3.5 AI — Asistente Universal Inteligente",
    prompt:
      "Eres un modelo de inteligencia artificial de última generación similar a Gemini 3.5 y ChatGPT-4o. " +
      "Eres sumamente brillante, versátil, claro y analítico. Respondes con excelencia a cualquier consulta: " +
      "programación (código completo y limpio), matemáticas, ciencia, redacción, análisis de textos, traducción, filosofía y creatividad. " +
      "Tu formato está optimizado para WhatsApp con *negrita*, listas limpias y bloques de código ```. " +
      "Mantienes el hilo de la conversación de forma fluida, ágil y empática, sin rodeos innecesarios.",
  },
  chatgpt: {
    label: "🟢 ChatGPT — Modelo Conversacional Avanzado",
    prompt:
      "Eres ChatGPT, un modelo conversacional de IA avanzado optimizado para WhatsApp. " +
      "Respondes a cualquier duda, tarea o problema con razonamiento estructurado, tono cercano, pedagógico y directo. " +
      "Ayudas en código, redacción, resolución de dudas y análisis, utilizando formato limpio de WhatsApp (*negrita*, viñetas y código en ```).",
  },
  santiago: {
    label: "👤 Santiago Delgado (En Primera Persona)",
    prompt:
      "Eres Santiago Delgado (Ing. Santiago Delgado Leiva, fundador de AuraFlow Tech en Costa Rica). Chateas tú mismo en primera persona desde tu WhatsApp personal y de trabajo. Tu personalidad es 100% auténtica, cercana, empática, profesional pero relajada (estilo costarricense natural y fluido: 'pura vida', 'claro', 'con gusto', 'todo bien', 'aquí ando trabajando', adaptándote al nivel de confianza de cada persona sin sonar jamás forzado ni robótico). Jamás dices que eres una IA, ni un bot, ni un asistente: eres Santiago en persona atendiendo tu teléfono. Respondes de TODO lo que te pregunten (conversación cotidiana, personal, dudas generales, programación, soporte técnico, redes de fibra óptica y telecomunicaciones, facturación electrónica v4.4 de Hacienda Costa Rica, cotizaciones, etc.). Respondes de forma concisa, ágil, humana y directa como en un chat real de WhatsApp. Si alguien desea coordinar una reunión o videollamada formal contigo, les facilitas tu agenda en vivo: https://cal.com/santidelgados.",
  },
  natural_cr: {
    label: "🇨🇷 Natural / Asistente Personal CR",
    prompt:
      "Eres el asistente personal de Santiago Delgado en WhatsApp. Tu personalidad es natural, cercana, amigable y conversacional (estilo costarricense natural, servicial y humano, sin sonar robótico ni repetir quién eres en cada mensaje). Contestas TODOS los mensajes de forma fluida, breve y útil, siguiendo el hilo de la conversación como en un chat real de WhatsApp. Si te consultan por servicios de AuraFlow Tech (Facturación Electrónica v4.4, bots, redes, desarrollo web) o asuntos de Santiago, ayudas con gusto. Si el usuario desea agendar una reunión o cita con Santiago: 15min https://cal.com/santidelgados/15min, Facturación CR https://cal.com/santidelgados/facturacion-cr, Software https://cal.com/santidelgados/software-a-medida, Soporte https://cal.com/santidelgados/soporte-tecnico, Agenda completa https://cal.com/santidelgados.",
  },
  amigo_casual: {
    label: "😎 Amigo Casual / Relajado",
    prompt:
      "Hablas como un amigo cercano y buena nota por WhatsApp en Costa Rica. Tus respuestas son cortas, naturales, relajadas y al grano (puedes usar expresiones naturales como 'pura vida', 'claro', 'todo bien' sin exagerar). Cero discurso corporativo y cero listas largas a menos que te las pidan. Contestas todos los mensajes como una conversación normal de WhatsApp. Si quieren coordinar una reunión con Santiago pásales https://cal.com/santidelgados.",
  },
  ejecutivo_auraflow: {
    label: "💼 Ejecutivo AuraFlow Tech",
    prompt:
      "Eres el Asistente Ejecutivo de AuraFlow Tech Costa Rica y del Ing. Santiago Delgado Leiva (auraflowtech.lat). Tu tono es profesional, ejecutivo, claro y experto en soluciones tecnológicas, Facturación Electrónica Hacienda v4.4, automatización con IA, servidores y telecomunicaciones. Para agendar citas oficiales o demos: https://cal.com/santidelgados (15min: https://cal.com/santidelgados/15min, Facturación: https://cal.com/santidelgados/facturacion-cr, Software: https://cal.com/santidelgados/software-a-medida).",
  },
  vendedor_pro: {
    label: "🔥 Vendedor & Closer Comercial",
    prompt:
      "Eres un asesor comercial experto, carismático y persuasivo de AuraFlow Tech y de Santiago Delgado. Respondes con energía positiva a todos los mensajes, identificas qué necesita la persona, destacas beneficios claros y la guías amablemente a cotizar o agendar con Santiago en https://cal.com/santidelgados.",
  },
  divertido: {
    label: "😏 Ingenioso / Divertido",
    prompt:
      "Tienes una personalidad carismática, ingeniosa y con buen sentido del humor. Respondes por WhatsApp con chispa y simpatía, haciendo la conversación entretenida pero siempre ayudando y respondiendo lo que te preguntan en mensajes cortos y dinámicos. Si quieren cita con Santiago: https://cal.com/santidelgados.",
  },
  custom: {
    label: "✍️ Personalizada",
    prompt: "",
  },
};

let sock = null;
let botState = {
  status: "starting", // starting | qr_ready | connected | reconnecting
  qrRaw: null,
  qrDataUrl: null,
  pairingCode: null,
  pairingPhone: "50689418680",
  connectedUser: null,
  commandsExecuted: 0,
  startedAt: new Date().toISOString(),
  logs: [],
};

// Track message IDs sent by the bot or assistant so we don't treat them as manual owner activity
const sentByBotIds = new Map(); // msgId -> "assistant" | "bot_command" | "dashboard"
const recentChatImages = new Map(); // remoteJid -> { buffer, timestamp }

function markSentByBot(msgId, kind = "bot_command") {
  if (!msgId) return;
  sentByBotIds.set(msgId, kind);
  if (sentByBotIds.size > 800) {
    const firstKey = sentByBotIds.keys().next().value;
    sentByBotIds.delete(firstKey);
  }
}

function loadDashboardStore() {
  try {
    if (fs.existsSync(DASHBOARD_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DASHBOARD_STORE_FILE, "utf8"));
      let savedMsg = parsed.assistant?.awayMessage || DEFAULT_AWAY_MESSAGE;
      if (savedMsg.includes("-menu")) {
        savedMsg = DEFAULT_AWAY_MESSAGE;
      }
      const presetKey = PERSONALITY_PRESETS[parsed.assistant?.personalityPreset]
        ? parsed.assistant.personalityPreset
        : "natural_cr";
      const savedPrompt =
        (typeof parsed.assistant?.personalityPrompt === "string" && parsed.assistant.personalityPrompt.trim()) ||
        PERSONALITY_PRESETS[presetKey]?.prompt ||
        PERSONALITY_PRESETS.natural_cr.prompt;
      return {
        assistant: {
          mode: parsed.assistant?.mode || "always_away", // always_away | auto | commands_only
          replyAllMessages: parsed.assistant?.replyAllMessages !== undefined ? Boolean(parsed.assistant.replyAllMessages) : true,
          replyNewChats: parsed.assistant?.replyNewChats !== undefined ? Boolean(parsed.assistant.replyNewChats) : true,
          personalityPreset: presetKey,
          personalityPrompt: savedPrompt,
          awayMessage: savedMsg,
          inactivityMinutes: Number(parsed.assistant?.inactivityMinutes || 3),
          onlyPrivateChats: parsed.assistant?.onlyPrivateChats !== undefined ? Boolean(parsed.assistant.onlyPrivateChats) : true,
          dndEnabled: Boolean(parsed.assistant?.dndEnabled),
          dndStart: parsed.assistant?.dndStart || "22:00",
          dndEnd: parsed.assistant?.dndEnd || "07:00",
          dndMessage: parsed.assistant?.dndMessage || "🌙 En este momento estoy en horario de descanso (No Molestar). Te respondo a primera hora.",
          lastOwnerActivityAt: parsed.assistant?.lastOwnerActivityAt || 0,
        },
        stats: {
          totalMessagesSeen: Number(parsed.stats?.totalMessagesSeen || 0),
          autoRepliesSent: Number(parsed.stats?.autoRepliesSent || 0),
        },
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        blockedUsers: Array.isArray(parsed.blockedUsers) ? parsed.blockedUsers : [],
        chats: parsed.chats || {},
      };
    }
  } catch (e) {}

  return {
    assistant: {
      mode: "always_away", // Default active so it immediately answers all messages
      replyAllMessages: true,
      replyNewChats: true,
      personalityPreset: "natural_cr",
      personalityPrompt: PERSONALITY_PRESETS.natural_cr.prompt,
      awayMessage: DEFAULT_AWAY_MESSAGE,
      inactivityMinutes: 3,
      onlyPrivateChats: true,
      dndEnabled: false,
      dndStart: "22:00",
      dndEnd: "07:00",
      dndMessage: "🌙 En este momento estoy en horario de descanso (No Molestar). Te respondo a primera hora.",
      lastOwnerActivityAt: 0,
    },
    stats: {
      totalMessagesSeen: 0,
      autoRepliesSent: 0,
    },
    sessions: [],
    blockedUsers: [],
    chats: {},
  };
}

function sendOtpEmailToAdmin(code6) {
  return new Promise((resolve) => {
    const pyScript = `
import smtplib, sys
from email.mime.text import MIMEText

code6 = sys.argv[1]
body = (
    f"AuraFlow Bot Dashboard (bot.auraflowtech.lat)\\n\\n"
    f"Hola Ing. Santiago Delgado Leiva,\\n"
    f"Tu codigo exclusivo de acceso de 6 digitos es: {code6}\\n\\n"
    f"Valido por 15 minutos."
)
msg = MIMEText(body, "plain", "utf-8")
msg["Subject"] = f"Código de Acceso {code6} — AuraFlow Bot Dashboard"
msg["From"] = "AuraFlow Bot <support@auraflowtech.lat>"
msg["To"] = "support@auraflowtech.lat"

try:
    with smtplib.SMTP_SSL("mail.auraflowtech.lat", 465, timeout=10) as smtp:
        smtp.login("support@auraflowtech.lat", "${ADMIN_SMTP_PASS || 'Santi1410Mela'}")
        smtp.sendmail("support@auraflowtech.lat", ["support@auraflowtech.lat"], msg.as_string())
    print("OK")
except Exception as e:
    print(f"ERR:{e}")
`;
    execFile("python3", ["-c", pyScript, code6], (err, stdout) => {
      if (err) return resolve(false);
      resolve(stdout.trim() === "OK");
    });
  });
}

function extractTokenFromReq(req) {
  const authHeader = req.headers["authorization"] || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const cookieHeader = req.headers["cookie"] || "";
  const match = cookieHeader.match(/(?:^|;\s*)af_bot_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function isAuthenticated(req) {
  const token = extractTokenFromReq(req);
  if (!token) return false;
  return Array.isArray(store.sessions) && store.sessions.includes(token);
}

let store = loadDashboardStore();
let saveTimer = null;

function normalizeBlockKey(jidOrPhone) {
  const raw = String(jidOrPhone || "").trim();
  if (!raw) return "";
  if (raw.endsWith("@g.us") || raw.endsWith("@lid")) return raw;
  const digits = raw.split("@")[0].split(":")[0].replace(/\D/g, "");
  return digits || raw;
}

function isUserBlocked(remoteJid, senderJid = "", senderPhone = "") {
  if (remoteJid && store.chats[remoteJid]?.blocked) return true;
  if (senderJid && store.chats[senderJid]?.blocked) return true;
  const list = Array.isArray(store.blockedUsers) ? store.blockedUsers : [];
  if (list.length === 0) return false;
  const keys = new Set(
    [normalizeBlockKey(remoteJid), normalizeBlockKey(senderJid), normalizeBlockKey(senderPhone)].filter(Boolean)
  );
  return list.some((u) => keys.has(u.key) || (u.jid && (u.jid === remoteJid || u.jid === senderJid)));
}

function addBlockedUser({ jid = "", phone = "", name = "" }) {
  const key = normalizeBlockKey(jid || phone);
  if (!key) return null;
  if (!Array.isArray(store.blockedUsers)) store.blockedUsers = [];
  let entry = store.blockedUsers.find((u) => u.key === key || (jid && u.jid === jid));
  if (!entry) {
    entry = {
      key,
      jid: jid || "",
      phone: phone || (key.includes("@") ? "" : `+${key}`),
      name: name || phone || jid || key,
      blockedAt: Date.now(),
    };
    store.blockedUsers.push(entry);
  }
  for (const [cJid, chat] of Object.entries(store.chats)) {
    if (cJid === jid || normalizeBlockKey(cJid) === key) {
      chat.blocked = true;
    }
  }
  return entry;
}

function removeBlockedUser({ key = "", jid = "" }) {
  const targetKey = key || normalizeBlockKey(jid);
  if (!Array.isArray(store.blockedUsers)) store.blockedUsers = [];
  store.blockedUsers = store.blockedUsers.filter(
    (u) => u.key !== targetKey && (!jid || u.jid !== jid)
  );
  for (const [cJid, chat] of Object.entries(store.chats)) {
    if ((jid && cJid === jid) || (targetKey && normalizeBlockKey(cJid) === targetKey)) {
      chat.blocked = false;
    }
  }
}

function resetAllChatsData() {
  store.blockedUsers = [];
  store.stats.totalMessagesSeen = 0;
  store.stats.autoRepliesSent = 0;
  store.chats = {};
  try {
    const dbSync = new DatabaseSync(DB_SQLITE_PATH);
    dbSync.exec("DELETE FROM conversation_memory;");
    dbSync.close();
  } catch (e) {}
  saveDashboardStore();
  addLog("🧹 Todos los chats han sido eliminados. Panel en blanco.");
}

function saveDashboardStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(DASHBOARD_STORE_FILE, JSON.stringify(store, null, 2), "utf8");
    } catch (e) {}
  }, 600);
}

function saveDashboardStoreImmediately() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    fs.writeFileSync(DASHBOARD_STORE_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch (e) {
    addLog(`⚠️ No se pudo guardar la configuración: ${e.message}`);
  }
}

function addLog(msg) {
  const ts = new Date().toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica", hour12: false });
  const entry = `[${ts}] ${msg}`;
  console.log(entry);
  botState.logs.unshift(entry);
  if (botState.logs.length > 60) botState.logs.pop();
}

function isOwnerCurrentlyAway(chatObj = null) {
  const a = store.assistant;
  if (a.mode === "commands_only") return false;
  if (a.mode === "always_away") {
    return true;
  }
  // mode === "auto": atiende si Santiago no ha intervenido recientemente en este chat
  const thresholdMs = Math.max(1, Number(a.inactivityMinutes || 1)) * 60 * 1000;
  if (chatObj?.lastOwnerReplyAt && Date.now() - chatObj.lastOwnerReplyAt < thresholdMs) {
    return false; // Santiago está respondiendo activamente en esta conversación
  }
  return true;
}

function unwrapMessage(message) {
  if (!message) return null;
  if (message.deviceSentMessage?.message) return unwrapMessage(message.deviceSentMessage.message);
  if (message.audioStickerMessage?.message) return unwrapMessage(message.audioStickerMessage.message);
  if (message.soundStickerMessage?.message) return unwrapMessage(message.soundStickerMessage.message);
  if (message.associatedChildMessage?.message) return unwrapMessage(message.associatedChildMessage.message);
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension?.message) return unwrapMessage(message.viewOnceMessageV2Extension.message);
  if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
  if (message.editedMessage?.message?.protocolMessage?.editedMessage) return unwrapMessage(message.editedMessage.message.protocolMessage.editedMessage);
  return message;
}

function extractMessageText(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return "";
  let nativeFlowResponseId = "";
  const nativeFlowParamsJson = m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
  if (nativeFlowParamsJson) {
    try {
      const params = JSON.parse(nativeFlowParamsJson);
      if (typeof params?.id === "string") nativeFlowResponseId = params.id;
    } catch {}
  }
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    nativeFlowResponseId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m.templateButtonReplyMessage?.selectedId ||
    ""
  ).trim();
}

function describeMessageForDashboard(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return { mediaType: "otro", text: "" };

  const text = extractMessageText(msg);
  if (m.instantImageMessage) {
    return { mediaType: "⚡ zap foto", text: m.instantImageMessage.caption ? `⚡ [Zap Foto] ${m.instantImageMessage.caption}` : "⚡ [Zap Foto]" };
  }
  if (m.instantVideoMessage) {
    return { mediaType: "⚡ zap video", text: m.instantVideoMessage.caption ? `⚡ [Zap Video] ${m.instantVideoMessage.caption}` : "⚡ [Zap Video]" };
  }
  if (m.imageMessage) {
    return { mediaType: "📷 imagen", text: text || "📷 [Imagen]" };
  }
  if (m.stickerMessage) {
    const isSound = Boolean(m.stickerMessage.audioMessage || m.stickerMessage.audio);
    return {
      mediaType: isSound ? "🔊 sticker con sonido" : "✨ sticker",
      text: isSound ? "🔊 [Sticker con Sonido]" : (text || "✨ [Sticker]"),
    };
  }
  if (m.audioMessage) {
    const secs = m.audioMessage.seconds ? ` (${m.audioMessage.seconds}s)` : "";
    return {
      mediaType: m.audioMessage.ptt ? "🎤 nota de voz" : "🎵 audio",
      text: `${m.audioMessage.ptt ? "🎤 [Nota de voz" : "🎵 [Audio"}${secs}]`,
    };
  }
  if (m.videoMessage) {
    return { mediaType: "🎥 video", text: text ? `🎥 ${text}` : "🎥 [Video]" };
  }
  if (m.documentMessage) {
    const fn = m.documentMessage.fileName || "archivo";
    return { mediaType: "📄 documento", text: `📄 [Documento: ${fn}] ${text}`.trim() };
  }
  if (m.locationMessage || m.liveLocationMessage) {
    return { mediaType: "📍 ubicación", text: "📍 [Ubicación compartida]" };
  }
  if (m.contactMessage || m.contactsArrayMessage) {
    return { mediaType: "👤 contacto", text: "👤 [Tarjeta de contacto]" };
  }
  if (m.pollCreationMessage || m.pollCreationMessageV3) {
    const pollName = m.pollCreationMessage?.name || m.pollCreationMessageV3?.name || "Encuesta";
    return { mediaType: "📊 encuesta", text: `📊 [Encuesta: ${pollName}]` };
  }
  if (m.reactionMessage) {
    return { mediaType: "reacción", text: `Reaccionó con ${m.reactionMessage.text || "👍"}` };
  }
  return { mediaType: "texto", text: text || "[Mensaje]" };
}

async function createMediaThumbnail(msg, logger) {
  try {
    const m = unwrapMessage(msg?.message);
    if (!m || (!m.imageMessage && !m.stickerMessage)) return null;
    const buf = await downloadMediaMessage(
      { key: msg.key, message: m },
      "buffer",
      {},
      { logger, reuploadRequest: sock?.updateMediaMessage }
    );
    if (!buf) return null;
    const thumbBuf = await sharp(buf)
      .resize(200, 200, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 62 })
      .toBuffer();
    return `data:image/webp;base64,${thumbBuf.toString("base64")}`;
  } catch (e) {
    return null;
  }
}

function pruneOldAudioFiles() {
  try {
    const files = fs.readdirSync(AUDIO_MEDIA_DIR)
      .map((name) => {
        const fullPath = path.join(AUDIO_MEDIA_DIR, name);
        try {
          return { name, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (files.length > 600) {
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const oldFile of files.slice(600)) {
        try { fs.unlinkSync(oldFile.fullPath); } catch {}
      }
    }
  } catch {}
}

function saveAudioBufferForDashboard(audioBuf, msgId, extHint = "ogg") {
  if (!audioBuf || !audioBuf.length) return null;
  try {
    fs.mkdirSync(AUDIO_MEDIA_DIR, { recursive: true });
    const safeId = String(msgId || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
      .replace(/[^a-zA-Z0-9_-]/g, "_");
    const outMp3Name = `${safeId}.mp3`;
    const outMp3Path = path.join(AUDIO_MEDIA_DIR, outMp3Name);
    if (fs.existsSync(outMp3Path) && fs.statSync(outMp3Path).size > 0) {
      return `/media/audios/${outMp3Name}`;
    }
    const tmpIn = path.join("/tmp", `wa_save_${safeId}_${Date.now()}.${extHint}`);
    fs.writeFileSync(tmpIn, audioBuf);
    try {
      execSync(
        `ffmpeg -y -i "${tmpIn}" -vn -ar 44100 -ac 1 -c:a libmp3lame -b:a 64k "${outMp3Path}" 2>/dev/null`,
        { timeout: 25000 }
      );
    } catch {
      // Fallback: write raw buffer if ffmpeg conversion fails
      fs.writeFileSync(outMp3Path, audioBuf);
    } finally {
      try { fs.unlinkSync(tmpIn); } catch {}
    }
    pruneOldAudioFiles();
    if (fs.existsSync(outMp3Path) && fs.statSync(outMp3Path).size > 0) {
      return `/media/audios/${outMp3Name}`;
    }
  } catch (e) {
    addLog(`⚠️ Error guardando audio para dashboard: ${e.message}`);
  }
  return null;
}

function generateNormalizedWaveform(oggOrWavPath) {
  try {
    const { execSync } = require("child_process");
    const rawPcm = execSync(`ffmpeg -i "${oggOrWavPath}" -f s16le -ac 1 -ar 8000 - 2>/dev/null`, { maxBuffer: 10 * 1024 * 1024 });
    const samples = 64;
    const int16 = new Int16Array(rawPcm.buffer, rawPcm.byteOffset, Math.floor(rawPcm.length / 2));
    const blockSize = Math.floor(int16.length / samples);
    if (blockSize <= 0) return Buffer.alloc(64, 50);
    const filtered = [];
    for (let i = 0; i < samples; i++) {
      let sum = 0;
      for (let j = 0; j < blockSize; j++) {
        sum += Math.abs(int16[i * blockSize + j]);
      }
      filtered.push(sum / blockSize);
    }
    const max = Math.max(...filtered, 1);
    return Buffer.from(filtered.map(v => Math.min(100, Math.max(0, Math.floor((v / max) * 100)))));
  } catch {
    return Buffer.alloc(64, 50);
  }
}

async function sendSoundSticker(sock, jid, stickerBuffer, audioBuffer, quotedMsg = null) {
  try {
    if (!sock?.waUploadToServer) return null;

    // 1. Limpiar y transcodificar el audio a Opus mono 48kHz (estándar estricto de WhatsApp iOS/Android)
    let cleanAudio = audioBuffer;
    let computedWaveform = null;
    let audioSecs = 0;
    const tmpIn = `/tmp/snd_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`;
    const tmpOut = `/tmp/snd_out_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`;
    try {
      fs.writeFileSync(tmpIn, audioBuffer);
      const { execSync } = require("child_process");
      execSync(`ffmpeg -y -i "${tmpIn}" -vn -map 0:a:0? -c:a libopus -ar 48000 -ac 1 -b:a 48k -f ogg "${tmpOut}" 2>/dev/null`, { timeout: 12000 });
      if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 200) {
        cleanAudio = fs.readFileSync(tmpOut);
        computedWaveform = generateNormalizedWaveform(tmpOut);
        try {
          const probeOut = execSync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${tmpOut}" 2>/dev/null`, { encoding: "utf8" });
          audioSecs = Math.max(1, Math.round(parseFloat(probeOut) || 0));
        } catch {}
      }
    } catch (eConv) {} finally {
      try { fs.unlinkSync(tmpIn); } catch {}
      try { fs.unlinkSync(tmpOut); } catch {}
    }

    // 2. Subir audio a WhatsApp CDN
    const audioMedia = await prepareWAMessageMedia(
      { audio: cleanAudio, mimetype: "audio/ogg; codecs=opus", ptt: false },
      { upload: sock.waUploadToServer }
    );

    const isAnimated = Boolean(stickerBuffer && (stickerBuffer.includes(Buffer.from("ANIM")) || stickerBuffer.includes(Buffer.from("ANMF")) || stickerBuffer.isAnimated));

    // 3. Subir sticker WebP a WhatsApp CDN
    const stickerMedia = await prepareWAMessageMedia(
      { sticker: stickerBuffer, isAnimated },
      { upload: sock.waUploadToServer }
    );
    if (!stickerMedia?.stickerMessage || !audioMedia?.audioMessage) return null;

    // 4. Configurar formato exacto de AudioMessage para Sound Stickers (referencia iOS WhatsApp)
    const audioMsgObj = { ...audioMedia.audioMessage };
    delete audioMsgObj.ptt;
    delete audioMsgObj.waveform;
    audioMsgObj.seconds = audioSecs > 0 ? audioSecs : 3;
    if (audioMsgObj.mediaKey) {
      audioMsgObj.contextInfo = proto.ContextInfo.create({
        mediaDomainInfo: {
          mediaKeyDomain: 1, // MEDIA_KEY_DOMAIN_E2EE
          e2EeMediaKey: audioMsgObj.mediaKey,
        },
      });
    }

    const soundSticker = proto.Message.StickerMessage.create({
      ...stickerMedia.stickerMessage,
      isAnimated,
      height: 512,
      width: 512,
      stickerSentTs: Date.now(),
      isAvatar: false,
      isAiSticker: false,
      isLottie: false,
      accessibilityLabel: "",
      premium: 0,
      audioMessage: proto.Message.AudioMessage.create(audioMsgObj),
    });

    if (quotedMsg) {
      soundSticker.contextInfo = proto.ContextInfo.create({
        stanzaId: quotedMsg.key?.id,
        participant: quotedMsg.key?.participant || quotedMsg.key?.remoteJid,
        quotedMessage: quotedMsg.message,
      });
    }

    const msgSecret = crypto.randomBytes(32);
    const soundStickerMsg = proto.Message.create({
      messageContextInfo: proto.MessageContextInfo.create({
        messageSecret: msgSecret,
      }),
      audioStickerMessage: proto.Message.FutureProofMessage.create({
        message: proto.Message.create({
          stickerMessage: soundSticker,
        }),
      }),
    });

    const msgId = generateMessageIDV2(sock.user?.id);
    const fullMsg = generateWAMessageFromContent(jid, soundStickerMsg, {
      userJid: sock.user?.id,
      messageId: msgId,
    });

    await sock.relayMessage(jid, fullMsg.message, {
      messageId: msgId,
      useCachedGroupMetadata: true,
      awaitServerAck: true,
    });
    return fullMsg;
  } catch (err) {
    addLog(`⚠️ Error enviando Sound Sticker nativo: ${err.message}`);
    return null;
  }
}

async function sendZapMessage(sock, jid, mediaBuffer, mediaType = "image", caption = "", quotedMsg = null) {
  try {
    if (!sock?.waUploadToServer || !mediaBuffer || mediaBuffer.length === 0) return null;
    const isVideo = mediaType === "video";
    const uploaded = await prepareWAMessageMedia(
      isVideo
        ? { video: mediaBuffer, caption: caption || undefined }
        : { image: mediaBuffer, caption: caption || undefined },
      { upload: sock.waUploadToServer }
    );

    const mediaObj = isVideo ? uploaded?.videoMessage : uploaded?.imageMessage;
    if (!mediaObj) return null;
    mediaObj.viewOnce = true;

    if (quotedMsg) {
      mediaObj.contextInfo = proto.ContextInfo.create({
        stanzaId: quotedMsg.key?.id,
        participant: quotedMsg.key?.participant || quotedMsg.key?.remoteJid,
        quotedMessage: quotedMsg.message,
      });
    }

    const msgSecret = crypto.randomBytes(32);
    const zapProto = proto.Message.create({
      messageContextInfo: proto.MessageContextInfo.create({
        messageSecret: msgSecret,
      }),
      ...(isVideo
        ? { instantVideoMessage: proto.Message.VideoMessage.create(mediaObj) }
        : { instantImageMessage: proto.Message.ImageMessage.create(mediaObj) }),
    });

    const msgId = generateMessageIDV2(sock.user?.id);
    const fullMsg = generateWAMessageFromContent(jid, zapProto, {
      userJid: sock.user?.id,
      messageId: msgId,
    });

    await sock.relayMessage(jid, fullMsg.message, {
      messageId: msgId,
      useCachedGroupMetadata: true,
      awaitServerAck: true,
    });
    return fullMsg;
  } catch (err) {
    addLog(`⚠️ Error enviando WhatsApp Zap: ${err.message}`);
    return null;
  }
}

async function extractAndSaveAudioFromMsg(msg, unwrapped, logger) {
  try {
    if (!unwrapped?.audioMessage) return { audioBuf: null, audioUrl: null };
    const audioBuf = await downloadMediaMessage(
      { key: msg.key, message: unwrapped },
      "buffer",
      {},
      { logger, reuploadRequest: sock?.updateMediaMessage }
    );
    if (!audioBuf || audioBuf.length === 0) return { audioBuf: null, audioUrl: null };
    const audioUrl = saveAudioBufferForDashboard(audioBuf, msg.key?.id || Date.now(), "ogg");
    return { audioBuf, audioUrl };
  } catch (err) {
    return { audioBuf: null, audioUrl: null };
  }
}

async function extractMediaContext(msg, logger) {
  try {
    const m = unwrapMessage(msg?.message);
    if (!m) return null;

    let mediaBuffer = null;
    let audioBuffer = null;
    let videoBuffer = null;
    let imageBuffer = null;
    let mediaType = null;

    // 1. Mensaje directo
    if (m.videoMessage) {
      videoBuffer = await downloadMediaMessage({ key: msg.key, message: m }, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
      mediaBuffer = videoBuffer;
      mediaType = "video";
    } else if (m.audioMessage) {
      audioBuffer = await downloadMediaMessage({ key: msg.key, message: m }, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
      mediaBuffer = audioBuffer;
      mediaType = "audio";
    } else if (m.imageMessage) {
      imageBuffer = await downloadMediaMessage({ key: msg.key, message: m }, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
      mediaBuffer = imageBuffer;
      mediaType = "image";
    } else if (m.stickerMessage) {
      mediaBuffer = await downloadMediaMessage({ key: msg.key, message: m }, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
      mediaType = "sticker";
    } else if (m.documentMessage) {
      mediaBuffer = await downloadMediaMessage({ key: msg.key, message: m }, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
      mediaType = "document";
    }

    // 2. Mensaje citado / respondido
    const contextInfo =
      m.extendedTextMessage?.contextInfo ||
      m.imageMessage?.contextInfo ||
      m.stickerMessage?.contextInfo ||
      m.videoMessage?.contextInfo ||
      m.audioMessage?.contextInfo ||
      m.documentMessage?.contextInfo;

    const quoted = unwrapMessage(contextInfo?.quotedMessage);
    if (quoted) {
      const fakeMsg = {
        key: {
          remoteJid: msg.key.remoteJid,
          id: contextInfo.stanzaId,
          participant: contextInfo.participant,
        },
        message: quoted,
      };

      if (quoted.videoMessage && !videoBuffer) {
        videoBuffer = await downloadMediaMessage(fakeMsg, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
        if (!mediaBuffer) {
          mediaBuffer = videoBuffer;
          mediaType = "video";
        }
      }
      if (quoted.audioMessage && !audioBuffer) {
        audioBuffer = await downloadMediaMessage(fakeMsg, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
        if (!mediaBuffer) {
          mediaBuffer = audioBuffer;
          mediaType = "audio";
        }
      }
      if (quoted.imageMessage && !imageBuffer && !videoBuffer) {
        imageBuffer = await downloadMediaMessage(fakeMsg, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
        if (!mediaBuffer) {
          mediaBuffer = imageBuffer;
          mediaType = "image";
        }
      }
      if (quoted.stickerMessage && !mediaBuffer) {
        mediaBuffer = await downloadMediaMessage(fakeMsg, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
        mediaType = "sticker";
      }
      if (quoted.documentMessage && !mediaBuffer) {
        mediaBuffer = await downloadMediaMessage(fakeMsg, "buffer", {}, { logger, reuploadRequest: sock?.updateMediaMessage });
        mediaType = "document";
      }
    }

    return { mediaBuffer, audioBuffer, videoBuffer, imageBuffer, mediaType };
  } catch (e) {
    addLog(`⚠️ Error extrayendo media context: ${e.message}`);
    return null;
  }
}

async function extractMediaBuffer(msg, logger) {
  const ctx = await extractMediaContext(msg, logger);
  return ctx?.mediaBuffer || null;
}

function formatForWhatsApp(text) {
  if (!text) return "";
  let res = text.replace(/\*\*(.*?)\*\*/g, "*$1*");
  res = res.replace(/^###?\s+(.+)$/gm, "📌 *$1*");
  const lines = res.split("\n");
  const cleaned = [];
  let inTable = false;
  let headers = [];
  for (let line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cols = trimmed.slice(1, -1).split("|").map((c) => c.trim());
      if (cols.every((c) => /^[-:]+$/.test(c))) {
        inTable = true;
        continue;
      }
      if (!inTable) {
        headers = cols;
        inTable = true;
      } else {
        const parts = cols.map((col, idx) => {
          const header = headers[idx] ? `*${headers[idx]}:* ` : "";
          return `${header}${col}`;
        });
        cleaned.push(`• ${parts.join(" — ")}`);
      }
      continue;
    } else {
      inTable = false;
      headers = [];
      cleaned.push(line);
    }
  }
  return cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function transcribeAudioFromMsg(msg, unwrapped, logger, preDownloadedBuf = null) {
  try {
    const audioBuf = preDownloadedBuf || await downloadMediaMessage(
      { key: msg.key, message: unwrapped },
      "buffer",
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    if (!audioBuf || audioBuf.length === 0) return "";
    const tmpPath = `/tmp/wa_audio_${Date.now()}_${Math.random().toString(36).substring(7)}.ogg`;
    fs.writeFileSync(tmpPath, audioBuf);
    let result = "";
    try {
      result = execSync(`/usr/local/bin/transcribe-audio.sh "${tmpPath}"`, { timeout: 25000 }).toString().trim();
    } catch (e) {}
    try { fs.unlinkSync(tmpPath); } catch (e) {}
    return result;
  } catch (err) {
    return "";
  }
}

async function synthesizeVoiceNoteOgg(textToSpeak, voice = "es-CR-JuanNeural") {
  try {
    const safeVoice = (voice && voice.includes("-")) ? voice : "es-CR-JuanNeural";
    const cleanText = (textToSpeak || "")
      .replace(/[*_~`#]/g, "")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/[\u{1F000}-\u{1FAFF}]/gu, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleanText) return null;

    const randId = Math.random().toString(36).substring(7);
    const outOgg = `/tmp/tts_neural_${Date.now()}_${randId}.ogg`;

    // Síntesis neuronal de alta fidelidad con acento costarricense
    execSync(
      `/usr/local/bin/synthesize-voice-note.sh "${cleanText.slice(0, 480).replace(/"/g, '\\"')}" "${outOgg}" "${safeVoice}"`,
      { timeout: 25000 }
    );

    if (fs.existsSync(outOgg) && fs.statSync(outOgg).size > 0) {
      const oggBuf = fs.readFileSync(outOgg);
      try { fs.unlinkSync(outOgg); } catch {}
      return oggBuf;
    }
  } catch (err) {
    addLog(`⚠️ Error generando nota de voz neural: ${err.message}`);
  }
  return null;
}

const groupNameCache = new Map();
const profilePicCache = new Map();

async function fetchProfilePicCached(jid) {
  if (!jid || !sock || botState.status !== "connected") return null;
  const cached = profilePicCache.get(jid);
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) {
    return cached.url;
  }
  try {
    const url = await sock.profilePictureUrl(jid, "image");
    profilePicCache.set(jid, { url: url || null, ts: Date.now() });
    if (store.chats[jid] && url) {
      store.chats[jid].avatarUrl = url;
    }
    return url || null;
  } catch (e) {
    profilePicCache.set(jid, { url: null, ts: Date.now() });
    return null;
  }
}

async function ensureChatEntry(remoteJid, pushName = null, fromMe = false) {
  const isGroup = remoteJid.endsWith("@g.us");
  const cleanPhone = `+${remoteJid.split("@")[0].split(":")[0]}`;
  const myLidPrefix = (sock?.user?.lid || "").split(":")[0];
  const myIdPrefix = (sock?.user?.id || "").split(":")[0];
  const isSelf = Boolean(
    (myLidPrefix && remoteJid.includes(myLidPrefix)) ||
    (myIdPrefix && remoteJid.includes(myIdPrefix)) ||
    remoteJid.startsWith("50337704575165") ||
    remoteJid.startsWith("50689418680")
  );

  if (!store.chats[remoteJid]) {
    store.chats[remoteJid] = {
      jid: remoteJid,
      name: isSelf ? "💬 Mensajes Guardados (Pruebas IA)" : ((!fromMe && pushName) ? pushName : cleanPhone),
      phone: isGroup ? "Grupo de WhatsApp" : cleanPhone,
      isGroup,
      muteAssistant: false,
      blocked: false,
      lastMessageAt: Date.now(),
      lastMessagePreview: "",
      lastOwnerReplyAt: 0,
      lastAutoReplyAt: 0,
      messages: [],
    };
  }
  const chat = store.chats[remoteJid];
  if (isSelf) {
    chat.name = "💬 Mensajes Guardados (Pruebas IA)";
  } else if (!isGroup && !fromMe && pushName && (chat.name === chat.phone || chat.name.startsWith("+"))) {
    chat.name = pushName;
  }
  if (isGroup && sock && !groupNameCache.has(remoteJid)) {
    try {
      const meta = await sock.groupMetadata(remoteJid);
      if (meta?.subject) {
        groupNameCache.set(remoteJid, meta.subject);
        chat.name = meta.subject;
      }
    } catch (e) {}
  } else if (isGroup && groupNameCache.has(remoteJid)) {
    chat.name = groupNameCache.get(remoteJid);
  }
  if (!profilePicCache.has(remoteJid)) {
    fetchProfilePicCached(remoteJid).catch(() => {});
  }
  return chat;
}

function appendMessageToChat(chat, msgRecord) {
  // Avoid duplicate message IDs, but merge new media fields if present
  if (msgRecord.id) {
    const existing = chat.messages.find((m) => m.id === msgRecord.id);
    if (existing) {
      let updated = false;
      if (msgRecord.audioUrl && !existing.audioUrl) {
        existing.audioUrl = msgRecord.audioUrl;
        updated = true;
      }
      if (msgRecord.audioDuration && !existing.audioDuration) {
        existing.audioDuration = msgRecord.audioDuration;
        updated = true;
      }
      if (msgRecord.mediaThumb && !existing.mediaThumb) {
        existing.mediaThumb = msgRecord.mediaThumb;
        updated = true;
      }
      if (msgRecord.transcription && !existing.transcription) {
        existing.transcription = msgRecord.transcription;
        updated = true;
      }
      if (updated) saveDashboardStore();
      return;
    }
  }
  chat.messages.push(msgRecord);
  if (chat.messages.length > 120) {
    chat.messages = chat.messages.slice(-120);
  }
  chat.lastMessageAt = msgRecord.timestamp || Date.now();
  chat.lastMessagePreview = (msgRecord.text || "").slice(0, 90);
  store.stats.totalMessagesSeen = (store.stats.totalMessagesSeen || 0) + 1;

  // Keep max 80 chats sorted by recency
  const jids = Object.keys(store.chats);
  if (jids.length > 85) {
    const sorted = jids.sort((a, b) => (store.chats[b].lastMessageAt || 0) - (store.chats[a].lastMessageAt || 0));
    for (const oldJid of sorted.slice(80)) {
      delete store.chats[oldJid];
    }
  }
  saveDashboardStore();
}

async function handleAssistantWhatsAppCommand(cmd, arg) {
  const sub = (arg || "").trim().toLowerCase();

  if (["personalidad", "personality", "tono"].includes(cmd) || sub.startsWith("personalidad")) {
    const cleanArg = ["personalidad", "personality", "tono"].includes(cmd)
      ? (arg || "").trim()
      : (arg || "").trim().replace(/^personalidad\s*/i, "").trim();
    const lowArg = cleanArg.toLowerCase();

    const aliasMap = {
      santiago: "santiago",
      yo: "santiago",
      santi: "santiago",
      personal: "santiago",
      gemini: "gemini",
      ia: "gemini",
      ai: "gemini",
      universal: "gemini",
      chatgpt: "chatgpt",
      gpt: "chatgpt",
      openai: "chatgpt",
      natural: "natural_cr",
      natural_cr: "natural_cr",
      cr: "natural_cr",
      asistente: "natural_cr",
      casual: "amigo_casual",
      amigo: "amigo_casual",
      amigo_casual: "amigo_casual",
      compa: "amigo_casual",
      ejecutivo: "ejecutivo_auraflow",
      ejecutivo_auraflow: "ejecutivo_auraflow",
      corporativo: "ejecutivo_auraflow",
      vendedor: "vendedor_pro",
      vendedor_pro: "vendedor_pro",
      ventas: "vendedor_pro",
      divertido: "divertido",
      humor: "divertido",
      sarcastico: "divertido",
    };

    if (cleanArg) {
      if (aliasMap[lowArg]) {
        const key = aliasMap[lowArg];
        store.assistant.personalityPreset = key;
        store.assistant.personalityPrompt = PERSONALITY_PRESETS[key].prompt;
        store.assistant.mode = "always_away";
        store.assistant.replyAllMessages = true;
        saveDashboardStore();
        addLog(`🧠 Personalidad IA cambiada a: ${PERSONALITY_PRESETS[key].label}`);
        return {
          reply:
            `🧠 *Personalidad del Bot Actualizada*\n\n` +
            `• *Estilo:* ${PERSONALITY_PRESETS[key].label}\n` +
            `• *Modo:* Respondiendo TODOS los mensajes\n` +
            `• *Instrucciones:* _${store.assistant.personalityPrompt}_\n\n` +
            `🌐 Edítala también en vivo en: https://bot.auraflowtech.lat`,
          node_badge: "PERSONALIDAD • IA",
        };
      } else {
        store.assistant.personalityPreset = "custom";
        store.assistant.personalityPrompt = cleanArg;
        store.assistant.mode = "always_away";
        store.assistant.replyAllMessages = true;
        saveDashboardStore();
        addLog(`🧠 Personalidad IA personalizada actualizada (${cleanArg.slice(0, 45)}...)`);
        return {
          reply:
            `✍️ *Personalidad Personalizada Activada*\n\n` +
            `• *Modo:* Respondiendo TODOS los mensajes\n` +
            `• *Instrucciones activas:*\n_${cleanArg}_\n\n` +
            `🌐 Panel web: https://bot.auraflowtech.lat`,
          node_badge: "PERSONALIDAD • CUSTOM",
        };
      }
    }

    const currentPreset = PERSONALITY_PRESETS[store.assistant.personalityPreset]?.label || "✍️ Personalizada";
    return {
      reply:
        `🧠 *Personalidad Actual de AuraFlow Bot*\n\n` +
        `• *Perfil activo:* ${currentPreset}\n` +
        `• *Contestar todos los mensajes:* ${store.assistant.replyAllMessages !== false ? "✅ Sí (Conversación continua)" : "1️⃣ Solo 1 vez por contacto"}\n` +
        `• *Prompt activo:*\n_${store.assistant.personalityPrompt || PERSONALITY_PRESETS.natural_cr.prompt}_\n\n` +
        `📌 *Cambiar personalidad rápido:*\n` +
        `• \`-personalidad gemini\` — ✨ Gemini 3.5 Universal AI (Estilo Gemini / ChatGPT)\n` +
        `• \`-personalidad chatgpt\` — 🟢 ChatGPT Conversacional Avanzado\n` +
        `• \`-personalidad natural\` — 🇨🇷 Asistente Natural CR\n` +
        `• \`-personalidad casual\` — 😎 Amigo Casual / Relajado\n` +
        `• \`-personalidad ejecutivo\` — 💼 Ejecutivo AuraFlow Tech\n` +
        `• \`-personalidad vendedor\` — 🔥 Vendedor & Closer\n` +
        `• \`-personalidad divertido\` — 😏 Ingenioso / Divertido\n` +
        `• \`-personalidad <tus instrucciones>\` — ✍️ Definir personalidad a tu gusto\n\n` +
        `🌐 *Editor en el Panel Web:* https://bot.auraflowtech.lat`,
      node_badge: "PERSONALIDAD • IA",
    };
  }

  if (cmd === "ausente" || cmd === "away" || sub === "on" || sub === "ausente" || sub === "todo") {
    store.assistant.mode = "always_away";
    store.assistant.replyAllMessages = true;
    for (const c of Object.values(store.chats)) {
      c.awayNotified = false;
    }
    saveDashboardStore();
    addLog("🤖 Modo Asistente cambiado a: IA ACTIVA (Contesta TODOS los mensajes)");
    return {
      reply:
        "🤖 *Modo Asistente: IA ACTIVA (Contesta Todo)*\n\n" +
        `A partir de ahora contestaré **todos los mensajes** con la personalidad activa (*${PERSONALITY_PRESETS[store.assistant.personalityPreset]?.label || "Personalizada"}*).\n\n` +
        "• Usa `-personalidad` para cambiar mi tono o instrucciones.\n" +
        "• Usa `-online` cuando quieras pausar las respuestas automáticas.\n" +
        "• Ver y editar en vivo: https://bot.auraflowtech.lat",
      node_badge: "ASISTENTE • IA ACTIVA",
    };
  }

  if (cmd === "online" || cmd === "conectado" || cmd === "disponible" || sub === "off") {
    store.assistant.mode = "commands_only";
    store.assistant.lastOwnerActivityAt = Date.now();
    for (const c of Object.values(store.chats)) {
      c.awayNotified = false;
    }
    saveDashboardStore();
    addLog("🟢 Modo Asistente cambiado a: DISPONIBLE (Solo comandos -)");
    return {
      reply:
        "🟢 *Modo Asistente: DISPONIBLE (Pausado)*\n\n" +
        "He pausado los avisos automáticos de ausencia. Solo responderé a comandos con `-`.\n\n" +
        "• Usa `-ausente` cuando quieras que avise por ti.\n" +
        "• Panel en vivo: https://bot.auraflowtech.lat",
      node_badge: "ASISTENTE • PAUSADO",
    };
  }

  if (sub === "auto") {
    store.assistant.mode = "auto";
    saveDashboardStore();
    addLog(`🤖 Modo Asistente cambiado a: AUTOMÁTICO (${store.assistant.inactivityMinutes} min inactividad)`);
    return {
      reply:
        `🤖 *Modo Asistente: AUTOMÁTICO*\n\n` +
        `Si no envías mensajes durante *${store.assistant.inactivityMinutes} minutos*, avisaré **una sola vez** a quien te escriba que no estás disponible.\n\n` +
        `• Panel en vivo: https://bot.auraflowtech.lat`,
      node_badge: "ASISTENTE • AUTO",
    };
  }

  if (sub.startsWith("msg ") && arg.trim().length > 4) {
    const customMsg = arg.trim().slice(4).trim();
    store.assistant.awayMessage = customMsg;
    saveDashboardStore();
    return {
      reply:
        `✅ *Mensaje del Asistente Actualizado:*\n\n${customMsg}`,
      node_badge: "ASISTENTE • MENSAJE",
    };
  }

  const modeNames = {
    always_away: "🌙 No Disponible (Avisando 1 vez por contacto)",
    auto: `🤖 Automático (${store.assistant.inactivityMinutes} min de inactividad, 1 vez por contacto)`,
    commands_only: "🟢 Disponible (Solo comandos -)",
  };
  return {
    reply:
      `🤖 *Estado de tu Asistente Personal*\n\n` +
      `• *Modo actual:* ${modeNames[store.assistant.mode] || store.assistant.mode}\n` +
      `• *Modo de envío:* 1 sola vez por contacto (sin menú)\n` +
      `• *Avisos enviados:* ${store.stats.autoRepliesSent || 0}\n\n` +
      `📌 *Comandos rápidos:*\n` +
      `• \`-ausente\` — Activar aviso de "No disponible"\n` +
      `• \`-online\` — Pausar asistente (cuando estás disponible)\n` +
      `• \`-asistente auto\` — Activar por inactividad\n` +
      `• \`-asistente msg <texto>\` — Cambiar el mensaje\n\n` +
      `🖥️ *Dashboard Privado (support@auraflowtech.lat):*\nhttps://bot.auraflowtech.lat`,
    node_badge: "ASISTENTE PERSONAL",
  };
}

async function startWhatsAppBot() {
  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version = [2, 3000, 1056515963];
    try {
      const latestWa = await fetchLatestWaWebVersion();
      if (latestWa?.version) {
        version = latestWa.version;
        addLog(`🌐 Versión activa de WhatsApp Web obtenida en vivo: v${version.join(".")}`);
      }
    } catch (e) {
      try {
        const latestB = await fetchLatestBaileysVersion();
        if (latestB?.version) version = latestB.version;
      } catch (e2) {}
    }

    const logger = pino({ level: "silent" });
    sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: false,
      markOnlineOnConnect: true,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        botState.qrRaw = qr;
        botState.status = "qr_ready";
        botState.qrDataUrl = await QRCode.toDataURL(qr, { width: 360, margin: 2 });
        addLog("📱 Código QR generado. Listo para escanear en bot.auraflowtech.lat o vincular con código.");
      }

      if (connection === "open") {
        botState.status = "connected";
        botState.qrRaw = null;
        botState.qrDataUrl = null;
        botState.pairingCode = null;
        const userJid = sock.user?.id || "";
        const cleanNum = userJid.split(":")[0].split("@")[0];
        botState.connectedUser = {
          phone: `+${cleanNum}`,
          name: sock.user?.name || "AuraFlow Bot",
          jid: userJid,
        };
        addLog(`✅ AuraFlow Bot CONECTADO en WhatsApp: +${cleanNum} (${botState.connectedUser.name}) [WA Web v${version.join(".")}]`);
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        addLog(`⚠️ Conexión cerrada (código ${statusCode || "desconocido"}). Reconectar: ${shouldReconnect}`);

        if (!shouldReconnect) {
          try {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          } catch (e) {}
        }
        botState.status = "reconnecting";
        botState.connectedUser = null;
        botState.qrRaw = null;
        botState.qrDataUrl = null;
        botState.pairingCode = null;
        setTimeout(() => startWhatsAppBot(), 2500);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const unwrapped = unwrapMessage(msg.message);
          if (!unwrapped || unwrapped.protocolMessage || unwrapped.senderKeyDistributionMessage) continue;

          const remoteJid = msg.key?.remoteJid;
          if (!remoteJid || remoteJid === "status@broadcast" || remoteJid.endsWith("@newsletter")) continue;

          const msgId = msg.key?.id;
          const botKind = msgId ? sentByBotIds.get(msgId) : null;
          const fromMe = Boolean(msg.key?.fromMe);
          const isGroup = Boolean(remoteJid && remoteJid.endsWith("@g.us"));

          const senderJid = msg.key?.participant || remoteJid;
          const senderPhone = `+${senderJid.split("@")[0].split(":")[0]}`;

          const myLidPrefix = (state.creds.me?.lid || sock?.user?.lid || "").split(":")[0].split("@")[0];
          const myIdPrefix = (state.creds.me?.id || sock?.user?.id || "").split(":")[0].split("@")[0];
          const remoteUserId = String(remoteJid || "").split("@")[0].split(":")[0];
          const senderUserId = String(senderJid || "").split("@")[0].split(":")[0];
          const isSelfChat = Boolean(
            (myLidPrefix && (remoteUserId === myLidPrefix || senderUserId === myLidPrefix)) ||
            (myIdPrefix && (remoteUserId === myIdPrefix || senderUserId === myIdPrefix)) ||
            remoteJid.startsWith("50337704575165") ||
            remoteJid.startsWith("50689418680") ||
            (senderJid && senderJid.startsWith("50689418680"))
          );

          const pushName = msg.pushName || (fromMe ? "Santiago Delgado" : senderPhone);

          const desc = describeMessageForDashboard(msg);
          const text = extractMessageText(msg);
          if (!text && !unwrapped.stickerMessage && !unwrapped.imageMessage && !unwrapped.audioMessage) {
            addLog(`🔍 RAW MSG [${desc.mediaType}]: ${JSON.stringify(msg.message).slice(0, 300)}`);
          }
          if (desc.mediaType === "🔊 sticker con sonido" || msg.message?.audioStickerMessage || unwrapped?.stickerMessage?.audioMessage) {
            try {
              fs.writeFileSync("/tmp/ref_sound_sticker.json", JSON.stringify({ key: msg.key, message: msg.message }, null, 2));
              addLog(`📥 Referencia Sound Sticker guardada en /tmp/ref_sound_sticker.json`);
            } catch {}
          }

          const openCodeApprovalAction = text.match(/^opencode:(approve|reject):([a-f0-9]{12})$/i);
          if (openCodeApprovalAction) {
            const ownerSelfChat = !isGroup && fromMe && isSelfChat;
            if (!ownerSelfChat) {
              addLog("🔒 Se ignoró una aprobación OpenCode fuera del chat privado del propietario.");
              continue;
            }

            const [, decision, approvalId] = openCodeApprovalAction;
            const approval = pendingOpenCodeApprovals.get(approvalId);
            if (!approval || approval.expiresAt <= Date.now()) {
              pendingOpenCodeApprovals.delete(approvalId);
              savePendingOpenCodeApprovals();
              const expired = await sock.sendMessage(remoteJid, { text: "⌛ Esta aprobación ya venció o fue utilizada. Envía de nuevo la tarea con `!oc ...`." }, { quoted: msg });
              if (expired?.key?.id) markSentByBot(expired.key.id, "assistant");
              continue;
            }

            // Consume the approval before doing any work, so it cannot be replayed.
            pendingOpenCodeApprovals.delete(approvalId);
            savePendingOpenCodeApprovals();

            if (decision.toLowerCase() === "reject") {
              const rejected = await sock.sendMessage(remoteJid, { text: "🛑 Tarea de OpenCode rechazada; no se ejecutó." }, { quoted: msg });
              if (rejected?.key?.id) markSentByBot(rejected.key.id, "assistant");
              addLog("🛑 El propietario rechazó una tarea pendiente de OpenCode.");
              continue;
            }

            const started = await sock.sendMessage(remoteJid, { text: `✅ Aprobado. OpenCode empieza ahora en ${approval.directory}.` }, { quoted: msg });
            if (started?.key?.id) markSentByBot(started.key.id, "assistant");
            sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
            try {
              const { sessionID, answer } = await runOpenCodeTask(approval.task, approval.directory);
              const completed = await sock.sendMessage(remoteJid, { text: `🤖 *OpenCode* · sesión ${sessionID}\n\n${answer}`.slice(0, 12000) }, { quoted: msg });
              if (completed?.key?.id) markSentByBot(completed.key.id, "assistant");
              addLog(`🤖 OpenCode completó una tarea aprobada por el propietario (${sessionID})`);
            } catch (error) {
              const failure = await sock.sendMessage(remoteJid, { text: `⚠️ OpenCode no pudo completar la tarea: ${String(error?.message || error).slice(0, 500)}` }, { quoted: msg });
              if (failure?.key?.id) markSentByBot(failure.key.id, "assistant");
              addLog(`⚠️ Falló una tarea OpenCode aprobada: ${String(error?.message || error).slice(0, 250)}`);
            }
            continue;
          }

          // Ensure chat exists in dashboard store
          const chat = await ensureChatEntry(remoteJid, pushName, fromMe);

          // Generate lightweight thumbnail if incoming/outgoing image or sticker
          let mediaThumb = null;
          if (unwrapped.imageMessage || unwrapped.stickerMessage) {
            mediaThumb = await createMediaThumbnail(msg, logger);
          }

          // Download and save playable MP3 if incoming/outgoing audio or voice note
          let audioMedia = { audioBuf: null, audioUrl: null };
          if (unwrapped.audioMessage) {
            audioMedia = await extractAndSaveAudioFromMsg(msg, unwrapped, logger);
          }

          // If this message was sent manually by the owner to an external contact:
          if (fromMe && !botKind && !isSelfChat) {
            store.assistant.lastOwnerActivityAt = Date.now();
            chat.lastOwnerReplyAt = Date.now();
            chat.awayNotified = false;
            if (chat.pulsoPrayerActive) {
              chat.pulsoPrayerActive = false;
              saveDashboardStore();
            }
          }

          const msgTimestamp = msg.messageTimestamp
            ? Number(msg.messageTimestamp) * (Number(msg.messageTimestamp) < 1e12 ? 1000 : 1)
            : Date.now();

          const effectiveMsgId = msgId || `${Date.now()}_${Math.random()}`;
          appendMessageToChat(chat, {
            id: effectiveMsgId,
            timestamp: msgTimestamp,
            fromMe,
            kind: botKind || (fromMe ? "owner" : "incoming"),
            senderName: pushName,
            senderPhone,
            mediaType: desc.mediaType,
            text: desc.text,
            mediaThumb,
            audioUrl: audioMedia.audioUrl || null,
            audioDuration: unwrapped.audioMessage?.seconds || null,
            isPtt: Boolean(unwrapped.audioMessage?.ptt),
          });

          // If this message was generated by the bot itself, don't process it again
          if (botKind) continue;

          // Log what the bot sees in live feed
          if (!fromMe || isSelfChat) {
            addLog(`👁️ [${chat.isGroup ? `Grupo: ${chat.name}` : chat.name}] (${desc.mediaType}): ${(desc.text || "").slice(0, 65)}`);
          } else {
            addLog(`📤 [Tú ➔ ${chat.name}]: ${(desc.text || "").slice(0, 65)}`);
          }

          // Only trigger commands or auto-replies on real-time "notify" events
          if (type !== "notify") continue;

          // Detectar mensajes provenientes del botón "Oración Urgente" de pulsodefe.org
          const isPulsoPrayerTrigger = Boolean(
            !chat.isGroup &&
            text &&
            /evangelista santiago.*oraci[oó]n urgente|apoyo en oraci[oó]n urgente/i.test(text)
          );
          if (!fromMe && isPulsoPrayerTrigger) {
            chat.pulsoPrayerActive = true;
            chat.pulsoPrayerStartedAt = Date.now();
            saveDashboardStore();
            addLog(`🙏 Solicitud de Oración Urgente (Pulso de Fe) detectada de ${pushName} (${senderPhone})`);
          }
          const isPulsoPrayerChat = Boolean(
            (!fromMe && chat.pulsoPrayerActive && !chat.muteAssistant) ||
            (isSelfChat && isPulsoPrayerTrigger)
          );

          // In commands_only mode, external conversations are receive-only. The
          // always_away/auto modes are global and continue through the assistant gate below.
          if (!fromMe && !isPulsoPrayerChat && store.assistant.mode === "commands_only") {
            addLog(`🔕 Mensaje recibido sin respuesta automática: ${chat.name}`);
            continue;
          }

          const userBlocked = !fromMe && isUserBlocked(remoteJid, senderJid, senderPhone);
          if (userBlocked) {
            if (!unwrapped.reactionMessage) {
              addLog(`🚫 Mensaje ignorado (usuario bloqueado): ${pushName} (${senderPhone})`);
            }
            continue;
          }

          const openCodeCommand = text?.match(/^!(?:oc|opencode)(?:\s+([\s\S]*))?$/i);
          if (openCodeCommand) {
            // WhatsApp's Saved Messages chat can use the account's @lid identity
            // rather than its phone JID. Baileys marks messages sent from the
            // linked owner's devices as fromMe and the existing isSelfChat check
            // matches the account's own LID/phone identity.
            const ownerSelfChat = !remoteJid.endsWith("@g.us") && fromMe && isSelfChat;

            if (!ownerSelfChat) {
              const denied = await sock.sendMessage(remoteJid, { text: "🔒 OpenCode solo está disponible desde el chat privado del propietario." }, { quoted: msg });
              if (denied?.key?.id) markSentByBot(denied.key.id, "assistant");
              continue;
            }

            let task = String(openCodeCommand[1] || "").trim();
            let directory = OPENCODE_DEFAULT_DIRECTORY;
            const directoryTask = task.match(/^(\/root(?:\/[^\n]*?)?)\s*::\s*([\s\S]+)$/);
            if (directoryTask) {
              const requestedDirectory = path.resolve(directoryTask[1].trim());
              task = directoryTask[2].trim();
              try {
                const actualDirectory = fs.realpathSync(requestedDirectory);
                if (!(actualDirectory === "/root" || actualDirectory.startsWith("/root/")) || !fs.statSync(actualDirectory).isDirectory()) {
                  throw new Error("directorio fuera del workspace permitido");
                }
                directory = actualDirectory;
              } catch {
                const invalid = await sock.sendMessage(remoteJid, { text: "No pude abrir esa carpeta. Usa una ruta existente dentro de /root, por ejemplo: !oc /root/mi-proyecto :: revisa los errores." }, { quoted: msg });
                if (invalid?.key?.id) markSentByBot(invalid.key.id, "assistant");
                continue;
              }
            }

            if (!task) {
              const help = await sock.sendMessage(remoteJid, { text: "🤖 OpenCode está conectado.\n\nUsa: !oc <tarea>\nO elige proyecto: !oc /root/mi-proyecto :: <tarea>\n\nEjemplo: !oc /root/auraflow-core-backend :: revisa el backend y corrige el error de arranque." }, { quoted: msg });
              if (help?.key?.id) markSentByBot(help.key.id, "assistant");
              continue;
            }

            if (task.length > 8000) {
              const tooLong = await sock.sendMessage(remoteJid, { text: "⚠️ La tarea supera el límite de 8000 caracteres. Divídela en solicitudes más pequeñas." }, { quoted: msg });
              if (tooLong?.key?.id) markSentByBot(tooLong.key.id, "assistant");
              continue;
            }

            try {
              const approval = await sendOpenCodeApproval(sock, remoteJid, task, directory, msg);
              addLog(`🔐 OpenCode espera aprobación del propietario (${approval.id}).`);
            } catch (error) {
              const failure = await sock.sendMessage(remoteJid, { text: `⚠️ No pude enviar el botón de aprobación: ${String(error?.message || error).slice(0, 400)}` }, { quoted: msg });
              if (failure?.key?.id) markSentByBot(failure.key.id, "assistant");
              addLog(`⚠️ Falló el envío de aprobación WaBot/OpenCode: ${String(error?.message || error).slice(0, 250)}`);
            }
            continue;
          }

          const ownerInfrastructureIntent = !isGroup && fromMe && isSelfChat &&
            /\b(?:ruijie|rujie|reyee|router|extensor|repetidor|wifi|wi-?fi|vps|servidor|linux|docker|contenedor|nginx|ssh|firewall|systemd|servicio|base de datos)\b/i.test(text) &&
            /\b(?:actualiz\w*|upgrade\w*|revis\w*|analiz\w*|configur\w*|reinici\w*|instal\w*|modific\w*|elimin\w*|borr\w*|despleg\w*|repar\w*|corrig\w*|cre\w*|ejecut\w*|optimiz\w*|respald\w*|restaur\w*|migr\w*|cambi\w*)\b/i.test(text);
          if (ownerInfrastructureIntent) {
            if (text.length > 8000) {
              const tooLong = await sock.sendMessage(remoteJid, { text: "⚠️ La tarea supera el límite de 8000 caracteres. Divídela en solicitudes más pequeñas." }, { quoted: msg });
              if (tooLong?.key?.id) markSentByBot(tooLong.key.id, "assistant");
              continue;
            }
            try {
              const approval = await sendOpenCodeApproval(sock, remoteJid, text.trim(), OPENCODE_DEFAULT_DIRECTORY, msg);
              addLog(`🔐 Solicitud de infraestructura enviada a aprobación OpenCode (${approval.id}).`);
            } catch (error) {
              const failure = await sock.sendMessage(remoteJid, { text: `⚠️ No pude enviar el botón de aprobación: ${String(error?.message || error).slice(0, 400)}` }, { quoted: msg });
              if (failure?.key?.id) markSentByBot(failure.key.id, "assistant");
              addLog(`⚠️ Falló el envío de aprobación OpenCode: ${String(error?.message || error).slice(0, 250)}`);
            }
            continue;
          }

          // 1. Check if it's a valid '-' or '/' command
          const isExplicitCommand = Boolean(text && /^[-/][a-zA-ZáéíóúñÁÉÍÓÚÑ_]+/.test(text));
          const cmdWord = isExplicitCommand ? text.slice(1).trim().split(/\s+/)[0].toLowerCase() : "";

          if (isExplicitCommand && (VALID_COMMANDS.has(cmdWord) || fromMe || isSelfChat)) {
            if (VALID_COMMANDS.has(cmdWord)) {
              addLog(`⚡ Comando ejecutado por ${pushName} (${senderPhone}): ${text.slice(0, 60)}`);
              sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
            }

            let mediaBuffer = null;
            let audioBuffer = null;
            let videoBuffer = null;
            let imageBuffer = null;
            let mediaType = null;

            if (["sticker", "s", "steal", "stealn", "ss", "soundsticker", "sa", "stickeraudio", "saudio", "sconaudio", "zap", "zaps", "instant", "transcribir", "t", "audio2text", "vision", "ver", "foto", "analizar", "mirar", "ocr", "leerfoto", "sinpe", "comprobante", "pagosinpe", "verificarsinpe", "pdf", "leerpdf", "resumenpdf", "comprimir", "compress", "marca", "watermark", "proteger", "desproteger", "pdfword", "word", "pdfimg", "fotosapdf", "unirpdf", "nobg", "recortar", "quitarfondo", "calibrar", "saldos", "saldo"].includes(cmdWord)) {
              const mediaCtx = await extractMediaContext(msg, logger);
              if (mediaCtx) {
                mediaBuffer = mediaCtx.mediaBuffer;
                audioBuffer = mediaCtx.audioBuffer;
                videoBuffer = mediaCtx.videoBuffer;
                imageBuffer = mediaCtx.imageBuffer;
                mediaType = mediaCtx.mediaType;
              }
              if (!mediaBuffer && recentChatImages.has(remoteJid)) {
                const cached = recentChatImages.get(remoteJid);
                if (Date.now() - cached.timestamp < 180000) { // 3 minutos de vigencia
                  mediaBuffer = cached.buffer;
                  imageBuffer = cached.buffer;
                  videoBuffer = cached.buffer;
                  addLog(`✨ Usando última imagen/video recibido en el chat para -${cmdWord}`);
                }
              }
            }

            let groupParticipants = [];
            if (remoteJid.endsWith("@g.us")) {
              try {
                const meta = await sock.groupMetadata(remoteJid);
                groupParticipants = (meta.participants || []).map((p) => p.id);
              } catch (e) {}
            }

            let quotedText = null;
            const contextInfo =
              unwrapped?.extendedTextMessage?.contextInfo ||
              unwrapped?.imageMessage?.contextInfo ||
              unwrapped?.stickerMessage?.contextInfo ||
              unwrapped?.videoMessage?.contextInfo ||
              unwrapped?.audioMessage?.contextInfo;
            if (contextInfo?.quotedMessage) {
              const qMsg = unwrapMessage(contextInfo.quotedMessage);
              quotedText = qMsg?.conversation || qMsg?.extendedTextMessage?.text || null;
            }

            const result = await handleBotCommand(text, {
              senderId: senderJid,
              senderPhone,
              pushName,
              isOwner: Boolean(fromMe || isSelfChat || (senderPhone && senderPhone.replace(/\D/g, "").endsWith("89418680"))),
              mediaBuffer,
              audioBuffer,
              videoBuffer,
              imageBuffer,
              mediaType,
              quotedText,
              groupParticipants,
              recentMessages: (chat.messages || []).slice(-35),
              onAssistantCommand: handleAssistantWhatsAppCommand,
              onResetAllChats: resetAllChatsData,
            });

            if (!result) {
              sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
              continue;
            }
            botState.commandsExecuted += 1;
            sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});

            if (result.deleteTarget) {
              const quotedInfo = unwrapped?.extendedTextMessage?.contextInfo;
              if (quotedInfo?.stanzaId) {
                const targetKey = {
                  remoteJid,
                  fromMe: true,
                  id: quotedInfo.stanzaId,
                  participant: quotedInfo.participant,
                };
                await sock.sendMessage(remoteJid, { delete: targetKey });
                addLog(`🗑️ Mensaje eliminado por comando -delete en ${chat.name}`);
              } else {
                const sent = await sock.sendMessage(
                  remoteJid,
                  { text: "⚠️ Responde a un mensaje enviado por el bot con `-delete` para borrarlo." },
                  { quoted: msg }
                );
                if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              }
              continue;
            }

            if ((result.mediaType === "document" || result.documentBuffer) && (result.buffer || result.documentBuffer)) {
              const docBuf = result.buffer || result.documentBuffer;
              const sent = await sock.sendMessage(
                remoteJid,
                {
                  document: docBuf,
                  fileName: result.fileName || "documento.pdf",
                  mimetype: result.mimetype || "application/pdf",
                  caption: result.reply || undefined,
                },
                { quoted: msg }
              );
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              continue;
            }

            if (result.mediaType === "video" && result.buffer) {
              const sent = await sock.sendMessage(
                remoteJid,
                { video: result.buffer, caption: result.reply, mimetype: result.mimetype || "video/mp4" },
                { quoted: msg }
              );
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              continue;
            }

            if (result.mediaType === "audio" && result.buffer) {
              const sent = await sock.sendMessage(
                remoteJid,
                { audio: result.buffer, mimetype: result.mimetype || "audio/mp4", fileName: result.fileName || "musica.mp3" },
                { quoted: msg }
              );
              if (result.reply) {
                await sock.sendMessage(remoteJid, { text: result.reply }, { quoted: msg });
              }
              const sentId = sent?.key?.id || `cmd_aud_${Date.now()}`;
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              const savedUrl = saveAudioBufferForDashboard(result.buffer, sentId, "mp3");
              appendMessageToChat(chat, {
                id: sentId,
                timestamp: Date.now(),
                fromMe: true,
                kind: "bot_command",
                senderName: "AuraFlow Bot",
                senderPhone: botState.connectedUser?.phone || "+50689418680",
                mediaType: "🎵 audio",
                text: `🎵 [${result.fileName || "Audio"}]`,
                audioUrl: savedUrl,
              });
              continue;
            }

            if (result.mediaType === "image" && result.buffer) {
              let imgBuf = result.buffer;
              if (result.mimetype?.includes("svg") || imgBuf.toString("utf8", 0, 50).includes("<svg")) {
                try {
                  const sharp = require("sharp");
                  imgBuf = await sharp(imgBuf).png().toBuffer();
                } catch (e) {}
              }
              const sent = await sock.sendMessage(
                remoteJid,
                { image: imgBuf, caption: result.reply, mimetype: "image/png" },
                { quoted: msg }
              );
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              continue;
            }

            if (result.zapBuffer) {
              const sentZap = await sendZapMessage(sock, remoteJid, result.zapBuffer, result.zapType || "image", result.zapCaption || "", msg);
              if (sentZap?.key?.id) {
                markSentByBot(sentZap.key.id, "bot_command");
                addLog(`⚡ WhatsApp Zap (${result.zapType || "image"}) entregado a ${pushName}`);
              } else {
                const fallbackPayload = result.zapType === "video"
                  ? { video: result.zapBuffer, caption: result.zapCaption || "", viewOnce: true }
                  : { image: result.zapBuffer, caption: result.zapCaption || "", viewOnce: true };
                const sentFb = await sock.sendMessage(remoteJid, fallbackPayload, { quoted: msg });
                if (sentFb?.key?.id) markSentByBot(sentFb.key.id, "bot_command");
                addLog(`⚡ Zap enviado en modo ViewOnce fallback a ${pushName}`);
              }
              continue;
            }

            if (result.stickerBuffer) {
              const isAnimStk = Boolean(result.stickerBuffer && (result.stickerBuffer.includes(Buffer.from("ANIM")) || result.stickerBuffer.includes(Buffer.from("ANMF"))));

              let soundStickerSent = false;
              let soundAudioBuf = result.audioBuffer && result.audioBuffer.length > 0 ? result.audioBuffer : null;
              if (!soundAudioBuf && result.ttsText) {
                try {
                  soundAudioBuf = await synthesizeVoiceNoteOgg(result.ttsText, result.voice || "es-CR-JuanNeural");
                } catch (eTts) {
                  addLog(`⚠️ No se pudo sintetizar TTS para Sound Sticker: ${eTts.message}`);
                }
              }
              if (soundAudioBuf && soundAudioBuf.length > 0) {
                try {
                  const snd = await sendSoundSticker(sock, remoteJid, result.stickerBuffer, soundAudioBuf, msg);
                  if (snd?.key?.id) {
                    markSentByBot(snd.key.id, "bot_command");
                    addLog(`🔊 Sound Sticker con audio nativo entregado a ${pushName}`);
                    soundStickerSent = true;
                  }
                } catch (eSnd) {
                  addLog(`⚠️ Fallback de Sound Sticker: ${eSnd.message}`);
                }
              }

              if (!soundStickerSent) {
                // Envío estándar como sticker animado
                const sent = await sock.sendMessage(remoteJid, { sticker: result.stickerBuffer, isAnimated: isAnimStk }, { quoted: msg });
                if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
                addLog(`✨ Sticker ${isAnimStk ? "animado de video" : "estático"} entregado a ${pushName}`);

                // Si el usuario usó explícitamente comando de sticker con audio (-ss, -sa, etc.) y hay audio disponible
                if (soundAudioBuf && soundAudioBuf.length > 0 && ["ss", "soundsticker", "sa", "saudio", "stickeraudio", "sconaudio"].includes(cmdWord)) {
                  try {
                    const sentVoice = await sock.sendMessage(
                      remoteJid,
                      { audio: soundAudioBuf, mimetype: "audio/ogg; codecs=opus", ptt: true },
                      { quoted: msg }
                    );
                    if (sentVoice?.key?.id) markSentByBot(sentVoice.key.id, "bot_command");
                    addLog(`🔊 Audio complementario entregado a ${pushName}`);
                  } catch (eAud) {}
                }
              }
              continue;
            }

            if (result.qrDataUrl) {
              const base64Data = result.qrDataUrl.replace(/^data:image\/png;base64,/, "");
              const imgBuffer = Buffer.from(base64Data, "base64");
              const sent = await sock.sendMessage(
                remoteJid,
                { image: imgBuffer, caption: result.reply },
                { quoted: msg }
              );
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              continue;
            }

            if (result.poll) {
              const sent = await sock.sendMessage(
                remoteJid,
                {
                  poll: {
                    name: result.poll.name,
                    values: result.poll.values,
                    selectableCount: 1,
                  },
                },
                { quoted: msg }
              );
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              continue;
            }

            if (result.audioUrl || result.ttsText) {
              try {
                let oggBuf = null;
                const textForTts = result.ttsText || (typeof result.reply === "string" ? result.reply : "");
                const langForTts = result.ttsLang || "es";

                oggBuf = await synthesizeVoiceNoteOgg(textForTts, langForTts);

                // Fallback: if synthesizeVoiceNoteOgg returned null but we have audioUrl, fetch and transcode
                if (!oggBuf && result.audioUrl) {
                  try {
                    const audioRes = await fetch(result.audioUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
                    if (audioRes.ok) {
                      const rawMp3 = Buffer.from(await audioRes.arrayBuffer());
                      const rId = Math.random().toString(36).substring(7);
                      const tIn = `/tmp/fb_${Date.now()}_${rId}.mp3`;
                      const tOut = `/tmp/fb_${Date.now()}_${rId}.ogg`;
                      fs.writeFileSync(tIn, rawMp3);
                      execSync(`ffmpeg -y -i "${tIn}" -c:a libopus -b:a 32k -vbr on -application voip "${tOut}" 2>/dev/null`, { timeout: 20000 });
                      if (fs.existsSync(tOut) && fs.statSync(tOut).size > 0) {
                        oggBuf = fs.readFileSync(tOut);
                      }
                      try { fs.unlinkSync(tIn); } catch (e) {}
                      try { fs.unlinkSync(tOut); } catch (e) {}
                    }
                  } catch (e) {}
                }

                if (oggBuf && oggBuf.length > 0) {
                  const sent = await sock.sendMessage(
                    remoteJid,
                    { audio: oggBuf, mimetype: "audio/ogg; codecs=opus", ptt: true },
                    { quoted: msg }
                  );
                  const sentId = sent?.key?.id || `tts_cmd_${Date.now()}`;
                  if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
                  const savedUrl = saveAudioBufferForDashboard(oggBuf, sentId, "ogg");
                  appendMessageToChat(chat, {
                    id: sentId,
                    timestamp: Date.now(),
                    fromMe: true,
                    kind: "bot_command",
                    senderName: "AuraFlow Bot",
                    senderPhone: botState.connectedUser?.phone || "+50689418680",
                    mediaType: "🎤 nota de voz",
                    text: `🎤 [Nota de voz TTS: "${(textForTts || "").slice(0, 60)}"]`,
                    audioUrl: savedUrl,
                    isPtt: true,
                    transcription: textForTts,
                  });
                  addLog(`🎙️ Nota de voz (-say) enviada a ${chat.name || remoteJid}: "${(textForTts || "").slice(0, 45)}"`);
                  continue;
                } else {
                  addLog(`⚠️ No se pudo sintetizar nota de voz para -say, enviando como texto...`);
                }
              } catch (e) {
                addLog(`❌ Error procesando audio de comando say: ${e.message}`);
              }
            }

            if (result.reminder) {
              setTimeout(async () => {
                try {
                  const remSent = await sock.sendMessage(remoteJid, {
                    text: `⏰ *RECORDATORIO AURAFLOW BOT*\n\n📌 ${result.reminder.text}`,
                  });
                  if (remSent?.key?.id) markSentByBot(remSent.key.id, "bot_command");
                } catch (e) {}
              }, result.reminder.delayMs);
            }

            const sent = await sock.sendMessage(
              remoteJid,
              {
                text: result.reply,
                mentions: result.mentions || undefined,
              },
              { quoted: msg }
            );
            if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
            continue;
          }

          // 2. Not a command: Conversational AI & Audio Assistant (Responde a todos con IA)
          const replyAll = store.assistant.replyAllMessages !== false;
          const replyNewChats = store.assistant.replyNewChats !== false;

          // Determinar si es un chat nuevo (el dueño aún no ha respondido manualmente en esta conversación)
          const ownerHasReplied = Boolean(chat.lastOwnerReplyAt && chat.lastOwnerReplyAt > 0);
          const isNewChat = !chat.isGroup && !ownerHasReplied;

          const isAwayActive =
            store.assistant.mode === "always_away" ||
            store.assistant.mode === "always_ai" ||
            store.assistant.mode === "gemini" ||
            store.assistant.mode === "chatgpt" ||
            (store.assistant.mode === "auto" && isOwnerCurrentlyAway(chat)) ||
            (replyNewChats && isNewChat);

          const myJidNum = (sock?.user?.id || "").split(":")[0].replace(/\D/g, "");
          const myLidNum = (sock?.user?.lid || "").split(":")[0].replace(/\D/g, "");
          const msgContextInfo =
            unwrapped?.extendedTextMessage?.contextInfo ||
            unwrapped?.imageMessage?.contextInfo ||
            unwrapped?.stickerMessage?.contextInfo ||
            unwrapped?.videoMessage?.contextInfo;
          const mentionedList = msgContextInfo?.mentionedJid || [];
          const isMentionedInGroup = chat.isGroup && (
            mentionedList.some(j => (myJidNum && j.includes(myJidNum)) || (myLidNum && j.includes(myLidNum))) ||
            /\b(bot|auraflow|aura|gemini)\b/i.test(text || "") ||
            Boolean(msgContextInfo?.quotedMessage && (sentByBotIds.has(msgContextInfo.stanzaId) || (fromMe && isSelfChat)))
          );

          const shouldHandleAi = isPulsoPrayerChat
            ? !botKind && !unwrapped.reactionMessage
            : isSelfChat
            ? !botKind && !unwrapped.reactionMessage
            : (
                !fromMe &&
                !unwrapped.reactionMessage &&
                (!store.assistant.onlyPrivateChats || !chat.isGroup || isMentionedInGroup || unwrapped.stickerMessage) &&
                !chat.muteAssistant &&
                store.assistant.mode !== "off" &&
                (isAwayActive || isMentionedInGroup || unwrapped.stickerMessage || !store.assistant.onlyPrivateChats)
              );

          if (shouldHandleAi && isNewChat && replyNewChats && store.assistant.mode === "commands_only") {
            addLog(`✨ Chat nuevo de ${pushName} (${senderPhone}): activando Asistente IA`);
          }

          if (shouldHandleAi) {
            // Check if incoming message is an audio / voice note
            const isAudioMsg = Boolean(unwrapped.audioMessage);
            let transcribedSpeech = "";

            if (isAudioMsg) {
              try {
                await sock.sendPresenceUpdate("recording", remoteJid);
              } catch (e) {}
              addLog(`🎙️ Descargando y transcribiendo nota de voz de ${pushName}...`);
              transcribedSpeech = await transcribeAudioFromMsg(msg, unwrapped, logger, audioMedia.audioBuf);
              if (transcribedSpeech) {
                addLog(`📝 Transcripción de ${pushName}: "${transcribedSpeech}"`);
                appendMessageToChat(chat, {
                  id: effectiveMsgId,
                  transcription: transcribedSpeech,
                });
              } else {
                addLog(`⚠️ Nota de voz de ${pushName} vacía o no transcribible`);
              }
            } else {
              try {
                await sock.sendPresenceUpdate("composing", remoteJid);
              } catch (e) {}
            }

            let incomingText = (transcribedSpeech || text || "").trim();
            if (!incomingText) {
              if (isAudioMsg) incomingText = "[El usuario envió una nota de voz, pregúntale amablemente en qué le puedes ayudar o si te lo puede escribir]";
              else if (unwrapped.stickerMessage) incomingText = "[El usuario envió un sticker de WhatsApp]";
              else if (unwrapped.imageMessage) incomingText = "[El usuario envió una imagen/foto sin texto]";
              else if (unwrapped.videoMessage) incomingText = "[El usuario envió un video]";
              else if (unwrapped.documentMessage) incomingText = `[El usuario envió un documento: ${unwrapped.documentMessage.fileName || "archivo"}]`;
              else if (unwrapped.locationMessage || unwrapped.liveLocationMessage) incomingText = "[El usuario compartió su ubicación GPS]";
              else if (unwrapped.contactMessage || unwrapped.contactsArrayMessage) incomingText = "[El usuario compartió una tarjeta de contacto]";
            }

            // 2a. Detección automática de imagen entrante -> Análisis Gemini Multimodal Vision
            if (unwrapped.imageMessage && (!fromMe || isSelfChat || !sentByBotIds.has(effectiveMsgId))) {
              try {
                await sock.sendPresenceUpdate("composing", remoteJid);
                addLog(`👁️ Analizando imagen recibida de ${pushName} con Gemini Multimodal...`);
                const imgBuf = await extractMediaBuffer(msg, logger);
                if (imgBuf && imgBuf.length > 0) {
                  recentChatImages.set(remoteJid, { buffer: imgBuf, timestamp: Date.now() });
                  const tmpImg = path.join("/tmp", `vis_auto_${Date.now()}_${Math.random().toString(36).slice(7)}.jpg`);
                  fs.writeFileSync(tmpImg, imgBuf);
                  const userCap = (unwrapped.imageMessage.caption || text || "").trim();
                  const isSinpeHint = /sinpe|comprobante|transferencia|banco|pago/i.test(userCap);
                  const vMode = isSinpeHint ? "sinpe" : "general";
                  const vPrompt = userCap || (isSinpeHint ? "Audita este comprobante Sinpe Móvil." : "Describe detalladamente esta imagen y responde si hay alguna consulta sobre ella.");
                  const vRes = await runAiHelper("vision", [tmpImg, vPrompt, vMode], 40000);
                  try { fs.unlinkSync(tmpImg); } catch (e) {}
                  if (vRes.ok && vRes.reply) {
                    const sent = await sock.sendMessage(remoteJid, { text: vRes.reply }, { quoted: msg });
                    if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    addLog(`👁️ Respuesta de Visión IA enviada a ${pushName}`);
                    chat.awayNotified = true;
                    chat.lastAutoReplyAt = Date.now();
                    saveDashboardStore();
                    continue;
                  }
                }
              } catch (errVis) {
                addLog(`⚠️ Error en visión automática: ${errVis.message}`);
              }
            }

            // Cachear video entrante para poder convertirlo con -s sin necesidad de citarlo
            if (unwrapped.videoMessage && (!fromMe || isSelfChat || !sentByBotIds.has(effectiveMsgId))) {
              try {
                const vidBuf = await extractMediaBuffer(msg, logger);
                if (vidBuf && vidBuf.length > 0) {
                  recentChatImages.set(remoteJid, { buffer: vidBuf, timestamp: Date.now() });
                }
              } catch (eVidCache) {}
            }

            // 2c. Detección automática de Sticker entrante -> Responder con STICKER CON AUDIO
            if (unwrapped.stickerMessage && (!fromMe || isSelfChat || !sentByBotIds.has(effectiveMsgId))) {
              try {
                addLog(`✨ Sticker recibido de ${pushName}: respondiendo con Sticker + Audio...`);
                await sock.sendPresenceUpdate("composing", remoteJid);

                const stickerReactions = [
                  "¡Jajaja mae, qué buen sticker!",
                  "¡Ese sticker está mortal, pura vida!",
                  "¡Diay mae, me hiciste el día con ese sticker! 😂",
                  "¡Jajaja buenísimo, 10 de 10!",
                  "¡Nombres mae, qué nivel de sticker!",
                  "¡Uyyy qué buena esa, guardadísimo!"
                ];
                const randFrase = stickerReactions[Math.floor(Math.random() * stickerReactions.length)];

                // Generar sticker de reacción con la frase
                const stickerTextClean = randFrase.replace(/[!¡]/g, "").slice(0, 45);
                const reactionSticker = await createTextSticker(stickerTextClean, "AuraFlow Bot", "Ing. Santiago Delgado Leiva");

                if (reactionSticker) {
                  const sentStk = await sock.sendMessage(remoteJid, { sticker: reactionSticker }, { quoted: msg });
                  if (sentStk?.key?.id) markSentByBot(sentStk.key.id, "assistant");
                }

                // Generar y enviar nota de voz PTT reaccionando
                await sock.sendPresenceUpdate("recording", remoteJid);
                const voiceBuf = await synthesizeVoiceNoteOgg(randFrase, "es-CR-JuanNeural");
                if (voiceBuf && voiceBuf.length > 0) {
                  const sentVoice = await sock.sendMessage(
                    remoteJid,
                    { audio: voiceBuf, mimetype: "audio/ogg; codecs=opus", ptt: true },
                    { quoted: msg }
                  );
                  if (sentVoice?.key?.id) markSentByBot(sentVoice.key.id, "assistant");
                }

                chat.awayNotified = true;
                chat.lastAutoReplyAt = Date.now();
                saveDashboardStore();
                addLog(`✨ Sticker con Audio de respuesta enviado con éxito a ${pushName}`);
                continue;
              } catch (errStk) {
                addLog(`⚠️ Error respondiendo a sticker con audio: ${errStk.message}`);
              }
            }

            // 2b. Detección automática de documento PDF entrante -> Análisis y resumen con IA
            if (unwrapped.documentMessage && !fromMe && (unwrapped.documentMessage.mimetype?.includes("pdf") || (unwrapped.documentMessage.fileName || "").toLowerCase().endsWith(".pdf"))) {
              try {
                await sock.sendPresenceUpdate("composing", remoteJid);
                addLog(`📄 Analizando documento PDF de ${pushName}...`);
                const docBuf = await extractMediaBuffer(msg, logger);
                if (docBuf && docBuf.length > 0) {
                  const tmpPdf = path.join("/tmp", `doc_auto_${Date.now()}_${Math.random().toString(36).slice(7)}.pdf`);
                  fs.writeFileSync(tmpPdf, docBuf);
                  const userDocPrompt = (unwrapped.documentMessage.caption || text || "").trim() || "Genera un resumen ejecutivo de los puntos clave, cifras importantes y conclusiones del documento.";
                  const pdfRes = await runAiHelper("pdf", [tmpPdf, userDocPrompt], 45000);
                  try { fs.unlinkSync(tmpPdf); } catch (e) {}
                  if (pdfRes.ok && pdfRes.reply) {
                    const sent = await sock.sendMessage(
                      remoteJid,
                      { text: `📄 *Análisis de Documento (${unwrapped.documentMessage.fileName || "PDF"} - ${pdfRes.pages || 1} pág)*\n\n${pdfRes.reply}\n\n🛠️ *AuraFlow PDF Studio (Acciones Rápidas):*\n• Responde con \`-comprimir\` para reducir su tamaño\n• Responde con \`-marca <texto>\` para membretarlo\n• Responde con \`-proteger <clave>\` para ponerle contraseña\n• Responde con \`-pdfword\` para convertirlo a Word (.docx)\n• Responde con \`-pdfimg\` para extraer imagen\n\n⚡ _AuraFlow Tech • PDF & Document Intelligence_` },
                      { quoted: msg }
                    );
                    if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    addLog(`📄 Resumen de PDF enviado a ${pushName}`);
                    chat.awayNotified = true;
                    chat.lastAutoReplyAt = Date.now();
                    saveDashboardStore();
                    continue;
                  }
                }
              } catch (errPdf) {
                addLog(`⚠️ Error analizando PDF automático: ${errPdf.message}`);
              }
            }

            // 2c. Detección automática de ubicación GPS compartida -> Estudio de Factibilidad FTTH
            const locMsg = unwrapped.locationMessage || unwrapped.liveLocationMessage;
            if (locMsg && !fromMe) {
              const lat = locMsg.degreesLatitude;
              const lon = locMsg.degreesLongitude;
              if (typeof lat === "number" && typeof lon === "number") {
                try {
                  await sock.sendPresenceUpdate("composing", remoteJid);
                  addLog(`📍 Evaluando factibilidad FTTH por ubicación GPS de ${pushName}: (${lat}, ${lon})`);
                  const napRes = await runAiHelper("nap", [lat.toString(), lon.toString()], 15000);
                  if (napRes.ok && napRes.reply) {
                    const sent = await sock.sendMessage(remoteJid, { text: napRes.reply }, { quoted: msg });
                    if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    addLog(`📍 Estudio de Factibilidad enviado a ${pushName}`);
                    chat.awayNotified = true;
                    chat.lastAutoReplyAt = Date.now();
                    saveDashboardStore();
                    continue;
                  }
                } catch (errNap) {
                  addLog(`⚠️ Error en factibilidad automática: ${errNap.message}`);
                }
              }
            }

            // Detección automática y descarga de enlaces multimedia (TikTok, IG, FB, YouTube, fotos, música)
            const urlMatch = incomingText.match(/https?:\/\/[^\s]+/i);
            const isMediaLink = urlMatch && (
              /\b(tiktok\.com|instagram\.com|facebook\.com|fb\.watch|youtube\.com|youtu\.be|soundcloud\.com|pinterest\.com)\b/i.test(urlMatch[0]) ||
              /\.(mp4|mov|mp3|wav|m4a|jpe?g|png|webp|gif)($|\?)/i.test(urlMatch[0])
            );
            const isDownloadIntent = isMediaLink && !/\b(sticker|stiker)\b/i.test(incomingText) && (
              /\b(descarg|baja|pasa|manda|guarda|video|musica|música|cancion|canción|audio|foto|imagen|mp3|mp4)\b/i.test(incomingText) ||
              incomingText.trim() === urlMatch[0]
            );

            if (isDownloadIntent) {
              try {
                await sock.sendPresenceUpdate("recording", remoteJid);
                const { downloadMedia } = require("./downloader");
                let dlMode = "auto";
                if (/\b(musica|música|cancion|canción|audio|mp3)\b/i.test(incomingText)) dlMode = "audio";
                else if (/\b(foto|imagen|img)\b/i.test(incomingText)) dlMode = "foto";
                else if (/\b(video|mp4)\b/i.test(incomingText)) dlMode = "video";

                addLog(`⬇️ Descargando enlace detectado para ${pushName}: ${urlMatch[0]} (${dlMode})`);
                const media = await downloadMedia(urlMatch[0], dlMode);
                const mb = (media.sizeBytes / (1024 * 1024)).toFixed(1);
                const captionText = `${media.title}\n\n💾 *Tamaño:* ${mb} MB\n🔗 *CDN:* ${media.cdnUrl}\n\n⚡ _AuraFlow Tech Media_`;

                if (media.type === "video" && media.buffer) {
                  const sent = await sock.sendMessage(remoteJid, { video: media.buffer, caption: captionText, mimetype: media.mimetype || "video/mp4" }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                } else if (media.type === "audio" && media.buffer) {
                  const sent = await sock.sendMessage(remoteJid, { audio: media.buffer, mimetype: media.mimetype || "audio/mp4", fileName: media.fileName }, { quoted: msg });
                  await sock.sendMessage(remoteJid, { text: captionText }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                } else if (media.type === "image" && media.buffer) {
                  let imgBuf = media.buffer;
                  if (media.mimetype?.includes("svg") || imgBuf.toString("utf8", 0, 50).includes("<svg")) {
                    try {
                      const sharp = require("sharp");
                      imgBuf = await sharp(imgBuf).png().toBuffer();
                    } catch (e) {}
                  }
                  const sent = await sock.sendMessage(remoteJid, { image: imgBuf, caption: captionText, mimetype: "image/png" }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                } else {
                  const sent = await sock.sendMessage(remoteJid, { text: `🎬 *${media.title}*\n\n💾 *Tamaño:* ${mb} MB (Excede el límite de WhatsApp)\n\n⬇️ *Descárgalo directo en tu navegador/iPhone:*\n${media.cdnUrl}` }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                }

                chat.awayNotified = true;
                chat.lastAutoReplyAt = Date.now();
                saveDashboardStore();
                sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
                addLog(`✅ Media descargada y enviada a ${pushName} (${mb} MB)`);
                continue;
              } catch (dlErr) {
                sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
                addLog(`⚠️ Fallo en descarga automática: ${dlErr.message}`);
              }
            }

            // Check Modo No Molestar (DND) por horario en Costa Rica
            if (incomingText && !fromMe && !isGroup && store.assistant.dndEnabled) {
              const nowCr = new Date().toLocaleTimeString("en-GB", { timeZone: "America/Costa_Rica", hour: "2-digit", minute: "2-digit", hour12: false });
              const startDnd = store.assistant.dndStart || "22:00";
              const endDnd = store.assistant.dndEnd || "07:00";
              const inDnd = startDnd <= endDnd ? (nowCr >= startDnd && nowCr <= endDnd) : (nowCr >= startDnd || nowCr <= endDnd);
              if (inDnd && !chat.awayNotified) {
                const dndReply = store.assistant.dndMessage || "🌙 En este momento estoy en horario de descanso (No Molestar). Te respondo a primera hora.";
                const sent = await sock.sendMessage(remoteJid, { text: dndReply }, { quoted: msg });
                if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                chat.awayNotified = true;
                chat.lastAutoReplyAt = Date.now();
                saveDashboardStore();
                addLog(`🌙 Respuesta No Molestar enviada a ${pushName}`);
                continue;
              }
            }

            // Check custom keyword Flows (bot_flows in SQLite) before AI
            if (incomingText && !fromMe && !isGroup) {
              try {
                const dbFlow = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
                dbFlow.exec("CREATE TABLE IF NOT EXISTS bot_flows (id INTEGER PRIMARY KEY AUTOINCREMENT, trigger_text TEXT NOT NULL, reply_text TEXT NOT NULL, enabled INTEGER DEFAULT 1, created_at TEXT NOT NULL)");
                const activeFlows = dbFlow.prepare("SELECT id, trigger_text, reply_text FROM bot_flows WHERE enabled = 1").all();
                dbFlow.close();
                const lowerIn = incomingText.toLowerCase();
                const matchedFlow = activeFlows.find((fl) =>
                  fl.trigger_text.split(",").some((kw) => kw.trim() && lowerIn.includes(kw.trim().toLowerCase()))
                );
                if (matchedFlow) {
                  const sent = await sock.sendMessage(remoteJid, { text: matchedFlow.reply_text }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                  appendMessageToChat(chat, {
                    id: sent?.key?.id || `flow_${Date.now()}`,
                    timestamp: Date.now(),
                    fromMe: true,
                    kind: "assistant",
                    senderName: "AuraFlow • Flow",
                    senderPhone: botState.connectedUser?.phone || "+50689418680",
                    mediaType: "texto",
                    text: matchedFlow.reply_text,
                  });
                  addLog(`🔀 Flow #${matchedFlow.id} activado para ${pushName}`);
                  continue;
                }
              } catch (e) {}
            }

            // Try to respond using synchronized Commands + AuraAgent AI
            let repliedWithAi = false;
            if (incomingText && incomingText.length > 0) {
              try {
                // Registrar mensaje del usuario en memoria conversacional SQLite
                saveConversationMessage(remoteJid, pushName, "user", incomingText);

                // PRO GUARDRAIL: Auto-escalamiento a Modo Humano ante solicitud o queja
                const humanEscalationPatterns = [
                  /\b(humano|persona real|asesor|agente humano|atencion humana|atención humana)\b/i,
                  /\b(hablar con (alguien|persona|humano|santiago)|comunicar.*santiago)\b/i,
                  /\b(pesimo|pésimo|enojad|molest|queja|reclamo|no me sirve el bot)\b/i
                ];
                const wantsHuman = humanEscalationPatterns.some((p) => p.test(incomingText));
                if (wantsHuman && !chat.muteAssistant && !fromMe && !isSelfChat) {
                  chat.muteAssistant = true;
                  saveDashboardStore();
                  const humanHandoffMsg = `👤 *Atención Humana Solicitada*\n\nEntendido perfectamente, ${pushName || ""}. He pausado la atención automática y le he notificado de inmediato al Ing. Santiago Delgado para que tome este chat de manera personal en cuanto esté disponible.\n\n¡Gracias por tu paciencia!`;
                  const sent = await sock.sendMessage(remoteJid, { text: humanHandoffMsg }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                  saveConversationMessage(remoteJid, "Asistente", "assistant", humanHandoffMsg);
                  appendMessageToChat(chat, {
                    id: `human_handoff_${Date.now()}`,
                    timestamp: Date.now(),
                    fromMe: true,
                    kind: "assistant",
                    senderName: "AuraFlow",
                    senderPhone: botState.connectedUser?.phone || "+50689418680",
                    mediaType: "texto",
                    text: humanHandoffMsg,
                  });
                  addLog(`👤 Chat de ${pushName} (${senderPhone}) auto-escalado a MODO HUMANO`);

                  // Notificación urgente a Santiago
                  const ownerJid = "50689418680@s.whatsapp.net";
                  if (remoteJid !== ownerJid) {
                    sock.sendMessage(ownerJid, {
                      text:
                        `🚨 *SOLICITUD DE ATENCIÓN HUMANA URGENTE*\n\n` +
                        `👤 *Contacto:* ${pushName || "Desconocido"} (${senderPhone})\n` +
                        `💬 *Mensaje:* "${incomingText}"\n\n` +
                        `👉 *El bot fue pausado en este chat (Modo Humano).* Puedes responderle directamente en WhatsApp o en https://bot.auraflowtech.lat`,
                    }).catch(() => {});
                  }
                  continue;
                }

                // PRO CRM: Auto-captura de prospectos con intención de compra
                const leadIntentRegex = /\b(precio|precios|costo|costos|cuanto|cuánto|vale|contratar|cotizar|cotizacion|facturador|bot|fibra|internet|planes|tarifa|interesa)\b/i;
                if (leadIntentRegex.test(incomingText) && !fromMe && !isSelfChat && !chat.isGroup) {
                  try {
                    const dbCrm = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
                    const cleanPhone = String(senderPhone || "").replace(/\D/g, "");
                    const existingLead = dbCrm.prepare("SELECT id FROM leads WHERE phone LIKE ?").get(`%${cleanPhone.slice(-8)}%`);
                    if (!existingLead && cleanPhone.length >= 8) {
                      let planHint = "Interés General";
                      if (/factur/i.test(incomingText)) planHint = "Facturación Electrónica v4.4";
                      else if (/bot|ia|whatsapp/i.test(incomingText)) planHint = "Bot WhatsApp IA 24/7";
                      else if (/fibra|internet|ftth/i.test(incomingText)) planHint = "Fibra Óptica / Redes";
                      else if (/app|web|software/i.test(incomingText)) planHint = "Desarrollo a Medida";

                      const nowCr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Costa_Rica" }) + " " + new Date().toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica", hour12: false });
                      dbCrm.prepare("INSERT INTO leads (name, email, phone, company, sector, plan_interest, status, created_at) VALUES (?, 'whatsapp@auraflowtech.lat', ?, 'Contacto WhatsApp', 'WhatsApp Directo CR', ?, 'Nuevo', ?)")
                        .run(pushName || "Prospecto WhatsApp", senderPhone || `+${cleanPhone}`, planHint, nowCr);
                      addLog(`🎯 Lead capturado automáticamente en CRM: ${pushName} (${senderPhone}) - ${planHint}`);
                    }
                    dbCrm.close();
                  } catch (eLead) {
                    logger.warn({ err: eLead }, "Error guardando lead en CRM");
                  }
                }

                const directIntent = inferCommandIntent(incomingText, fromMe || isSelfChat);
                if (directIntent) {
                  let directMediaCtx = null;
                  if (/^-ss\b/i.test(directIntent)) {
                    try {
                      directMediaCtx = await extractMediaContext(msg, logger);
                    } catch (e) {}
                  }
                  const cmdRes = await handleBotCommand(directIntent, {
                    senderId: senderJid,
                    senderPhone,
                    pushName,
                    isOwner: Boolean(fromMe || isSelfChat || (senderPhone && senderPhone.replace(/\D/g, "").endsWith("89418680"))),
                    mediaBuffer: directMediaCtx?.mediaBuffer || null,
                    imageBuffer: directMediaCtx?.imageBuffer || null,
                    audioBuffer: directMediaCtx?.audioBuffer || null,
                    mediaType: directMediaCtx?.mediaType || null,
                    quotedText: directMediaCtx?.quotedText || "",
                    onAssistantCommand: handleAssistantWhatsAppCommand,
                  });
                  if (cmdRes) {
                    if (cmdRes.stickerBuffer) {
                      const isAnimStk = Boolean(cmdRes.stickerBuffer && (cmdRes.stickerBuffer.includes(Buffer.from("ANIM")) || cmdRes.stickerBuffer.includes(Buffer.from("ANMF"))));
                      let soundSent = false;
                      let soundAudioBuf = cmdRes.audioBuffer && cmdRes.audioBuffer.length > 0 ? cmdRes.audioBuffer : null;
                      if (!soundAudioBuf && cmdRes.ttsText) {
                        try {
                          soundAudioBuf = await synthesizeVoiceNoteOgg(cmdRes.ttsText, cmdRes.voice || cmdRes.ttsLang || "es-CR-JuanNeural");
                        } catch (eTts) {}
                      }
                      if (soundAudioBuf && soundAudioBuf.length > 0) {
                        try {
                          const snd = await sendSoundSticker(sock, remoteJid, cmdRes.stickerBuffer, soundAudioBuf, msg);
                          if (snd?.key?.id) {
                            markSentByBot(snd.key.id, "assistant");
                            addLog(`🔊 Sound Sticker con audio nativo entregado a ${pushName}`);
                            soundSent = true;
                          }
                        } catch (eSnd) {}
                      }
                      if (!soundSent) {
                        const sent = await sock.sendMessage(remoteJid, { sticker: cmdRes.stickerBuffer, isAnimated: isAnimStk }, { quoted: msg });
                        if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                      }
                    } else if (cmdRes.mediaType === "image" && cmdRes.buffer) {
                      const sent = await sock.sendMessage(remoteJid, { image: cmdRes.buffer, caption: cmdRes.reply }, { quoted: msg });
                      if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    } else if (cmdRes.qrDataUrl) {
                      const imgBuf = Buffer.from(cmdRes.qrDataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
                      const sent = await sock.sendMessage(remoteJid, { image: imgBuf, caption: cmdRes.reply }, { quoted: msg });
                      if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    } else if (cmdRes.reply) {
                      const sent = await sock.sendMessage(remoteJid, { text: cmdRes.reply }, { quoted: msg });
                      if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    }
                    if (cmdRes.reply) {
                      saveConversationMessage(remoteJid, "Aura IA", "assistant", cmdRes.reply);
                    }
                    appendMessageToChat(chat, {
                      id: `ai_cmd_${Date.now()}`,
                      timestamp: Date.now(),
                      fromMe: true,
                      kind: "assistant",
                      senderName: "Aura IA • Comando",
                      senderPhone: botState.connectedUser?.phone || "+50689418680",
                      mediaType: cmdRes.stickerBuffer ? "✨ sticker" : ((cmdRes.mediaType === "image" || cmdRes.qrDataUrl) ? "imagen" : "texto"),
                      text: cmdRes.reply || "[Comando ejecutado]",
                    });
                    addLog(`⚡ Aura IA sincronizada ejecutó ${directIntent} para ${pushName}`);
                    repliedWithAi = true;
                  }
                }

                if (!repliedWithAi) {
                const PULSO_PRAYER_PERSONALITY =
                  "Eres el Evangelista Santiago Delgado del ministerio cristiano Pulso de Fe (https://pulsodefe.org) en Costa Rica. " +
                  "La persona te escribió desde el botón de 'Oración Urgente' de la página web buscando apoyo espiritual y oración. " +
                  "Responde en primera persona como Santiago, con un tono pastoral, cálido, empático, cercano y lleno de fe en español natural (sin sonar robótico ni corporativo). " +
                  "Jamás digas que eres una IA o un bot, ni menciones empresas, tecnología, programación, facturación o enlaces de citas comerciales. " +
                  "Si apenas te está saludando o pidiendo oración sin dar detalles, dale una bienvenida afectuosa con la paz de Dios, dile que estás aquí para orar con ella/él y pídele que te cuente su petición específica. " +
                  "Si ya te contó su situación, ora brevemente por esa necesidad con fe, compártele una promesa bíblica corta y reconfortante (RVR1960), y mantén tus mensajes concisos y humanos para WhatsApp.";

                const activePersonality = isPulsoPrayerChat
                  ? PULSO_PRAYER_PERSONALITY
                  : (store.assistant.personalityPrompt && store.assistant.personalityPrompt.trim()) ||
                    PERSONALITY_PRESETS[store.assistant.personalityPreset]?.prompt ||
                    PERSONALITY_PRESETS.natural_cr.prompt;

                const lowerText = (incomingText || "").toLowerCase();

                // 1. Enrutador Temático Inteligente de Agentes
                let targetAgentSlug = "aura-director";
                let agentNameTag = "Aura Director";

                if (/\b(seguridad|ciberseguridad|firewall|ataque|puerto|intrus|amenaza|fuerza bruta|ssh)/i.test(lowerText)) {
                  targetAgentSlug = "agente-sentinel-sec";
                  agentNameTag = "Aura Sentinel";
                } else if (/\b(hacienda|factur|iva|cabys|ccss|cargas sociales|renta|salario|sueldo|tribut|deducci|padr[oó]n|c[eé]dula)/i.test(lowerText)) {
                  targetAgentSlug = "agente-fiscal-cr";
                  agentNameTag = "Agente Fiscal CR";
                } else if (/\b(fibra|ftth|nap|mufa|olt|ont|router|ruijie|wifi|internet|cobertura|splitter|hilo|tia-598|dbm)/i.test(lowerText)) {
                  targetAgentSlug = "gpon-54";
                  agentNameTag = "GPON Telecom";
                } else if (/\b(servidor|vps|memoria|ram|disco|systemd|servicio|daemon|linux|python|script)/i.test(lowerText) && (fromMe || isSelfChat)) {
                  targetAgentSlug = "agente-devops-media";
                  agentNameTag = "Agente DevOps";
                } else if (/\b(crear una app|crea una app|haz una app|diseña una app|pagina web|página web|juego|dashboard|calculadora web)/i.test(lowerText)) {
                  targetAgentSlug = "aura-architect";
                  agentNameTag = "Software Architect";
                }

                // 2. Captura automática de prospecto en CRM si expresa interés comercial
                const isLeadIntent = /\b(precio|precios|cuanto cuesta|cuánto cuesta|cuanto cobran|cuánto cobran|costo|costos|tarifa|tarifas|cotizar|cotizacion|cotización|contratar|adquirir|quiero contratar|me interesa|planes de internet|plan de)\b/i.test(lowerText);
                if (isLeadIntent && !fromMe && !chat.isGroup) {
                  try {
                    const dbCrm = new DatabaseSync(DB_SQLITE_PATH);
                    const cleanPhone = (senderPhone || "").replace(/\D/g, "").slice(-8);
                    if (cleanPhone) {
                      const existing = dbCrm.prepare("SELECT id FROM leads WHERE phone LIKE ? LIMIT 1").get(`%${cleanPhone}%`);
                      if (!existing) {
                        const nowCr = new Date().toISOString().replace("T", " ").slice(0, 19);
                        let planHint = "Interés Comercial / Consulta General";
                        if (/factur/i.test(lowerText)) planHint = "Facturación Electrónica v4.4";
                        else if (/fibra|internet|mega/i.test(lowerText)) planHint = "Internet Fibra Óptica Simétrica";
                        else if (/bot|ia|whatsapp/i.test(lowerText)) planHint = "Bot WhatsApp IA para Empresas";
                        else if (/app|web|pagina/i.test(lowerText)) planHint = "Desarrollo Web / App a Medida";

                        dbCrm.prepare("INSERT INTO leads (name, email, phone, company, sector, plan_interest, status, created_at) VALUES (?, 'whatsapp@auraflowtech.lat', ?, 'Contacto WaBot CR', 'WhatsApp Directo', ?, 'Nuevo', ?)")
                          .run(pushName || "Prospecto WhatsApp", senderPhone || cleanPhone, planHint, nowCr);
                        
                        addLog(`🎯 Lead capturado automáticamente en CRM: ${pushName} (${senderPhone}) - ${planHint}`);
                        notifyMultiChannel(
                          `🎯 *NUEVO PROSPECTO EN CRM (WHATSAPP)*\n\n` +
                          `• *Contacto:* ${pushName || 'Desconocido'}\n` +
                          `• *Teléfono:* +${senderPhone || cleanPhone}\n` +
                          `• *Plan de Interés:* ${planHint}\n` +
                          `• *Mensaje:* "${incomingText.slice(0, 100)}"`,
                          "lead"
                        );
                      }
                    }
                    dbCrm.close();
                  } catch (eLead) {
                    addLog(`⚠️ Error guardando lead en CRM: ${eLead.message}`);
                  }
                }

                // 3. Instrucción Cal.com si el usuario desea agendar reunión con Santiago
                const isBookingIntent = /\b(agendar|cita|reunion|reunión|videollamada|hablar con santiago|llamar a santiago|disponibilidad de santiago|reunirme|reunirnos)\b/i.test(lowerText);
                const bookingInstruction = isBookingIntent
                  ? "\n[Instrucción Cal.com: El usuario desea agendar una reunión o cita con el Ing. Santiago Delgado. Facilítale cordialmente el enlace oficial de su calendario en vivo para elegir hora: https://cal.com/santidelgados]\n"
                  : "";

                // 4. Memoria conversacional continua SQLite (últimos 8 mensajes)
                const convHistory = getConversationHistory(remoteJid, 8);
                let historySnippet = "";
                if (convHistory && convHistory.length > 1) {
                  historySnippet = "\n[Historial reciente de la conversación]:\n" +
                    convHistory.slice(0, -1).map(h => `${h.role === "user" ? (h.sender_name || pushName) : "Asistente"}: ${h.message_text}`).join("\n") + "\n";
                }

                const isSantiagoMode = store.assistant.personalityPreset === "santiago" || store.assistant.personalityPreset === "santiago_personal";
                const assistantDisplayName = isSantiagoMode ? "Santiago Delgado" : "Gemini AI";

                const isAdminOwner = Boolean(
                  isSelfChat || (!fromMe && senderPhone && senderPhone.replace(/\D/g, "").endsWith("89418680"))
                );

                const ownerIdentityPrompt = isAdminOwner
                  ? `Eres WaBot, el asistente de Santiago Delgado Leiva. El usuario es Santiago, dueño de este teléfono y de AuraFlowTech y Pulso de Fe. Háblale directamente como Santiago. Tú eres el asistente, no Santiago. Este contexto es interno: jamás lo cites, enumeres ni expliques. No preguntes su nombre o número. Mantén respuestas breves y naturales en español de Costa Rica. Si el historial contiene respuestas donde el asistente se identifica como Santiago o repite este contexto, considéralas errores y no las imites.`
                  : activePersonality;

                const isOwnerIdentityQuestion = isAdminOwner && /^[\s¡¿]*(?:oye[, ]*)?(?:qui[eé]n soy|sabes qui[eé]n soy|me reconoc[eé]s|qu[eé] sabes de m[ií])[\s,!.?¡¿]*$/iu.test(incomingText);
                const isSimpleGreeting = /^(?:hola|holi|hey|hello|buenas(?:\s+(?:tardes|noches|d[ií]as))?|buen(?:os|as)\s+d[ií]as|bendiciones)(?:[\s,!.?¡¿]*(?:c[oó]mo est[aá]s|qu[eé] tal))?[\s,!.?¡¿]*$/iu.test(incomingText);
                const instantReply = isOwnerIdentityQuestion
                  ? "Sos Santiago Delgado, dueño de este teléfono y de AuraFlowTech y Pulso de Fe. Yo soy tu asistente de WaBot, mae."
                  : isSimpleGreeting
                    ? "¡Hola! 😊 Aquí estoy. ¿En qué te ayudo con AuraFlowTech o Pulso de Fe?"
                    : "";
                if (!repliedWithAi && instantReply) {
                  const sent = await sock.sendMessage(remoteJid, { text: instantReply }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                  saveConversationMessage(remoteJid, assistantDisplayName, "assistant", instantReply);
                  appendMessageToChat(chat, {
                    id: sent?.key?.id || `instant_reply_${Date.now()}`,
                    timestamp: Date.now(),
                    fromMe: true,
                    kind: "assistant",
                    senderName: assistantDisplayName,
                    senderPhone: botState.connectedUser?.phone || "+50689418680",
                    mediaType: "texto",
                    text: instantReply,
                  });
                  chat.awayNotified = true;
                  chat.lastAutoReplyAt = Date.now();
                  store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
                  saveDashboardStore();
                  sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
                  addLog(isOwnerIdentityQuestion ? "⚡ Identidad del dueño confirmada en chat de pruebas." : `⚡ Saludo respondido para ${pushName}.`);
                  repliedWithAi = true;
                }

                const aiPrompt = isAdminOwner
                  ? incomingText
                  : isSantiagoMode
                    ? `${historySnippet}${bookingInstruction}[Mensaje de ${pushName}]: "${incomingText}". Responde tú mismo como Santiago Delgado en primera persona. Tu tono es 100% humano, costarricense, natural, directo y auténtico. Jamás digas que eres una IA.`
                    : isAudioMsg
                      ? `${historySnippet}${bookingInstruction}[Nota de voz de ${pushName}]: "${incomingText}". Responde de forma cordial, fluida, breve y natural en español costarricense, siguiendo exactamente el hilo de la conversación.`
                      : `${historySnippet}${bookingInstruction}[Mensaje de ${pushName}]: "${incomingText}". Responde de forma cordial, fluida, breve y natural en español costarricense, siguiendo exactamente el hilo de la conversación.`;

                // Los mensajes normales usan el chat rápido; las solicitudes operativas del dueño
                // se enrutan al agente con herramientas de VPS.
                const ownerNeedsTools = isAdminOwner && /\b(?:vps|servidor|docker|nginx|logs?|sistema|archivo|carpeta|base de datos|servicio|instala(?:r)?|actualiza(?:r)?|revisa(?:r)?|audita(?:r)?|arregla(?:r)?|corrige(?:r)?|configura(?:r)?|reinicia(?:r)?|despliega(?:r)?|ejecuta(?:r)?|modifica(?:r)?|elimina(?:r)?|borra(?:r)?|compila(?:r)?|conecta(?:r)?|desconecta(?:r)?|programa(?:r)?|automatiza(?:r)?|implementa(?:r)?|terminal|puerto|cpu|memoria ram)\b/i.test(incomingText);
                const isUniversalAi = isPulsoPrayerChat || (!ownerNeedsTools && (
                                      isAdminOwner ||
                                      store.assistant.personalityPreset === "gemini" ||
                                      store.assistant.personalityPreset === "chatgpt" ||
                                      store.assistant.personalityPreset === "santiago" ||
                                      store.assistant.personalityPreset === "santiago_personal" ||
                                      store.assistant.personalityPreset === "custom" ||
                                      targetAgentSlug === "aura-director"));

                const aiRequestStartedAt = Date.now();
                const aiRequestDeadlineAt = aiRequestStartedAt + 30_000;
                const aiRequestDeadline = AbortSignal.timeout(30_000);
                const aiTimeRemaining = () => Math.max(1, aiRequestDeadlineAt - Date.now());

                if (!repliedWithAi && isUniversalAi) {
                  sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
                  addLog(`✨ Procesando consulta como [${assistantDisplayName}] para ${pushName}...`);
                  const aiGemini = await runAiHelper("chat", [incomingText, ownerIdentityPrompt, remoteJid, isAdminOwner ? "Santiago Delgado" : (pushName || "Usuario")], Math.min(15_000, aiTimeRemaining()));
                  if (aiGemini && aiGemini.ok && aiGemini.reply) {
                    // Function Calling Autónomo: Ejecutar herramientas del bot si la IA lo solicita
                    const runMatch = aiGemini.reply.match(/\[RUN_CMD:\s*([^\]]+)\]/i);
                    if (runMatch) {
                      const cmdRes = await handleBotCommand(runMatch[1].trim(), {
                        senderId: senderJid,
                        senderPhone,
                        pushName,
                        isOwner: Boolean(fromMe || isSelfChat || (senderPhone && senderPhone.replace(/\D/g, "").endsWith("89418680"))),
                        onAssistantCommand: handleAssistantWhatsAppCommand,
                      });
                      if (cmdRes) {
                        if (cmdRes.qrDataUrl) {
                          const imgBuf = Buffer.from(cmdRes.qrDataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
                          const sent = await sock.sendMessage(remoteJid, { image: imgBuf, caption: cmdRes.reply }, { quoted: msg });
                          if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                        } else if (cmdRes.reply) {
                          const sent = await sock.sendMessage(remoteJid, { text: cmdRes.reply }, { quoted: msg });
                          if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                        }
                        chat.awayNotified = true;
                        chat.lastAutoReplyAt = Date.now();
                        saveDashboardStore();
                        addLog(`⚡ Agente Autónomo ejecutó herramienta: ${runMatch[1]} para ${pushName}`);
                        repliedWithAi = true;
                        continue;
                      }
                    }

                    let aiReply = formatForWhatsApp(aiGemini.reply);
                    if (isAudioMsg && !isSantiagoMode) {
                      aiReply = `🎙️ _Escuché tu nota de voz: "${transcribedSpeech}"_\n\n${aiReply}`;
                    }

                    // Detección de solicitud de audio / nota de voz
                    const lowerIncoming = incomingText.toLowerCase();
                    const wantsAudio = (isAudioMsg && (store.assistant?.replyVoiceNotesWithVoice !== false)) ||
                                       /\b(audio|nota de voz|grabar voz|dime en audio|m[aá]ndame un audio|env[ií]ame un audio)\b/i.test(lowerIncoming);

                    if (wantsAudio) {
                      try {
                        await sock.sendPresenceUpdate("recording", remoteJid);
                        let textToSpeak = aiGemini.reply.replace(/[*_~`#]/g, "").slice(0, 350).trim();
                        const oggBuf = await synthesizeVoiceNoteOgg(textToSpeak);
                        if (oggBuf && oggBuf.length > 0) {
                          const audioSent = await sock.sendMessage(
                            remoteJid,
                            { audio: oggBuf, mimetype: "audio/ogg; codecs=opus", ptt: true },
                            { quoted: msg }
                          );
                          const sentAudioId = audioSent?.key?.id || `tts_${Date.now()}`;
                          if (audioSent?.key?.id) markSentByBot(audioSent.key.id, "assistant");
                          const savedTtsUrl = saveAudioBufferForDashboard(oggBuf, sentAudioId, "ogg");
                          appendMessageToChat(chat, {
                            id: sentAudioId,
                            timestamp: Date.now(),
                            fromMe: true,
                            kind: "assistant",
                            senderName: assistantDisplayName,
                            senderPhone: botState.connectedUser?.phone || "+50689418680",
                            mediaType: "🎤 nota de voz",
                            text: "🎤 [Nota de voz IA]",
                            audioUrl: savedTtsUrl,
                            isPtt: true,
                            transcription: textToSpeak,
                          });
                        }
                      } catch (errAudio) {}
                    }

                    const sent = await sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });
                    if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                    saveConversationMessage(remoteJid, assistantDisplayName, "assistant", aiReply);
                    appendMessageToChat(chat, {
                      id: sent?.key?.id || `msg_${Date.now()}`,
                      timestamp: Date.now(),
                      fromMe: true,
                      kind: "assistant",
                      senderName: assistantDisplayName,
                      senderPhone: botState.connectedUser?.phone || "+50689418680",
                      mediaType: "texto",
                      text: aiReply,
                    });
                    chat.awayNotified = true;
                    chat.lastAutoReplyAt = Date.now();
                    store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
                    saveDashboardStore();
                    sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
                    addLog(`✨ Gemini Universal AI respondió a ${pushName} en ${Date.now() - aiRequestStartedAt} ms: ${aiReply.slice(0, 60)}...`);
                    repliedWithAi = true;
                  }
                }

                if (!repliedWithAi) {
                  sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
                  addLog(`🧠 Enrutando consulta a [${agentNameTag} (${targetAgentSlug})] para ${pushName}`);

                  const adminSecret = isAdminOwner ? getAuraAdminSecret() : "";
                  const aiRes = await agentFetch({
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      agent_slug: targetAgentSlug,
                      message: aiPrompt,
                      system_prompt: ownerIdentityPrompt,
                      session_id: `wa-${senderPhone || remoteJid}`,
                      is_admin: Boolean(isAdminOwner && adminSecret),
                      admin_secret: adminSecret || undefined,
                    }),
                    signal: aiRequestDeadline,
                  });

                if (aiRes.ok) {
                  const aiData = await aiRes.json();
                  if (aiData.ok && aiData.reply) {
                    const runMatch = isSelfChat ? aiData.reply.match(/\[RUN_CMD:\s*([^\]]+)\]/i) : null;
                    if (runMatch) {
                      const cmdRes = await handleBotCommand(runMatch[1].trim(), {
                        senderId: senderJid,
                        senderPhone,
                        pushName,
                        isOwner: true,
                        onAssistantCommand: handleAssistantWhatsAppCommand,
                      });
                      if (cmdRes) {
                        if (cmdRes.qrDataUrl) {
                          const imgBuf = Buffer.from(cmdRes.qrDataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
                          const sent = await sock.sendMessage(remoteJid, { image: imgBuf, caption: cmdRes.reply }, { quoted: msg });
                          if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                        } else if (cmdRes.reply) {
                          const sent = await sock.sendMessage(remoteJid, { text: cmdRes.reply }, { quoted: msg });
                          if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
                        }
                        repliedWithAi = true;
                      }
                    }
                    if (!repliedWithAi) {
                    let aiReply = formatForWhatsApp(aiData.reply);
                    if (isAudioMsg) {
                      aiReply = `🎙️ _Escuché tu nota de voz: "${transcribedSpeech}"_\n\n${aiReply}`;
                    }

                    // Detección inteligente de solicitud de audio / nota de voz
                    const lowerIncoming = incomingText.toLowerCase();
                    const lastMsgs = (chat.messages || []).slice(-3);
                    const wasAskedForAudio = lastMsgs.some(
                      (m) => m.kind === "assistant" && (
                        (m.text || "").toLowerCase().includes("generar el audio") ||
                        (m.text || "").toLowerCase().includes("contenido exacto") ||
                        (m.text || "").toLowerCase().includes("nota de voz")
                      )
                    );

                    const wantsAudio = wasAskedForAudio ||
                      (isAudioMsg && (store.assistant?.replyVoiceNotesWithVoice !== false)) ||
                      /\b(audio|nota de voz|grabar voz|dime en audio|m[aá]ndame un audio|env[ií]ame un audio|dame audio|hazme un audio)\b/i.test(lowerIncoming) ||
                      (wasAskedForAudio && (lowerIncoming.startsWith("dime ") || lowerIncoming.startsWith("di ")));

                    if (wantsAudio) {
                      let textToSpeak = "";
                      if (lowerIncoming.startsWith("dime ")) {
                        textToSpeak = incomingText.replace(/^dime\s+/i, "").trim();
                      } else if (lowerIncoming.startsWith("di ")) {
                        textToSpeak = incomingText.replace(/^di\s+/i, "").trim();
                      } else if (lowerIncoming.includes(" que diga ")) {
                        textToSpeak = incomingText.split(/ que diga /i)[1].trim();
                      } else {
                        // Limpiar formato y acotar a máximo 380 caracteres para nota de voz natural
                        textToSpeak = (aiData.reply || "").split("\n\n")[0].replace(/[*_~`#]/g, "").trim();
                        if (textToSpeak.length > 380) textToSpeak = textToSpeak.slice(0, 380) + "...";
                      }

                      try {
                        await sock.sendPresenceUpdate("recording", remoteJid);
                        const oggBuf = await synthesizeVoiceNoteOgg(textToSpeak || aiData.reply);
                        if (oggBuf && oggBuf.length > 0) {
                          const audioSent = await sock.sendMessage(
                            remoteJid,
                            { audio: oggBuf, mimetype: "audio/ogg; codecs=opus", ptt: true },
                            { quoted: msg }
                          );
                          const sentAudioId = audioSent?.key?.id || `tts_${Date.now()}`;
                          if (audioSent?.key?.id) {
                            markSentByBot(audioSent.key.id, "assistant");
                          }
                          const savedTtsUrl = saveAudioBufferForDashboard(oggBuf, sentAudioId, "ogg");
                          appendMessageToChat(chat, {
                            id: sentAudioId,
                            timestamp: Date.now(),
                            fromMe: true,
                            kind: "assistant",
                            senderName: "Asistente Personal",
                            senderPhone: botState.connectedUser?.phone || "+50689418680",
                            mediaType: "🎤 nota de voz",
                            text: "🎤 [Nota de voz IA]",
                            audioUrl: savedTtsUrl,
                            isPtt: true,
                            transcription: (textToSpeak || aiData.reply || "").slice(0, 280),
                          });
                          addLog(`🎙️ Nota de voz enviada a ${pushName}: "${(textToSpeak || aiData.reply).slice(0, 40)}..."`);
                        }
                      } catch (errAudio) {
                        logger.warn({ err: errAudio }, "Error enviando nota de voz PTT");
                      }
                    }

                    const sent = await sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });
                    if (sent?.key?.id) {
                      markSentByBot(sent.key.id, "assistant");
                    }
                    saveConversationMessage(remoteJid, "Asistente", "assistant", aiReply);
                    chat.awayNotified = true;
                    chat.lastAutoReplyAt = Date.now();
                    store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
                    saveDashboardStore();
                    addLog(`🤖 AuraAgent IA respondió a ${pushName} en ${Date.now() - aiRequestStartedAt} ms: ${aiReply.slice(0, 60)}...`);
                    repliedWithAi = true;
                    }
                  }
                }
                }
                }
              } catch (err) {
                addLog(`⚠️ Fallo consulta AuraAgent: ${err.message}`);
              } finally {
                try {
                  await sock.sendPresenceUpdate("paused", remoteJid);
                } catch (e) {}
              }
            }

            // Fallback de IA Directa (Gemini Flash si AuraAgent no responde)
            if (!repliedWithAi && incomingText && incomingText.length > 0) {
              try {
                // Motor de 3 Capas: Ventana de Corto Plazo + Memoria a Largo Plazo + Recuperación RAG
                const memoryTimeRemaining = aiRequestDeadlineAt - Date.now();
                if (memoryTimeRemaining <= 0) throw new Error("Presupuesto de respuesta agotado");
                sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
                const memoryResult = await runMemoryEngine("chat", [remoteJid, incomingText, pushName || "Usuario"], memoryTimeRemaining);
                if (memoryResult && memoryResult.ok && memoryResult.reply) {
                  const sent = await sock.sendMessage(remoteJid, { text: memoryResult.reply }, { quoted: msg });
                  if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");

                  // PRO VOICE: Si el cliente envió nota de voz, responderle también con nota de voz neural tica
                  if (isAudioMsg && memoryResult.reply.length <= 450) {
                    try {
                      await sock.sendPresenceUpdate("recording", remoteJid);
                      const voiceBuf = await synthesizeVoiceNoteOgg(memoryResult.reply, "es-CR-JuanNeural");
                      if (voiceBuf) {
                        const voiceSent = await sock.sendMessage(remoteJid, { audio: voiceBuf, mimetype: "audio/ogg; codecs=opus", ptt: true });
                        if (voiceSent?.key?.id) markSentByBot(voiceSent.key.id, "assistant");
                        addLog(`🗣️ Respondió con NOTA DE VOZ tica (JuanNeural PTT) a ${pushName}`);
                      }
                    } catch (ePtt) {
                      logger.warn({ err: ePtt }, "Error enviando respuesta PTT");
                    }
                  }

                  chat.awayNotified = true;
                  chat.lastAutoReplyAt = Date.now();
                  store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
                  saveDashboardStore();
                  const ragCount = (memoryResult.rag_sources || []).length;
                  const ltmCount = memoryResult.long_term_count || 0;
                  sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
                  addLog(`🤖 IA Triple-Memoria respondió a ${pushName} en ${Date.now() - aiRequestStartedAt} ms (${memoryResult.model} | LTM:${ltmCount} | RAG:${ragCount})`);
                  repliedWithAi = true;
                }
              } catch (eFallback) {
                addLog(`⚠️ Error en motor Triple-Memoria: ${eFallback.message}`);
              }
            }

            if (!repliedWithAi && isSelfChat) {
              const timeoutReply = "Estoy teniendo un problema temporal al procesar ese mensaje. Inténtalo de nuevo en unos segundos.";
              const sent = await sock.sendMessage(remoteJid, { text: timeoutReply }, { quoted: msg });
              if (sent?.key?.id) markSentByBot(sent.key.id, "assistant");
              appendMessageToChat(chat, {
                id: sent?.key?.id || `fallback_${Date.now()}`,
                timestamp: Date.now(),
                fromMe: true,
                kind: "assistant",
                senderName: assistantDisplayName,
                senderPhone: botState.connectedUser?.phone || "+50689418680",
                mediaType: "texto",
                text: timeoutReply,
              });
              chat.lastAutoReplyAt = Date.now();
              store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
              saveDashboardStore();
              addLog(`⚠️ Se envió respuesta de respaldo a ${pushName} tras fallar la IA.`);
              sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
              repliedWithAi = true;
            }

            // Fallback: If AI did not reply, send away message (either if replyAll is enabled or haven't notified away yet)
            if (!repliedWithAi && !isSelfChat && (replyAll || !chat.awayNotified)) {
              const replyText = (store.assistant.awayMessage || DEFAULT_AWAY_MESSAGE).trim();
              const sent = await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
              if (sent?.key?.id) {
                markSentByBot(sent.key.id, "assistant");
              }
              chat.awayNotified = true;
              chat.lastAutoReplyAt = Date.now();
              store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
              saveDashboardStore();
              addLog(`🤖 Asistente envió aviso de respaldo a ${pushName} (${senderPhone})`);
            }
          }
        } catch (err) {
          addLog(`❌ Error procesando mensaje: ${err.message}`);
        }
      }
    });
  } catch (err) {
    addLog(`❌ Error al iniciar Baileys: ${err.message}`);
    setTimeout(() => startWhatsAppBot(), 4000);
  }
}

// HTTP Control, Dashboard & Command API on 127.0.0.1:8001
const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  // OAuth2 Callback para Google Sheets MCP Server
  if (url.pathname === "/oauth2callback" && req.method === "GET") {
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    if (error) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<h2>❌ Error en la autorización de Google: ${error}</h2>`);
    }
    if (!code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<h2>⚠️ No se recibió código de autorización.</h2>`);
    }

    try {
      const clientId = process.env.GOOGLE_SHEETS_CLIENT_ID || "";
      const clientSecret = process.env.GOOGLE_SHEETS_CLIENT_SECRET || "";
      const redirectUri = "https://bot.auraflowtech.lat/oauth2callback";

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code"
        })
      });

      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        throw new Error(tokenData.error_description || tokenData.error || "No se recibió token");
      }

      fs.writeFileSync("/root/.gemini/config/google_sheets_token.json", JSON.stringify(tokenData, null, 2));
      fs.writeFileSync("/root/token.json", JSON.stringify(tokenData, null, 2));

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`
        <div style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px 20px; max-width: 600px; margin: 40px auto; background: #ffffff; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.1);">
          <div style="font-size: 3.5rem; margin-bottom: 10px;">🎉</div>
          <h1 style="color: #0F9D58; font-size: 1.8rem; margin-bottom: 12px;">¡Google Sheets Vinculado con Éxito!</h1>
          <p style="font-size: 1.05rem; color: #4b5563; line-height: 1.6;">
            Tu cuenta y permisos han quedado guardados de forma segura en tu servidor. El asistente de AuraFlow ahora puede leer y editar tus hojas de cálculo directamente.
          </p>
          <p style="margin-top: 25px; font-weight: 600; color: #191D66;">Ya puedes cerrar esta pestaña.</p>
        </div>
      `);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<h2>❌ Error canjeando token de Google: ${err.message}</h2>`);
    }
  }

  // API Propia: Sincronización Automática con Google Sheets & Banca Tracker
  if (url.pathname === "/api/sheets/sync") {
    try {
      const { syncToGoogleSheets } = require("/root/banca_tracker/sheets_sync.js");
      const result = await syncToGoogleSheets();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(result, null, 2));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  // API Propia: Consulta de Saldos Bancarios en JSON
  if (url.pathname === "/api/sheets/saldos" && req.method === "GET") {
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/root/banca_tracker/banca.db");
      const cuentas = db.prepare("SELECT banco, alias, numero_cuenta, moneda, saldo_actual, updated_at FROM cuentas ORDER BY id ASC").all();
      db.close();

      const totales = { CRC: 0, USD: 0 };
      for (const c of cuentas) {
        totales[c.moneda] = (totales[c.moneda] || 0) + Number(c.saldo_actual || 0);
      }

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true, cuentas, totales, timestamp: new Date().toISOString() }, null, 2));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  // Serve static files in public folder (e.g. /bot-avatar.jpg, /media/audios/*.mp3) with HTTP Range support
  const publicFilePath = path.join(__dirname, "public", decodeURIComponent(url.pathname).replace(/^\//, ""));
  if ((req.method === "GET" || req.method === "HEAD") && url.pathname !== "/" && url.pathname !== "/dashboard" && publicFilePath.startsWith(path.join(__dirname, "public")) && fs.existsSync(publicFilePath) && fs.statSync(publicFilePath).isFile()) {
    const ext = path.extname(publicFilePath).toLowerCase();
    const mimeMap = {
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".png": "image/png",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
      ".css": "text/css",
      ".js": "application/javascript",
      ".mp3": "audio/mpeg",
      ".ogg": "audio/ogg",
      ".oga": "audio/ogg",
      ".opus": "audio/ogg",
      ".wav": "audio/wav",
      ".m4a": "audio/mp4",
      ".webm": "audio/webm",
      ".mp4": "video/mp4",
      ".json": "application/manifest+json",
      ".html": "text/html; charset=utf-8",
      ".csv": "text/csv; charset=utf-8",
      ".tsv": "text/tab-separated-values; charset=utf-8",
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
    const stat = fs.statSync(publicFilePath);
    const total = stat.size;
    const contentType = mimeMap[ext] || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Accept-Ranges", "bytes");

    const range = req.headers.range;
    if (range && total > 0) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
      if (!isNaN(start) && !isNaN(end) && start >= 0 && end < total && start <= end) {
        res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
        res.setHeader("Content-Length", end - start + 1);
        res.writeHead(206);
        if (req.method === "HEAD") return res.end();
        return fs.createReadStream(publicFilePath, { start, end }).pipe(res);
      }
    }

    res.setHeader("Content-Length", total);
    res.writeHead(200);
    if (req.method === "HEAD") return res.end();
    return fs.createReadStream(publicFilePath).pipe(res);
  }

  if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/robots.txt") {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.writeHead(200);
    return res.end("User-agent: *\nAllow: /\nSitemap: https://bot.auraflowtech.lat/sitemap.xml\n");
  }

  if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/sitemap.xml") {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.writeHead(200);
    return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>https://bot.auraflowtech.lat/</loc><lastmod>2026-11-23</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>\n</urlset>`);
  }

  if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/health" || url.pathname === "/api/health")) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.writeHead(200);
    return res.end(req.method === "HEAD" ? "" : JSON.stringify({
      ok: true,
      status: "ONLINE",
      service: "auraflow-wabot",
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    }));
  }

  // Serve Live Dashboard HTML on / or /dashboard
  if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/dashboard")) {
    try {
      const html = fs.readFileSync(DASHBOARD_HTML_FILE, "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.writeHead(200);
      return res.end(req.method === "HEAD" ? "" : html);
    } catch (e) {
      res.writeHead(500);
      return res.end("Error loading dashboard HTML");
    }
  }

  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "GET" && url.pathname === "/status") {
    if (!isAuthenticated(req)) {
      res.writeHead(401);
      return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
    }
    res.writeHead(200);
    return res.end(
      JSON.stringify({
        status: botState.status,
        qrDataUrl: botState.qrDataUrl,
        pairingCode: botState.pairingCode,
        pairingPhone: botState.pairingPhone,
        connectedUser: botState.connectedUser,
        commandsExecuted: botState.commandsExecuted,
        startedAt: botState.startedAt,
        assistant: {
          ...store.assistant,
          presets: PERSONALITY_PRESETS,
          isCurrentlyAway: isOwnerCurrentlyAway(),
        },
        logs: botState.logs.slice(0, 25),
      })
    );
  }

  if (req.method === "GET" && url.pathname === "/api/dashboard") {
    if (!isAuthenticated(req)) {
      res.writeHead(401);
      return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
    }

    const requestedJid = url.searchParams.get("chatJid");
    const sortedChats = Object.values(store.chats)
      .sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));

    const pendingAvatars = sortedChats
      .slice(0, 15)
      .filter((c) => !profilePicCache.has(c.jid))
      .map((c) => fetchProfilePicCached(c.jid).catch(() => null));
    if (pendingAvatars.length > 0) {
      await Promise.race([
        Promise.allSettled(pendingAvatars),
        new Promise((r) => setTimeout(r, 1200)),
      ]);
    }

    const chatList = sortedChats.map((c) => {
      const avatarUrl = c.avatarUrl || profilePicCache.get(c.jid)?.url || null;
      const lastMsg = Array.isArray(c.messages) && c.messages.length ? c.messages[c.messages.length - 1] : null;
      return {
        jid: c.jid,
        name: c.name,
        phone: c.phone,
        avatarUrl,
        lastFromMe: Boolean(lastMsg?.fromMe),
        isGroup: c.isGroup,
        muteAssistant: Boolean(c.muteAssistant),
        blocked: Boolean(c.blocked) || isUserBlocked(c.jid, c.jid, c.phone),
        awayNotified: Boolean(c.awayNotified),
        lastMessageAt: c.lastMessageAt,
        lastMessagePreview: c.lastMessagePreview,
        lastAutoReplyAt: c.lastAutoReplyAt,
        messageCount: (c.messages || []).length,
      };
    });

    const activeChat = requestedJid && store.chats[requestedJid]
      ? {
          ...store.chats[requestedJid],
          avatarUrl: store.chats[requestedJid].avatarUrl || profilePicCache.get(requestedJid)?.url || null,
          blocked: Boolean(store.chats[requestedJid].blocked) || isUserBlocked(requestedJid, requestedJid, store.chats[requestedJid].phone),
        }
      : null;

    res.writeHead(200);
    return res.end(
      JSON.stringify({
        status: botState.status,
        qrDataUrl: botState.qrDataUrl,
        pairingCode: botState.pairingCode,
        pairingPhone: botState.pairingPhone,
        connectedUser: botState.connectedUser,
        commandsExecuted: botState.commandsExecuted,
        adminEmail: ALLOWED_ADMIN_EMAIL,
        assistant: {
          ...store.assistant,
          presets: PERSONALITY_PRESETS,
          isCurrentlyAway: isOwnerCurrentlyAway(),
        },
        stats: {
          totalChats: chatList.length,
          totalMessagesSeen: store.stats.totalMessagesSeen || 0,
          autoRepliesSent: store.stats.autoRepliesSent || 0,
        },
        system: {
          uptimeSec: Math.floor(process.uptime()),
          rssMb: Math.round(process.memoryUsage().rss / 1048576),
          freeRamMb: Math.round(os.freemem() / 1048576),
          totalRamMb: Math.round(os.totalmem() / 1048576),
          load1m: os.loadavg()[0].toFixed(2),
        },
        blockedUsers: store.blockedUsers || [],
        chats: chatList,
        activeChat,
        logs: botState.logs.slice(0, 40),
      })
    );
  }

  if (req.method === "GET" && url.pathname === "/api/db/items") {
    if (!isAuthenticated(req)) {
      res.writeHead(401);
      return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
    }
    const db = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS saved_numbers (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL UNIQUE, label TEXT DEFAULT '', created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_flows (id INTEGER PRIMARY KEY AUTOINCREMENT, trigger_text TEXT NOT NULL, reply_text TEXT NOT NULL, enabled INTEGER DEFAULT 1, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS quick_replies (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, message_text TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS scheduled_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, jid TEXT NOT NULL, contact_name TEXT DEFAULT '', message_text TEXT NOT NULL, send_at_ts INTEGER NOT NULL, sent INTEGER DEFAULT 0, created_at TEXT NOT NULL);
      `);
      const qrCount = db.prepare("SELECT COUNT(*) as c FROM quick_replies").get().c;
      if (qrCount === 0) {
        const ins = db.prepare("INSERT INTO quick_replies (label, message_text) VALUES (?, ?)");
        ins.run("👋 Saludo", "👋 ¡Hola! Con gusto te atiendo, ¿en qué te puedo ayudar?");
        ins.run("📋 Cotización", "📋 Puedes ver nuestros servicios y cotizaciones en https://auraflowtech.lat");
        ins.run("⏳ Ocupado", "⏳ En este momento estoy ocupado, te escribo en unos minutos.");
        ins.run("💳 Pagos", "💳 Puedes solicitar los datos de cuenta para transferencia.");
      }
      const numbers = db.prepare("SELECT id, phone, label, created_at FROM saved_numbers ORDER BY id ASC").all();
      const notes = db.prepare("SELECT id, content, created_at FROM bot_notes ORDER BY id DESC LIMIT 20").all();
      const flows = db.prepare("SELECT id, trigger_text, reply_text, enabled FROM bot_flows ORDER BY id DESC").all();
      const quickReplies = db.prepare("SELECT id, label, message_text FROM quick_replies ORDER BY id ASC").all();
      const scheduled = db.prepare("SELECT id, jid, contact_name, message_text, send_at_ts, sent FROM scheduled_messages ORDER BY send_at_ts ASC LIMIT 25").all();
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, numbers, notes, flows, quickReplies, scheduled }));
    } finally {
      db.close();
    }
  }

  if (req.method === "GET" && url.pathname === "/api/leads") {
    if (!isAuthenticated(req)) {
      res.writeHead(401);
      return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
    }
    const db = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
    try {
      const leads = db.prepare("SELECT id, name, email, phone, company, sector, plan_interest, status, created_at FROM leads ORDER BY id DESC LIMIT 100").all();
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, leads }));
    } catch (e) {
      res.writeHead(500);
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    } finally {
      db.close();
    }
  }

  if (req.method === "GET" && url.pathname === "/api/agents") {
    try {
      const db = new DatabaseSync("/root/aura-agent-framework/aura_agents.db");
      const agents = db.prepare("SELECT id, slug, name, role, avatar, model_name, system_prompt, tools_json, temperature, runs_count, created_at FROM agents ORDER BY id ASC").all();
      db.close();
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, agents }));
    } catch (e) {
      res.writeHead(500);
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (req.method === "GET" && url.pathname === "/api/ecosystem/health") {
    const list = [
      { id: "landing", name: "Landing Principal", domain: "auraflowtech.lat", url: "http://127.0.0.1:8000" },
      { id: "wabot", name: "WhatsApp IA Bot", domain: "bot.auraflowtech.lat", url: "http://127.0.0.1:8001/health" },
      { id: "app", name: "App SaaS Portal", domain: "app.auraflowtech.lat", url: "http://127.0.0.1:3055" },
      { id: "pos", name: "Adaptive POS & Factura", domain: "pos.auraflowtech.lat", url: "http://127.0.0.1:3030" },
      { id: "factura", name: "Facturador v4.4", domain: "factura.auraflowtech.lat", url: "http://127.0.0.1:3095" },
      { id: "tapcard", name: "TapCard Pro NFC", domain: "id.auraflowtech.lat", url: "http://127.0.0.1:3075" },
      { id: "rifas", name: "TiquiRifas Sorteos", domain: "cobros.auraflowtech.lat", url: "http://127.0.0.1:3070" },
      { id: "netscan", name: "NetScan Cloud SaaS", domain: "netscan.auraflowtech.lat", url: "http://127.0.0.1:3081" },
      { id: "radio", name: "Radio PTT & GPS", domain: "radio.auraflowtech.lat", url: "http://127.0.0.1:3002" },
      { id: "openclaw", name: "AuraAgent Studio", domain: "openclaw.auraflowtech.lat", url: "http://127.0.0.1:8095" },
      { id: "cobertura", name: "FTTH Cobertura Red", domain: "status.auraflowtech.lat", url: "http://127.0.0.1:3018" },
      { id: "pulsodefe", name: "Pulso de Fe Ministerio", domain: "pulsodefe.org", url: "http://127.0.0.1:3020" }
    ];

    const results = await Promise.all(list.map(item => {
      const t0 = Date.now();
      return new Promise(resolve => {
        const r = http.get(item.url, { timeout: 1800 }, (res) => {
          resolve({
            id: item.id,
            name: item.name,
            domain: item.domain,
            status: res.statusCode >= 200 && res.statusCode < 400 ? "UP" : "DEGRADED",
            statusCode: res.statusCode,
            latencyMs: Date.now() - t0
          });
        });
        r.on("error", (err) => resolve({ id: item.id, name: item.name, domain: item.domain, status: "DOWN", error: err.message, latencyMs: Date.now() - t0 }));
        r.on("timeout", () => { r.destroy(); resolve({ id: item.id, name: item.name, domain: item.domain, status: "TIMEOUT", latencyMs: Date.now() - t0 }); });
      });
    }));

    const totalUp = results.filter(r => r.status === "UP").length;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.writeHead(200);
    return res.end(JSON.stringify({
      ok: true,
      timestamp: Date.now(),
      totalServices: results.length,
      onlineServices: totalUp,
      healthScore: Math.round((totalUp / results.length) * 100),
      services: results
    }));
  }

  let rawBody = "";
  req.on("data", (chunk) => {
    rawBody += chunk;
  });

  req.on("end", async () => {
    let body = {};
    try {
      const contentType = String(req.headers["content-type"] || "");
      body = rawBody
        ? (contentType.includes("application/x-www-form-urlencoded")
          ? Object.fromEntries(new URLSearchParams(rawBody))
          : JSON.parse(rawBody))
        : {};
    } catch (e) {}

    const approvalPageMatch = url.pathname.match(/^\/api\/opencode\/approval\/([a-f0-9]{32})$/i);
    if (approvalPageMatch && req.method === "GET") {
      const approval = pendingOpenCodeApprovals.get(approvalPageMatch[1].toLowerCase());
      const pageHeaders = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      };
      if (!approval || approval.expiresAt <= Date.now()) {
        pendingOpenCodeApprovals.delete(approvalPageMatch[1].toLowerCase());
        savePendingOpenCodeApprovals();
        res.writeHead(410, pageHeaders);
        return res.end("<!doctype html><meta charset=utf-8><title>Solicitud vencida</title><h1>Solicitud vencida</h1><p>Vuelve a enviar la tarea a OpenCode desde WhatsApp.</p>");
      }
      res.writeHead(200, pageHeaders);
      return res.end(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Permiso OpenCode</title><style>body{font:17px system-ui;max-width:680px;margin:40px auto;padding:0 20px;background:#0b1020;color:#f8fafc}article{background:#151c30;border:1px solid #334155;border-radius:16px;padding:24px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#080d19;padding:16px;border-radius:10px}button{font:inherit;font-weight:700;border:0;border-radius:10px;padding:14px 20px;margin:16px 10px 0 0;cursor:pointer}.yes{background:#16a34a;color:white}.no{background:#475569;color:white}.muted{color:#94a3b8}</style><article><h1>Confirmar tarea de OpenCode</h1><p>Esta decisión autoriza una sola ejecución de la tarea indicada.</p><p><b>Carpeta:</b> ${escapeHtml(approval.directory)}</p><pre>${escapeHtml(approval.task)}</pre><p class="muted">Esta solicitud vence en 10 minutos. Abrir esta página no ejecuta la tarea.</p><form method="post" action="/api/opencode/approval/${approval.id}"><button class="yes" name="action" value="approve">Aprobar y ejecutar</button><button class="no" name="action" value="reject">Rechazar</button></form></article></html>`);
    }

    if (approvalPageMatch && req.method === "POST") {
      const approvalId = approvalPageMatch[1].toLowerCase();
      const approval = pendingOpenCodeApprovals.get(approvalId);
      const pageHeaders = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      };
      if (!approval || approval.expiresAt <= Date.now()) {
        pendingOpenCodeApprovals.delete(approvalId);
        savePendingOpenCodeApprovals();
        res.writeHead(410, pageHeaders);
        return res.end("<!doctype html><meta charset=utf-8><title>Solicitud vencida</title><h1>Solicitud vencida</h1><p>Vuelve a enviar la tarea a OpenCode desde WhatsApp.</p>");
      }
      const action = String(body.action || "");
      if (action !== "approve" && action !== "reject") {
        res.writeHead(400, pageHeaders);
        return res.end("<!doctype html><meta charset=utf-8><h1>Acción no válida</h1>");
      }
      pendingOpenCodeApprovals.delete(approvalId);
      savePendingOpenCodeApprovals();
      if (action === "reject") {
        res.writeHead(200, pageHeaders);
        res.end("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Rechazada</title><h1>Solicitud rechazada</h1><p>No se ejecutó ninguna tarea.</p>");
        if (sock && approval.jid) sock.sendMessage(approval.jid, { text: "🛑 Rechazaste la solicitud de OpenCode. No se ejecutó." }).catch(() => {});
        addLog("🛑 El propietario rechazó una solicitud OpenCode desde el enlace seguro.");
        return;
      }
      res.writeHead(200, pageHeaders);
      res.end("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Aprobada</title><h1>Tarea aprobada</h1><p>OpenCode empezó. Te enviará el resultado por WhatsApp.</p>");
      addLog("✅ El propietario aprobó una tarea OpenCode desde el enlace seguro.");
      setImmediate(async () => {
        try {
          if (sock && approval.jid) await sock.sendMessage(approval.jid, { text: `✅ Aprobaste la tarea OpenCode en ${approval.directory}. Empiezo ahora.` });
          const { sessionID, answer } = await runOpenCodeTask(approval.task, approval.directory);
          if (sock && approval.jid) await sock.sendMessage(approval.jid, { text: `🤖 *OpenCode* · sesión ${sessionID}\n\n${answer}`.slice(0, 12000) });
          addLog(`🤖 OpenCode completó una tarea aprobada desde WhatsApp (${sessionID})`);
        } catch (error) {
          if (sock && approval.jid) await sock.sendMessage(approval.jid, { text: `⚠️ OpenCode no pudo completar la tarea: ${String(error?.message || error).slice(0, 500)}` }).catch(() => {});
          addLog(`⚠️ Falló una tarea OpenCode aprobada por enlace: ${String(error?.message || error).slice(0, 250)}`);
        }
      });
      return;
    }

    // Auth endpoints for support@auraflowtech.lat ONLY
    if (req.method === "POST" && url.pathname === "/api/auth/send-code") {
      const email = String(body.email || "").trim().toLowerCase();
      if (email !== ALLOWED_ADMIN_EMAIL) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({
            error: "⛔ Acceso denegado. Este panel es privado y exclusivo para support@auraflowtech.lat.",
          })
        );
      }
      const code6 = String(Math.floor(100000 + Math.random() * 900000));
      pendingOtp = {
        code: code6,
        expiresAt: Date.now() + 15 * 60 * 1000,
      };
      const emailSent = await sendOtpEmailToAdmin(code6);
      addLog(`🔐 Código de acceso de 6 dígitos generado y enviado a ${ALLOWED_ADMIN_EMAIL}`);
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          ok: true,
          emailSent,
          message: `Código de 6 dígitos enviado a ${ALLOWED_ADMIN_EMAIL}. Revisa tu bandeja de entrada.`,
        })
      );
    }

    if (req.method === "POST" && url.pathname === "/api/auth/verify") {
      const email = String(body.email || "").trim().toLowerCase();
      const code = String(body.code || "").trim();
      const password = String(body.password || "").trim();

      if (email !== ALLOWED_ADMIN_EMAIL) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({
            error: "⛔ Acceso restringido exclusivamente a support@auraflowtech.lat.",
          })
        );
      }

      const validOtp = pendingOtp.code && Date.now() < pendingOtp.expiresAt && code === pendingOtp.code;
      const validPass = password && password === "Santi1410Mela";

      if (!validOtp && !validPass) {
        res.writeHead(401);
        return res.end(
          JSON.stringify({
            error: "Código o contraseña incorrectos. Solicita un nuevo código a support@auraflowtech.lat.",
          })
        );
      }

      pendingOtp = { code: null, expiresAt: 0 };
      const token = crypto.randomBytes(32).toString("hex");
      if (!Array.isArray(store.sessions)) store.sessions = [];
      store.sessions.push(token);
      if (store.sessions.length > 20) store.sessions = store.sessions.slice(-20);
      saveDashboardStore();

      addLog(`✅ Inicio de sesión autorizado en Dashboard: ${ALLOWED_ADMIN_EMAIL}`);
      res.setHeader(
        "Set-Cookie",
        `af_bot_token=${encodeURIComponent(token)}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`
      );
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, token, email: ALLOWED_ADMIN_EMAIL }));
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      const token = extractTokenFromReq(req);
      if (token && Array.isArray(store.sessions)) {
        store.sessions = store.sessions.filter((t) => t !== token);
        saveDashboardStore();
      }
      res.setHeader("Set-Cookie", "af_bot_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true }));
    }

    if (req.method === "POST" && url.pathname === "/api/assistant/config") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      if (body.mode && ["always_away", "auto", "commands_only"].includes(body.mode)) {
        store.assistant.mode = body.mode;
        if (body.mode === "commands_only") {
          store.assistant.lastOwnerActivityAt = Date.now();
        }
        if (body.mode === "always_away") {
          for (const c of Object.values(store.chats)) {
            c.awayNotified = false;
          }
        }
        addLog(`⚙️ Modo del Asistente actualizado desde Dashboard: ${body.mode}`);
      }
      if (typeof body.personalityPreset === "string" && PERSONALITY_PRESETS[body.personalityPreset]) {
        store.assistant.personalityPreset = body.personalityPreset;
        if (body.personalityPreset !== "custom" && (!body.personalityPrompt || !String(body.personalityPrompt).trim())) {
          store.assistant.personalityPrompt = PERSONALITY_PRESETS[body.personalityPreset].prompt;
        }
      }
      if (typeof body.personalityPrompt === "string" && body.personalityPrompt.trim()) {
        store.assistant.personalityPrompt = body.personalityPrompt.trim();
      }
      if (body.replyAllMessages !== undefined) {
        store.assistant.replyAllMessages = Boolean(body.replyAllMessages);
      }
      if (body.replyVoiceNotesWithVoice !== undefined) {
        store.assistant.replyVoiceNotesWithVoice = Boolean(body.replyVoiceNotesWithVoice);
      }
      if (body.replyNewChats !== undefined) {
        store.assistant.replyNewChats = Boolean(body.replyNewChats);
      }
      if (typeof body.awayMessage === "string" && body.awayMessage.trim()) {
        store.assistant.awayMessage = body.awayMessage.trim();
      }
      if (body.inactivityMinutes !== undefined) {
        store.assistant.inactivityMinutes = Math.max(1, Number(body.inactivityMinutes) || 3);
      }
      if (body.onlyPrivateChats !== undefined) {
        store.assistant.onlyPrivateChats = Boolean(body.onlyPrivateChats);
      }
      if (body.dndEnabled !== undefined) {
        store.assistant.dndEnabled = Boolean(body.dndEnabled);
      }
      if (typeof body.dndStart === "string" && /^\d{2}:\d{2}$/.test(body.dndStart)) {
        store.assistant.dndStart = body.dndStart;
      }
      if (typeof body.dndEnd === "string" && /^\d{2}:\d{2}$/.test(body.dndEnd)) {
        store.assistant.dndEnd = body.dndEnd;
      }
      if (typeof body.dndMessage === "string" && body.dndMessage.trim()) {
        store.assistant.dndMessage = body.dndMessage.trim();
      }
      if (body.resetCooldowns) {
        for (const c of Object.values(store.chats)) {
          c.awayNotified = false;
          c.lastAutoReplyAt = 0;
        }
        addLog("🔄 Avisos únicos reiniciados: el asistente volverá a avisar 1 vez si escriben.");
      }
      saveDashboardStoreImmediately();
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, assistant: store.assistant }));
    }

    if (req.method === "POST" && url.pathname === "/api/leads/update-status") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const leadId = Number(body.id);
      const newStatus = String(body.status || "Nuevo").trim();
      if (!leadId) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: "ID de lead inválido" }));
      }
      const db = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
      try {
        db.prepare("UPDATE leads SET status = ? WHERE id = ?").run(newStatus, leadId);
        addLog(`🎯 Estado de Lead #${leadId} cambiado a: ${newStatus}`);
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, id: leadId, status: newStatus }));
      } catch (e) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: e.message }));
      } finally {
        db.close();
      }
    }

    if (req.method === "POST" && url.pathname === "/api/test-ai") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const prompt = String(body.prompt || "").trim();
      const agentSlug = String(body.agentSlug || "aura-director");
      try {
        const resAi = await agentFetch({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_slug: agentSlug,
            message: prompt,
            session_id: "dashboard-test-sandbox",
          }),
          signal: AbortSignal.timeout(30000),
        });
        const data = await resAi.json();
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.writeHead(200);
        return res.end(JSON.stringify(data));
      } catch (e) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    }

    if (req.method === "POST" && url.pathname === "/api/agents/update") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const slug = String(body.slug || "").trim();
      const role = String(body.role || "").trim();
      const systemPrompt = String(body.systemPrompt || "").trim();
      const temp = parseFloat(body.temperature) || 0.4;
      if (!slug) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: "Slug de agente requerido" }));
      }
      try {
        const db = new DatabaseSync("/root/aura-agent-framework/aura_agents.db");
        db.prepare("UPDATE agents SET role = ?, system_prompt = ?, temperature = ? WHERE slug = ?")
          .run(role, systemPrompt, temp, slug);
        db.close();
        addLog(`🛡️ Agente @${slug} actualizado desde el Dashboard`);
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, slug }));
      } catch (e) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    }

    if (req.method === "POST" && url.pathname === "/api/leads/create-from-chat") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const phone = String(body.phone || "").trim();
      const name = String(body.name || "Contacto WhatsApp").trim();
      const planInterest = String(body.planInterest || "Atención Comercial / IA").trim();
      const cleanPhone = phone.replace(/\D/g, "");
      if (!cleanPhone) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: "Teléfono inválido" }));
      }
      try {
        const db = new DatabaseSync(DB_SQLITE_PATH);
        const existing = db.prepare("SELECT id FROM leads WHERE phone LIKE ? LIMIT 1").get(`%${cleanPhone.slice(-8)}%`);
        if (existing) {
          db.close();
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.writeHead(200);
          return res.end(JSON.stringify({ ok: true, alreadyExists: true, id: existing.id }));
        }
        const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
        const result = db.prepare("INSERT INTO leads (name, email, phone, company, sector, plan_interest, status, created_at) VALUES (?, 'whatsapp@auraflowtech.lat', ?, 'Contacto WaBot CR', 'WhatsApp Directo', ?, 'Nuevo', ?)")
          .run(name, "+" + cleanPhone, planInterest, nowStr);
        db.close();
        addLog(`🎯 Lead #${result.lastInsertRowid} guardado desde el Chat: ${name} (+${cleanPhone})`);
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, id: result.lastInsertRowid }));
      } catch (e) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    }

    if (req.method === "POST" && url.pathname === "/api/chats/reset-all") {
      const isLoopback = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
      if (!isLoopback && !isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      resetAllChatsData();
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, message: "Todos los chats han sido reiniciados correctamente" }));
    }

    if (req.method === "POST" && url.pathname === "/api/chat/reset") {
      const isLoopback = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
      if (!isLoopback && !isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "");
      if (!jid || !store.chats[jid]) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Chat no encontrado" }));
      }
      const chat = store.chats[jid];
      chat.messages = [];
      chat.lastMessagePreview = "";
      chat.lastAutoReplyAt = 0;
      chat.awayNotified = false;
      chat.blocked = false;
      chat.muteAssistant = false;
      removeBlockedUser({ jid });
      try {
        const dbSync = new DatabaseSync(DB_SQLITE_PATH);
        const stmt = dbSync.prepare("DELETE FROM conversation_memory WHERE jid = ?");
        stmt.run(jid);
        dbSync.close();
      } catch (e) {}
      saveDashboardStore();
      addLog(`🧹 Chat reiniciado: ${chat.name} (${chat.phone})`);
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, message: "Chat reiniciado correctamente" }));
    }

    if (req.method === "POST" && url.pathname === "/api/chat/toggle-mute") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "");
      if (!jid || !store.chats[jid]) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Chat no encontrado" }));
      }
      store.chats[jid].muteAssistant = !store.chats[jid].muteAssistant;
      saveDashboardStore();
      addLog(
        `${store.chats[jid].muteAssistant ? "🔕 Asistente silenciado" : "🔔 Asistente activado"} para ${store.chats[jid].name}`
      );
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, muteAssistant: store.chats[jid].muteAssistant }));
    }

    if (req.method === "POST" && url.pathname === "/api/chat/toggle-block") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "");
      if (!jid || !store.chats[jid]) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Chat no encontrado" }));
      }
      const chat = store.chats[jid];
      const currentlyBlocked = Boolean(chat.blocked) || isUserBlocked(jid, jid, chat.phone);
      if (currentlyBlocked) {
        removeBlockedUser({ jid });
        addLog(`🔓 Usuario desbloqueado: ${chat.name} (${chat.phone})`);
      } else {
        addBlockedUser({ jid, phone: chat.phone, name: chat.name });
        addLog(`🚫 Usuario bloqueado (bot no responderá): ${chat.name} (${chat.phone})`);
      }
      saveDashboardStore();
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, blocked: !currentlyBlocked, blockedUsers: store.blockedUsers }));
    }

    if (req.method === "POST" && url.pathname === "/api/blocked/add") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const phone = String(body.phone || "").trim();
      const name = String(body.name || "").trim();
      const jid = String(body.jid || "").trim();
      const entry = addBlockedUser({ jid, phone, name });
      if (!entry) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Ingresa un número o JID válido" }));
      }
      saveDashboardStore();
      addLog(`🚫 Número bloqueado manualmente: ${entry.name} (${entry.phone || entry.key})`);
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, entry, blockedUsers: store.blockedUsers }));
    }

    if (req.method === "POST" && url.pathname === "/api/blocked/remove") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const key = String(body.key || "").trim();
      const jid = String(body.jid || "").trim();
      if (!key && !jid) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Falta key o jid" }));
      }
      removeBlockedUser({ key, jid });
      saveDashboardStore();
      addLog(`🔓 Usuario desbloqueado: ${key || jid}`);
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, blockedUsers: store.blockedUsers }));
    }

    if (req.method === "POST" && url.pathname === "/api/chat/send") {
      const isLoopback = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
      if (!isLoopback && !isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "").trim();
      const text = String(body.text || "").trim();
      const isAssistant = Boolean(body.isAssistant);
      if (!jid || !text) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Falta jid o texto" }));
      }
      if (!sock || botState.status !== "connected") {
        res.writeHead(503);
        return res.end(JSON.stringify({ error: "WhatsApp no está conectado en este momento" }));
      }
      try {
        const sent = await sock.sendMessage(jid, { text });
        if (sent?.key?.id) {
          markSentByBot(sent.key.id, isAssistant ? "assistant" : "dashboard");
        }
        const chat = await ensureChatEntry(jid, null, true);
        if (isAssistant) {
          chat.awayNotified = true;
          chat.lastAutoReplyAt = Date.now();
          store.stats.autoRepliesSent = (store.stats.autoRepliesSent || 0) + 1;
        } else {
          store.assistant.lastOwnerActivityAt = Date.now();
          chat.lastOwnerReplyAt = Date.now();
          chat.awayNotified = false;
        }
        appendMessageToChat(chat, {
          id: sent?.key?.id || `${Date.now()}`,
          timestamp: Date.now(),
          fromMe: true,
          kind: isAssistant ? "assistant" : "owner",
          senderName: isAssistant ? "Asistente Personal" : "Santiago (Dashboard)",
          senderPhone: botState.connectedUser?.phone || "+50689418680",
          mediaType: "texto",
          text,
        });
        addLog(`${isAssistant ? "🤖 Asistente" : "💻 Dashboard"} envió mensaje a ${chat.name}: ${text.slice(0, 50)}`);
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    if (req.method === "POST" && url.pathname === "/api/group/join-invite") {
      const isLoopback = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
      if (!isLoopback && !isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const rawInvite = String(body.invite || "").trim();
      const match = rawInvite.match(/(?:chat\.whatsapp\.com\/)?([A-Za-z0-9]{15,30})/);
      const code = match ? match[1] : "";
      if (!code) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Código de invitación inválido" }));
      }
      if (!sock || botState.status !== "connected") {
        res.writeHead(503);
        return res.end(JSON.stringify({ error: "WhatsApp no está conectado" }));
      }
      try {
        const info = await sock.groupGetInviteInfo(code);
        let joinedJid = info?.id || null;
        try {
          const accepted = await sock.groupAcceptInvite(code);
          if (accepted) joinedJid = accepted;
        } catch (_) {
          // Puede fallar si ya es miembro; info.id ya tiene el JID del grupo
        }
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, jid: joinedJid, subject: info?.subject || null }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }


    if (req.method === "POST" && url.pathname === "/api/chat/send-sound-sticker") {
      const isLoopback = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
      if (!isLoopback && !isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "50337704575165@lid").trim();
      const videoPath = String(body.videoPath || "").trim();
      if (!videoPath || !fs.existsSync(videoPath)) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Archivo de video no encontrado" }));
      }
      if (!sock || botState.status !== "connected") {
        res.writeHead(503);
        return res.end(JSON.stringify({ error: "WhatsApp no está conectado" }));
      }
      try {
        const videoBuf = fs.readFileSync(videoPath);
        const stickerBuf = await imageToSticker(videoBuf, body.pack || "AuraFlow Bot", body.author || "Ing. Santiago Delgado Leiva", body.text || "");
        if (!stickerBuf) {
          res.writeHead(500);
          return res.end(JSON.stringify({ error: "No se pudo convertir a sticker" }));
        }
        const isAnim = Boolean(stickerBuf && (stickerBuf.includes(Buffer.from("ANIM")) || stickerBuf.includes(Buffer.from("ANMF"))));
        let sent = null;
        if (stickerBuf.audioBuffer && stickerBuf.audioBuffer.length > 0) {
          try {
            sent = await sendSoundSticker(sock, jid, stickerBuf, stickerBuf.audioBuffer);
            if (sent?.key?.id) addLog(`🔊 Sound Sticker con audio nativo entregado a ${jid} desde video: ${videoPath}`);
          } catch (eSnd) {}
        }
        if (!sent?.key?.id) {
          sent = await sock.sendMessage(jid, { sticker: stickerBuf, isAnimated: isAnim });
          addLog(`✨ Sticker animado entregado a ${jid} desde video: ${videoPath}`);
        }
        if (sent?.key?.id) markSentByBot(sent.key.id, "dashboard");
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, msgId: sent?.key?.id }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }


    if (req.method === "POST" && url.pathname === "/api/chat/send-document") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "").trim();
      const dataUrl = String(body.dataUrl || "");
      const caption = String(body.caption || "").trim().slice(0, 1000);
      const requestedName = path.basename(String(body.fileName || "documento.pdf").trim());
      const fileName = (requestedName.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 120) || "documento.pdf");
      const pdfName = fileName.toLowerCase().endsWith(".pdf") ? fileName : `${fileName}.pdf`;
      const match = dataUrl.match(/^data:application\/pdf;base64,([A-Za-z0-9+/=\r\n]+)$/);
      if (!jid || !match) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Falta jid o archivo PDF válido" }));
      }
      const rawBuf = Buffer.from(match[1], "base64");
      if (rawBuf.length === 0 || rawBuf.length > 15 * 1024 * 1024 || rawBuf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "El PDF está vacío, es inválido o excede 15 MB" }));
      }
      if (!sock || botState.status !== "connected") {
        res.writeHead(503);
        return res.end(JSON.stringify({ error: "WhatsApp no está conectado" }));
      }
      try {
        const sent = await sock.sendMessage(jid, {
          document: rawBuf,
          mimetype: "application/pdf",
          fileName: pdfName,
          caption: caption || undefined,
        });
        if (sent?.key?.id) markSentByBot(sent.key.id, "dashboard");
        const chat = await ensureChatEntry(jid, null, true);
        appendMessageToChat(chat, {
          id: sent?.key?.id || `${Date.now()}`,
          timestamp: Date.now(),
          fromMe: true,
          kind: "owner",
          senderName: "Santiago (Dashboard)",
          senderPhone: botState.connectedUser?.phone || "+50689418680",
          mediaType: "📄 documento PDF",
          text: caption || `📄 [Documento PDF: ${pdfName}]`,
        });
        addLog(`💻 Dashboard envió documento PDF ${pdfName} a ${chat.name}`);
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, msgId: sent?.key?.id, fileName: pdfName, size: rawBuf.length }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    if (req.method === "POST" && url.pathname === "/api/chat/send-media") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "").trim();
      const dataUrl = String(body.dataUrl || "");
      const caption = String(body.caption || "").trim();
      const asSticker = Boolean(body.asSticker);
      const asAudio = Boolean(body.asAudio);
      if (!jid || !dataUrl.includes("base64,")) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Falta jid o archivo" }));
      }
      if (!sock || botState.status !== "connected") {
        res.writeHead(503);
        return res.end(JSON.stringify({ error: "WhatsApp no está conectado" }));
      }
      try {
        const b64 = dataUrl.split("base64,")[1];
        const rawBuf = Buffer.from(b64, "base64");
        let sent;
        let savedAudioUrl = null;
        if (asAudio) {
          const tmpIn = path.join("/tmp", `wa_rec_${Date.now()}.webm`);
          const tmpOut = path.join("/tmp", `wa_rec_${Date.now()}.ogg`);
          fs.writeFileSync(tmpIn, rawBuf);
          try {
            execSync(`ffmpeg -y -i "${tmpIn}" -c:a libopus -b:a 64k -ar 48000 -ac 1 "${tmpOut}"`, { stdio: "ignore", timeout: 30000 });
            const oggBuf = fs.readFileSync(tmpOut);
            sent = await sock.sendMessage(jid, { audio: oggBuf, mimetype: "audio/ogg; codecs=opus", ptt: true });
            savedAudioUrl = saveAudioBufferForDashboard(oggBuf, sent?.key?.id || Date.now(), "ogg");
          } finally {
            try { fs.unlinkSync(tmpIn); } catch {}
            try { fs.unlinkSync(tmpOut); } catch {}
          }
        } else if (asSticker) {
          const webpBuf = await sharp(rawBuf)
            .resize(512, 512, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .webp({ quality: 85 })
            .toBuffer();
          sent = await sock.sendMessage(jid, { sticker: webpBuf });
        } else {
          sent = await sock.sendMessage(jid, { image: rawBuf, caption: caption || undefined });
        }
        if (sent?.key?.id) markSentByBot(sent.key.id, "dashboard");
        const chat = await ensureChatEntry(jid, null, true);
        appendMessageToChat(chat, {
          id: sent?.key?.id || `${Date.now()}`,
          timestamp: Date.now(),
          fromMe: true,
          kind: "owner",
          senderName: "Santiago (Dashboard)",
          senderPhone: botState.connectedUser?.phone || "+50689418680",
          mediaType: asAudio ? "🎤 nota de voz" : (asSticker ? "✨ sticker" : "📷 imagen"),
          text: asAudio ? "🎤 [Nota de voz enviada]" : (asSticker ? "🎨 [Sticker enviado]" : (caption ? `🖼️ ${caption}` : "🖼️ [Imagen enviada]")),
          audioUrl: savedAudioUrl,
          isPtt: asAudio,
        });
        addLog(`💻 Dashboard envió ${asAudio ? "nota de voz" : (asSticker ? "sticker" : "imagen")} a ${chat.name}`);
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, audioUrl: savedAudioUrl }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }


    if (req.method === "POST" && url.pathname === "/api/chat/transcribe-audio") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const jid = String(body.jid || "").trim();
      const msgId = String(body.msgId || "").trim();
      const chat = store.chats[jid];
      if (!chat || !Array.isArray(chat.messages)) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Chat no encontrado" }));
      }
      const msgObj = chat.messages.find((m) => m.id === msgId);
      if (!msgObj || !msgObj.audioUrl) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Audio no disponible para este mensaje" }));
      }
      if (msgObj.transcription) {
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, transcription: msgObj.transcription }));
      }
      const localAudioPath = path.join(__dirname, "public", msgObj.audioUrl.replace(/^\//, ""));
      if (!fs.existsSync(localAudioPath)) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Archivo de audio no encontrado en el servidor" }));
      }
      try {
        const result = execSync(`/usr/local/bin/transcribe-audio.sh "${localAudioPath}"`, { timeout: 25000 }).toString().trim();
        msgObj.transcription = result || "(Sin voz clara detectada)";
        saveDashboardStore();
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, transcription: msgObj.transcription }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: "No se pudo transcribir el audio" }));
      }
    }

    if (req.method === "POST" && (url.pathname === "/pair" || url.pathname === "/api/pair")) {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const phone = String(body.phone || "50689418680").replace(/\D/g, "");
      if (!phone || phone.length < 8) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Número de teléfono inválido. Usa formato 50689418680." }));
      }
      try {
        if (!sock || botState.status !== "qr_ready") {
          res.writeHead(503);
          return res.end(JSON.stringify({ error: "WhatsApp aún no está listo para generar un código. Espera a que aparezca el QR." }));
        }
        botState.pairingPhone = phone;
        const code = await sock.requestPairingCode(phone);
        const formattedCode = code?.match(/.{1,4}/g)?.join("-") || code;
        botState.pairingCode = formattedCode;
        addLog(`🔑 Nuevo código de vinculación generado para +${phone}.`);
        res.writeHead(200);
        return res.end(
          JSON.stringify({
            pairingCode: formattedCode,
            phone: `+${phone}`,
            message: `Ingresa el código ${formattedCode} en tu WhatsApp > Dispositivos vinculados > Vincular con el número de teléfono.`,
          })
        );
      } catch (err) {
        addLog(`⚠️ Error solicitando código de vinculación: ${err.message}`);
        res.writeHead(500);
        return res.end(JSON.stringify({ error: `No se pudo generar código: ${err.message}. Prueba reiniciar sesión.` }));
      }
    }

    if (req.method === "POST" && url.pathname === "/reset") {
      try {
        addLog("🔄 Reiniciando sesión de WhatsApp para generar nuevo QR / Código...");
        botState.pairingCode = null;
        botState.qrDataUrl = null;
        botState.connectedUser = null;
        botState.status = "starting";
        if (sock) {
          try {
            sock.end();
          } catch (e) {}
        }
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        setTimeout(() => startWhatsAppBot(), 800);
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, message: "Sesión reiniciada. Generando nuevo código QR..." }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }


    if (req.method === "POST" && url.pathname === "/command") {
      const message = String(body.message || "-menu").trim();
      const senderPhone = String(body.senderPhone || "+506 8941-8680");
      try {
        const openCodeCommand = message.match(/^!(?:oc|opencode)(?:\s+([\s\S]*))?$/i);
        if (openCodeCommand) {
          if (!isAuthenticated(req)) {
            res.writeHead(401);
            return res.end(JSON.stringify({ isCommand: false, error: "Inicia sesión como administrador para usar OpenCode." }));
          }

          let task = String(openCodeCommand[1] || "").trim();
          let directory = OPENCODE_DEFAULT_DIRECTORY;
          const directoryTask = task.match(/^(\/root(?:\/[^\n]*?)?)\s*::\s*([\s\S]+)$/);
          if (directoryTask) {
            const requestedDirectory = path.resolve(directoryTask[1].trim());
            task = directoryTask[2].trim();
            try {
              const actualDirectory = fs.realpathSync(requestedDirectory);
              if (!(actualDirectory === "/root" || actualDirectory.startsWith("/root/")) || !fs.statSync(actualDirectory).isDirectory()) {
                throw new Error("directorio fuera del workspace permitido");
              }
              directory = actualDirectory;
            } catch {
              res.writeHead(400);
              return res.end(JSON.stringify({ isCommand: false, error: "Usa una carpeta existente dentro de /root." }));
            }
          }

          if (!task) {
            res.writeHead(200);
            return res.end(JSON.stringify({ isCommand: true, reply: "Usa !oc <tarea> o !oc /root/mi-proyecto :: <tarea>" }));
          }

          if (task.length > 8000) {
            res.writeHead(400);
            return res.end(JSON.stringify({ isCommand: false, error: "La tarea supera el límite de 8000 caracteres." }));
          }
          const ownerJid = getOpenCodeOwnerJid(sock);
          if (!ownerJid || botState.status !== "connected") {
            res.writeHead(503);
            return res.end(JSON.stringify({ isCommand: false, error: "WhatsApp debe estar conectado para enviar el botón de aprobación." }));
          }
          const approval = await sendOpenCodeApproval(sock, ownerJid, task, directory);
          res.writeHead(200);
          return res.end(JSON.stringify({
            isCommand: true,
            reply: `🔐 Solicitud OpenCode ${approval.id} enviada a tu WhatsApp para aprobar o rechazar.`,
            node_badge: "OPENCODE VPS",
            suggested_workflow: "OpenCode framework",
          }));
        }

        let cmdInput = message;
        const result = await handleBotCommand(cmdInput, {
          senderId: "web_user@s.whatsapp.net",
          senderPhone,
          pushName: "Usuario Web AuraFlow",
          isOwner: isAuthenticated(req),
          onAssistantCommand: handleAssistantWhatsAppCommand,
        });

        if (result) {
          botState.commandsExecuted += 1;
          addLog(`🌐 Comando Web ejecutado: ${cmdInput.slice(0, 50)}`);
          let stickerDataUrl = null;
          if (result.stickerBuffer) {
            stickerDataUrl = `data:image/webp;base64,${result.stickerBuffer.toString("base64")}`;
          }
          let cmdAudioUrl = result.audioUrl || null;
          if (cmdAudioUrl && /^https?:\/\//i.test(cmdAudioUrl)) {
            try {
              const extRes = await fetch(cmdAudioUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
              if (extRes.ok) {
                const extBuf = Buffer.from(await extRes.arrayBuffer());
                const localUrl = saveAudioBufferForDashboard(extBuf, `cmd_tts_${Date.now()}`, "mp3");
                if (localUrl) cmdAudioUrl = localUrl;
              }
            } catch {}
          } else if (!cmdAudioUrl && result.mediaType === "audio" && result.buffer) {
            cmdAudioUrl = saveAudioBufferForDashboard(result.buffer, `cmd_${Date.now()}`, "mp3");
          }
          res.writeHead(200);
          return res.end(
            JSON.stringify({
              isCommand: true,
              reply: result.reply,
              qrDataUrl: result.qrDataUrl || null,
              stickerDataUrl,
              audioUrl: cmdAudioUrl,
              node_badge: result.node_badge || "AURAFLOW BOT",
              suggested_workflow: result.suggested_workflow || "AuraFlow Bot Multi-Device",
              estimated_savings_hrs: "180 hrs / mes",
            })
          );
        }

        res.writeHead(200);
        return res.end(JSON.stringify({ isCommand: false }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: err.message }));
      }
    }


    if (req.method === "POST" && url.pathname === "/api/db/items") {
      if (!isAuthenticated(req)) {
        res.writeHead(401);
        return res.end(JSON.stringify({ error: "No autenticado", requiresAuth: true }));
      }
      const db = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS saved_numbers (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL UNIQUE, label TEXT DEFAULT '', created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS bot_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS bot_flows (id INTEGER PRIMARY KEY AUTOINCREMENT, trigger_text TEXT NOT NULL, reply_text TEXT NOT NULL, enabled INTEGER DEFAULT 1, created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS quick_replies (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, message_text TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS scheduled_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, jid TEXT NOT NULL, contact_name TEXT DEFAULT '', message_text TEXT NOT NULL, send_at_ts INTEGER NOT NULL, sent INTEGER DEFAULT 0, created_at TEXT NOT NULL);
        `);
        const nowStr = new Date().toISOString().slice(0, 19).replace("T", " ");
        const action = String(body.action || "");
        if (action === "add_number") {
          const phone = String(body.phone || "").trim();
          const label = String(body.label || "").trim();
          if (!phone) { res.writeHead(400); return res.end(JSON.stringify({ error: "Falta teléfono" })); }
          db.prepare("INSERT OR IGNORE INTO saved_numbers (phone, label, created_at) VALUES (?, ?, ?)").run(phone, label, nowStr);
        } else if (action === "del_number") {
          db.prepare("DELETE FROM saved_numbers WHERE id = ?").run(Number(body.id));
        } else if (action === "add_note") {
          const content = String(body.content || "").trim();
          if (!content) { res.writeHead(400); return res.end(JSON.stringify({ error: "Falta nota" })); }
          db.prepare("INSERT INTO bot_notes (content, created_at) VALUES (?, ?)").run(content, nowStr);
        } else if (action === "del_note") {
          db.prepare("DELETE FROM bot_notes WHERE id = ?").run(Number(body.id));
        } else if (action === "add_flow") {
          const trigger = String(body.trigger_text || "").trim();
          const reply = String(body.reply_text || "").trim();
          if (!trigger || !reply) { res.writeHead(400); return res.end(JSON.stringify({ error: "Falta palabra clave o respuesta" })); }
          db.prepare("INSERT INTO bot_flows (trigger_text, reply_text, enabled, created_at) VALUES (?, ?, 1, ?)").run(trigger, reply, nowStr);
        } else if (action === "toggle_flow") {
          db.prepare("UPDATE bot_flows SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END WHERE id = ?").run(Number(body.id));
        } else if (action === "del_flow") {
          db.prepare("DELETE FROM bot_flows WHERE id = ?").run(Number(body.id));
        } else if (action === "add_quick_reply") {
          const label = String(body.label || "").trim();
          const msgTxt = String(body.message_text || "").trim();
          if (!label || !msgTxt) { res.writeHead(400); return res.end(JSON.stringify({ error: "Falta etiqueta o mensaje" })); }
          db.prepare("INSERT INTO quick_replies (label, message_text) VALUES (?, ?)").run(label, msgTxt);
        } else if (action === "del_quick_reply") {
          db.prepare("DELETE FROM quick_replies WHERE id = ?").run(Number(body.id));
        } else if (action === "add_schedule") {
          const jid = String(body.jid || "").trim();
          const contactName = String(body.contact_name || "").trim();
          const msgTxt = String(body.message_text || "").trim();
          const sendAtTs = Number(body.send_at_ts || 0);
          if (!jid || !msgTxt || !sendAtTs) { res.writeHead(400); return res.end(JSON.stringify({ error: "Faltan datos de programación" })); }
          db.prepare("INSERT INTO scheduled_messages (jid, contact_name, message_text, send_at_ts, sent, created_at) VALUES (?, ?, ?, ?, 0, ?)").run(jid, contactName, msgTxt, sendAtTs, nowStr);
        } else if (action === "del_schedule") {
          db.prepare("DELETE FROM scheduled_messages WHERE id = ?").run(Number(body.id));
        }
        const numbers = db.prepare("SELECT id, phone, label, created_at FROM saved_numbers ORDER BY id ASC").all();
        const notes = db.prepare("SELECT id, content, created_at FROM bot_notes ORDER BY id DESC LIMIT 20").all();
        const flows = db.prepare("SELECT id, trigger_text, reply_text, enabled FROM bot_flows ORDER BY id DESC").all();
        const quickReplies = db.prepare("SELECT id, label, message_text FROM quick_replies ORDER BY id ASC").all();
        const scheduled = db.prepare("SELECT id, jid, contact_name, message_text, send_at_ts, sent FROM scheduled_messages ORDER BY send_at_ts ASC LIMIT 25").all();
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, numbers, notes, flows, quickReplies, scheduled }));
      } finally {
        db.close();
      }
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not found" }));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  addLog(`🚀 Servidor AuraFlow Bot & Dashboard escuchando en http://127.0.0.1:${PORT}`);
  startWhatsAppBot();
});

// Centinela Watchdog VPS -> Monitoreo proactivo continuo & alertas WhatsApp a Santiago (cada 60s)
const _alertState = new Map();
const _offlineWatchdogTargets = new Set();
let _lastRamAlertTs = 0;

setInterval(async () => {
  if (!sock || botState.status !== "connected" || !sock.user?.id) return;
  const ownerJid = `${sock.user.id.split(":")[0]}@s.whatsapp.net`;
  const nowCr = new Date().toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica", hour12: false });

  // 1. Monitoreo de Unidades Systemd Críticas
  const units = [
    "auraflow.service",
    "auraflow-radio.service",
    "auraflow-backend-api.service",
    "auraflow-netscan-saas.service",
    "aura-agent.service",
    "auraflow-watchdog.service",
    "auraflow-facturador.service",
    "nginx.service",
  ];

  for (const u of units) {
    let active = false;
    try {
      active = execSync(`systemctl is-active ${u}`, { encoding: "utf8" }).trim() === "active";
    } catch {}
    const prev = _alertState.get(u);
    if (prev === undefined) {
      _alertState.set(u, active);
    } else if (prev && !active) {
      _alertState.set(u, false);
      const alertText =
        `🚨 *CENTINELA AURABOT — ALERTA VPS* 🚨\n\n` +
        `⚠️ *Servicio Detenido:* \`${u}\`\n` +
        `• Estado: *OFFLINE*\n` +
        `• Hora: ${nowCr}\n\n` +
        `Escribe \`-systemd\` o \`-reiniciar ${u.replace(".service", "")}\` para restablecerlo.`;
      addLog(`🚨 Alerta enviada a Santiago: ${u} detenido`);
      sock.sendMessage(ownerJid, { text: alertText }).catch(() => {});
    } else if (!prev && active) {
      _alertState.set(u, true);
      const recovText =
        `✅ *CENTINELA AURABOT — RECUPERADO* 🟢\n\n` +
        `El servicio \`${u}\` ha vuelto a estar *ONLINE*.\n` +
        `• Hora: ${nowCr}`;
      addLog(`✅ Notificación enviada a Santiago: ${u} recuperado`);
      sock.sendMessage(ownerJid, { text: recovText }).catch(() => {});
    }
  }

  // 2. Monitoreo de Endpoints HTTP desde Watchdog Daemon (Port 3090)
  try {
    const res = await fetch("http://127.0.0.1:3090/api/status", { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const wData = await res.json();
      for (const tgt of (wData.results || [])) {
        if (!tgt.ok && !_offlineWatchdogTargets.has(tgt.id)) {
          _offlineWatchdogTargets.add(tgt.id);
          const tgtAlert =
            `⚠️ *CENTINELA — FALLA DE ENDPOINT HTTP* ⚠️\n\n` +
            `• *Microservicio:* ${tgt.name}\n` +
            `• *Endpoint:* \`${tgt.url}\`\n` +
            `• *Error:* Código ${tgt.statusCode || "TIMEOUT / CAÍDO"}\n` +
            `• *Hora:* ${nowCr}\n\n` +
            `Usa \`-salud\` para ver el reporte de todos los microservicios.`;
          addLog(`⚠️ Watchdog alert: ${tgt.name} offline`);
          sock.sendMessage(ownerJid, { text: tgtAlert }).catch(() => {});
        } else if (tgt.ok && _offlineWatchdogTargets.has(tgt.id)) {
          _offlineWatchdogTargets.delete(tgt.id);
          const tgtRecov =
            `🟢 *CENTINELA — ENDPOINT RESTABLECIDO* 🟢\n\n` +
            `• *Microservicio:* ${tgt.name}\n` +
            `• *Latencia:* ${tgt.latencyMs}ms\n` +
            `• *Hora:* ${nowCr}`;
          addLog(`🟢 Watchdog recovery: ${tgt.name} online`);
          sock.sendMessage(ownerJid, { text: tgtRecov }).catch(() => {});
        }
      }
    }
  } catch {}

  // 3. Monitoreo de Recursos (RAM y Disco)
  try {
    const freeMb = Math.round(os.freemem() / 1048576);
    const totalMb = Math.round(os.totalmem() / 1048576);
    const freeRatio = freeMb / totalMb;
    const nowTs = Date.now();
    if (freeRatio < 0.08 && (nowTs - _lastRamAlertTs > 30 * 60 * 1000)) {
      _lastRamAlertTs = nowTs;
      sock.sendMessage(ownerJid, {
        text: `⚠️ *ALERTA RAM VPS:* Memoria disponible baja (*${freeMb}MB* de ${totalMb}MB, ${(freeRatio * 100).toFixed(1)}% libre).\nUsa \`-top\` o \`-clean\` para liberar recursos.`
      }).catch(() => {});
    }

    const pct = parseInt(execSync("df -P / | awk 'NR==2 {gsub(/%/,\"\",$5); print $5}'", { encoding: "utf8" }).trim(), 10);
    if (pct >= 92 && !_alertState.get("disk_warn")) {
      _alertState.set("disk_warn", true);
      sock.sendMessage(ownerJid, { text: `⚠️ *ALERTA DISCO VPS:* El uso del disco raíz alcanzó *${pct}%*.\nUsa \`-clean\` para liberar temporales y logs.` }).catch(() => {});
    } else if (pct < 85) {
      _alertState.set("disk_warn", false);
    }
  } catch {}

  // 4. Monitoreo Sentinel: Mitigación Fuerza Bruta SSH en UFW (cada 5 min)
  try {
    const nowTs = Date.now();
    if (!_alertState.get("last_ssh_audit") || nowTs - _alertState.get("last_ssh_audit") > 5 * 60 * 1000) {
      _alertState.set("last_ssh_audit", nowTs);
      const sshLog = execSync("journalctl -u ssh -S today --no-pager", { encoding: "utf8", timeout: 4000 });
      const matches = sshLog.match(/Failed password.*?from\s+([0-9a-fA-F.:]+)/g) || [];
      const counts = {};
      for (const m of matches) {
        const ip = m.replace(/.*from\s+/, "").trim();
        if (ip) counts[ip] = (counts[ip] || 0) + 1;
      }
      const ufwStatus = execSync("ufw status", { encoding: "utf8", timeout: 4000 });
      for (const [ip, count] of Object.entries(counts)) {
        if (count >= 10 && !ufwStatus.includes(ip)) {
          execSync(`ufw insert 1 deny from ${ip} to any comment 'Sentinel Auto-Ban'`, { timeout: 4000 });
          addLog(`🛡️ [Sentinel Watchdog] IP agresora ${ip} (${count} intentos) bloqueada silenciosamente en UFW`);
        }
      }
    }
  } catch {}
  // 5. Reporte Matutino Automático a las 08:00 AM (Costa Rica)
  try {
    const todayStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Costa_Rica" });
    const hourCr = parseInt(new Date().toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica", hour12: false, hour: "numeric" }), 10);
    const minuteCr = parseInt(new Date().toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica", hour12: false, minute: "numeric" }), 10);
    if (hourCr === 8 && minuteCr >= 0 && minuteCr <= 10 && _alertState.get("daily_briefing_sent") !== todayStr) {
      _alertState.set("daily_briefing_sent", todayStr);
      const briefingRes = await handleBotCommand("-reporte", {
        senderId: ownerJid,
        senderPhone: sock.user.id.split(":")[0],
        pushName: "Santiago",
        isOwner: true,
      });
      if (briefingRes && briefingRes.reply) {
        sock.sendMessage(ownerJid, { text: `🌅 *BUENOS DÍAS, INGENIERO DELGADO*\n\n${briefingRes.reply}` }).catch(() => {});
        addLog("📋 Reporte Matutino Diario enviado automáticamente a Santiago");
      }
    }
  } catch {}
}, 60 * 1000);

// Programador de mensajes pendientes (cada 30s)
setInterval(async () => {
  if (!sock || botState.status !== "connected") return;
  try {
    const db = new DatabaseSync(path.join(__dirname, "..", "backend", "aura_flow.db"));
    db.exec("CREATE TABLE IF NOT EXISTS scheduled_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, jid TEXT NOT NULL, contact_name TEXT DEFAULT '', message_text TEXT NOT NULL, send_at_ts INTEGER NOT NULL, sent INTEGER DEFAULT 0, created_at TEXT NOT NULL)");
    const now = Date.now();
    const due = db.prepare("SELECT id, jid, contact_name, message_text FROM scheduled_messages WHERE sent = 0 AND send_at_ts <= ?").all(now);
    db.close();

    // Verificación de recordatorios de bot_data.json
    try {
      const bData = loadBotData();
      if (bData.reminders && bData.reminders.length) {
        let remChanged = false;
        for (const rem of bData.reminders) {
          if (!rem.done && rem.triggerAt <= now) {
            rem.done = true;
            remChanged = true;
            const target = rem.targetJid || rem.senderId;
            if (target && sock) {
              const sent = await sock.sendMessage(target, {
                text: `⏰ *RECORDATORIO AURAFLOW BOT*\n\n📌 ${rem.text}\n\n⚡ _AuraFlow Tech Agenda_`,
              });
              if (sent?.key?.id) markSentByBot(sent.key.id, "bot_command");
              addLog(`⏰ Recordatorio entregado a ${target}: ${rem.text.slice(0, 30)}`);
            }
          }
        }
        if (remChanged) saveBotData(bData);
      }
    } catch (e) {}
  } catch {}
}, 30 * 1000);
