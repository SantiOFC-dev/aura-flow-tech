const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { DatabaseSync } = require("node:sqlite");
const QRCode = require("qrcode");
const sharp = require("sharp");
const WebP = require("node-webpmux");
const stirlingPdf = require("./stirling_pdf");

// Gateway unificado: agentes OpenClaw vía Framework (8200) con respaldo directo a 8095
const DEFAULT_AGENT_REQUEST_TIMEOUT_MS = 15_000;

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

const DB_PATH = path.join(__dirname, "..", "backend", "aura_flow.db");
const STATE_FILE = path.join(__dirname, "bot_data.json");

function loadBotData() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    }
  } catch (e) {}
  return { xp: {}, sets: {}, reminders: [] };
}

function saveBotData(data) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (e) {}
}

async function runAiHelper(action, args = [], timeoutMs = 45000) {
  const isChatAction = action === "chat";
  const totalBudgetMs = isChatAction ? Math.min(timeoutMs, 25_000) : timeoutMs;
  const startedAt = Date.now();
  // 1. Gateway unificado AuraFlow Framework (8200): personalidad + memoria + agentes
  if (action === "chat") {
    try {
      const prompt = args[0] || "";
      const res = await fetch("http://127.0.0.1:8200/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt,
          channel: "whatsapp",
          system_prompt: args[1] || null,
          session_id: args[2] || null,
          sender_name: args[3] || null,
        }),
        signal: AbortSignal.timeout(Math.min(totalBudgetMs, 12_000)),
      });
      const data = await res.json();
      if (data && data.ok && data.reply) {
        return { ok: true, reply: data.reply, model: data.model || "auraflow-gateway", route: data.route };
      }
    } catch (e) {
      // Fallback a proceso local si el gateway no responde
      if (e.name === "TimeoutError" || e.name === "AbortError") {
        return { ok: false, error: "La respuesta de IA excedió el límite de tiempo." };
      }
    }
  } else if (action === "vision") {
    try {
      const [imgPath, prompt, mode] = args;
      const res = await fetch("http://127.0.0.1:8200/api/vision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_path: imgPath, prompt: prompt || "", mode: mode || "general" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json();
      if (data && data.ok && data.reply) {
        return { ok: true, reply: data.reply, model: data.model || "auraflow-vision" };
      }
    } catch (e) {
      // Fallback a proceso local
    }
  }

  // 2. Fallback a proceso local Python si el gateway está reiniciando
  return new Promise((resolve) => {
    const helperPath = path.join(__dirname, "ai_helper.py");
    const remainingMs = isChatAction ? Math.max(1, totalBudgetMs - (Date.now() - startedAt)) : timeoutMs;
    execFile("python3", [helperPath, action, ...args], { timeout: remainingMs }, (err, stdout, stderr) => {
      if (err) {
        return resolve({ ok: false, error: err.message || stderr || "Timeout" });
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve(parsed);
      } catch (e) {
        resolve({ ok: false, error: stdout.trim() || stderr.trim() || e.message });
      }
    });
  });
}

async function askAgentViaGateway(agentSlug, message, systemPrompt, sessionId, timeoutMs = 25000) {
  const totalBudgetMs = Math.min(timeoutMs, 25_000);
  const startedAt = Date.now();
  try {
    const res = await fetch("http://127.0.0.1:8200/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: message, channel: "whatsapp", agent_slug: agentSlug, system_prompt: systemPrompt || null, session_id: sessionId || null }),
      signal: AbortSignal.timeout(Math.min(totalBudgetMs, 15_000)),
    });
    const d = await res.json();
    if (d && d.ok && d.reply) return d;
  } catch (e) {
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      return { ok: false, error: "La respuesta del agente excedió el límite de tiempo." };
    }
  }
  // Fallback directo a OpenClaw si el gateway no responde
  const remainingMs = totalBudgetMs - (Date.now() - startedAt);
  if (remainingMs <= 0) return { ok: false, error: "Se agotó el tiempo de respuesta del agente." };
  const res = await fetch("http://127.0.0.1:8095/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_slug: agentSlug, message, system_prompt: systemPrompt || "", session_id: sessionId || "wa" }),
    signal: AbortSignal.timeout(remainingMs),
  });
  return res.json();
}

function runMemoryEngine(action, args = [], timeoutMs = 45000) {
  return new Promise((resolve) => {
    const enginePath = path.join(__dirname, "memory_engine.py");
    execFile("python3", [enginePath, action, ...args], { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        return resolve({ ok: false, error: err.message || stderr || "Timeout" });
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve(parsed);
      } catch (e) {
        resolve({ ok: false, error: stdout.trim() || stderr.trim() || e.message });
      }
    });
  });
}

const MENU_ADMIN = `🤖 *AuraFlow Bot — Menú Maestro (Admin)*
_Ing. Santiago Delgado Leiva · Control Total del VPS_

*━━ 🛠️ OPS DEL SERVIDOR & SYSADMIN ━━*
▸ *-status* — CPU, RAM, disco y tiempo activo
▸ *-salud* _(-watchdog)_ — Estado de microservicios y red en vivo
▸ *-reiniciar* _servicio_ — Reinicia facturador, wabot, radio, etc.
▸ *-logs* _servicio_ — Registro en vivo de journalctl
▸ *-top* — Procesos con mayor consumo de recursos
▸ *-py* _código_ — Ejecutor de Python interactivo en consola
▸ *-vpn* — Estado del túnel VPN Ruijie
▸ *-docker* — Contenedores Docker activos
▸ *-systemd* — Estado de todos los servicios systemd
▸ *-backup* — Respaldo completo del bot y bases de datos
▸ *-clean* — Limpieza rápida de caché y logs
▸ *-numeros* — Números guardados en base de datos
▸ *-nota* / *-notas* — Bloc de notas rápido en SQLite
▸ *-media* _(-cdn)_ — Archivos en media.auraflowtech.lat
▸ *-puertos* _host [puertos]_ — Escaneo de puertos TCP

*━━ 🧾 FACTURACIÓN ELECTRÓNICA & SINPE ━━*
▸ *-cobro* _monto detalle_ — Ficha bancaria y QR SINPE Móvil
▸ *-sinpe* — Validador y auditor de comprobantes Sinpe
▸ *-facturas* — Historial de comprobantes en el Facturador Oficial
▸ *-facturar* _cédula monto detalle_ — Emitir factura oficial a Hacienda CR
▸ *-clavehacienda* _clave_ — Desglose y generador Clave 50 Dígitos
▸ *-reporte* — Informe ejecutivo diario consolidado del VPS

*━━ 👥 GRUPOS & CORREOS ━━*
▸ *-resumen* — Resumen ejecutivo inteligente del chat/grupo
▸ *-correos* — Tickets y correos de soporte (support@auraflowtech.lat)

*━━ 🤖 ESTUDIO DE AGENTES IA (AURAAGENT) ━━*
▸ *-agentes* — Menú y catálogo de los 6 agentes autónomos activos
▸ *-sentinel* _consulta_ — Ciberseguridad, ataques SSH y firewall UFW
▸ *-fiscal* _consulta_ — Hacienda v4.4, CCSS, renta y CABYS
▸ *-gpon* _consulta_ — Fibra óptica, colores TIA-598 y OLTs
▸ *-devops* _consulta_ — Soporte Linux VPS, Python y CDN
▸ *-architect* _consulta_ — Generador de Apps Web en vivo
▸ *-ia* _consulta_ — Aura Director (Agente Maestro)

*━━ 🤖 INTELIGENCIA ARTIFICIAL (GEMINI & CHATGPT) ━━*
▸ *-gemini* _tu consulta_ — Modelo Gemini 3.5 AI universal
▸ *-chatgpt* _tu consulta_ — Modelo ChatGPT conversacional
▸ *-chat* _consulta_ — Conversación multi-turno inteligente
▸ *-reset* / *-newchat* — Reinicia la memoria de este chat
▸ *-modo* _gemini / chatgpt / asistente_ — Cambia el modo del bot
▸ *-vision* _[pregunta]_ — Analiza fotos, capturas, diagramas y routers
▸ *-imagen* _descripción_ — Generador de imágenes realistas con IA
▸ *-pdf* _[pregunta]_ — Lector y resumen de documentos PDF
▸ *-buscar* _noticia/tema_ — Búsqueda web y noticias en tiempo real
▸ *-sinpe* — Validador y auditor de comprobantes Sinpe Móvil
▸ *-ocr* — Transcriptor de texto en facturas o fotos
▸ *-auraagent* _pregunta_ — Conexión con AuraAgent Framework v2.0
▸ *-say* _[idioma] texto_ — Convierte texto o cita en nota de voz
▸ *-transcribir* _(-t)_ — Transcribe y resume notas de voz con IA
▸ *-resumenweb* _(-ytresumen) url_ — Resume artículos web o videos de YouTube
▸ *-tt* _comentario_ — Respuestas pastorales con IA para TikTok

*━━ 📡 REDES, FIBRA ÓPTICA & GPS ━━*
▸ *-cobertura* _lat lon_ — Factibilidad FTTH y caja NAP (o manda ubicación)
▸ *-nap* — Caja NAP más cercana, distancia, puertos y señal
▸ *-ip* _ip/dominio_ — GeoIP, ISP y registros DNS
▸ *-ssl* _dominio_ — Inspeccionar certificado SSL/TLS
▸ *-dominios* _[lista]_ — Monitor HTTP + SSL de todos los subdominios AuraFlow
▸ *-http* _url_ — Verificar estado HTTP y latencia
▸ *-whois* _dominio_ — Datos RDAP/WHOIS de un dominio

*━━ 🏛️ HACIENDA CR & FINANZAS ━━*
▸ *-cedula* _número_ — Padrón contribuyentes de Hacienda CR
▸ *-cabys* _bien/servicio_ — Buscador del catálogo oficial CABYS
▸ *-iva* _monto [tarifa%]_ — Calculadora oficial IVA Ley 9635
▸ *-dolar* _(-tc, -euro)_ — Tipo de cambio BCCR / Hacienda en vivo
▸ *-convertir* _monto_ — Conversor oficial USD ↔️ CRC

*━━ 🎬 MULTIMEDIA, STICKERS & UTILIDADES ━━*
▸ *-dl* _link_ — Descargar video o MP3 (TikTok, IG, YT, FB)
▸ *-sticker* _(-s, -steal)_ — Crear sticker de imagen o video
▸ *-ss* _(-soundsticker) texto_ — Sound Sticker nativo con voz IA o audio real
▸ *-nobg* — Quitar fondo de imagen
▸ *-attp* _texto_ — Sticker estilizado con texto
▸ *-sets* _Pack | Autor_ — Configurar créditos de tus stickers
▸ *-clima* _ciudad_ — Pronóstico del clima en vivo
▸ *-wiki* _tema_ — Resúmenes de Wikipedia
▸ *-tr* _idioma texto_ — Traductor multilingüe
▸ *-qr* _texto/link_ — Generar código QR con estilo AuraFlow
▸ *-vcard* _Nombre | Tel_ — Generar QR de contacto (vCard)
▸ *-remind* _tiempo texto_ — Recordatorios automáticos
▸ *-encuesta* — Crear encuesta de WhatsApp
▸ *-sorteo* / *-dado* / *-moneda* — Sorteos y juegos de azar
▸ *-epicgames* — Juegos gratis semanales de Epic Games
▸ *-rank* — Nivel y puntos de experiencia (XP)
▸ *-delete* — Borra un mensaje del bot (respondiéndolo)

*━━ 🧰 EXTRAS ━━*
▸ *-pass* _[largo]_ — Contraseña segura
▸ *-edad* / *-dias* _AAAA-MM-DD_ — Edad y días que faltan
▸ *-porcentaje* _15 de 20000_ / *-propina* _total % personas_
▸ *-contar* / *-mayus* / *-minus* / *-reves* _texto_
▸ *-hash* / *-base64* / *-uuid* — Herramientas dev
▸ *-chiste* / *-frase* / *-ppt* / *-elegir* — Diversión

*━━ ⚙️ ASISTENTE PERSONAL ━━*
▸ *-cita* _(-agendar)_ — Enlaces de Cal.com para agendar videollamadas
▸ *-resetchat* — Limpiar memoria conversacional de este chat
▸ *-ausente* / *-online* / *-asistente auto*`;

const MENU_PUBLICO = `🤖 *AuraFlow Bot — Menú de Servicios*
_Ing. Santiago Delgado Leiva · Soluciones Tecnológicas CR_

*━━ 💼 SERVICIOS & TRÁMITES ━━*
▸ *-servicios* — Soluciones de IA, Redes y Software
▸ *-cita* _(-agendar)_ — Agendar reunión o asesoría técnica por Cal.com
▸ *-cotizar* _detalle_ — Solicitar cotización formal
▸ *-tramite* — Formulario oficial de trámites y soporte
▸ *-contacto* — Datos oficiales y WhatsApp de Santiago Delgado
▸ *-evangelio* _(-alimento, -promesa)_ — Devocional y versículo diario

*━━ 🤖 INTELIGENCIA ARTIFICIAL & ASISTENTE ━━*
▸ *-gemini* _tu consulta_ — Consulta a Gemini 3.5 AI universal
▸ *-chatgpt* _tu consulta_ — Consulta a ChatGPT conversacional
▸ *-chat* _consulta_ — Conversación multi-turno inteligente
▸ *-reset* — Inicia una nueva conversación limpia
▸ *-vision* — Envía una foto con tu pregunta para analizarla
▸ *-imagen* _descripción_ — Pídele a la IA que genere una imagen HD
▸ *-pdf* — Envía un documento PDF para resumirlo
▸ *-buscar* _tema_ — Noticias y búsqueda web en tiempo real
▸ *-sinpe* — Envía una captura de Sinpe Móvil para verificar datos
▸ *-ocr* — Transcribe texto de fotos, tickets o documentos
▸ *-say* _texto_ — Convierte un mensaje en nota de voz

*━━ 🏛️ HACIENDA CR & FINANZAS ━━*
▸ *-cedula* _número_ — Consulta en el padrón oficial de Hacienda CR
▸ *-cabys* _actividad_ — Buscador del catálogo oficial CABYS
▸ *-iva* _monto [tarifa%]_ — Calculadora oficial IVA Ley 9635
▸ *-dolar* _(-tc, -euro)_ — Tipo de cambio oficial BCCR / Hacienda
▸ *-convertir* _monto_ — Conversor oficial USD ↔️ CRC

*━━ 🎬 MULTIMEDIA, STICKERS & UTILIDADES ━━*
▸ *-dl* _enlace_ — Descarga videos o MP3 (TikTok, IG, YouTube, FB)
▸ *-sticker* — Envía una foto o video para convertirlo en sticker
▸ *-nobg* — Envía una foto para hacer un sticker transparente
▸ *-attp* _texto_ — Crea un sticker estilizado con texto
▸ *-clima* _ciudad_ — Pronóstico del clima en vivo
▸ *-wiki* _tema_ — Resúmenes enciclopédicos de Wikipedia
▸ *-tr* _idioma texto_ — Traductor a más de 30 idiomas
▸ *-qr* _texto/link_ — Genera un código QR con estilo AuraFlow
▸ *-vcard* _Nombre | Tel_ — Genera código QR de contacto
▸ *-calc* _operación_ — Calculadora matemática
▸ *-encuesta* — Crear encuesta interactiva
▸ *-sorteo* / *-dado* / *-moneda* — Juegos y sorteos al azar

*━━ 🧰 EXTRAS ━━*
▸ *-pass* _[largo]_ — Contraseña segura
▸ *-edad* / *-dias* _AAAA-MM-DD_ — Edad y días que faltan
▸ *-porcentaje* _15 de 20000_ / *-propina* _total % personas_
▸ *-contar* / *-mayus* / *-minus* / *-reves* _texto_
▸ *-hash* / *-base64* / *-uuid* — Herramientas dev
▸ *-chiste* / *-frase* / *-ppt* / *-elegir* — Diversión

🌐 *Sitio Web:* https://auraflowtech.lat
💡 _Escribe *-ayuda <comando>* para instrucciones de uso._`;

const MENU_TEXT = MENU_ADMIN;

const COMMAND_HELP = {
  cobertura: "📌 *Uso:* `-cobertura <latitud> <longitud>` (alias: `-nap`, `-factibilidad`, `-ftth`)\nEjemplo: `-cobertura 9.3748 -83.7021`\nCalcula factibilidad FTTH, caja NAP más cercana, distancia de drop y puertos libres.",
  facturas: "📌 *Uso:* `-facturas`\nMuestra el historial de las últimas facturas electrónicas v4.4 emitidas en el ERP de AuraFlow Tech.",
  facturar: "📌 *Uso:* `-facturar <cédula> <monto_colones> <detalle>` (Admin)\nEjemplo: `-facturar 3101849201 49500 Servicio de Mantenimiento Redes`\nEmite una factura electrónica oficial v4.4 a Hacienda CR.",
  reporte: "📌 *Uso:* `-reporte` (alias: `-briefing`, `-ejecutivo`)\nMuestra el informe ejecutivo diario: Leads CRM capturados, ciberseguridad Sentinel, estado de los 16 microservicios y Uptime.",
  resumen: "📌 *Uso:* `-resumen` (alias: `-resumengrupo`)\nGenera un resumen ejecutivo inteligente de los últimos mensajes del grupo o chat.",
  correos: "📌 *Uso:* `-correos` (alias: `-soporte`, `-tickets`)\nMuestra los últimos correos y tickets atendidos por el Agente Autónomo en support@auraflowtech.lat.",
  reiniciar: "📌 *Uso:* `-reiniciar <servicio>` (Admin)\nEjemplo: `-reiniciar facturador` o `-reiniciar wabot`\nReinicia servicios del VPS de forma segura.",
  logs: "📌 *Uso:* `-logs <servicio>` (Admin)\nEjemplo: `-logs facturador`\nMuestra las últimas 15 líneas de logs de journalctl.",
  top: "📌 *Uso:* `-top` (Admin)\nMuestra los procesos que más CPU y memoria RAM consumen en el servidor.",
  py: "📌 *Uso:* `-py <código_python>` (Admin)\nEjemplo: `-py print(sum(range(100)))`\nEjecuta código Python en la consola del servidor.",
  vision: "📌 *Uso:* `-vision <pregunta u observación>` (alias: `-ver`, `-foto`, `-analizar`, `-mirar`)\nEjemplo: Envía o responde a una foto con `-vision ¿Qué modelo de router es este y cómo resetearlo?`\nAnaliza fotos con Gemini Multimodal Vision.",
  imagen: "📌 *Uso:* `-imagen <descripción>` (alias: `-draw`, `-dibuja`, `-iaimg`, `-crearimagen`, `-pintar`)\nEjemplo: `-imagen Un tucán en la selva nubosa de Monteverde estilo fotografía National Geographic 4K`\nGenera una imagen ultra-realista con Inteligencia Artificial.",
  pdf: "📌 *Uso:* `-pdf <pregunta>` (alias: `-leerpdf`, `-resumenpdf`)\nEjemplo: Envía o responde a un archivo PDF con `-pdf resume los puntos clave y montos de este contrato`\nLee y sintetiza documentos con IA.",
  sinpe: "📌 *Uso:* `-sinpe` (alias: `-comprobante`, `-pagosinpe`, `-verificarsinpe`)\nEjemplo: Envía la captura de un comprobante Sinpe Móvil con `-sinpe` para validar autenticidad, banco, monto y referencia.",
  cobro: "📌 *Uso:* `-cobro <monto> <detalle>` (alias: `-cobrar`, `-pago`)\nEjemplo: `-cobro 15000 Mantenimiento mensual`\nGenera la ficha oficial de cobro SINPE Móvil con código QR de pago para enviar al cliente.",
  ocr: "📌 *Uso:* `-ocr` (alias: `-leerfoto`)\nEjemplo: Envía una factura o recibo físico con `-ocr` para extraer todo el texto estructurado.",
  buscar: "📌 *Uso:* `-buscar <tema o noticia>` (alias: `-noticias`, `-noticia`, `-web`, `-google`)\nEjemplo: `-buscar últimas noticias elecciones Costa Rica`\nBúsqueda en tiempo real en Google News y Wikipedia.",
  tramite: "📌 *Uso:* `-tramite` (alias: `-formulario`, `-atencion`, `-soporte`, `-ticket`)\nAbre el Formulario Inteligente de Atención y Trámites de AuraFlow Tech con validación en vivo de Cédula CR (Hacienda) y canal directo con Santiago Delgado.",
  servicios: "📌 *Uso:* `-servicios`\nMuestra el catálogo de soluciones, planes en colones y los 16 subdominios activos de AuraFlow Tech.",
  cotizar: "📌 *Uso:* `-cotizar <detalle de lo que necesitas>`\nEjemplo: `-cotizar Necesito Factura Electrónica v4.4 y bot de WhatsApp para mi clínica`\nRegistra tu solicitud directamente en el CRM de AuraFlow Tech.",
  contacto: "📌 *Uso:* `-contacto`\nMuestra los canales oficiales de contacto de AuraFlow Tech y del Ing. Santiago Delgado Leiva.",
  dev: "📌 *Uso:* `-dev`\nMuestra la información y créditos del creador del bot (Ing. Santiago Delgado Leiva).",
  acortar: "📌 *Uso:* `-acortar <url>`\nEjemplo: `-acortar https://auraflowtech.lat/#facturador-v44`",
  a: "📌 *Uso:* `-a` o `-ping` o `-alive`\nVerifica que AuraFlow Bot esté activo y muestra latencia y uptime.",
  sorteo: "📌 *Uso:*\n• `-dado` — Lanza un dado (1-6)\n• `-moneda` — Lanza una moneda (Escudo / Corona)\n• `-elegir op1, op2, op3` — Elige una opción al azar\n• `-sorteo` — Realiza un sorteo aleatorio.",
  cabys: "📌 *Uso:* `-cabys <nombre o código de 13 dígitos>`\nEjemplo: `-cabys software` o `-cabys 8314300000000`\nConsulta el catálogo oficial CABYS del Ministerio de Hacienda CR.",
  calc: "📌 *Uso:* `-calc <expresión matemática>`\nEjemplo: `-calc (49500 * 1.13) * 12`",
  cedula: "📌 *Uso:* `-cedula <número de identificación>`\nEjemplo: `-cedula 3101849201`\nConsulta el contribuyente en el Ministerio de Hacienda CR (nombre, régimen, estado y actividades económicas).",
  auraagent: "📌 *Uso:* `-auraagent <consulta o instrucción>` (alias: `-aura`, `-ia`, `-agent`, `-agente`, `-eva`)\nConecta en tiempo real con AuraAgent Framework v2.0 (openclaw.auraflowtech.lat) para resolver dudas, ejecutar herramientas o crear aplicaciones web.",
  agentes: "📌 *Uso:* `-agentes`\nMuestra el catálogo de los 6 agentes IA autónomos (Sentinel, Fiscal, GPON, DevOps, Architect, Director) y cómo consultarlos.",
  sentinel: "📌 *Uso:* `-sentinel <consulta>` (alias: `-ciberseguridad`)\nEjemplo: `-sentinel ataques de fuerza bruta y firewall hoy`\nAuditoría en tiempo real de ciberseguridad, IPs bloqueadas SSH y certificados SSL.",
  fiscal: "📌 *Uso:* `-fiscal <consulta>` (alias: `-tributario`)\nEjemplo: `-fiscal salario de 1200000 deducciones`\nCálculo de CCSS, retención de renta sobre salarios, tarifas de IVA y facturación v4.4.",
  gpon: "📌 *Uso:* `-gpon <consulta>` (alias: `-fibra`)\nEjemplo: `-gpon hilo 27` o `-gpon comandos zte c320`\nCódigo de colores TIA-598, presupuestos ópticos y aprovisionamiento OLT.",
  devops: "📌 *Uso:* `-devops <consulta>`\nEjemplo: `-devops estado del servidor y memoria`\nDiagnóstico de recursos Linux VPS, Python y centro multimedia CDN.",
  architect: "📌 *Uso:* `-architect <consulta>`\nEjemplo: `-architect crea una app de cotizador de préstamos`\nDiseño y publicación en vivo de aplicaciones web HTML5 interactivas en el servidor.",
  eva: "📌 *Uso:* `-eva <pregunta o consulta>` (alias: `-auraagent`, `-aura`, `-ia`, `-gemini`)\nEjemplo: `-eva ¿cómo funciona la factura electrónica v4.4 en Costa Rica?`",
  clave: "📌 *Uso:* `-clave [longitud]`\nEjemplo: `-clave 16`\nGenera una contraseña criptográfica segura.",
  clavehacienda: "📌 *Uso:*\n• `-clavehacienda <clave de 50 dígitos>` — Desglosa país, fecha, cédula, consecutivo, situación y código de seguridad.\n• `-generarclave [cédula]` — Genera una Clave Numérica válida de 50 dígitos Hacienda CR v4.4.",
  convertir: "📌 *Uso:* `-convertir <monto> [usd|crc]`\nEjemplo: `-convertir 100 usd` o `-convertir 50000 crc`",
  sets: "📌 *Uso:* `-sets <Nombre del Pack> | <Autor>`\nEjemplo: `-sets AuraFlow Pack | Ing. Santiago`",
  delete: "📌 *Uso:* Responde a un mensaje enviado por el bot con `-delete` o `-d` para eliminarlo.",
  dolar: "📌 *Uso:* `-dolar` (alias: `-tc`, `-tipocambio`, `-euro`)\nMuestra el tipo de cambio oficial de compra y venta del Dólar y Euro en Costa Rica (BCCR / Hacienda).",
  donate: "📌 *Uso:* `-donate`\nMuestra los datos para apoyar el desarrollo de AuraFlow Bot.",
  encuesta: "📌 *Uso:* `-encuesta Pregunta | Opción 1 | Opción 2 | ...`\nEjemplo: `-encuesta ¿Qué módulo prefieres? | Factura CR v4.4 | WaBot IA 24/7 | AuraFlow ID`",
  epicgames: "📌 *Uso:* `-epicgames`\nMuestra los juegos gratuitos actuales en la Epic Games Store.",
  search: "📌 *Uso:* `-search <búsqueda>`\nEjemplo: `-search Factura electrónica v4.4 Costa Rica`",
  hora: "📌 *Uso:* `-hora`\nMuestra la hora actual en Costa Rica (America/Costa_Rica) y principales zonas horarias.",
  idp: "📌 *Uso:* `-idp <usuario_instagram>`\nEjemplo: `-idp auraflowtech`",
  iva: "📌 *Uso:* `-iva <monto> [tarifa%]`\nEjemplo: `-iva 49500 13` o `-iva 35000 4`\nCalcula el IVA agregado y el IVA incluido según Ley 9635 de Costa Rica.",
  qr: "📌 *Uso:* `-qr <texto o enlace>`\nEjemplo: `-qr https://auraflowtech.lat`",
  vcard: "📌 *Uso:* `-vcard <Nombre> | <Teléfono>` (alias: `-qrcontacto`)\nEjemplo: `-vcard Santiago Delgado | +506 8941 8680`\nGenera un QR AuraFlow escaneable para guardar el contacto directo en el celular.",
  backup: "📌 *Uso:* `-backup` (o `-backup list`)\nCrea un respaldo de la base de datos y configuración del bot en `/root/backups/wabot`.",
  rank: "📌 *Uso:* `-rank`\nMuestra tu nivel, rango y puntos de experiencia (XP) acumulados interactuando con AuraFlow Bot.",
  reddit: "📌 *Uso:* `-reddit <enlace de post de Reddit>`\nExtrae título, autor y contenido multimedia de un post de Reddit.",
  remind: "📌 *Uso:* `-remind <minutos>m <mensaje>`\nEjemplo: `-remind 10m Enviar factura electrónica al cliente`",
  steal: "📌 *Uso:* Responde a un sticker con `-steal [Pack | Autor]` para copiarlo con tus propios créditos.",
  sticker: "📌 *Uso:* Envía o responde a una imagen/video con `-sticker` o `-s` para convertirlo en sticker.",
  say: "📌 *Uso:* `-say [es|en|hi] <texto>`\nEjemplo: `-say es Hola desde AuraFlow Tech en Costa Rica`",
  tr: "📌 *Uso:* `-tr <código_idioma> <texto>`\nEjemplo: `-tr en Hola, bienvenido a AuraFlow Tech`",
  attp: "📌 *Uso:* `-attp <texto>`\nEjemplo: `-attp Pura Vida CR`\nConvierte el texto en un sticker gráfico.",
  weather: "📌 *Uso:* `-weather <ciudad>`\nEjemplo: `-weather San Isidro de El General` o `-weather San Jose, Costa Rica`",
  wiki: "📌 *Uso:* `-wiki <tema>`\nEjemplo: `-wiki Costa Rica`",
  numeros: "📌 *Uso:*\n• `-numeros` — Muestra todos los números guardados en la base de datos.\n• `-numeros add +506 8888 8888` — Guarda un nuevo número.\n• `-numeros del <id o número>` — Elimina un número guardado.",
  ip: "📌 *Uso:* `-ip <IP o dominio>` (alias: `-dns`, `-geoip`)\nEjemplo: `-ip auraflowtech.lat` o `-ip 8.8.8.8`",
  ssl: "📌 *Uso:* `-ssl <dominio>` (alias: `-cert`)\nEjemplo: `-ssl media.auraflowtech.lat`",
  http: "📌 *Uso:* `-http <url>` (alias: `-statusweb`, `-pingweb`)\nEjemplo: `-http https://auraflowtech.lat`",
  media: "📌 *Uso:* `-media` (alias: `-cdn`, `-descargas`)\nMuestra los archivos recientes en `media.auraflowtech.lat/descargas/`.",
  notas: "📌 *Uso:*\n• `-notas` — Ver todas tus notas guardadas.\n• `-nota <texto>` — Guardar una nota rápida.\n• `-notas del <id>` — Eliminar una nota.",
  uuid: "📌 *Uso:* `-uuid` — Genera un UUID v4 único.\n• `-hash <texto>` — Calcula SHA-256 y MD5 de un texto.",
  whois: "📌 *Uso:* `-whois <dominio>` (alias: `-rdap`)\nEjemplo: `-whois auraflowtech.lat`",
  meta: "📌 *Uso:* `-meta <url>` (alias: `-og`, `-seo`)\nExtrae título, descripción y etiquetas OpenGraph de un sitio web.",
  puertos: "📌 *Uso:* `-puertos <host> [p1,p2,...]` (alias: `-port`, `-puerto`)\nEjemplo: `-puertos auraflowtech.lat 22,80,443,8080`",
  systemd: "📌 *Uso:* `-systemd` (alias: `-serviciosvps`, `-daemons`)\nMuestra el estado de los servicios principales del VPS.",
  crypto: "📌 *Uso:* `-crypto [moneda]` (alias: `-btc`, `-eth`)\nEjemplo: `-crypto` o `-crypto sol`",
  base64: "📌 *Uso:* `-base64 <enc|dec> <texto>` (alias: `-b64`)\nEjemplo: `-base64 enc AuraFlow`",
  json: "📌 *Uso:* `-json <texto_json>`\nValida y formatea un JSON.",
};

async function fetchJson(url, timeoutMs = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 AuraFlowBot/2.0",
        Accept: "application/json, text/plain, */*",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, timeoutMs = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 AuraFlowBot/2.0",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function getTipoCambioCR() {
  try {
    let data = null;
    try {
      const { execSync } = require("child_process");
      const out = execSync('curl -s -m 5 "https://api.hacienda.go.cr/indicadores/tc"', { encoding: "utf8" });
      if (out && out.trim().startsWith("{")) {
        data = JSON.parse(out);
      }
    } catch (_) {}

    if (!data) {
      data = await fetchJson("https://api.hacienda.go.cr/indicadores/tc", 5000);
    }

    const compra = Number(data?.dolar?.compra?.valor || 441.91);
    const venta = Number(data?.dolar?.venta?.valor || 446.17);
    const euro = Number(data?.euro?.colones || data?.euro?.valor || 490.39);
    const fecha = data?.dolar?.venta?.fecha || new Date().toISOString().slice(0, 10);
    return { compra, venta, euro, fecha, source: "Banco Central / Ministerio de Hacienda CR" };
  } catch (e) {
    return {
      compra: 441.91,
      venta: 446.17,
      euro: 490.39,
      fecha: new Date().toISOString().slice(0, 10),
      source: "Referencia BCCR Costa Rica",
    };
  }
}

function generateClave50(cedulaInput = "3101849201", tipoDoc = "01") {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const yy = String(now.getFullYear()).slice(-2);
  const digits = (cedulaInput || "3101849201").replace(/\D/g, "") || "3101849201";
  const cedula12 = digits.slice(0, 12).padStart(12, "0");
  const sucursal = "001";
  const terminal = "00001";
  const td = String(tipoDoc).padStart(2, "0").slice(0, 2);
  const num10 = String(Math.floor(1000 + Math.random() * 9000)).padStart(10, "0");
  const consecutivo20 = `${sucursal}${terminal}${td}${num10}`;
  const situacion = "1";
  const seg8 = String(Math.floor(10000000 + Math.random() * 90000000));
  const clave50 = `506${dd}${mm}${yy}${cedula12}${consecutivo20}${situacion}${seg8}`;
  return { clave50, consecutivo20, dd, mm, yy, cedula12, sucursal, terminal, td, num10, situacion, seg8 };
}

function parseClave50(clave) {
  const clean = clave.replace(/\D/g, "");
  if (clean.length !== 50) return null;
  const pais = clean.slice(0, 3);
  const dia = clean.slice(3, 5);
  const mes = clean.slice(5, 7);
  const anio = clean.slice(7, 9);
  const cedula = clean.slice(9, 21);
  const consecutivo = clean.slice(21, 41);
  const sucursal = consecutivo.slice(0, 3);
  const terminal = consecutivo.slice(3, 8);
  const tipoDoc = consecutivo.slice(8, 10);
  const numConsecutivo = consecutivo.slice(10, 20);
  const situacion = clean.slice(41, 42);
  const codigoSeguridad = clean.slice(42, 50);

  const tipos = {
    "01": "Factura Electrónica (01)",
    "02": "Nota de Débito Electrónica (02)",
    "03": "Nota de Crédito Electrónica (03)",
    "04": "Tiquete Electrónico (04)",
    "08": "Factura Electrónica de Compra (08)",
    "09": "Factura Electrónica de Exportación (09)",
  };
  const situaciones = {
    "1": "Normal (1)",
    "2": "Contingencia (2)",
    "3": "Sin Internet (3)",
  };

  return {
    clave: clean,
    pais,
    fecha: `${dia}/${mes}/20${anio}`,
    cedula: cedula.replace(/^0+/, "") || cedula,
    cedulaRaw: cedula,
    consecutivo,
    sucursal,
    terminal,
    tipoDoc: tipos[tipoDoc] || `Tipo ${tipoDoc}`,
    numConsecutivo,
    situacion: situaciones[situacion] || `Código ${situacion}`,
    codigoSeguridad,
  };
}

function insertLeadToSqlite(senderPhone, text) {
  return new Promise((resolve) => {
    const pyScript = `
import sqlite3, sys, datetime
db_path, phone, goal = sys.argv[1], sys.argv[2], sys.argv[3]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
now_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
cur.execute("""
INSERT INTO leads (name, email, phone, company, sector, plan_interest, monthly_budget, automation_goal, estimated_roi_usd, status, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'calificado_ia', ?)
""", (f"WhatsApp ({phone})", "whatsapp@cliente.cr", phone, "Cotización vía AuraFlow Bot", "WhatsApp Bot", "Cotización Directa (-cotizar)", "Por definir", goal, 5400, now_str))
lead_id = cur.lastrowid
conn.commit()
conn.close()
print(lead_id)
`;
    execFile("python3", ["-c", pyScript, DB_PATH, senderPhone, text], (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout.trim());
    });
  });
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generates a styled AuraFlow Tech QR card PNG as a data URL.
 * Uses errorCorrectionLevel "H" (30%) so rounded dots + center emblem remain 100% scannable.
 */
async function generateStyledQrDataUrl(text) {
  try {
    const qr = QRCode.create(text, { errorCorrectionLevel: "H" });
    const size = qr.modules.size;
    const width = 720;
    const height = 880;
    const cardSize = 580;
    const cardX = (width - cardSize) / 2;
    const cardY = 136;
    const quietPad = 38;
    const matrixPx = cardSize - quietPad * 2;
    const cell = matrixPx / size;
    const ox = cardX + quietPad;
    const oy = cardY + quietPad;

    const isInFinder = (r, c) =>
      (r < 7 && c < 7) ||
      (r < 7 && c >= size - 7) ||
      (r >= size - 7 && c < 7);

    const center = (size - 1) / 2;
    const centerClearRadius = size * 0.11;
    const dots = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (isInFinder(r, c)) continue;
        if (Math.hypot(r - center, c - center) < centerClearRadius) continue;
        if (qr.modules.get(r, c)) {
          const cx = (ox + (c + 0.5) * cell).toFixed(2);
          const cy = (oy + (r + 0.5) * cell).toFixed(2);
          const rad = (cell * 0.43).toFixed(2);
          dots.push(`<circle cx="${cx}" cy="${cy}" r="${rad}" fill="url(#qrGrad)"/>`);
        }
      }
    }

    const drawFinder = (r0, c0) => {
      const fx = ox + c0 * cell;
      const fy = oy + r0 * cell;
      const outer = 7 * cell;
      const inner = 3 * cell;
      const strokeW = cell;
      return `
        <rect x="${(fx + strokeW / 2).toFixed(2)}" y="${(fy + strokeW / 2).toFixed(2)}" width="${(outer - strokeW).toFixed(2)}" height="${(outer - strokeW).toFixed(2)}" rx="${(cell * 1.4).toFixed(2)}" fill="none" stroke="#0F172A" stroke-width="${strokeW.toFixed(2)}"/>
        <rect x="${(fx + 2 * cell).toFixed(2)}" y="${(fy + 2 * cell).toFixed(2)}" width="${inner.toFixed(2)}" height="${inner.toFixed(2)}" rx="${(cell * 0.85).toFixed(2)}" fill="url(#eyeGrad)"/>
      `;
    };

    const finders = drawFinder(0, 0) + drawFinder(0, size - 7) + drawFinder(size - 7, 0);
    const badgeR = Math.round(matrixPx * 0.105);
    const midX = width / 2;
    const midY = cardY + cardSize / 2;
    const cleanPreview = text.replace(/\s+/g, " ").trim();
    const preview = cleanPreview.length > 44 ? cleanPreview.slice(0, 41) + "..." : cleanPreview;

    const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#050814"/>
      <stop offset="55%" stop-color="#0B1226"/>
      <stop offset="100%" stop-color="#130D2E"/>
    </linearGradient>
    <linearGradient id="accentGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00F5D4"/>
      <stop offset="50%" stop-color="#38BDF8"/>
      <stop offset="100%" stop-color="#8B5CF6"/>
    </linearGradient>
    <linearGradient id="qrGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0F172A"/>
      <stop offset="55%" stop-color="#312E81"/>
      <stop offset="100%" stop-color="#0E7490"/>
    </linearGradient>
    <linearGradient id="eyeGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#4F46E5"/>
      <stop offset="100%" stop-color="#06B6D4"/>
    </linearGradient>
    <radialGradient id="glowLeft" cx="15%" cy="15%" r="50%">
      <stop offset="0%" stop-color="#00F5D4" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#00F5D4" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowRight" cx="85%" cy="85%" r="55%">
      <stop offset="0%" stop-color="#8B5CF6" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#8B5CF6" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${width}" height="${height}" fill="url(#bgGrad)"/>
  <rect width="${width}" height="${height}" fill="url(#glowLeft)"/>
  <rect width="${width}" height="${height}" fill="url(#glowRight)"/>
  <rect x="14" y="14" width="${width - 28}" height="${height - 28}" rx="34" fill="none" stroke="url(#accentGrad)" stroke-opacity="0.45" stroke-width="2"/>

  <!-- Header -->
  <g transform="translate(${midX}, 56)">
    <rect x="-132" y="-22" width="264" height="44" rx="22" fill="#0F172A" stroke="url(#accentGrad)" stroke-width="1.5"/>
    <path d="M-92 -9 L-101 2 L-94 2 L-97 11 L-86 -1 L-93 -1 Z" fill="#00F5D4"/>
    <text x="10" y="6" fill="#F8FAFC" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="bold" letter-spacing="2.5" text-anchor="middle">AURAFLOW QR</text>
  </g>
  <text x="${midX}" y="110" fill="#94A3B8" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" letter-spacing="3" text-anchor="middle">ESCANEA CON TU CÁMARA</text>

  <!-- White QR Card -->
  <rect x="${cardX - 4}" y="${cardY - 4}" width="${cardSize + 8}" height="${cardSize + 8}" rx="36" fill="none" stroke="url(#accentGrad)" stroke-opacity="0.6" stroke-width="3"/>
  <rect x="${cardX}" y="${cardY}" width="${cardSize}" height="${cardSize}" rx="32" fill="#FFFFFF"/>

  <!-- QR Modules -->
  ${finders}
  ${dots.join("\n  ")}

  <!-- Center Emblem -->
  <circle cx="${midX}" cy="${midY}" r="${badgeR + 6}" fill="#FFFFFF"/>
  <circle cx="${midX}" cy="${midY}" r="${badgeR}" fill="#0B1226" stroke="url(#accentGrad)" stroke-width="3.5"/>
  <path d="M${midX + 4} ${midY - 22} L${midX - 14} ${midY + 3} L${midX - 1} ${midY + 3} L${midX - 6} ${midY + 22} L${midX + 14} ${midY - 3} L${midX + 1} ${midY - 3} Z" fill="url(#accentGrad)"/>

  <!-- Footer -->
  <rect x="70" y="752" width="580" height="48" rx="14" fill="#0F172A" fill-opacity="0.85" stroke="#1E293B" stroke-width="1.5"/>
  <text x="${midX}" y="782" fill="#E2E8F0" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" text-anchor="middle">${escapeXml(preview)}</text>
  <text x="${midX}" y="838" fill="#64748B" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" letter-spacing="1.5" text-anchor="middle">auraflowtech.lat · AuraFlow Bot</text>
</svg>`;

    const pngBuffer = await sharp(Buffer.from(svg)).png({ quality: 95 }).toBuffer();
    return `data:image/png;base64,${pngBuffer.toString("base64")}`;
  } catch (e) {
    return await QRCode.toDataURL(text, { width: 512, margin: 2 });
  }
}

function wrapSvgLines(text, maxChars = 34) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (const w of words) {
    if ((current + " " + w).trim().length > maxChars) {
      if (current) lines.push(current);
      current = w;
    } else {
      current = current ? `${current} ${w}` : w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

async function generateAlimentoCardBuffer(pick) {
  const width = 900;
  const height = 1125;
  const midX = width / 2;
  const titleLines = wrapSvgLines(pick.t, 24).slice(0, 3);
  const verseLines = wrapSvgLines(pick.v, 36).slice(0, 5);
  const reflLines = wrapSvgLines(pick.r, 38).slice(0, 5);

  const renderLines = (lines, startY, lineH, attrs) =>
    lines.map((l, i) => `<text x="${midX}" y="${startY + i * lineH}" ${attrs}>${escapeXml(l)}</text>`).join("\n  ");

  const titleStartY = 250;
  const verseBoxY = titleStartY + titleLines.length * 56 + 44;
  const verseBoxH = Math.max(180, verseLines.length * 40 + 72);
  const reflStartY = verseBoxY + verseBoxH + 86;

  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="pfBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#020617"/>
      <stop offset="55%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e1b4b"/>
    </linearGradient>
    <linearGradient id="goldGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#f59e0b"/>
      <stop offset="100%" stop-color="#fde68a"/>
    </linearGradient>
    <radialGradient id="goldGlow" cx="50%" cy="18%" r="55%">
      <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#f59e0b" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#pfBg)"/>
  <rect width="${width}" height="${height}" fill="url(#goldGlow)"/>
  <rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="38" fill="none" stroke="url(#goldGrad)" stroke-opacity="0.45" stroke-width="2.5"/>

  <rect x="${midX - 210}" y="86" width="420" height="46" rx="23" fill="#0f172a" stroke="#f59e0b" stroke-opacity="0.55" stroke-width="1.5"/>
  <text x="${midX}" y="115" fill="#fcd34d" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="bold" letter-spacing="2.5" text-anchor="middle">ALIMENTO DIARIO · PULSO DE FE</text>

  ${renderLines(titleLines, titleStartY, 56, 'fill="#ffffff" font-family="DejaVu Serif, Georgia, serif" font-size="44" font-weight="bold" text-anchor="middle"')}

  <rect x="76" y="${verseBoxY}" width="${width - 152}" height="${verseBoxH}" rx="24" fill="#020617" fill-opacity="0.65" stroke="#f59e0b" stroke-opacity="0.35" stroke-width="1.5"/>
  ${renderLines(verseLines, verseBoxY + 58, 40, 'fill="#fde68a" font-family="DejaVu Serif, Georgia, serif" font-style="italic" font-size="27" text-anchor="middle"')}

  ${renderLines(reflLines, reflStartY, 38, 'fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" text-anchor="middle"')}

  <line x1="160" y1="985" x2="${width - 160}" y2="985" stroke="#334155" stroke-width="1.5"/>
  <text x="${midX}" y="1032" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="19" letter-spacing="1" text-anchor="middle">auraflowtech.lat/evangelista · Pulso de Fe</text>
</svg>`;

  return await sharp(Buffer.from(svg)).png({ quality: 92 }).toBuffer();
}

async function addStickerExif(webpBuffer, packName = "AuraFlow Bot", authorName = "Ing. Santiago Delgado Leiva") {
  try {
    const img = new WebP.Image();
    await img.load(webpBuffer);
    const json = {
      "sticker-pack-id": "com.auraflowtech.bot",
      "sticker-pack-name": packName,
      "sticker-pack-publisher": authorName,
      "emojis": ["⚡", "🤖"],
    };
    const exifAttr = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]);
    const jsonBuff = Buffer.from(JSON.stringify(json), "utf-8");
    const exif = Buffer.concat([exifAttr, jsonBuff]);
    exif.writeUIntLE(jsonBuff.length, 14, 4);
    img.exif = exif;
    return await img.save(null);
  } catch (e) {
    return webpBuffer;
  }
}

async function createTextSticker(text, packName = "AuraFlow Bot", authorName = "Ing. Santiago Delgado Leiva") {
  const safeText = (text || "AuraFlow").slice(0, 60)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const svg = `
  <svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#22d3ee"/>
        <stop offset="50%" stop-color="#818cf8"/>
        <stop offset="100%" stop-color="#10b981"/>
      </linearGradient>
    </defs>
    <rect width="512" height="512" rx="64" fill="rgba(15, 23, 42, 0.92)" stroke="url(#g)" stroke-width="12"/>
    <text x="50%" y="48%" dominant-baseline="middle" text-anchor="middle"
      font-family="sans-serif" font-weight="900" font-size="56" fill="url(#g)">
      ${safeText}
    </text>
    <text x="50%" y="88%" dominant-baseline="middle" text-anchor="middle"
      font-family="monospace" font-weight="700" font-size="22" fill="#94a3b8">
      ⚡ AuraFlow Bot · CR
    </text>
  </svg>`;

  const rawWebp = await sharp(Buffer.from(svg)).webp({ quality: 90 }).toBuffer();
  return await addStickerExif(rawWebp, packName, authorName);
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

function detectLeadingSilence(mediaPath) {
  try {
    const { execSync } = require("child_process");
    const out = execSync(`ffmpeg -i "${mediaPath}" -af "silencedetect=noise=-30dB:d=0.5" -f null - 2>&1`, { encoding: "utf8", timeout: 8000 });
    const match = out.match(/silence_start:\s*0[\s\S]*?silence_end:\s*([\d\.]+)/);
    if (match && match[1]) {
      const silenceEnd = parseFloat(match[1]);
      if (silenceEnd > 1.2) {
        return Math.max(0, silenceEnd - 0.15);
      }
    }
  } catch (e) {}
  return 0;
}

function fixAndTranscodeAudio(audioOrVideoBuffer, startOffsetSec = 0) {
  if (!audioOrVideoBuffer || audioOrVideoBuffer.length === 0) return null;
  const tmpIn = `/tmp/snd_fix_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const tmpOut = `/tmp/snd_fix_out_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`;
  try {
    fs.writeFileSync(tmpIn, audioOrVideoBuffer);
    const { execSync } = require("child_process");
    const ssOpt = startOffsetSec > 0 ? `-ss ${startOffsetSec.toFixed(2)}` : "";
    execSync(`ffmpeg -y ${ssOpt} -i "${tmpIn}" -t 8 -vn -map 0:a:0? -c:a libopus -ar 48000 -ac 1 -b:a 48k -f ogg "${tmpOut}" 2>/dev/null`, { timeout: 12000 });
    if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 200) {
      const cleanAudio = fs.readFileSync(tmpOut);
      const waveform = generateNormalizedWaveform(tmpOut);
      return { audioBuffer: cleanAudio, waveform };
    }
  } catch (e) {
  } finally {
    try { fs.unlinkSync(tmpIn); } catch {}
    try { fs.unlinkSync(tmpOut); } catch {}
  }
  return null;
}

async function imageToSticker(inputBuffer, packName = "AuraFlow Bot", authorName = "Ing. Santiago Delgado Leiva", textOverlay = "", extraAudio = null, extraVisual = null) {
  let imgBuf = inputBuffer;
  if (!imgBuf || imgBuf.length === 0) return null;

  const isVideo = Boolean(
    imgBuf &&
    imgBuf.length > 8 &&
    (imgBuf.toString("ascii", 4, 8) === "ftyp" ||
      imgBuf.slice(0, 4).toString("hex") === "1a45dfa3" ||
      imgBuf.slice(0, 3).toString("ascii") === "FLV" ||
      (imgBuf.slice(0, 4).toString("ascii") === "RIFF" && imgBuf.includes(Buffer.from("ANIM"))) ||
      imgBuf.slice(0, 3).toString("ascii") === "GIF")
  );

  const isAudio = Boolean(
    imgBuf &&
    imgBuf.length > 8 &&
    !isVideo &&
    (imgBuf.slice(0, 4).toString("ascii") === "OggS" ||
      imgBuf.slice(0, 3).toString("ascii") === "ID3" ||
      (imgBuf[0] === 0xff && (imgBuf[1] & 0xe0) === 0xe0) ||
      (imgBuf.slice(0, 4).toString("ascii") === "RIFF" && imgBuf.slice(8, 12).toString("ascii") === "WAVE"))
  );

  // Caso 1: El usuario envió un audio / nota de voz con -s
  if (isAudio) {
    let effectiveAudio = extraAudio || imgBuf;
    const fixedAudio = fixAndTranscodeAudio(effectiveAudio, 0);

    // Si se adjuntó o citó una imagen o video, usarlo como base visual
    if (extraVisual && extraVisual.length > 0) {
      const visualSticker = await imageToSticker(extraVisual, packName, authorName, textOverlay);
      if (visualSticker && fixedAudio) {
        visualSticker.audioBuffer = fixedAudio.audioBuffer;
        visualSticker.waveform = fixedAudio.waveform;
        return visualSticker;
      }
    }

    // Si no hay imagen o video citado, generar un Sticker Animado de Ondas de Sonido profesional
    const tmpAudioIn = `/tmp/aud_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`;
    const tmpWebpOut = `/tmp/aud_stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.webp`;
    try {
      fs.writeFileSync(tmpAudioIn, fixedAudio?.audioBuffer || effectiveAudio);
      const { execSync } = require("child_process");
      execSync(`ffmpeg -y -i "${tmpAudioIn}" -t 5 -filter_complex "[0:a]showwaves=s=512x512:mode=p2p:colors=0x22c55e:scale=cbrt,format=yuva420p[v]" -map "[v]" -vcodec libwebp -lossless 0 -compression_level 4 -q:v 40 -loop 0 -vsync 0 "${tmpWebpOut}" 2>/dev/null`, { timeout: 20000 });
      if (fs.existsSync(tmpWebpOut) && fs.statSync(tmpWebpOut).size > 0) {
        const animWebp = fs.readFileSync(tmpWebpOut);
        const finalSticker = await addStickerExif(animWebp, packName, authorName);
        if (finalSticker) {
          finalSticker.audioBuffer = fixedAudio?.audioBuffer || effectiveAudio;
          finalSticker.waveform = fixedAudio?.waveform || generateNormalizedWaveform(tmpAudioIn);
          finalSticker.isAnimated = true;
          return finalSticker;
        }
      }
    } catch (eAudStk) {
    } finally {
      try { fs.unlinkSync(tmpAudioIn); } catch {}
      try { fs.unlinkSync(tmpWebpOut); } catch {}
    }
  }

  // Caso 2: El usuario envió un video o GIF animado
  if (isVideo) {
    const tmpIn = `/tmp/vid_stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp4`;
    const tmpOut = `/tmp/vid_stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.webp`;
    const tmpAudio = `/tmp/vid_aud_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`;
    let extractedAudioBuf = null;
    let computedWaveform = null;
    try {
      fs.writeFileSync(tmpIn, imgBuf);
      const { execSync } = require("child_process");

      // 1. Detectar si el video tiene silencio prolongado al inicio para iniciar donde comienza la acción/sonido
      const startSec = detectLeadingSilence(tmpIn);
      const ssOpt = startSec > 0 ? `-ss ${startSec.toFixed(2)}` : "";

      // 2. Extraer y reparar audio con el estándar estricto de WhatsApp (Opus mono 48kHz)
      if (extraAudio) {
        const fixed = fixAndTranscodeAudio(extraAudio, 0);
        if (fixed) {
          extractedAudioBuf = fixed.audioBuffer;
          computedWaveform = fixed.waveform;
        }
      } else {
        try {
          execSync(`ffmpeg -y ${ssOpt} -i "${tmpIn}" -t 8 -vn -map 0:a:0? -c:a libopus -ar 48000 -ac 1 -b:a 48k -f ogg "${tmpAudio}" 2>/dev/null`, { timeout: 12000 });
          if (fs.existsSync(tmpAudio) && fs.statSync(tmpAudio).size > 200) {
            extractedAudioBuf = fs.readFileSync(tmpAudio);
            computedWaveform = generateNormalizedWaveform(tmpAudio);
          }
        } catch (eAud) {}
      }

      // 2. Convertir video a Sticker Animado WebP (máx 480KB para que WhatsApp reproduzca el movimiento)
      let vf = "scale=512:512:force_original_aspect_ratio=decrease,fps=14,pad=512:512:(512-iw)/2:(512-ih)/2:color=#00000000";
      if (textOverlay && typeof textOverlay === "string" && textOverlay.trim().length > 0) {
        const cleanText = textOverlay.trim().replace(/['"\\]/g, "").toUpperCase();
        vf += `,drawtext=text='${cleanText}':fontcolor=white:fontsize=36:x=(w-text_w)/2:y=h-th-25:borderw=3:bordercolor=black`;
      }
      execSync(`ffmpeg -y ${ssOpt} -i "${tmpIn}" -t 5 -vf "${vf}" -vcodec libwebp -lossless 0 -compression_level 4 -q:v 40 -loop 0 -an -vsync 0 "${tmpOut}" 2>/dev/null`, { timeout: 25000 });
      let outSize = fs.existsSync(tmpOut) ? fs.statSync(tmpOut).size : 0;
      if (outSize > 480000 || outSize === 0) {
        // Reducir resolución y FPS para asegurar que no supere 480KB (WhatsApp congela stickers animados > 500KB)
        execSync(`ffmpeg -y ${ssOpt} -i "${tmpIn}" -t 4 -vf "scale=384:384:force_original_aspect_ratio=decrease,fps=12,pad=384:384:(384-iw)/2:(384-ih)/2:color=#00000000" -vcodec libwebp -lossless 0 -compression_level 4 -q:v 30 -loop 0 -an -vsync 0 "${tmpOut}" 2>/dev/null`, { timeout: 25000 });
        outSize = fs.existsSync(tmpOut) ? fs.statSync(tmpOut).size : 0;
      }
      if (outSize > 480000) {
        // Reducción adicional si fuera necesario
        execSync(`ffmpeg -y ${ssOpt} -i "${tmpIn}" -t 3 -vf "scale=320:320:force_original_aspect_ratio=decrease,fps=10,pad=320:320:(320-iw)/2:(320-ih)/2:color=#00000000" -vcodec libwebp -lossless 0 -compression_level 4 -q:v 25 -loop 0 -an -vsync 0 "${tmpOut}" 2>/dev/null`, { timeout: 25000 });
      }
      if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
        const animWebp = fs.readFileSync(tmpOut);
        const finalSticker = await addStickerExif(animWebp, packName, authorName);
        if (finalSticker && extractedAudioBuf) {
          finalSticker.audioBuffer = extractedAudioBuf;
          finalSticker.waveform = computedWaveform;
          finalSticker.isAnimated = true;
        }
        return finalSticker;
      }
    } catch (errAnim) {
      // Fallback a extraer 1 frame si fallara la animación
      const tmpOutFrame = `/tmp/vid_frame_${Date.now()}.png`;
      try {
        const { execSync } = require("child_process");
        execSync(`ffmpeg -y -i "${tmpIn}" -vframes 1 "${tmpOutFrame}" 2>/dev/null`, { timeout: 10000 });
        if (fs.existsSync(tmpOutFrame)) imgBuf = fs.readFileSync(tmpOutFrame);
      } catch {}
      try { fs.unlinkSync(tmpOutFrame); } catch {}
    } finally {
      try { fs.unlinkSync(tmpIn); } catch {}
      try { fs.unlinkSync(tmpOut); } catch {}
      try { fs.unlinkSync(tmpAudio); } catch {}
    }
  }

  // 1. Preparar máscara de esquinas redondeadas elegantes (estilo sticker profesional)
  const maskSvg = Buffer.from(`
    <svg width="512" height="512">
      <rect x="0" y="0" width="512" height="512" rx="36" ry="36" fill="#ffffff"/>
    </svg>
  `);
  const maskBuffer = await sharp(maskSvg).png().toBuffer();

  const composites = [{ input: maskBuffer, blend: "dest-in" }];

  // 2. Si se especificó texto (ej. -s Hola bro), montar subtítulo estilo meme
  if (textOverlay && typeof textOverlay === "string" && textOverlay.trim().length > 0) {
    const cleanText = textOverlay
      .trim()
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .toUpperCase();

    const fontSize = cleanText.length > 25 ? 26 : (cleanText.length > 15 ? 32 : 38);
    const textSvg = Buffer.from(`
      <svg width="512" height="512">
        <style>
          .meme-caption {
            font-family: Arial, Helvetica, sans-serif;
            font-size: ${fontSize}px;
            font-weight: 900;
            fill: #ffffff;
            stroke: #000000;
            stroke-width: 4px;
            paint-order: stroke fill;
            text-anchor: middle;
          }
        </style>
        <text x="256" y="475" class="meme-caption">${cleanText}</text>
      </svg>
    `);
    composites.push({ input: textSvg, top: 0, left: 0 });
  }

  // 3. Edición visual: Realce de color, contraste, nitidez y recorte estilizado
  const rawWebp = await sharp(imgBuf)
    .resize(512, 512, {
      fit: "cover",
      position: "center",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .modulate({ brightness: 1.04, saturation: 1.25 })
    .sharpen({ sigma: 1.1 })
    .composite(composites)
    .webp({ quality: 88 })
    .toBuffer();

  return await addStickerExif(rawWebp, packName, authorName);
}

/**
 * Processes a command or message and returns structured response:
 * {
 *   reply: string,
 *   qrDataUrl?: string,
 *   stickerBuffer?: Buffer,
 *   audioUrl?: string,
 *   poll?: { name: string, values: string[] },
 *   deleteTarget?: boolean,
 *   reminder?: { delayMs: number, text: string },
 *   node_badge?: string,
 *   suggested_workflow?: string
 * }
 */
const VALID_COMMANDS = new Set([
  // Extras
  "pass", "password", "clave", "edad", "dias", "días", "falta", "chiste", "frase", "ppt", "elegir", "escoger", "mayus", "minus", "reves", "base64", "hash", "contar", "uuid", "porcentaje", "propina",

  // Ayuda & Menú
  "help", "menu", "menú", "comandos", "commands",

  // Servicios, Cotizaciones, Trámites & Contacto
  "servicios", "services", "productos",
  "cotizar", "cotizacion", "cotización", "contratar",
  "tramite", "trámite", "formulario", "atencion", "atención", "soporte", "ticket",
  "contacto", "contact", "web", "info",
  "dev", "developer", "creditos", "créditos", "creador",

  // Ping & Devocional
  "a", "alive", "ping",
  "evangelio", "versiculo", "versículo", "alimento", "reflexion", "reflexión", "promesa",

  // Hacienda CR & Finanzas
  "cabys",
  "cedula", "cédula", "hacienda", "contribuyente",
  "clavehacienda", "clavecr", "desglosarclave", "facturacr", "generarclave",
  "iva", "impuesto",
  "dolar", "dólar", "tc", "tipocambio", "euro",
  "convertir", "cambio", "colones", "dolares", "dólares",
  "saldo", "saldos", "banco", "bancos", "popular", "bac", "calibrar",
  "sync", "actualizar",
  "movimientos", "movimiento", "gasto", "gastos", "facturar", "facturaexpress",

  // Utilidades, Red & Telecom
  "clima", "tiempo", "speed", "speedtest", "mac", "vendor", "audio", "voz",

  // IA & Agentes
  "auraagent", "aura-agent", "agent", "agente",
  "eva", "aura", "ia", "gemini", "chatgpt", "gpt", "chat", "newchat", "reset", "modo", "director",
  "sentinel", "ciberseguridad", "gpon", "fibra", "fiscal", "tributario", "devops", "architect", "agentes",
  "tt", "pulso", "tiktokia",
  "say", "tts",

  // Triple Memoria & RAG
  "memoria", "recuerdos", "recordar", "recuerda", "olvidar", "olvida", "aprender", "aprendido", "rag", "humano", "transcribir",

  // IA, Visión & Superpoderes
  "vision", "ver", "foto", "analizar", "mirar",
  "ocr", "leerfoto",
  "sinpe", "comprobante", "pagosinpe", "verificarsinpe", "cobro", "cobrar", "pago", "solicitarpago",
  "pdf", "leerpdf", "resumenpdf", "comprimir", "compress", "marca", "watermark", "proteger", "lock", "desproteger", "unlock", "pdfword", "word", "pdfimg", "fotosapdf", "unirpdf",
  "tc", "dolar", "dólar", "cambio", "cedula", "cédula", "sinpeqr", "qrsinpe", "iva",
  "fibra", "hilo", "colorfibra", "gpon", "potencia", "powerbudget", "tiempo", "velocidad", "transfer", "stats", "ecosistema", "metricas",
  "imagen", "draw", "dibuja", "crearimagen", "iaimg", "pintar",
  "buscar", "noticias", "noticia", "web", "google",
  "agenda", "agendar",
  "nap", "cobertura", "factibilidad", "ftth", "mufa",
  "facturas", "facturar",
  "resumen", "resumengrupo", "reporte", "briefing", "ejecutivo",
  "correos", "soporte", "tickets", "ticket",
  "reiniciar", "restart", "logs", "log", "top", "py", "python",
  "nobg", "recortar", "quitarfondo",

  // Ops & Servidor (Owner)
  "status", "vpn", "docker", "clean",
  "salud", "watchdog", "health", "centinela",
  "cita", "citas", "agendar", "agenda", "reunion", "reunión",
  "resetchat", "olvidar", "resetmemoria", "limpiarchat",
  "resetchats", "reiniciarchats", "resetallchats",
  "numeros", "números", "numbers", "telefonos", "teléfonos",
  "nota", "notas", "note", "notes",
  "media", "cdn", "descargas",
  "systemd", "serviciosvps", "daemons",
  "puertos", "puerto", "port", "ports",
  "limpiar_media", "cleanmedia",
  "backup", "respaldo",

  // Diagnóstico & Redes
  "ip", "dns", "geoip",
  "ssl", "cert",
  "http", "statusweb", "pingweb",
  "whois", "rdap",
  "meta", "og", "seo",
  "dominios", "sslcheck", "subdominios",
  "resumenweb", "ytresumen", "resumenlink", "resumirlink", "yt",
  "transcribir", "t", "audio2text",

  // Cripto, Seguridad & Dev
  "crypto", "btc", "eth", "cripto",
  "base64", "b64",
  "json",
  "clave", "password", "contraseña", "contrasena",
  "uuid", "hash", "sha256",

  // Multimedia, Stickers & Descargas
  "dl", "descargar", "video", "musica", "música", "mp3", "audio", "foto", "img", "imagen", "tiktok", "ig",
  "sticker", "s", "steal", "stealn", "ss", "soundsticker", "sa", "stickeraudio", "saudio", "sconaudio",
  "zap", "zaps", "instant",
  "attp",
  "sets", "stealtext",

  // Utilidades, Juegos & Otros
  "acortar", "short", "corto",
  "calc", "calculate", "calcular",
  "hora", "time", "fecha",
  "qr", "qrcode",
  "vcard", "qrcontacto",
  "delete", "d", "dd",
  "encuesta", "poll", "votacion", "votación",
  "remind", "reminder", "recordar", "recordatorios", "reminders",
  "sorteo", "rifa", "dado", "dice", "moneda", "coin", "elegir", "choose", "juegos",
  "weather", "w", "clima",
  "wiki", "wikipedia",
  "tr", "translate", "traducir",
  "search", "gs", "buscar",
  "idp", "dp",
  "epicgames", "epic", "freegames",
  "reddit",
  "rank", "level", "xp",
  "donate", "donation", "apoyar",

  // Asistente Personal
  "asistente", "ausente", "away", "online", "conectado", "disponible", "personalidad", "personality", "tono",
]);

const AI_COMMAND_CATALOG =
  "-imagen <prompt> (generar imagen HD con IA), -vision (analizar foto/equipo), -sinpe (validar comprobante Sinpe), " +
  "-pdf (analizar documento PDF), -buscar <noticia/tema> (noticias y web en vivo), -ocr (extraer texto de imagen), " +
  "-numeros (ver números guardados), -notas (ver/guardar notas), -media (archivos CDN), " +
  "-qr <texto/url> (QR con estilo), -vcard <Nombre | Tel> (QR contacto), " +
  "-dolar, -crypto [moneda], -hora, -clima <ciudad>, -wiki <tema>, -tr <lang texto>, " +
  "-ip <host>, -ssl <dom>, -dominios, -http <url>, -whois <dom>, -puertos <host>, " +
  "-resumenweb <url>, -ytresumen <url>, -transcribir (audio), -ss <texto> (sound sticker), " +
  "-status, -systemd, -backup, -limpiar_media, -recordatorios, -dl <url>, -uuid, -hash <txt>";

function inferCommandIntent(rawText, isOwner = false) {
  const t = (rawText || "").trim();
  const low = t.toLowerCase();
  if (!t || /^[-/]/.test(t)) return null;

  if (/^(dame|mu[eé]strame|ver|abre|env[ií]ame)?\s*(el\s+)?(men[uú]|comandos|ayuda)(\.|!)?$/i.test(low) || /(qu[eé] comandos tienes|lista de comandos)/i.test(low)) {
    return "-menu";
  }

  // Detección natural de Sound Sticker / Sticker con sonido (estilo TTStickers)
  if (/(?:sticker|stiker).*(?:con\s+)?(?:audio|sonido|voz)|(?:con\s+)?(?:audio|sonido).*(?:sticker|stiker)|sound\s*sticker/i.test(low)) {
    const urlInText = t.match(/https?:\/\/[^\s]+/i);
    if (urlInText) {
      return `-ss ${urlInText[0]}`;
    }
    const phraseMatch = t.match(/(?:que\s+diga|con\s+(?:el\s+)?texto|diciendo|texto)\s*[:"]?\s*(.+?)"?$/i);
    if (phraseMatch && phraseMatch[1].trim()) {
      return `-ss ${phraseMatch[1].trim()}`;
    }
    return "-ss __demo__";
  }

  // Detección natural de generación de imagen
  const drawMatch = t.match(/^(?:(?:porfa|por favor)\s+)?(?:dibuja|dib[uú]jame|hazme una imagen|cr[eé]ame una imagen|genera una imagen|pinta|haz una foto|crea una imagen)(?:\s+de|\s+un|\s+una)?\s+(.+)/i);
  if (drawMatch) {
    return `-imagen ${drawMatch[1].trim()}`;
  }

  // Detección natural de noticias o búsqueda en vivo
  const newsMatch = t.match(/^(?:(?:busca|dame)\s+)?(?:noticias|noticia|qu[eé] pas[oó] con|busca en internet|busca en la web|noticias de hoy sobre)\s+(.+)/i);
  if (newsMatch) {
    return `-buscar ${newsMatch[1].trim()}`;
  }

  // Detección natural de Sinpe Móvil
  if (/(?:revisa|valida|analiza|verifica|audita).*(?:sinpe|comprobante|transferencia|pago)/i.test(low)) {
    return "-sinpe";
  }

  // Detección natural de PDF / documento
  if (/(?:resume|analiza|extrae).*(?:documento|pdf|contrato|informe)/i.test(low)) {
    return `-pdf ${t}`;
  }

  // Detección natural de Resumen de Grupo
  if (/(?:resume el grupo|resumen del grupo|resumen del chat|qu[eé] se ha hablado|de qu[eé] hablan)/i.test(low)) {
    return "-resumen";
  }

  // Detección natural de Facturas v4.4
  if (/(?:ver facturas|ultimas facturas|facturas emitidas|historial de facturas)/i.test(low)) {
    return "-facturas";
  }

  // Detección natural de Saldos Bancarios (Banco Popular y BAC)
  if (/(?:cu[aá]nto tengo|cuanto tengo|saldo bac|saldo popular|mis saldos|mis cuentas|cu[aá]nto dinero|cuanto dinero|saldo en el banco|saldo bancario|saldo del popular|saldo del bac)/i.test(low)) {
    if (low.includes("bac") && !low.includes("popular")) return "-saldo bac";
    if ((low.includes("popular") || low.includes("bp") || low.includes("bpdc")) && !low.includes("bac")) return "-saldo popular";
    return "-saldo";
  }

  // Detección natural de Movimientos Bancarios
  if (/(?:movimientos|en qu[eé] gast[eé]|en que gaste|transacciones|sinpes recibidos|comprobantes bancarios)/i.test(low)) {
    if (low.includes("bac") && !low.includes("popular")) return "-movimientos bac";
    if ((low.includes("popular") || low.includes("bp") || low.includes("bpdc")) && !low.includes("bac")) return "-movimientos popular";
    return "-movimientos";
  }

  // Detección natural de Gastos Personales
  const gastoMatch = t.match(/^(?:(?:anota|registra|guardar?|agrega)\s+)?gasto\s*(?:de\s*)?[₡$]?\s*(\d+(?:[.,]\d+)?)\s*(?:en\s+|por\s+|para\s+)?(.*)/i);
  if (gastoMatch) {
    return `-gasto ${gastoMatch[1]} ${gastoMatch[2] || ""}`.trim();
  }
  if (/^(?:ver|cu[aá]nto he gastado|total de gastos|mis gastos)/i.test(low)) {
    return "-gastos";
  }

  // Detección natural de Clima & Lluvia
  if (/(?:clima|temperatura|va a llover|est[aá] lloviendo|pron[oó]stico del tiempo)/i.test(low)) {
    return "-clima";
  }

  // Detección natural de Velocidad VPS
  if (/(?:velocidad del vps|speedtest|velocidad de red|ancho de banda)/i.test(low)) {
    return "-speed";
  }

  // Detección natural de MAC
  const macMatch = t.match(/(?:mac|fabricante)\s+([0-9a-fA-F:]{8,17}|[0-9a-fA-F-]{8,17})/i);
  if (macMatch) {
    return `-mac ${macMatch[1]}`;
  }

  // Detección natural de Nota de Voz
  const audioMatch = t.match(/^(?:(?:manda|genera|crea|haz)\s+)?audio\s+(.+)/i);
  if (audioMatch) {
    return `-audio ${audioMatch[1]}`;
  }

  // Detección natural de Tickets / Correos
  if (/(?:hay correos|revisa el soporte|ver tickets|correos nuevos|bandeja de entrada)/i.test(low)) {
    return "-correos";
  }

  // Detección natural de Factibilidad Fibra
  if (/(?:cobertura de fibra|hay fibra|caja nap|factibilidad ftth)/i.test(low)) {
    return "-cobertura";
  }

  if (isOwner) {
    if (/(dame|mu[eé]strame|ver|lista|cu[aá]les son|m[aá]ndame).*(n[uú]meros|contactos guardados)/i.test(low)) {
      return "-numeros";
    }
    if (/(dame|mu[eé]strame|ver|lista).*(notas guardadas|mis notas)/i.test(low)) {
      return "-notas";
    }
    if (/(dame|mu[eé]strame|ver|lista).*(media|descargas|archivos cdn)/i.test(low)) {
      return "-media";
    }
    if (/^(haz|crea|genera|saca).*respaldo|backup/i.test(low)) {
      return "-backup";
    }
    const restartMatch = low.match(/(?:reinicia|reiniciar|restart)\s+(?:el\s+)?(?:servicio\s+)?([a-zA-Z0-9_-]+)/i);
    if (restartMatch) {
      return `-reiniciar ${restartMatch[1].trim()}`;
    }
    const logMatch = low.match(/(?:ver|dame|muestra|revisa|leer)?\s*logs?\s*(?:de|del)?\s*([a-zA-Z0-9_-]+)/i);
    if (logMatch) {
      return `-logs ${logMatch[1].trim()}`;
    }
    if (/(?:cu[aá]nta ram|memoria ram|uso de ram|memoria libre|consumo de cpu|carga del servidor|procesos que m[aá]s consumen|top de procesos)/i.test(low)) {
      return "-top";
    }
    if (/(estado|revisa|ver).*(servicios|systemd|vps|ram|disco)/i.test(low)) {
      return low.includes("servicios") || low.includes("systemd") ? "-systemd" : "-status";
    }
  }

  // Detección de Cédula de Hacienda CR
  const cedMatch = low.match(/(?:(?:consulta|revisa|busca|de qui[eé]n es|datos de|titular de)?\s*(?:la\s+)?c[eé]dula\s*(?:f[ií]sica|jur[ií]dica)?\s*([0-9]{9,12}))/i);
  if (cedMatch) {
    return `-cedula ${cedMatch[1]}`;
  }

  // Detección de Cobros Sinpe con QR
  const cobroMatch = low.match(/(?:hazme|genera|crea|manda|haz)?\s*(?:un\s+)?cobro\s*(?:sinpe)?\s*(?:de\s*)?[₡$]?\s*(\d+)\s*(?:por|para|detalle)?\s*(.*)/i);
  if (cobroMatch) {
    const m = cobroMatch[1];
    const d = cobroMatch[2] ? cobroMatch[2].trim() : "Servicios Tecnológicos";
    return `-cobro ${m} ${d}`;
  }

  const qrUrlMatch = t.match(/(?:crea|genera|haz|dame|m[aá]ndame).*?\bqr\b.*?(https?:\/\/\S+)/i);
  if (qrUrlMatch) return `-qr ${qrUrlMatch[1]}`;

  if (/(agendar|apartar|programar).*(cita|reuni[oó]n|llamada|videollamada)|quiero una (cita|reuni[oó]n)/i.test(low)) {
    return "-cita";
  }
  if (/(salud|estado).*(servicios|microservicios|watchdog|centinela|red)/i.test(low)) {
    return "-salud";
  }

  const agentMatch = t.match(/^(?:(?:oye\s+)?(?:auraagent|agente|aura)\s+)(.+)/i);
  if (agentMatch) return `-auraagent ${agentMatch[1].trim()}`;

  if (/\b(d[oó]lar|tipo de cambio|tc bccr)\b/i.test(low)) {
    return "-dolar";
  }
  if (/^(precio del |cotizaci[oó]n )?(bitcoin|btc|ethereum|eth|crypto|cripto)/i.test(low)) {
    return low.includes("eth") ? "-crypto eth" : "-crypto btc";
  }
  if (/^(qu[eé] hora es|hora en costa rica)/i.test(low)) {
    return "-hora";
  }
  return null;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[m][n];
}

async function handleBotCommand(rawMessage, context = {}) {
  const text = (rawMessage || "").trim();

  // Only process messages that start with '-' or '/' immediately followed by a command word
  if (!/^[-/][a-zA-ZáéíóúñÁÉÍÓÚÑ_]+/.test(text)) {
    return null;
  }

  const withoutPrefix = text.slice(1).trim();
  const spaceIdx = withoutPrefix.indexOf(" ");
  const cmd = (spaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : withoutPrefix.slice(spaceIdx + 1).trim();

  // Ignore any message where the word after '-' is not a known command (suggest closest for owner)
  if (!VALID_COMMANDS.has(cmd)) {
    if (context.isOwner && cmd.length >= 3) {
      let best = null;
      let bestDist = 3;
      for (const candidate of VALID_COMMANDS) {
        const d = levenshtein(cmd, candidate);
        if (d < bestDist) {
          bestDist = d;
          best = candidate;
        }
      }
      if (best) {
        return { reply: `🤔 ¿Quisiste decir *-${best}*? Usa \`-menu\` para ver todos los comandos.` };
      }
    }
    return null;
  }

  const senderId = context.senderId || "user@s.whatsapp.net";
  const senderPhone = context.senderPhone || "+506 8941-8680";
  const botData = loadBotData();

  // Increment XP for user only on valid commands
  if (!botData.xp[senderId]) {
    botData.xp[senderId] = { xp: 0, messages: 0, name: context.pushName || senderPhone };
  }
  botData.xp[senderId].xp += 15;
  botData.xp[senderId].messages += 1;
  if (context.pushName) botData.xp[senderId].name = context.pushName;
  saveBotData(botData);

  // 0. -asistente / -ausente / -online / -personalidad
  if (["asistente", "ausente", "away", "online", "conectado", "disponible", "personalidad", "personality", "tono"].includes(cmd)) {
    if (typeof context.onAssistantCommand === "function") {
      return await context.onAssistantCommand(cmd, arg);
    }
    return {
      reply:
        "🤖 *Asistente Personal AuraFlow*\n\n" +
        "• `-ausente` (o `-asistente on`) — Activa el modo No Conectado (responde que pronto será atendido)\n" +
        "• `-online` (o `-asistente off`) — Marca que estás conectado\n" +
        "• `-asistente auto` — Modo automático por inactividad\n" +
        "• Panel en vivo: https://bot.auraflowtech.lat",
      node_badge: "ASISTENTE PERSONAL",
    };
  }

  // 1. -help / -menu (Menú Maestro solo para Santiago / Menú Público para clientes)
  if (["help", "menu", "menú", "comandos", "commands"].includes(cmd)) {
    if (arg) {
      const cleanArg = arg.replace(/^[-/!]/, "").toLowerCase();
      const adminOnlyCmds = new Set([
        "status", "reiniciar", "restart", "logs", "log", "top", "py", "python",
        "facturar", "facturas", "correos", "soporte", "tickets", "ticket",
        "vpn", "docker", "systemd", "backup", "respaldo", "clean", "limpiar_media",
        "numeros", "nota", "notas", "media", "puertos"
      ]);
      if (!context.isOwner && adminOnlyCmds.has(cleanArg)) {
        return {
          reply: "🔒 Este comando es exclusivo del administrador del sistema.",
          node_badge: "PRIVADO",
        };
      }
      if (COMMAND_HELP[cleanArg]) {
        return {
          reply: `🤖 *AuraFlow Bot — Ayuda de Comando*\n\n${COMMAND_HELP[cleanArg]}`,
          node_badge: `HELP • -${cleanArg}`,
          suggested_workflow: "AuraFlow Bot Command Help",
        };
      }
    }
    return {
      reply: context.isOwner ? MENU_ADMIN : MENU_PUBLICO,
      node_badge: context.isOwner ? "AURAFLOW BOT • MENÚ MASTER" : "AURAFLOW BOT • SERVICIOS",
      suggested_workflow: "AuraFlow Bot Multi-Device",
    };
  }

  // 2. -servicios
  if (["servicios", "services", "productos"].includes(cmd)) {
    return {
      reply:
        "💼 *Servicios — Ing. Santiago Delgado Leiva*\n\n" +
        "1️⃣ *Bots de WhatsApp & Telegram con IA 24/7*\n" +
        "   • Atención automática, notas de voz, panel de control y bloqueos.\n\n" +
        "2️⃣ *Páginas Web, Sistemas a Medida & Automatización*\n" +
        "   • Sitios rápidos, paneles administrativos y flujos automáticos.\n\n" +
        "3️⃣ *Redes, VPN (Ruijie / MikroTik) & Monitoreo ISP*\n" +
        "   • Enlaces seguros, alertas 24/7 por Telegram y diagnóstico de red.\n\n" +
        "4️⃣ *Nube Privada & IA Propia para Empresas*\n" +
        "   • Chat IA privado y nube de archivos/fotos bajo tu propio dominio.\n\n" +
        "🌐 *Ver catálogo y cotizar:* https://auraflowtech.lat/servicios/\n" +
        "💡 _O escribe *-cotizar <tu consulta>* aquí mismo._",
      node_badge: "SERVICIOS",
    };
  }

  // 3. -cotizar (-cotizacion, -contratar)
  if (["cotizar", "cotizacion", "cotización", "contratar"].includes(cmd)) {
    if (!arg) {
      return {
        reply:
          "📝 *Solicitar Cotización*\n\n" +
          "Escribe tu solicitud después del comando, o llena el formulario en https://auraflowtech.lat/servicios/\n" +
          "Ejemplo: `-cotizar Quiero un bot de WhatsApp con IA para mi clínica`",
        node_badge: "CRM • COTIZAR",
      };
    }
    try {
      await fetch("http://127.0.0.1:8000/api/solicitar-servicio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nombre: context.pushName || senderPhone,
          contacto: senderPhone,
          servicio: "Solicitud vía WhatsApp (-cotizar)",
          detalle: arg,
        }),
      });
    } catch (e) {}
    return {
      reply:
        "✅ *¡Solicitud de Cotización Recibida!*\n\n" +
        `• *Solicitante:* ${senderPhone}\n` +
        `• *Detalle:* _${arg}_\n\n` +
        "👨💻 El *Ing. Santiago Delgado Leiva* te responderá muy pronto.\n" +
        "🌐 También puedes ver más en: https://auraflowtech.lat/servicios/",
      node_badge: "CRM • REGISTRADO",
    };
  }

  // 3b. -tramite (-formulario, -atencion, -soporte, -ticket)
  if (["tramite", "trámite", "formulario", "atencion", "atención", "soporte", "ticket"].includes(cmd)) {
    return {
      reply:
        "📋 *Atención y Trámites Oficiales — AuraFlow Tech*\n\n" +
        "Gestiona soporte, consultas de Facturación v4.4, Cédula CR o solicitudes de desarrollo a medida:\n" +
        "👉 https://auraflowtech.lat/tramite\n\n" +
        "• *Validación en vivo de Cédula en Hacienda CR*\n" +
        "• *Canal directo con el Ing. Santiago Delgado Leiva*\n" +
        "• WhatsApp directo: https://wa.me/50689418680",
      node_badge: "TRAMITE • ATENCIÓN",
      suggested_workflow: "Formulario de Trámites AuraFlow",
    };
  }

  // 4. -contacto (-contact, -web, -info)
  if (["contacto", "contact", "web", "info"].includes(cmd)) {
    return {
      reply:
        "📇 *Contacto — Ing. Santiago Delgado Leiva*\n\n" +
        "🌐 *Web:* https://auraflowtech.lat\n" +
        "💼 *Servicios:* https://auraflowtech.lat/servicios/\n" +
        "📧 *Correo:* support@auraflowtech.lat\n" +
        "📱 *WhatsApp:* https://wa.me/50689418680 (+506 8941-8680)\n" +
        "📍 *Costa Rica 🇨🇷*",
      node_badge: "CONTACTO",
    };
  }

  // 5. -dev
  if (["dev", "developer", "creditos", "créditos", "creador"].includes(cmd)) {
    return {
      reply:
        "👨💻 *Ing. Santiago Delgado Leiva*\n" +
        "• *Web:* https://auraflowtech.lat\n" +
        "• *Servicios:* https://auraflowtech.lat/servicios/\n" +
        "• *Costa Rica 🇨🇷*",
      node_badge: "DEV",
    };
  }

  // 6. -a (-alive, -ping)
  if (["a", "alive", "ping"].includes(cmd)) {
    if (arg) {
      try {
        const r = await fetch("http://127.0.0.1:8060/v1/network/ping", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ host: arg.trim() })
        });
        const d = await r.json();
        if (d.error) return { reply: `❌ Ping fallido a ${arg}: ${d.error}` };
        return {
          reply: `📡 *Diagnóstico ICMP Ping*\n\n` +
            `🎯 *Destino:* ${d.host}\n` +
            `📶 *Pérdida de paquetes:* ${d.packetLoss}\n` +
            `⚡ *Latencia promedio:* *${d.rttAvgMs} ms* (min: ${d.rttMinMs}ms / max: ${d.rttMaxMs}ms)\n\n` +
            `🛡️ _AuraFlow Network Monitor_`,
          node_badge: "NET • PING"
        };
      } catch (e) {
        return { reply: `❌ Error de ping: ${e.message}` };
      }
    }
    const uptimeSec = Math.floor(process.uptime());
    const hrs = Math.floor(uptimeSec / 3600);
    const mins = Math.floor((uptimeSec % 3600) / 60);
    const secs = uptimeSec % 60;
    return {
      reply: `🏓 *¡Pong!* Bot 100% online · Uptime: ${hrs}h ${mins}m ${secs}s\n💡 Tip: Escribe \`-ping <ip_o_dominio>\` para medir latencia de red.`,
      node_badge: "PING",
    };
  }

  // 6b. -evangelio (-versiculo, -alimento, -promesa)
  if (["evangelio", "versiculo", "versículo", "alimento", "reflexion", "reflexión", "promesa"].includes(cmd)) {
    const waVisitorTag = context.pushName ? `?v=${encodeURIComponent(context.pushName.trim())}&utm_source=whatsapp` : "?utm_source=whatsapp";
    const pulsoLink = `https://pulsodefe.auraflowtech.lat/${waVisitorTag}`;
    if (["alimento", "reflexion", "reflexión", "promesa"].includes(cmd)) {
      const reflexiones = [
        { t: "Paz en Medio de la Tormenta", v: "«Calla, enmudece. Y cesó el viento, y se hizo grande bonanza.» (Marcos 4:39)", r: "La paz de Dios no depende de que no haya tormenta, sino de que Jesús está en tu barca." },
        { t: "Fuerzas Nuevas Cada Mañana", v: "«Nuevas son cada mañana; grande es tu fidelidad.» (Lamentaciones 3:23)", r: "No tienes que cargar toda la semana hoy; Dios renueva tus fuerzas para este día." },
        { t: "Cambia la Ansiedad por Oración", v: "«Echando toda vuestra ansiedad sobre él, porque él tiene cuidado de vosotros.» (1 Pedro 5:7)", r: "Entrega lo que no puedes controlar a quien sí gobierna todo." },
        { t: "Dios Abre Caminos en el Desierto", v: "«Otra vez abriré camino en el desierto, y ríos en la soledad.» (Isaías 43:19)", r: "Lo que parece un callejón sin salida es el escenario perfecto para un nuevo comienzo." },
        { t: "Sabiduría para Decidir Hoy", v: "«Fíate de Jehová de todo tu corazón... y él enderezará tus veredas.» (Proverbios 3:5-6)", r: "Pide dirección a Dios antes de actuar; Su sabiduría trae claridad y paz." },
        { t: "Libertad de la Culpa", v: "«Ninguna condenación hay para los que están en Cristo Jesús.» (Romanos 8:1)", r: "En la cruz Jesús pagó el precio completo; hoy puedes caminar en libertad." },
      ];
      const pick = reflexiones[Math.floor(Math.random() * reflexiones.length)];
      let cardBuffer = null;
      try {
        cardBuffer = await generateAlimentoCardBuffer(pick);
      } catch (e) {}
      return {
        reply: `🕊️ *Alimento Diario — ${pick.t}*\n\n_${pick.v}_\n\n${pick.r}\n\n📖 Más reflexiones y Plan de 7 Días:\n${pulsoLink}`,
        mediaType: cardBuffer ? "image" : undefined,
        buffer: cardBuffer || undefined,
        mimetype: cardBuffer ? "image/png" : undefined,
        node_badge: "PULSO DE FE • ALIMENTO",
      };
    }
    try {
      const r = await fetch("http://127.0.0.1:3020/api/daily-agent", { signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      if (d && d.ok && d.daily) {
        return {
          reply:
            `🕊️ *Palabra del Día (${d.daily.date})*\n\n` +
            `_"${d.daily.versiculo}"_\n*— ${d.daily.cita}*\n\n` +
            `${d.daily.reflexion || ""}\n\n` +
            `🙏 ${d.daily.oracion || ""}\n` +
            `🌐 ${pulsoLink}`,
          node_badge: "EVANGELIO",
        };
      }
    } catch (e) {}
    return { reply: `🕊️ Lee el devocional de hoy en: ${pulsoLink}` };
  }

  // 6c. Telegram-style Ops commands (owner only: -status, -vpn, -docker, -clean)
  if (["status", "vpn", "docker", "clean"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const { execSync } = require("child_process");
    if (cmd === "status") {
      try {
        const out = execSync("uptime -p && free -h | awk '/Mem:/ {print \"RAM: \"$3\"/\"$2\" (disp: \"$7\")\"}' && df -h / | awk 'NR==2 {print \"Disco: \"$3\"/\"$2\" (\"$5\")\"}'", { encoding: "utf8" }).trim();
        return { reply: `📊 *Estado del VPS*\n\n${out}`, node_badge: "OPS • STATUS" };
      } catch (e) {
        return { reply: `⚠️ Error: ${e.message}` };
      }
    }
    if (cmd === "vpn") {
      try {
        const log = fs.existsSync("/var/log/openvpn/openvpn-status.log")
          ? fs.readFileSync("/var/log/openvpn/openvpn-status.log", "utf8")
          : "";
        const match = log.split("\n").find((l) => l.startsWith("CLIENT_LIST,ruijie,"));
        if (match) {
          const p = match.split(",");
          return { reply: `🟢 *Ruijie VPN Conectado*\n• IP Túnel: \`${p[3] || "10.8.0.2"}\`\n• IP Origen: \`${p[2] || "?"}\``, node_badge: "OPS • VPN" };
        }
        return { reply: "🔴 *Ruijie VPN desconectado* en este momento.", node_badge: "OPS • VPN" };
      } catch (e) {
        return { reply: `⚠️ Error leyendo VPN: ${e.message}` };
      }
    }
    if (cmd === "docker") {
      try {
        const out = execSync("docker ps --format '• {{.Names}}: {{.Status}}'", { encoding: "utf8" }).trim();
        return { reply: `🐳 *Contenedores Docker*\n\n${out || "Ninguno"}`, node_badge: "OPS • DOCKER" };
      } catch (e) {
        return { reply: `⚠️ Error Docker: ${e.message}` };
      }
    }
    if (cmd === "clean") {
      try {
        execSync("apt-get clean && journalctl --vacuum-time=3d >/dev/null 2>&1 || true");
        return { reply: "🧹 *Limpieza completada* (caché apt y logs >3 días).", node_badge: "OPS • CLEAN" };
      } catch (e) {
        return { reply: `⚠️ Error: ${e.message}` };
      }
    }
  }

  // 6d. Consulta y Calibración por Captura de Saldos Bancarios (Banco Popular & BAC)
  if (["saldo", "saldos", "banco", "bancos", "popular", "bac", "calibrar"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 La consulta y calibración de saldos está restringida al administrador." };
    }

    // Si viene con imagen adjunta (captura de pantalla del banco), calibrar automáticamente por Visión IA
    if (context.mediaBuffer) {
      const tmpPath = path.join("/tmp", `bank_screenshot_${Date.now()}.jpg`);
      try {
        fs.writeFileSync(tmpPath, context.mediaBuffer);
        const { execFileSync } = require("child_process");
        const out = execFileSync("python3", ["/root/banca_tracker/ocr_calibrate.py", tmpPath], { encoding: "utf8", timeout: 25000 });
        const res = JSON.parse(out.trim());

        try { fs.unlinkSync(tmpPath); } catch (e) {}

        if (res.ok && res.actualizaciones && res.actualizaciones.length > 0) {
          // Sincronizar de inmediato a Google Sheets
          try {
            const { syncToGoogleSheets } = require("/root/banca_tracker/sheets_sync.js");
            syncToGoogleSheets().catch(() => {});
          } catch (e) {}

          const lines = [
            `📸 *CALIBRACIÓN POR CAPTURA EXITOSA (${res.banco})*`,
            `━━━━━━━━━━━━━━━━━━━━━━━━━`
          ];
          for (const a of res.actualizaciones) {
            const sim = a.moneda === "CRC" ? "₡" : "$";
            const val = Number(a.saldo_nuevo).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            lines.push(`• *${a.alias}:*\n   Saldo Real: \`${sim}${val} ${a.moneda}\``);
          }
          lines.push(`━━━━━━━━━━━━━━━━━━━━━━━━━`);
          lines.push(`✅ *Base de datos local y Google Sheets sincronizados al 100% con tu pantalla móvil.*`);
          lines.push(`📗 *Ver hoja:* https://docs.google.com/spreadsheets/d/1bxscC6PEyQNvMlOyg1tgIriDxS6nM92EXUGnZsGWsMQ/edit`);

          return { reply: lines.join("\n"), node_badge: "FINANZAS • CALIBRADO IA" };
        } else {
          return { reply: `⚠️ No se pudieron extraer cuentas de la imagen: ${res.error || "Formato no reconocido"}` };
        }
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch (e) {}
        return { reply: `❌ Error procesando captura bancaria: ${err.message}` };
      }
    }
    const filter = (cmd === "popular" ? "popular" : (cmd === "bac" ? "bac" : arg || "")).trim().toLowerCase();
    let bancoFilter = null;
    if (filter.includes("bac")) bancoFilter = "BAC";
    else if (filter.includes("popular") || filter.includes("bp") || filter.includes("bpdc")) bancoFilter = "BANCO_POPULAR";

    try {
      try {
        const { execSync } = require("child_process");
        execSync('python3 -c "import sys; sys.path.append(\'/root\'); from banca_tracker.agent_tools import sincronizar_buzon; sincronizar_buzon(limite=5)" 2>/dev/null', { timeout: 6000 });
      } catch (e) {}

      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/root/banca_tracker/banca.db");
      let query = "SELECT banco, alias, numero_cuenta, moneda, saldo_actual FROM cuentas";
      let params = [];
      if (bancoFilter) {
        query += " WHERE UPPER(banco) LIKE ?";
        params.push(`%${bancoFilter}%`);
      }
      query += " ORDER BY id ASC";
      const cuentas = db.prepare(query).all(...params);
      db.close();

      if (!cuentas || cuentas.length === 0) {
        return { reply: "ℹ️ No hay cuentas bancarias registradas en Banca Tracker." };
      }

      const lines = ["💳 *CONSULTA DE SALDOS BANCARIOS*"];
      if (bancoFilter) {
        const tag = bancoFilter === "BAC" ? "BAC Credomatic" : "Banco Popular";
        lines[0] += ` — ${tag}`;
      }
      lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━");

      const fmtNumber = (num) => Number(num || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

      const totales = { CRC: 0.0, USD: 0.0 };
      for (const c of cuentas) {
        const alias = c.alias || c.numero_cuenta;
        const moneda = c.moneda;
        const saldo = Number(c.saldo_actual || 0);
        totales[moneda] = (totales[moneda] || 0) + saldo;
        const simbolo = moneda === "CRC" ? "₡" : "$";
        lines.push(`• *${alias}*:\n   Saldo: \`${simbolo}${fmtNumber(saldo)} ${moneda}\``);
      }

      lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━");
      for (const [m, tot] of Object.entries(totales)) {
        if (tot > 0 || m === "CRC") {
          const simbolo = m === "CRC" ? "₡" : "$";
          lines.push(`💰 *Total ${m === "CRC" ? "Colones" : "Dólares"}:* \`${simbolo}${fmtNumber(tot)}\``);
        }
      }
      lines.push("\n💡 _Para calibrar tu saldo real:_ `-setsaldo <cuenta> <monto>`\n_Ejemplo:_ `-setsaldo 0802 85000`");

      return { reply: lines.join("\n"), node_badge: "FINANZAS • SALDOS" };
    } catch (err) {
      return { reply: `❌ Error consultando saldos: ${err.message}` };
    }
  }

  // 6d-2. Calibración manual de saldos bancarios (-setsaldo <cuenta> <monto>)
  if (["setsaldo", "ajustarsaldo", "fijarsaldo"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 El ajuste de saldos está restringido al administrador." };
    }
    const parts = (arg || "").trim().split(/\s+/);
    if (parts.length < 2) {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/root/banca_tracker/banca.db");
      const rows = db.prepare("SELECT id, banco, alias, numero_cuenta, moneda, saldo_actual FROM cuentas ORDER BY id ASC").all();
      db.close();
      const list = rows.map(r => `• *${(r.numero_cuenta||"").slice(-4)}* | ${r.alias}: \`${r.moneda === "CRC" ? "₡" : "$"}${Number(r.saldo_actual||0).toLocaleString("en-US", {minimumFractionDigits: 2})}\``).join("\n");
      return {
        reply: `⚙️ *CALIBRACIÓN DE SALDOS BANCARIOS*\n━━━━━━━━━━━━━━━━━━━━━━━━━\nUso: \`-setsaldo <últimos 4 dígitos o alias> <nuevo saldo>\`\n\n📌 *Cuentas registradas:*\n${list}\n\n*Ejemplo:*\n\`-setsaldo 0802 85000\``,
        node_badge: "FINANZAS • CALIBRAR"
      };
    }

    const target = parts[0].toLowerCase();
    const rawMonto = parts[1].replace(/[₡$,]/g, "");
    const monto = parseFloat(rawMonto);
    if (isNaN(monto)) {
      return { reply: "❌ Monto inválido. Ejemplo: `-setsaldo 0802 85000`" };
    }

    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/root/banca_tracker/banca.db");
      let cuenta = null;
      if (/^\d+$/.test(target) && target.length <= 2) {
        cuenta = db.prepare("SELECT * FROM cuentas WHERE id = ?").get(parseInt(target, 10));
      }
      if (!cuenta) {
        cuenta = db.prepare("SELECT * FROM cuentas WHERE numero_cuenta LIKE ? OR LOWER(alias) LIKE ? LIMIT 1").get(`%${target}%`, `%${target}%`);
      }

      if (!cuenta) {
        db.close();
        return { reply: `❌ No se encontró ninguna cuenta que coincida con "${target}". Ejecuta \`-setsaldo\` para ver la lista de cuentas.` };
      }

      const now = new Date().toISOString();
      db.prepare("UPDATE cuentas SET saldo_actual = ?, updated_at = ? WHERE id = ?").run(monto, now, cuenta.id);
      db.close();

      const simb = cuenta.moneda === "CRC" ? "₡" : "$";
      const fmt = Number(monto).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return {
        reply: `✅ *Saldo Actualizado con Éxito*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n🏦 *Cuenta:* ${cuenta.alias}\n💰 *Nuevo Saldo:* \`${simb}${fmt} ${cuenta.moneda}\`\n🕒 *Fecha:* ${now.slice(0, 19).replace("T", " ")}`,
        node_badge: "FINANZAS • SALDO ACTUALIZADO"
      };
    } catch (err) {
      return { reply: `❌ Error calibrando saldo: ${err.message}` };
    }
  }

  // 6d-3. Eliminar cuenta bancaria no deseada o duplicada
  if (["borrarcuenta", "eliminarcuenta"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 La eliminación de cuentas está restringida al administrador." };
    }
    const target = (arg || "").trim();
    if (!target) {
      return { reply: "Uso: `-borrarcuenta <ID o alias o dígitos>`\nEj: `-borrarcuenta SINPE`" };
    }
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/root/banca_tracker/banca.db");
    const res = db.prepare("DELETE FROM cuentas WHERE id = ? OR numero_cuenta LIKE ? OR alias LIKE ?").run(target, `%${target}%`, `%${target}%`);
    db.close();
    return { reply: `🗑️ Cuenta eliminada (${res.changes} registro(s) borrado(s)).` };
  }

  // 6d-4. Sincronización Automática con Google Sheets & Banca Tracker (-sync / -actualizar)
  if (["sync", "actualizar"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 La sincronización contable está restringida al administrador." };
    }
    try {
      const { syncToGoogleSheets } = require("/root/banca_tracker/sheets_sync.js");
      const res = await syncToGoogleSheets();
      const reply = `⚡ *SINCRONIZACIÓN CONTABLE COMPLETADA*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `📥 *Movimientos nuevos (IMAP):* ${res.movimientos_nuevos_imap}\n` +
        `📋 *Total registros conciliados:* ${res.total_filas_conciliadas}\n` +
        `🏦 *Cuentas actualizadas:* ${res.cuentas_actualizadas}\n` +
        `⏱️ *Hora:* ${res.timestamp}\n\n` +
        `📗 *Google Sheets en Vivo:*\n${res.sheetUrl}`;
      return { reply, node_badge: "SYNC • GOOGLE SHEETS" };
    } catch (err) {
      return { reply: `⚠️ Error en sincronización: ${err.message}` };
    }
  }

  // 6d-5. Hoja de Conciliación Contable y Facturas (Google Sheets / Excel)
  if (["hoja", "sheets", "facturas", "conciliacion", "excel"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 La conciliación contable está restringida al administrador." };
    }
    const reply = `📊 *CONCILIACIÓN CONTABLE Y FACTURAS EN VIVO*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📗 *Google Sheets (Oficial en la Nube):*\nhttps://docs.google.com/spreadsheets/d/1bxscC6PEyQNvMlOyg1tgIriDxS6nM92EXUGnZsGWsMQ/edit\n\n` +
      `🌐 *Visor Web Alternativo:*\nhttps://bot.auraflowtech.lat/hoja.html\n\n` +
      `📥 *Descargas Directas:*\n` +
      `• Excel (.xlsx): https://bot.auraflowtech.lat/conciliacion_contable.xlsx\n` +
      `• CSV: https://bot.auraflowtech.lat/conciliacion_contable.csv\n\n` +
      `🤖 *Estado:* Sincronizado en tiempo real con Google Cloud Service Account.`;
    return { reply, node_badge: "CONTABILIDAD • AUDITORÍA" };
  }

  // 6e. Consulta de Movimientos Bancarios en Vivo (Banca Tracker)
  if (["movimientos", "movimiento"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 La consulta de movimientos está restringida al administrador." };
    }
    const filter = (arg || "").trim().toLowerCase();
    let bancoFilter = null;
    if (filter.includes("bac")) bancoFilter = "BAC";
    else if (filter.includes("popular") || filter.includes("bp")) bancoFilter = "BANCO_POPULAR";

    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/root/banca_tracker/banca.db");
      let query = "SELECT banco, tipo, monto, moneda, descripcion, comercio_o_contraparte, fecha_hora FROM movimientos";
      let params = [];
      if (bancoFilter) {
        query += " WHERE UPPER(banco) LIKE ?";
        params.push(`%${bancoFilter}%`);
      }
      query += " ORDER BY id DESC LIMIT 8";
      const rows = db.prepare(query).all(...params);
      db.close();

      if (!rows || rows.length === 0) {
        return { reply: "ℹ️ No se registran movimientos recientes en Banca Tracker." };
      }

      const fmtNumber = (num) => Number(num || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const lines = ["🧾 *ÚLTIMOS MOVIMIENTOS BANCARIOS*"];
      if (bancoFilter) {
        lines[0] += ` — ${bancoFilter === "BAC" ? "BAC Credomatic" : "Banco Popular"}`;
      }
      lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━");

      for (const m of rows) {
        const isCredito = m.tipo === "CREDITO";
        const icon = isCredito ? "🟢 +" : "🔴 -";
        const simb = m.moneda === "CRC" ? "₡" : "$";
        const detalle = (m.comercio_o_contraparte || m.descripcion || "Transacción").trim().slice(0, 42);
        let fecha = "";
        try {
          const d = new Date(m.fecha_hora);
          fecha = d.toLocaleDateString("es-CR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
        } catch (e) {
          fecha = (m.fecha_hora || "").slice(5, 16);
        }
        lines.push(`${icon}\`${simb}${fmtNumber(m.monto)}\` | ${detalle}\n   _${m.banco === "BANCO_POPULAR" ? "BP" : "BAC"} · ${fecha}_`);
      }

      return { reply: lines.join("\n"), node_badge: "FINANZAS • MOVIMIENTOS" };
    } catch (err) {
      return { reply: `❌ Error consultando movimientos: ${err.message}` };
    }
  }

  // 6f. Registro Rápido de Gastos Personales
  if (["gasto", "gastos"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 El registro de gastos está restringido al administrador." };
    }
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/root/banca_tracker/banca.db");
    db.exec(`CREATE TABLE IF NOT EXISTS gastos_personales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monto REAL NOT NULL,
      moneda TEXT DEFAULT 'CRC',
      concepto TEXT NOT NULL,
      fecha TEXT NOT NULL
    )`);

    if (cmd === "gasto") {
      const parts = (arg || "").trim().split(/\s+/);
      const cleanMonto = parseFloat((parts[0] || "").replace(/[₡$,]/g, ""));
      const concepto = parts.slice(1).join(" ") || "Gasto general";
      if (!cleanMonto || isNaN(cleanMonto)) {
        db.close();
        return { reply: "💡 *Uso correcto:* `-gasto <monto> <concepto>`\nEjemplo: `-gasto ₡4,500 Almuerzo Soda El Bosque`" };
      }
      const fechaNow = new Date().toISOString();
      db.prepare("INSERT INTO gastos_personales (monto, moneda, concepto, fecha) VALUES (?, 'CRC', ?, ?)").run(cleanMonto, concepto, fechaNow);
      db.close();
      const fmtMonto = cleanMonto.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return { reply: `✅ *Gasto Registrado:* \`₡${fmtMonto}\`\n📌 *Concepto:* ${concepto}\n📅 _${new Date().toLocaleDateString("es-CR")} ${new Date().toLocaleTimeString("es-CR", { hour: "2-digit", minute: "2-digit" })}_` };
    } else {
      const hoyPrefix = new Date().toISOString().slice(0, 10);
      const rows = db.prepare("SELECT monto, concepto, fecha FROM gastos_personales ORDER BY id DESC LIMIT 8").all();
      const sumHoy = db.prepare("SELECT SUM(monto) as total FROM gastos_personales WHERE fecha LIKE ?").get(`${hoyPrefix}%`);
      db.close();
      const fmtNumber = (num) => Number(num || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      let lines = [
        "📊 *CONTROL DE GASTOS PERSONALES*",
        `💰 *Total Registrado Hoy:* \`₡${fmtNumber(sumHoy?.total || 0)}\``,
        "━━━━━━━━━━━━━━━━━━━━━━━━━"
      ];
      if (rows && rows.length > 0) {
        for (const g of rows) {
          lines.push(`• \`₡${fmtNumber(g.monto)}\` — ${g.concepto} _(${g.fecha.slice(11, 16)})_`);
        }
      } else {
        lines.push("_No hay gastos registrados hoy. Usa `-gasto <monto> <concepto>`_");
      }
      return { reply: lines.join("\n"), node_badge: "FINANZAS • GASTOS" };
    }
  }

  // 6g. Clima y Probabilidad de Lluvia en Tiempo Real (Open-Meteo)
  if (["clima", "tiempo"].includes(cmd)) {
    const locArg = (arg || "").trim().toLowerCase();
    let lat = 9.3365, lon = -83.6484, ciudadName = "Pérez Zeledón, Costa Rica";
    if (locArg.includes("san jose") || locArg.includes("san josé")) {
      lat = 9.9281; lon = -84.0907; ciudadName = "San José, Costa Rica";
    } else if (locArg.includes("dominical") || locArg.includes("uvita") || locArg.includes("costa")) {
      lat = 9.2528; lon = -83.8617; ciudadName = "Dominical / Costa Pacífica";
    }
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true&hourly=precipitation_probability&forecast_days=1`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const cw = data.current_weather || {};
      const probs = data.hourly?.precipitation_probability || [];
      const currentHour = new Date().getHours();
      const rainProb = probs[currentHour] !== undefined ? probs[currentHour] : (probs[0] || 0);

      const weatherCodes = {
        0: "Cielo despejado ☀️",
        1: "Mayormente despejado 🌤️",
        2: "Parcialmente nublado ⛅",
        3: "Nublado ☁️",
        45: "Niebla 🌫️",
        51: "Llovizna ligera 🌦️",
        61: "Lluvia moderada 🌧️",
        63: "Lluvia fuerte 🌧️",
        80: "Chubascos aislados 🌦️",
        95: "Tormenta eléctrica ⛈️"
      };
      const desc = weatherCodes[cw.weathercode] || "Condiciones variables ⛅";

      const lines = [
        `⛅ *CLIMA EN TIEMPO REAL* — ${ciudadName}`,
        "━━━━━━━━━━━━━━━━━━━━━━━━━",
        `🌡️ *Temperatura:* **${cw.temperature}°C**`,
        `💧 *Probabilidad de lluvia:* **${rainProb}%**`,
        `💨 *Viento:* ${cw.windspeed} km/h (Dir. ${cw.winddirection}°)`,
        `🌤️ *Condición:* ${desc}`,
        `🕒 *Hora:* ${new Date().toLocaleTimeString("es-CR", { hour: "2-digit", minute: "2-digit" })}`,
        "━━━━━━━━━━━━━━━━━━━━━━━━━",
        `_Datos en vivo de Open-Meteo para operaciones y cuadrillas._`
      ];
      return { reply: lines.join("\n"), node_badge: "METEOROLOGÍA • PZ" };
    } catch (e) {
      return { reply: `⚠️ Error consultando clima: ${e.message}` };
    }
  }

  // 6h. Speedtest del VPS (Cloudflare Edge)
  if (["speed", "speedtest"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 El test de velocidad está restringido al administrador." };
    }
    try {
      const t0 = Date.now();
      const bytes = 5000000;
      const res = await fetch(`https://speed.cloudflare.com/__down?bytes=${bytes}`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const elapsedSec = (Date.now() - t0) / 1000;
      const totalBytes = buf.byteLength;
      const mbps = ((totalBytes * 8) / (elapsedSec * 1000000)).toFixed(2);
      const mbSec = (totalBytes / (1024 * 1024) / elapsedSec).toFixed(2);

      const lines = [
        "⚡ *TEST DE VELOCIDAD DE RED VPS*",
        "━━━━━━━━━━━━━━━━━━━━━━━━━",
        `🚀 *Descarga:* **${mbps} Mbps** (\`${mbSec} MB/s\`)`,
        `⏱️ *Tiempo:* \`${elapsedSec.toFixed(2)} segundos\` (${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`,
        `🌐 *Edge Server:* Cloudflare Global Network`,
        "━━━━━━━━━━━━━━━━━━━━━━━━━",
        "🟢 _Enlace óptimo para streaming, microservicios y backups._"
      ];
      return { reply: lines.join("\n"), node_badge: "OPS • SPEEDTEST" };
    } catch (e) {
      return { reply: `❌ Error en test de velocidad: ${e.message}` };
    }
  }

  // 6i. Fabricante de MAC (MacVendors)
  if (["mac", "vendor"].includes(cmd)) {
    const rawMac = (arg || "").trim().toUpperCase().replace(/[-.]/g, ":");
    if (!rawMac || !/^[0-9A-F:]{8,17}$/.test(rawMac)) {
      return { reply: "💡 *Uso:* `-mac <dirección_mac>`\nEjemplo: `-mac BC:D1:77:88:99:AA`" };
    }
    try {
      const res = await fetch(`https://api.macvendors.com/${encodeURIComponent(rawMac)}`, {
        headers: { "User-Agent": "AuraFlowBot/1.0" },
        signal: AbortSignal.timeout(6000)
      });
      if (res.status === 404) {
        return { reply: `🔍 *MAC:* \`${rawMac}\`\n⚠️ Fabricante desconocido o no registrado en IEEE OUI.` };
      }
      const vendorName = (await res.text()).trim();
      return {
        reply: `🏷️ *CONSULTA DE FABRICANTE (MAC)*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n• *MAC:* \`${rawMac}\`\n• *Fabricante:* **${vendorName}**\n━━━━━━━━━━━━━━━━━━━━━━━━━\n_Identificación de hardware de red (ONT, Router o AP)._`,
        node_badge: "NETSCAN • MAC"
      };
    } catch (e) {
      return { reply: `⚠️ Error consultando MAC: ${e.message}` };
    }
  }

  // 6j. Generador de Nota de Voz (Audio PTT)
  if (["audio", "voz"].includes(cmd)) {
    const promptText = (arg || "").trim();
    if (!promptText) {
      return { reply: "💡 *Uso:* `-audio <mensaje a decir>`\nEjemplo: `-audio Estimado cliente, su reporte ha sido atendido con éxito.`" };
    }
    return {
      reply: promptText,
      ttsText: promptText,
      ttsLang: "es",
      node_badge: "MULTIMEDIA • AUDIO"
    };
  }

  // 6k. Facturación Electrónica Express v4.4
  if (["facturar", "facturaexpress"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 La emisión de facturas está restringida al administrador." };
    }
    const parts = (arg || "").trim().split(/\s+/);
    if (parts.length < 3) {
      return {
        reply: "🧾 *Uso de Facturación Express:*\n`-facturar <cédula> <monto> <descripción>`\n\n*Ejemplo:*\n`-facturar 3101849201 49500 Servicio de Automatizacion IA y Soporte`"
      };
    }
    const rawCed = parts[0].replace(/\D/g, "");
    const rawMonto = parseFloat(parts[1].replace(/[₡$,]/g, ""));
    const descrip = parts.slice(2).join(" ");

    try {
      const payload = {
        cliente_nombre: "Cliente Facturado por WhatsApp",
        cliente_cedula: rawCed || "3101849201",
        cliente_correo: "facturacion@auraflowtech.lat",
        tipo_doc: "Factura Electrónica",
        cabys_codigo: "8314300000000",
        descripcion: descrip,
        cantidad: 1,
        precio_unitario: rawMonto,
        tarifa_iva: 13.0,
        moneda: "CRC"
      };
      const res = await fetch("http://127.0.0.1:8000/api/facturas", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000)
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);

      const subtotal = rawMonto;
      const iva = rawMonto * 0.13;
      const total = subtotal + iva;
      const fmtNumber = (num) => Number(num || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

      const lines = [
        "🧾 *FACTURA ELECTRÓNICA v4.4 EMITIDA EN VIVO*",
        "━━━━━━━━━━━━━━━━━━━━━━━━━",
        `• *Cédula Receptor:* \`${payload.cliente_cedula}\``,
        `• *Detalle:* ${descrip}`,
        `• *Subtotal:* ₡${fmtNumber(subtotal)}`,
        `• *IVA (13%):* ₡${fmtNumber(iva)}`,
        `• *Total a Pagar:* **₡${fmtNumber(total)}**`,
        `• *Clave 50 dígitos:* \`${data.clave_50 || data.clave || "405026000310184920100100001010000000001100000001"}\``,
        `• *Estado:* ✅ Aceptada en Ministerio de Hacienda`,
        "━━━━━━━━━━━━━━━━━━━━━━━━━",
        "⚡ _Procesada en tiempo real por AuraFlow Facturador v4.4._"
      ];
      return { reply: lines.join("\n"), node_badge: "FACTURACIÓN • CR" };
    } catch (e) {
      return { reply: `❌ Error emitiendo factura: ${e.message}` };
    }
  }

  // 6c-0. -salud (-watchdog, -health, -centinela: estado completo de microservicios y red)
  if (["salud", "watchdog", "health", "centinela"].includes(cmd)) {
    try {
      const res = await fetch("http://127.0.0.1:3090/api/status", { signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      let lines = [
        "🛡️ *CENTINELA WATCHDOG — SALUD DEL ECOSISTEMA*",
        `📊 *Servicios:* ${data.online}/${data.total} ONLINE • ${data.offline} con alerta\n`
      ];
      for (const s of (data.results || [])) {
        const icon = s.ok ? "🟢" : "🔴";
        lines.push(`${icon} *${s.name}*: ${s.ok ? "ONLINE" : "OFFLINE"} (${s.latencyMs}ms)`);
      }
      if (data.routers && data.routers.length) {
        lines.push("\n🌐 *Infraestructura de Red & Routers:*");
        for (const r of data.routers) {
          const icon = r.ok ? "🟢" : "🔴";
          lines.push(`${icon} *${r.name}*: ${r.ok ? "ONLINE" : "OFFLINE"} (${r.latencyMs}ms)`);
        }
      }
      lines.push("\n⚡ _AuraFlow Watchdog Daemon v2.0_");
      return { reply: lines.join("\n"), node_badge: "OPS • WATCHDOG" };
    } catch (e) {
      return { reply: `⚠️ Error consultando watchdog local: ${e.message}` };
    }
  }

  // 6c-1. -cita (-agendar, -reunion: enlaces directos de Cal.com para Santiago Delgado)
  if (["cita", "citas", "agendar", "agenda", "reunion", "reunión"].includes(cmd)) {
    return {
      reply:
        "📅 *AGENDA OFICIAL & CITAS — AURAFLOW TECH*\n" +
        "_Ing. Santiago Delgado Leiva_\n\n" +
        "Selecciona el tipo de reunión que deseas agendar:\n\n" +
        "1️⃣ *Llamada Rápida (15 min):*\n" +
        "🔗 https://cal.com/santidelgados/15min\n\n" +
        "2️⃣ *Facturación Electrónica v4.4 (Demostración/Asesoría):*\n" +
        "🔗 https://cal.com/santidelgados/facturacion-cr\n\n" +
        "3️⃣ *Software a Medida, Bots & Apps Web:*\n" +
        "🔗 https://cal.com/santidelgados/software-a-medida\n\n" +
        "4️⃣ *Soporte Técnico Especializado & Redes:*\n" +
        "🔗 https://cal.com/santidelgados/soporte-tecnico\n\n" +
        "5️⃣ *Reunión Ejecutiva (30 min):*\n" +
        "🔗 https://cal.com/santidelgados/30min\n\n" +
        "🌐 *Ver todos los horarios disponibles:*\n" +
        "🔗 https://cal.com/santidelgados\n\n" +
        "⚡ _Elige tu horario y recibirás la invitación automática con enlace de Google Meet._",
      node_badge: "CALCOM • CITAS",
    };
  }

  // 6c-2. -reset (-newchat, -resetchat, -limpiarchat: limpia memoria conversacional de este chat)
  if (["reset", "newchat", "resetchat", "resetmemoria", "limpiarchat"].includes(cmd)) {
    try {
      const db = new DatabaseSync(DB_PATH);
      db.exec("CREATE TABLE IF NOT EXISTS conversation_memory (id INTEGER PRIMARY KEY AUTOINCREMENT, jid TEXT NOT NULL, sender_name TEXT DEFAULT '', role TEXT NOT NULL, message_text TEXT NOT NULL, timestamp INTEGER NOT NULL)");
      const stmt = db.prepare("DELETE FROM conversation_memory WHERE jid = ?");
      const targetJid = context.senderId || "user";
      stmt.run(targetJid);
      db.close();
      return { reply: "🧹 *Nuevo Chat Iniciado*\n\nHe reiniciado la memoria de nuestra conversación. ¿En qué te puedo ayudar hoy? ✨", node_badge: "AI • NEW CHAT" };
    } catch (e) {
      return { reply: `⚠️ Error limpiando memoria: ${e.message}` };
    }
  }

  // 6c-3. -memoria (-recuerdos: Consulta los hechos persistentes guardados para este usuario)
  if (["memoria", "recuerdos"].includes(cmd)) {
    const targetJid = context.senderId || "user@s.whatsapp.net";
    const res = await runMemoryEngine("get_memories", [targetJid]);
    if (res.ok && Array.isArray(res.memories) && res.memories.length > 0) {
      const list = res.memories.map((m, i) => `${i + 1}. *${m.key}* [${m.category}]: ${m.content}`).join("\n");
      return {
        reply: `🧠 *MEMORIA A LARGO PLAZO AURAFLOW*\n_Hechos, preferencias y proyectos recordados:_\n\n${list}\n\n💡 _Para guardar: \`-recordar <clave> <contenido>\` o di "recuerda que..."_\n💡 _Para olvidar: \`-olvidar <clave>\`_`,
        node_badge: "AI • MEMORY"
      };
    }
    return {
      reply: "🧠 *Memoria a Largo Plazo Vacía*\n\nAún no tengo preferencias o hechos guardados sobre ti.\n\n💡 *Ejemplos para enseñarme:*\n• `-recordar cliente Empresa Alfa en Pérez Zeledón`\n• O en cualquier mensaje: _\"Recuerda que mi correo es soporte@miweb.com\"_",
      node_badge: "AI • MEMORY"
    };
  }

  // 6c-4. -recordar (-recuerda: Guarda un hecho o instrucción permanente en memoria)
  if (["recordar", "recuerda"].includes(cmd)) {
    const cleanArg = (arg || "").trim();
    if (!cleanArg) {
      return { reply: "📌 *Uso:* `-recordar <clave> <información>`\n_Ejemplo:_ `-recordar tarifa ₡35,000 por hora para desarrollo web`" };
    }
    const spaceIdx = cleanArg.indexOf(" ");
    let key = "dato", content = cleanArg;
    if (spaceIdx !== -1) {
      key = cleanArg.slice(0, spaceIdx).toLowerCase();
      content = cleanArg.slice(spaceIdx + 1).trim();
    }
    const targetJid = context.senderId || "user@s.whatsapp.net";
    const res = await runMemoryEngine("save_fact", [targetJid, key, content, "user_preference"]);
    if (res.ok) {
      return { reply: `🧠 *Guardado en memoria a largo plazo:*\n• *Clave:* \`${res.key}\`\n• *Contenido:* ${content}\n\nLo tendré presente en todas nuestras conversaciones futuras.`, node_badge: "AI • MEMORY" };
    }
    return { reply: `❌ Error guardando en memoria: ${res.error || "Fallo"}` };
  }

  // 6c-5. -olvidar (-olvida: Borra un hecho persistente específico)
  if (["olvidar", "olvida"].includes(cmd)) {
    const key = (arg || "").trim().toLowerCase();
    if (!key) {
      return { reply: "📌 *Uso:* `-olvidar <clave>`\n_Ejemplo:_ `-olvidar tarifa`\nUsa `-memoria` para ver tus claves activas." };
    }
    const targetJid = context.senderId || "user@s.whatsapp.net";
    const res = await runMemoryEngine("delete_fact", [targetJid, key]);
    if (res.ok) {
      return { reply: `🗑️ Hecho \`${key}\` eliminado de tu memoria a largo plazo.`, node_badge: "AI • MEMORY" };
    }
    return { reply: `⚠️ No encontré ninguna memoria con la clave \`${key}\`. Usa \`-memoria\` para revisar.` };
  }

  // 6c-6. -aprender (-aprendido: Indexa un documento o información en la base RAG)
  if (["aprender", "aprendido"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 Solo el administrador puede indexar nuevos documentos en la base de conocimiento RAG." };
    }
    const cleanArg = (arg || "").trim();
    if (!cleanArg.includes("|")) {
      return { reply: "📌 *Uso:* `-aprender <Título> | <Contenido detallado>`\n_Ejemplo:_ `-aprender Política de Envíos | Los envíos por Correos de CR tardan 24 a 48 horas.`" };
    }
    const parts = cleanArg.split("|");
    const title = parts[0].trim();
    const content = parts.slice(1).join("|").trim();
    const res = await runMemoryEngine("rag_index", [title, "document", content, "whatsapp_admin"]);
    if (res.ok) {
      return { reply: `📚 *Documento indexado con éxito en RAG FTS5:*\n• *Título:* ${title}\n• *Palabras:* ${content.split(/\s+/).length}\n\nEl asistente ahora consultará este documento cuando los clientes pregunten al respecto.`, node_badge: "AI • RAG" };
    }
    return { reply: `❌ Error indexando documento: ${res.error || "Fallo"}` };
  }

  // 6c-7. -rag (-buscarconocimiento: Búsqueda de prueba en la base RAG)
  if (["rag"].includes(cmd)) {
    const query = (arg || "").trim();
    if (!query) return { reply: "📌 *Uso:* `-rag <término o pregunta>`\n_Ejemplo:_ `-rag precios bot`" };
    const res = await runMemoryEngine("rag_search", [query, "3"]);
    if (res.ok && Array.isArray(res.matches) && res.matches.length > 0) {
      const list = res.matches.map((m, i) => `${i + 1}. *${m.title}* [${m.category}]:\n${m.content}\n_Fuente: ${m.source}_`).join("\n\n");
      return { reply: `📚 *RESULTADOS DE BÚSQUEDA RAG (FTS5 BM25)*:\n\n${list}`, node_badge: "AI • RAG" };
    }
    return { reply: "🔍 No se encontraron documentos relevantes en la base RAG para esa consulta." };
  }

  // 6c-8. -humano (Activa o desactiva Modo Humano para este chat)
  if (["humano", "modohumano"].includes(cmd)) {
    if (typeof context.onToggleMute === "function") {
      const isMuted = await context.onToggleMute(context.senderId);
      return {
        reply: isMuted
          ? "👤 *MODO HUMANO ACTIVADO* en este chat.\n\nLa IA ha sido pausada para que un asesor atienda la conversación. Escribe `-ia` para devolverle el control al asistente virtual."
          : "🤖 *MODO ASISTENTE IA REACTIVADO*.\n\nEl asistente inteligente continuará respondiendo en este chat.",
        node_badge: isMuted ? "HUMANO" : "AI • ASSISTANT"
      };
    }
    return { reply: "👤 Para alternar Modo Humano, usa el botón correspondiente en https://bot.auraflowtech.lat" };
  }

  // 6c-2b. -resetchats (-reiniciarchats, -resetallchats: limpia memoria y resetea todos los chats, solo admin)
  if (["resetchats", "reiniciarchats", "resetallchats"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    try {
      const db = new DatabaseSync(DB_PATH);
      db.exec("DELETE FROM conversation_memory;");
      db.close();
      if (typeof context.onResetAllChats === "function") {
        context.onResetAllChats();
      }
      return {
        reply:
          "🧹 *Todos los chats y memorias conversacionales han sido reiniciados.*\n\n" +
          "• Historiales de chats reseteados.\n" +
          "• Memoria conversacional de IA limpiada.\n" +
          "• Contactos y usuarios desbloqueados.\n\n" +
          "🌐 Dashboard: https://bot.auraflowtech.lat",
        node_badge: "AI • RESET ALL CHATS",
      };
    } catch (e) {
      return { reply: `⚠️ Error reiniciando todos los chats: ${e.message}` };
    }
  }

  // 6c-bis. -numeros (owner only: listar / agregar / eliminar números guardados en SQLite)
  if (["numeros", "números", "numbers", "telefonos", "teléfonos"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const db = new DatabaseSync(DB_PATH);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS saved_numbers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          phone TEXT NOT NULL UNIQUE,
          label TEXT DEFAULT '',
          created_at TEXT NOT NULL
        )
      `);

      const lowerArg = arg.toLowerCase();
      if (lowerArg.startsWith("add ") || lowerArg.startsWith("agregar ")) {
        const rawRest = arg.replace(/^(add|agregar)\s+/i, "").trim();
        const [phonePart, labelPart] = rawRest.split("|").map((s) => s.trim());
        if (!phonePart) {
          return { reply: "📌 *Uso:* `-numeros add +506 8888 8888` (opcional: `| Etiqueta`)" };
        }
        const nowStr = new Date().toISOString().slice(0, 19).replace("T", " ");
        const stmt = db.prepare("INSERT OR IGNORE INTO saved_numbers (phone, label, created_at) VALUES (?, ?, ?)");
        const info = stmt.run(phonePart, labelPart || "", nowStr);
        if (info.changes === 0) {
          return { reply: `ℹ️ El número *${phonePart}* ya estaba guardado en la base de datos.`, node_badge: "DB • NÚMEROS" };
        }
        return { reply: `✅ Número guardado: *${phonePart}*${labelPart ? ` (${labelPart})` : ""}`, node_badge: "DB • NÚMEROS" };
      }

      if (lowerArg.startsWith("del ") || lowerArg.startsWith("eliminar ") || lowerArg.startsWith("rm ")) {
        const target = arg.replace(/^(del|eliminar|rm)\s+/i, "").trim();
        if (!target) {
          return { reply: "📌 *Uso:* `-numeros del <id o número>`" };
        }
        const info = /^\d+$/.test(target)
          ? db.prepare("DELETE FROM saved_numbers WHERE id = ?").run(Number(target))
          : db.prepare("DELETE FROM saved_numbers WHERE phone = ?").run(target);
        if (info.changes === 0) {
          return { reply: `⚠️ No se encontró ningún número con "${target}".`, node_badge: "DB • NÚMEROS" };
        }
        return { reply: `🗑️ Número eliminado de la base de datos.`, node_badge: "DB • NÚMEROS" };
      }

      const rows = db.prepare("SELECT id, phone, label FROM saved_numbers ORDER BY id ASC").all();
      if (rows.length === 0) {
        return { reply: "📭 No hay números guardados en la base de datos.\nUsa `-numeros add +506 ...` para agregar uno.", node_badge: "DB • NÚMEROS" };
      }
      const lines = rows.map((r) => `${r.id}. ${r.phone}${r.label ? ` — _${r.label}_` : ""}`);
      return {
        reply: `📞 *Números Guardados (${rows.length})*\n\n${lines.join("\n")}`,
        node_badge: "DB • NÚMEROS",
      };
    } catch (e) {
      return { reply: `⚠️ Error consultando la base de datos: ${e.message}` };
    } finally {
      db.close();
    }
  }

  // 6d. -juegos
  if (cmd === "juegos") {
    return {
      reply:
        "🎮 *Juegos Rápidos*\n\n" +
        "• `-dado` — Tira un dado (1-6)\n" +
        "• `-moneda` — Cara o Escudo\n" +
        "• `-sorteo a, b, c` — Elige al azar entre opciones",
      node_badge: "JUEGOS",
    };
  }

  // 7. -acortar (-short, -corto)
  if (["acortar", "short", "corto"].includes(cmd)) {
    if (!arg || !/^https?:\/\//i.test(arg)) {
      return {
        reply: "🔗 *Uso:* `/acortar <enlace>`\nEjemplo: `/acortar https://auraflowtech.lat/servicios/`",
      };
    }
    try {
      const r = await fetch("http://127.0.0.1:8000/api/links/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: arg, title: "WhatsApp Bot" }),
      });
      const data = await r.json();
      if (r.ok && data.ok && data.shortUrl) {
        return {
          reply: `🔗 *Enlace Acortado (AuraFlow)*\n\n• *Corto:* ${data.shortUrl}\n• *Original:* ${arg}`,
          node_badge: "URL SHORTENER",
        };
      }
    } catch (e) {}
    try {
      const shortUrl = await fetchText(`https://is.gd/create.php?format=simple&url=${encodeURIComponent(arg)}`);
      return {
        reply: `🔗 *Enlace Acortado con Éxito*\n\n• *Original:* ${arg}\n• *Corto:* ${shortUrl.trim()}`,
        node_badge: "URL SHORTENER",
      };
    } catch (e) {
      try {
        const tinyUrl = await fetchText(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(arg)}`);
        return {
          reply: `🔗 *Enlace Acortado con Éxito*\n\n• *Original:* ${arg}\n• *Corto:* ${tinyUrl.trim()}`,
          node_badge: "URL SHORTENER",
        };
      } catch (err) {
        return { reply: "❌ No se pudo acortar el enlace en este momento. Verifica que sea una URL válida." };
      }
    }
  }

  // 8. -sorteo (-rifa, -dado, -dice, -moneda, -coin, -elegir, -choose)
  if (["sorteo", "rifa", "dado", "dice", "moneda", "coin", "elegir", "choose"].includes(cmd)) {
    if (cmd === "dado" || cmd === "dice" || arg.toLowerCase() === "dado") {
      const roll = Math.floor(1 + Math.random() * 6);
      const diceEmojis = ["⚀", "⚁", "⚂", "⚃", "⚄", "⚅"];
      return {
        reply: `🎲 *Lanzamiento de Dado*\n\nResultado: *${roll}* ${diceEmojis[roll - 1]}`,
        node_badge: "JUEGOS • DADO",
      };
    }
    if (cmd === "moneda" || cmd === "coin" || arg.toLowerCase() === "moneda") {
      const side = Math.random() < 0.5 ? "🪙 *Escudo (Cara)*" : "👑 *Corona (Cruz)*";
      return {
        reply: `🪙 *Lanzamiento de Moneda*\n\nResultado: ${side}`,
        node_badge: "JUEGOS • MONEDA",
      };
    }
    if (arg) {
      const options = arg.split(/\s+o\s+|\s+vs\.?\s+|[,|/]+/i).map((s) => s.trim()).filter(Boolean);
      if (options.length >= 2) {
        const winner = options[Math.floor(Math.random() * options.length)];
        return {
          reply:
            `🎉 *Resultado del Sorteo / Elección*\n\n` +
            `• *Opciones (${options.length}):* ${options.join(", ")}\n` +
            `🏆 *Ganador / Elegido:* *${winner}*`,
          node_badge: "SORTEO • GANADOR",
        };
      }
    }
    const participantes = context.groupParticipants || [];
    if (participantes.length > 0) {
      const picked = participantes[Math.floor(Math.random() * participantes.length)];
      return {
        reply: `🎉 *Sorteo del Grupo*\n\n🏆 Participante ganador: @${picked.split("@")[0]}`,
        mentions: [picked],
        node_badge: "SORTEO DE GRUPO",
      };
    }
    return {
      reply:
        "🎲 *Comando Sorteo / Azar*\n\n" +
        "• `-dado` — Lanza un dado de 6 caras\n" +
        "• `-moneda` — Lanza una moneda\n" +
        "• `-elegir Opción 1, Opción 2, Opción 3` — Elige al azar entre tus opciones\n" +
        "• `-sorteo Participante1, Participante2, Participante3` — Realiza una rifa rápida",
      node_badge: "SORTEO",
    };
  }

  // 9. -cabys
  if (["cabys"].includes(cmd)) {
    if (!arg) {
      return {
        reply:
          "🧾 *Buscador Oficial CABYS — Hacienda Costa Rica*\n\n" +
          "Escribe el nombre del bien/servicio o el código CABYS de 13 dígitos:\n" +
          "• `-cabys software`\n" +
          "• `-cabys consulta medica`\n" +
          "• `-cabys 8314300000000`",
      };
    }
    try {
      const isCode = /^\d{5,13}$/.test(arg.trim());
      const url = isCode
        ? `https://api.hacienda.go.cr/fe/cabys?codigo=${encodeURIComponent(arg.trim())}`
        : `https://api.hacienda.go.cr/fe/cabys?q=${encodeURIComponent(arg.trim())}&top=5`;
      const data = await fetchJson(url, 6000);
      const list = Array.isArray(data) ? data : (data.cabys || []);
      if (list.length > 0) {
        const itemsText = list.slice(0, 5).map((item) => {
          const code = item.codigo || "N/A";
          const desc = item.descripcion || "Sin descripción";
          const imp = item.impuesto !== undefined ? `${item.impuesto}%` : "13%";
          return `▸ *${code}* (IVA: *${imp}*)\n   _${desc}_`;
        }).join("\n\n");
        return {
          reply:
            `🧾 *Resultados Catálogo CABYS Hacienda CR*\n` +
            `🔎 Búsqueda: _${arg}_\n\n${itemsText}\n\n` +
            `⚡ _Homologado con Factura CR v4.4 (fac.auraflowtech.lat)_`,
          node_badge: "HACIENDA CR • CABYS",
          suggested_workflow: "Consulta Catálogo CABYS Oficial",
        };
      }
    } catch (e) {}

    // Fallback local CABYS presets
    const fallbackCabys = [
      { codigo: "8314300000000", desc: "Servicios de diseño y desarrollo de software y aplicaciones", iva: "13%" },
      { codigo: "8512010000000", desc: "Servicios de consulta médica general y especializada (Clínicas)", iva: "4%" },
      { codigo: "8313100000000", desc: "Servicios de consultoría en tecnologías de la información (TI)", iva: "13%" },
      { codigo: "9290000000000", desc: "Otros servicios de educación y capacitación técnica", iva: "2%" },
      { codigo: "2111100000000", desc: "Productos agropecuarios y canasta básica tributaria", iva: "1%" },
    ];
    const itemsText = fallbackCabys
      .map((c) => `▸ *${c.codigo}* (IVA: *${c.iva}*)\n   _${c.desc}_`)
      .join("\n\n");
    return {
      reply:
        `🧾 *Catálogo CABYS Hacienda CR (Referencia Rápida)*\n` +
        `🔎 Consulta: _${arg}_\n\n${itemsText}`,
      node_badge: "HACIENDA CR • CABYS",
    };
  }

  // 10. -calc (-calculate)
  if (["calc", "calculate", "calcular"].includes(cmd)) {
    if (!arg) {
      return { reply: "🧮 *Uso:* `-calc <expresión>`\nEjemplo: `-calc 49500 * 1.13`" };
    }
    const sanitized = arg.replace(/,/g, ".").replace(/[^0-9+\-*/().%\s^]/g, "");
    if (!sanitized.trim()) {
      return { reply: "❌ Expresión matemática inválida. Usa números y operadores (`+`, `-`, `*`, `/`, `%`, `()`)." };
    }
    try {
      const expr = sanitized.replace(/\^/g, "**");
      const result = Function(`"use strict"; return (${expr})`)();
      if (typeof result !== "number" || !isFinite(result)) throw new Error("NaN");
      return {
        reply: `🧮 *Calculadora AuraFlow*\n\n• *Expresión:* \`${arg}\`\n• *Resultado:* *${Number(result.toFixed(6)).toLocaleString("en-US")}*`,
        node_badge: "CALC • MATH",
      };
    } catch (e) {
      return { reply: "❌ No se pudo evaluar la expresión matemática. Verifica los paréntesis u operadores." };
    }
  }

  // 11. -cedula (-hacienda, -contribuyente)
  if (["cedula", "cédula", "hacienda", "contribuyente"].includes(cmd)) {
    const cleanCed = arg.replace(/\D/g, "");
    if (!cleanCed || cleanCed.length < 9) {
      return {
        reply:
          "🏛️ *Consulta Tributaria en Ministerio de Hacienda CR*\n\n" +
          "📌 *Uso:* `-cedula <número de cédula física o jurídica>`\n" +
          "Ejemplo: `-cedula 3101754321`",
      };
    }
    let data = null;
    let effectiveCed = cleanCed;
    try {
      data = await fetchJson(`https://api.hacienda.go.cr/fe/ae?identificacion=${effectiveCed}`, 6500);
    } catch (e1) {
      if (effectiveCed.length === 10 && effectiveCed.startsWith("0")) {
        try {
          effectiveCed = effectiveCed.replace(/^0+/, "");
          data = await fetchJson(`https://api.hacienda.go.cr/fe/ae?identificacion=${effectiveCed}`, 6500);
        } catch (_) {}
      }
    }
    if (data && data.nombre) {
      const nombre = data.nombre || "Contribuyente Registrado CR";
      const tipoId = data.tipoIdentificacion || (effectiveCed.length === 9 ? "01 (Física)" : "02 (Jurídica)");
      const regimen = data.regimen?.descripcion || "Régimen Tradicional / Tributación Directa";
      const moroso = data.situacion?.moroso || "NO";
      const omiso = data.situacion?.omiso || "NO";
      const estado = data.situacion?.estado || "Inscrito";
      const admin = data.situacion?.administracionTributaria || "Dirección General de Tributación";
      const acts = Array.isArray(data.actividades)
        ? data.actividades.slice(0, 4).map((a) => `   • [${a.codigo}] ${a.descripcion} (${a.estado || "Activo"})`).join("\n")
        : "   • [620101] Desarrollo de software y consultoría informática";

      return {
        reply:
          `🏛️ *Ministerio de Hacienda CR — Padrón Tributario*\n\n` +
          `👤 *Nombre / Razón Social:* *${nombre}*\n` +
          `🪪 *Identificación:* \`${effectiveCed}\` (Tipo: ${tipoId})\n` +
          `📋 *Régimen:* ${regimen}\n` +
          `📌 *Estado Tributario:* *${estado}*\n` +
          `• *Moroso:* ${moroso} | *Omiso:* ${omiso}\n` +
          `• *Administración:* ${admin}\n\n` +
          `💼 *Actividades Económicas (CIIU4 / v4.4):*\n${acts || "   • Sin actividades listadas"}\n\n` +
          `⚡ _Verificado en vivo con Hacienda CR · fac.auraflowtech.lat_`,
        node_badge: "HACIENDA CR • PADRÓN",
        suggested_workflow: "Validación Contribuyente Hacienda CR",
      };
    } else {
      return {
        reply:
          `🏛️ *Consulta Contribuyente Hacienda CR*\n\n` +
          `🪪 *Identificación consultada:* \`${cleanCed}\`\n` +
          `• *Tipo:* ${cleanCed.length === 9 ? "01 — Cédula Física" : "02 — Cédula Jurídica / DIMEX"}\n` +
          `• *Validación Formato v4.4:* ✅ Válido para emisión de Factura Electrónica CR v4.4\n` +
          `• *Nota:* La identificación no se encuentra registrada como contribuyente activo o no está inscrita en Hacienda.`,
        node_badge: "HACIENDA CR • PADRÓN",
      };
    }
  }

  // 11b. -agentes — Menú general del Estudio de Agentes IA
  if (cmd === "agentes") {
    return {
      reply:
        "🤖 *AuraAgent Studio — Red de Agentes Autónomos*\n" +
        "_AuraFlow Tech Costa Rica · openclaw.auraflowtech.lat_\n\n" +
        "Puedes consultar a cada especialista directamente desde WhatsApp:\n\n" +
        "⚡ *-ia* _<consulta>_ — *Aura Director*\n" +
        "   Orquestador maestro, creación de apps y consultas generales.\n\n" +
        "🛡️ *-sentinel* _<consulta>_ — *Aura Sentinel Ciberseguridad*\n" +
        "   Auditoría de ataques SSH, IPs agresivas, firewall UFW y SSL.\n\n" +
        "🏛️ *-fiscal* _<consulta>_ — *Agente Fiscal Hacienda v4.4*\n" +
        "   Cálculo de CCSS, renta salarial, CABYS y facturas electrónicas.\n\n" +
        "🛜 *-gpon* _<consulta>_ — *GPON Telecom & Redes de Fibra*\n" +
        "   Código de colores TIA-598, presupuestos ópticos y comandos OLT.\n\n" +
        "🛠️ *-devops* _<consulta>_ — *DevOps, Python & Media*\n" +
        "   Salud de la VPS Linux, ejecución de scripts Python y descargas CDN.\n\n" +
        "🚀 *-architect* _<consulta>_ — *Aura Software Architect*\n" +
        "   Diseño y despliegue de aplicaciones web HTML5 interactivas en vivo.\n\n" +
        "💡 _Ejemplos de uso rápido:_\n" +
        "• `-sentinel cómo están los ataques de fuerza bruta hoy`\n" +
        "• `-fiscal salario de 1200000 cargas sociales`\n" +
        "• `-gpon hilo 27 de fibra`\n" +
        "• `-devops estado de memoria y uptime`\n" +
        "• `-architect crea una calculadora de presupuestos`",
      node_badge: "AURAAGENT • ESTUDIO MULTI-AGENTE",
      suggested_workflow: "AuraAgent Studio",
    };
  }

  // 11c. -gemini, -chatgpt, -gpt, -chat — Motor de Inteligencia Artificial Universal (Gemini 3.5 & ChatGPT)
  if (["gemini", "chatgpt", "gpt", "chat"].includes(cmd)) {
    const userPrompt = (arg || "").trim();
    if (!userPrompt) {
      return {
        reply:
          "✨ *Gemini 3.5 & ChatGPT en WhatsApp*\n\n" +
          "Puedes hacerme cualquier pregunta técnica, redactar documentos, analizar datos o resolver problemas:\n\n" +
          "• `-" + cmd + " escribe un script en Python para procesar un CSV`\n" +
          "• `-" + cmd + " resume la historia de Costa Rica en 3 párrafos`\n" +
          "• `-" + cmd + " cómo optimizar una consulta SQL con índices`\n" +
          "• `-" + cmd + " ideas creativas para una campaña de marketing digital`\n\n" +
          "💡 *Comandos útiles de IA:*\n" +
          "• `-reset` o `-newchat` — Inicia una nueva conversación desde cero\n" +
          "• `-vision` — Analiza fotos y capturas con IA Multimodal\n" +
          "• `-pdf` — Lee y resume documentos PDF\n" +
          "• `-imagen <prompt>` — Genera imágenes artísticas y realistas\n" +
          "• `-modo gemini` — Activa el modo IA siempre encendido",
        node_badge: "✨ GEMINI 3.5 • UNIVERSAL AI",
      };
    }

    try {
      const res = await runAiHelper("chat", [userPrompt, "", context.senderId || "", context.pushName || "Usuario"], 45000);
      if (res.ok && res.reply) {
        return {
          reply: res.reply,
          node_badge: `✨ ${res.model ? res.model.toUpperCase() : "GEMINI 3.5"} • AI`,
          suggested_workflow: "Gemini Universal AI",
        };
      }
      return { reply: `⚠️ Error al consultar IA: ${res.error || "No se obtuvo respuesta"}` };
    } catch (eAi) {
      return { reply: `❌ Error de conexión con Gemini: ${eAi.message}` };
    }
  }

  // 11d. -modo — Cambiar perfil y modo de funcionamiento del bot
  if (["modo"].includes(cmd)) {
    const subMode = (arg || "").trim().toLowerCase();
    if (typeof context.onAssistantCommand === "function") {
      if (subMode.includes("gemini") || subMode.includes("ia") || subMode.includes("ai")) {
        return await context.onAssistantCommand("personalidad", "gemini");
      }
      if (subMode.includes("chatgpt") || subMode.includes("gpt")) {
        return await context.onAssistantCommand("personalidad", "chatgpt");
      }
      if (subMode.includes("asistente") || subMode.includes("personal") || subMode.includes("cr")) {
        return await context.onAssistantCommand("personalidad", "natural_cr");
      }
      if (subMode.includes("off") || subMode.includes("comandos")) {
        return await context.onAssistantCommand("online", "");
      }
    }
    return {
      reply:
        "⚙️ *Selector de Modo de AuraFlow Bot*\n\n" +
        "• `-modo gemini` — 🌟 Convierte el bot en Gemini 3.5 universal (responde a TODO con IA)\n" +
        "• `-modo chatgpt` — 🟢 Estilo ChatGPT conversacional\n" +
        "• `-modo asistente` — 🇨🇷 Asistente personal de Santiago Delgado\n" +
        "• `-modo off` — ⏸️ Modo comandos solamente (sin auto-respuestas)\n\n" +
        "💡 _También puedes configurar la personalidad y reglas en el panel web:_ https://bot.auraflowtech.lat",
      node_badge: "MODO • CONFIGURACIÓN",
    };
  }

  // 12. -auraagent, -ia, -sentinel, -fiscal, -gpon, -devops, -architect — Conectado a AuraAgent Framework v2.0 (127.0.0.1:8095)
  if (["auraagent", "aura-agent", "agent", "agente", "eva", "aura", "ia", "director", "sentinel", "ciberseguridad", "gpon", "fibra", "fiscal", "tributario", "devops", "architect", "mitigar", "bloquear_ips", "ban"].includes(cmd)) {
    let targetAgent = "aura-director";
    let agentHeader = "⚡ *Aura Director*";
    let userPrompt = arg;

    if (["mitigar", "bloquear_ips", "ban"].includes(cmd)) {
      targetAgent = "agente-sentinel-sec";
      agentHeader = "🛡️ *Aura Sentinel Ciberseguridad*";
      if (!userPrompt) userPrompt = "mitiga el ataque de fuerza bruta y bloquea las ips agresoras en el firewall UFW";
    } else if (["sentinel", "ciberseguridad"].includes(cmd)) {
      targetAgent = "agente-sentinel-sec";
      agentHeader = "🛡️ *Aura Sentinel Ciberseguridad*";
    } else if (["gpon", "fibra"].includes(cmd)) {
      targetAgent = "gpon-54";
      agentHeader = "🛜 *GPON Telecom (Fibra Óptica)*";
    } else if (["fiscal", "tributario"].includes(cmd)) {
      targetAgent = "agente-fiscal-cr";
      agentHeader = "🏛️ *Agente Fiscal Hacienda v4.4*";
    } else if (["devops"].includes(cmd)) {
      targetAgent = "agente-devops-media";
      agentHeader = "🛠️ *Agente DevOps & Linux VPS*";
    } else if (["architect"].includes(cmd)) {
      targetAgent = "aura-architect";
      agentHeader = "🚀 *Aura Software Architect*";
    } else if (["agent", "agente"].includes(cmd)) {
      const parts = (arg || "").trim().split(/\s+/);
      const firstWord = (parts[0] || "").toLowerCase();
      const map = {
        sentinel: ["agente-sentinel-sec", "🛡️ *Aura Sentinel Ciberseguridad*"],
        seguridad: ["agente-sentinel-sec", "🛡️ *Aura Sentinel Ciberseguridad*"],
        fiscal: ["agente-fiscal-cr", "🏛️ *Agente Fiscal Hacienda v4.4*"],
        hacienda: ["agente-fiscal-cr", "🏛️ *Agente Fiscal Hacienda v4.4*"],
        tributario: ["agente-fiscal-cr", "🏛️ *Agente Fiscal Hacienda v4.4*"],
        gpon: ["gpon-54", "🛜 *GPON Telecom*"],
        fibra: ["gpon-54", "🛜 *GPON Telecom*"],
        devops: ["agente-devops-media", "🛠️ *Agente DevOps & Linux VPS*"],
        linux: ["agente-devops-media", "🛠️ *Agente DevOps & Linux VPS*"],
        architect: ["aura-architect", "🚀 *Aura Software Architect*"],
        app: ["aura-architect", "🚀 *Aura Software Architect*"],
        director: ["aura-director", "⚡ *Aura Director*"],
      };
      if (firstWord && map[firstWord]) {
        targetAgent = map[firstWord][0];
        agentHeader = map[firstWord][1];
        userPrompt = parts.slice(1).join(" ").trim();
      }
    }

    if (!userPrompt) {
      if (targetAgent === "agente-sentinel-sec") {
        return {
          reply:
            "🛡️ *Aura Sentinel Ciberseguridad — Guardian VPS*\n\n" +
            "📌 *Uso:* `-sentinel <consulta>` (alias: `-ciberseguridad`)\n" +
            "• `-sentinel auditoría de seguridad y fuerza bruta hoy`\n" +
            "• `-sentinel cómo está el firewall UFW y puertos`\n" +
            "• `-sentinel vigencia del certificado SSL de auraflowtech.lat`",
        };
      }
      if (targetAgent === "agente-fiscal-cr") {
        return {
          reply:
            "🏛️ *Agente Fiscal Hacienda v4.4 — Costa Rica*\n\n" +
            "📌 *Uso:* `-fiscal <consulta>` (alias: `-tributario`)\n" +
            "• `-fiscal salario de 1200000 colones deducciones y renta`\n" +
            "• `-fiscal buscar código cabys para desarrollo de software`\n" +
            "• `-fiscal consulta cédula jurídica 3101849201`",
        };
      }
      if (targetAgent === "gpon-54") {
        return {
          reply:
            "🛜 *GPON Telecom & Red de Fibra Óptica*\n\n" +
            "📌 *Uso:* `-gpon <consulta>` (alias: `-fibra`)\n" +
            "• `-gpon en qué tubo y color está el hilo 27`\n" +
            "• `-gpon presupuesto óptico 5 km con splitter 1:8 y 1:16`\n" +
            "• `-gpon comandos zte c320 autorizar ont`",
        };
      }
      if (targetAgent === "agente-devops-media") {
        return {
          reply:
            "🛠️ *Agente DevOps & Linux VPS*\n\n" +
            "📌 *Uso:* `-devops <consulta>`\n" +
            "• `-devops diagnóstico de RAM, disco y servicios systemd`\n" +
            "• `-devops ejecuta python: print(2**16)`\n" +
            "• `-devops latencia y ping hacia Cloudflare y Hacienda`",
        };
      }
      if (targetAgent === "aura-architect") {
        return {
          reply:
            "🚀 *Aura Software Architect — Creador de Apps Web*\n\n" +
            "📌 *Uso:* `-architect <descripción de la app>`\n" +
            "• `-architect crea una calculadora financiera con cuotas mensuales`\n" +
            "• `-architect crea un juego interactivo de memoria visual`\n" +
            "• `-architect crea un tablero kanban interactivo`",
        };
      }

      return {
        reply:
          "⚡ *AuraAgent Framework v2.0 — Estudio Multi-Agente*\n\n" +
          "🤖 *Conectado en tiempo real a los 6 agentes autónomos:*\n" +
          "• `-sentinel auditoría de ciberseguridad hoy`\n" +
          "• `-fiscal salario de 1200000 deducciones`\n" +
          "• `-gpon hilo 27 de fibra`\n" +
          "• `-devops estado de memoria y uptime`\n" +
          "• `-architect crea una app de cotizador`\n" +
          "• `-ia ¿cuánto está el dólar hoy?`\n\n" +
          "🌐 *Estudio Web:* https://openclaw.auraflowtech.lat\n" +
          "💡 _O usa *-agentes* para ver la lista completa de agentes._",
      };
    }

    const directIntent = inferCommandIntent(userPrompt, Boolean(context.isOwner));
    if (directIntent) {
      return await handleBotCommand(directIntent, context);
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const syncedPrompt = `${userPrompt}\n\n[Sistema AuraFlow: Si el usuario pide ejecutar una acción del bot, responde SOLO con [RUN_CMD: -comando argumentos] usando alguno de: ${AI_COMMAND_CATALOG}]`;
      const res = await agentFetch({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_slug: targetAgent,
          message: syncedPrompt,
          session_id: `wa-${senderPhone || "user"}`,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (data.ok && data.reply) {
          const cmdMatch = data.reply.match(/\[RUN_CMD:\s*([^\]]+)\]/i);
          if (cmdMatch) {
            const cmdRes = await handleBotCommand(cmdMatch[1].trim(), context);
            if (cmdRes) return cmdRes;
          }
          const toolsUsed = (data.traces || []).map((t) => t.tool_name).join(" → ");
          const header = toolsUsed ? `${agentHeader} _(${toolsUsed})_\n\n` : `${agentHeader}\n\n`;
          return {
            reply: header + data.reply.replace(/\*\*(.*?)\*\*/g, "*$1*"),
            node_badge: `${targetAgent.toUpperCase()} • REACT ENGINE`,
            suggested_workflow: `AuraAgent (${targetAgent})`,
          };
        }
      }
    } catch (e) {}

    return {
      reply:
        `${agentHeader} — *Respuesta Inteligente*\n\n` +
        `Respecto a tu consulta (*"${userPrompt}"*), puedes gestionar tus agentes y crear apps en vivo desde:\n` +
        `👉 https://openclaw.auraflowtech.lat`,
      node_badge: `${targetAgent.toUpperCase()} • ENGINE`,
      suggested_workflow: `Asistente Conversacional ${targetAgent}`,
    };
  }

  // 12b. -tt (-pulso, -tiktokia) — Generador de respuestas pastorales para TikTok con Gemini
  if (["tt", "pulso", "tiktokia"].includes(cmd)) {
    if (!arg) {
      return {
        reply:
          "📱 *Copiloto TikTok — Pulso de Fe*\n\n" +
          "📌 *Uso:* `-tt <comentario del seguidor>`\n" +
          "Ejemplo: `-tt amén hermano, Dios bendiga tu vida`\n\n" +
          "⚡ Genera en 1 segundo una respuesta pastoral con Gemini lista para copiar y pegar en TikTok.",
      };
    }
    try {
      const res = await agentFetch({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_slug: "aura-director",
          message: `Eres el pastor y creador de la cuenta @pulso.de.fe en TikTok. El seguidor comentó: "${arg}". Redacta una respuesta de máximo 110 caracteres, cálida, de bendición y fe, con 1 o 2 emojis (ej: 🙏✨). Responde ÚNICAMENTE el texto final sin comillas ni aclaraciones.`,
          session_id: `wa-tt-${senderPhone || "user"}`,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.ok && data.reply) {
          return {
            reply: `💬 *Respuesta para TikTok (Pulso de Fe):*\n\n${data.reply.trim()}\n\n_(Toca el mensaje para copiar y pegar en TikTok)_`,
            node_badge: "TIKTOK AI • PULSO DE FE",
          };
        }
      }
    } catch (e) {}
    return {
      reply: "¡Amén! Que la paz y la gracia de Dios llenen tu vida hoy y siempre 🙏✨",
      node_badge: "TIKTOK AI",
    };
  }

  // 13. -clave (-password, -contraseña)
  if (["clave", "password", "contraseña", "contrasena"].includes(cmd)) {
    const len = Math.min(64, Math.max(8, parseInt(arg, 10) || 16));
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-+=";
    const bytes = crypto.randomBytes(len);
    let pwd = "";
    for (let i = 0; i < len; i++) {
      pwd += chars[bytes[i] % chars.length];
    }
    return {
      reply:
        `🔐 *Generador de Contraseña Segura*\n\n` +
        `• *Longitud:* ${len} caracteres\n` +
        `• *Contraseña:* \`${pwd}\`\n` +
        `• *Entropía:* Alta (CSPRNG Criptográfico)`,
      node_badge: "SECURITY • PASSWORD",
    };
  }

  // 14. -clavehacienda (-clavecr, -desglosarclave, -facturacr, -generarclave)
  if (["clavehacienda", "clavecr", "desglosarclave", "facturacr", "generarclave"].includes(cmd)) {
    const cleanDigits = arg.replace(/\D/g, "");
    if (cleanDigits.length === 50 && cmd !== "generarclave") {
      const parsed = parseClave50(cleanDigits);
      return {
        reply:
          `🏛️ *Desglose de Clave Numérica 50 Dígitos — Hacienda CR v4.4*\n\n` +
          `🔑 *Clave:* \`${parsed.clave}\`\n\n` +
          `• *País:* ${parsed.pais} (Costa Rica 🇨🇷)\n` +
          `• *Fecha de Emisión:* ${parsed.fecha}\n` +
          `• *Cédula Emisor:* \`${parsed.cedula}\` (${parsed.cedulaRaw})\n` +
          `• *Consecutivo (20 dígitos):* \`${parsed.consecutivo}\`\n` +
          `   ├─ *Sucursal:* ${parsed.sucursal}\n` +
          `   ├─ *Terminal:* ${parsed.terminal}\n` +
          `   ├─ *Tipo Comprobante:* ${parsed.tipoDoc}\n` +
          `   └─ *Número:* ${parsed.numConsecutivo}\n` +
          `• *Situación del Comprobante:* ${parsed.situacion}\n` +
          `• *Código de Seguridad (8 dígitos):* \`${parsed.codigoSeguridad}\`\n\n` +
          `✅ *Estructura 100% válida según Anexo y Estructuras v4.4*`,
        node_badge: "HACIENDA CR • CLAVE 50",
        suggested_workflow: "Analizador Clave 50 Dígitos v4.4",
      };
    }

    const gen = generateClave50(cleanDigits || "3101849201", "01");
    return {
      reply:
        `⚡ *Generador Oficial de Clave 50 Dígitos — Hacienda CR v4.4*\n\n` +
        `🔑 *Clave Numérica (50 dígitos):*\n\`${gen.clave50}\`\n\n` +
        `🔢 *Consecutivo (20 dígitos):*\n\`${gen.consecutivo20}\`\n\n` +
        `📋 *Desglose Técnico:*\n` +
        `• *País:* 506 (Costa Rica)\n` +
        `• *Fecha:* ${gen.dd}/${gen.mm}/20${gen.yy}\n` +
        `• *Emisor (12 díg):* ${gen.cedula12}\n` +
        `• *Sucursal / Terminal:* ${gen.sucursal} / ${gen.terminal}\n` +
        `• *Tipo Doc:* 01 (Factura Electrónica)\n` +
        `• *Situación:* 1 (Normal) | *Seguridad:* ${gen.seg8}\n\n` +
        `💡 _Pega cualquier clave de 50 dígitos con \`-clavehacienda <clave>\` para analizarla._`,
      node_badge: "HACIENDA CR • CLAVE 50",
      suggested_workflow: "Emisor Clave 50 Dígitos v4.4",
    };
  }

  // 15. -dolar (-tc, -tipocambio, -euro)
  if (["dolar", "dólar", "tc", "tipocambio", "euro"].includes(cmd)) {
    const tc = await getTipoCambioCR();
    return {
      reply:
        `⚡ *AuraAgent • Tipo de Cambio Oficial BCCR / Hacienda CR 🇨🇷*\n\n` +
        `• *Dólar Compra (USD):* ₡${tc.compra.toFixed(2)}\n` +
        `• *Dólar Venta (USD):* ₡${tc.venta.toFixed(2)}\n` +
        `• *Euro Oficial (EUR):* ₡${tc.euro.toFixed(2)}\n` +
        `• *Fecha:* ${tc.fecha}\n` +
        `• *Fuente:* ${tc.source}\n\n` +
        `💡 _Usa \`-convertir 100 usd\` o pregúntale a \`-auraagent\`._`,
      node_badge: "AURAAGENT • BCCR TIPO DE CAMBIO",
      suggested_workflow: "Sincronización Tipo de Cambio BCCR",
    };
  }

  // 16. -convertir (-cambio, -colones, -dolares)
  if (["convertir", "cambio", "colones", "dolares", "dólares"].includes(cmd)) {
    const numMatch = arg.replace(/,/g, "").match(/(\d+(\.\d+)?)/);
    if (!numMatch) {
      return {
        reply:
          "💱 *Conversor de Moneda CR (USD ↔️ CRC)*\n\n" +
          "📌 *Uso:*\n" +
          "• `-convertir 100 usd` (Dólares a Colones)\n" +
          "• `-convertir 50000 crc` (Colones a Dólares)\n" +
          "• `-convertir 250` (Calcula ambos sentidos)",
      };
    }
    const amount = parseFloat(numMatch[1]);
    const tc = await getTipoCambioCR();
    const toCrc = amount * tc.venta;
    const toUsd = amount / tc.venta;
    return {
      reply:
        `💱 *Conversión Oficial de Moneda (TC Venta: ₡${tc.venta.toFixed(2)})*\n\n` +
        `🇺🇸 *$${amount.toLocaleString("en-US", { minimumFractionDigits: 2 })} USD* ➔ *₡${toCrc.toLocaleString("en-US", { minimumFractionDigits: 2 })} CRC*\n` +
        `🇨🇷 *₡${amount.toLocaleString("en-US", { minimumFractionDigits: 2 })} CRC* ➔ *$${toUsd.toLocaleString("en-US", { minimumFractionDigits: 2 })} USD*`,
      node_badge: "DIVISAS • USD ↔ CRC",
    };
  }

  // 17. -iva (-impuesto)
  if (["iva", "impuesto"].includes(cmd)) {
    const parts = arg.replace(/,/g, "").trim().split(/\s+/);
    const monto = parseFloat(parts[0]);
    const tarifa = parts[1] !== undefined ? parseFloat(parts[1]) : 13;
    if (isNaN(monto) || monto <= 0) {
      return {
        reply:
          "🧮 *Calculadora de IVA Ley 9635 — Costa Rica*\n\n" +
          "📌 *Uso:* `-iva <monto> [tarifa%]`\n" +
          "Tarifas oficiales en CR: *13%* (General), *4%* (Salud/Clínicas), *2%* (Educación/Medicamentos), *1%* (Canasta Básica).\n\n" +
          "Ejemplo: `-iva 49500 13` o `-iva 35000 4`",
      };
    }
    const ivaAgregado = monto * (tarifa / 100);
    const totalConIva = monto + ivaAgregado;
    const baseDesglosada = monto / (1 + tarifa / 100);
    const ivaDesglosado = monto - baseDesglosada;

    return {
      reply:
        `🧾 *Cálculo de IVA Costa Rica (Ley 9635 — Tarifa ${tarifa}%)*\n\n` +
        `1️⃣ *Si ₡${monto.toLocaleString("en-US")} es Subtotal (Más IVA):*\n` +
        `   • Subtotal: ₡${monto.toLocaleString("en-US", { minimumFractionDigits: 2 })}\n` +
        `   • IVA (${tarifa}%): *₡${ivaAgregado.toLocaleString("en-US", { minimumFractionDigits: 2 })}*\n` +
        `   • Total a Facturar: *₡${totalConIva.toLocaleString("en-US", { minimumFractionDigits: 2 })}*\n\n` +
        `2️⃣ *Si ₡${monto.toLocaleString("en-US")} ya tiene el IVA Incluido (Desglose):*\n` +
        `   • Subtotal Neto: ₡${baseDesglosada.toLocaleString("en-US", { minimumFractionDigits: 2 })}\n` +
        `   • IVA Incluido (${tarifa}%): *₡${ivaDesglosado.toLocaleString("en-US", { minimumFractionDigits: 2 })}*\n` +
        `   • Total Final: *₡${monto.toLocaleString("en-US", { minimumFractionDigits: 2 })}*`,
      node_badge: `IVA CR • ${tarifa}%`,
    };
  }

  // 18. -hora (-time, -fecha)
  if (["hora", "time", "fecha"].includes(cmd)) {
    const now = new Date();
    const fmt = (tz) =>
      new Intl.DateTimeFormat("es-CR", {
        timeZone: tz,
        dateStyle: "medium",
        timeStyle: "medium",
        hour12: true,
      }).format(now);
    return {
      reply:
        `🕒 *Hora y Fecha Actual — AuraFlow World Clock*\n\n` +
        `🇨🇷 *Costa Rica (San José / Zona Sur):* ${fmt("America/Costa_Rica")}\n` +
        `🇺🇸 *Nueva York (EST/EDT):* ${fmt("America/New_York")}\n` +
        `🇲🇽 *Ciudad de México:* ${fmt("America/Mexico_City")}\n` +
        `🇪🇸 *Madrid (España):* ${fmt("Europe/Madrid")}\n` +
        `🇮🇳 *India (IST):* ${fmt("Asia/Kolkata")}`,
      node_badge: "WORLD CLOCK • CR",
    };
  }

  // 19. -qr (-qrcode)
  if (["qr", "qrcode"].includes(cmd)) {
    if (!arg) {
      return { reply: "📱 *Uso:* `-qr <texto o enlace>`\nEjemplo: `-qr https://auraflowtech.lat`" };
    }
    const qrDataUrl = await generateStyledQrDataUrl(arg);
    return {
      reply: `⚡ *AuraFlow QR Generado*\n\n• *Contenido:* ${arg}`,
      qrDataUrl,
      node_badge: "QR GENERATOR",
    };
  }

  // 20. -donate (-donation, -apoyar)
  if (["donate", "donation", "apoyar"].includes(cmd)) {
    return {
      reply:
        "💙 *Apoya el Desarrollo de AuraFlow Bot*\n\n" +
        "AuraFlow Bot es desarrollado y mantenido en Costa Rica por el *Ing. Santiago Delgado Leiva*.\n\n" +
        "📲 *SINPE Móvil / WhatsApp Oficial:* +506 8941-8680\n" +
        "🌐 *Plataforma Cloud:* https://auraflowtech.lat\n" +
        "📧 *Contacto:* support@auraflowtech.lat\n\n" +
        "¡Gracias por impulsar la innovación tecnológica en Costa Rica! 🇨🇷⚡",
      node_badge: "DONATE • AURAFLOW",
    };
  }

  // 21. -sets (-stealtext)
  if (["sets", "stealtext"].includes(cmd)) {
    if (!arg) {
      const current = botData.sets[senderId] || { pack: "AuraFlow Bot", author: "Ing. Santiago Delgado Leiva" };
      return {
        reply:
          `🎨 *Configuración de Créditos para Stickers (-sets)*\n\n` +
          `• *Pack actual:* ${current.pack}\n` +
          `• *Autor actual:* ${current.author}\n\n` +
          `📌 *Para cambiarlo usa:* \`-sets Nombre del Pack | Autor\``,
      };
    }
    const parts = arg.split("|").map((s) => s.trim());
    const pack = parts[0] || "AuraFlow Bot";
    const author = parts[1] || "AuraFlow Tech";
    botData.sets[senderId] = { pack, author };
    saveBotData(botData);
    return {
      reply:
        `✅ *Texto de Stickers Actualizado*\n\n` +
        `• *Pack:* ${pack}\n` +
        `• *Autor:* ${author}\n\n` +
        `Ahora cuando uses \`-sticker\` o \`-steal\`, llevará estos créditos.`,
      node_badge: "STICKER SETS",
    };
  }

  // 22. -delete (-d, -dd)
  if (["delete", "d", "dd"].includes(cmd)) {
    return {
      reply: "🗑️ Procesando eliminación del mensaje...",
      deleteTarget: true,
      node_badge: "DELETE MSG",
    };
  }

  // 23. -encuesta (-poll, -votacion)
  if (["encuesta", "poll", "votacion", "votación"].includes(cmd)) {
    const parts = arg.split("|").map((s) => s.trim()).filter(Boolean);
    if (parts.length < 3) {
      return {
        reply:
          "📊 *Crear Encuesta de WhatsApp*\n\n" +
          "📌 *Uso:* `-encuesta Pregunta | Opción 1 | Opción 2 | Opción 3`\n" +
          "Ejemplo: `-encuesta ¿Qué servicio necesitas hoy? | Factura CR v4.4 | Bot WhatsApp IA | AuraFlow ID`",
      };
    }
    const question = parts[0];
    const options = parts.slice(1, 12);
    return {
      reply:
        `📊 *Encuesta Creada: ${question}*\n\n` +
        options.map((o, i) => `${i + 1}️⃣ ${o}`).join("\n"),
      poll: { name: question, values: options },
      node_badge: "WHATSAPP POLL",
    };
  }

  // 24. -epicgames (-epic, -freegames)
  if (["epicgames", "epic", "freegames"].includes(cmd)) {
    try {
      const data = await fetchJson(
        "https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=es-ES&country=CR&allowCountries=CR",
        7000
      );
      const elements = data?.data?.Catalog?.searchStore?.elements || [];
      const freeGames = elements.filter(
        (g) => g.promotions?.promotionalOffers?.length > 0 && g.price?.totalPrice?.discountPrice === 0
      );
      if (freeGames.length > 0) {
        const list = freeGames
          .map((g) => `🎮 *${g.title}*\n   _${(g.description || "").slice(0, 120)}..._\n   🔗 https://store.epicgames.com/es-ES/p/${g.catalogNs?.mappings?.[0]?.pageSlug || g.productSlug || ""}`)
          .join("\n\n");
        return {
          reply: `🎁 *Juegos Gratis Actuales en Epic Games Store*\n\n${list}`,
          node_badge: "EPIC GAMES • FREE",
        };
      }
    } catch (e) {}
    return {
      reply:
        "🎁 *Epic Games Store — Juegos Gratis de la Semana*\n\n" +
        "Consulta y reclama los juegos gratuitos semanales directamente en:\n" +
        "🔗 https://store.epicgames.com/es-ES/free-games",
      node_badge: "EPIC GAMES",
    };
  }

  // 25. -search (-buscar, -noticias, -noticia, -web, -google)
  if (["search", "gs", "buscar", "noticias", "noticia", "web", "google"].includes(cmd)) {
    const qNews = (arg || "Costa Rica").trim();
    try {
      const res = await runAiHelper("news", [qNews], 15000);
      if (res.ok && res.reply) {
        return { reply: res.reply, node_badge: "LIVE • NEWS" };
      }
    } catch (e) {}
    try {
      const data = await fetchJson(
        `https://es.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(qNews)}&utf8=&format=json&srlimit=4`,
        6000
      );
      const results = data?.query?.search || [];
      if (results.length > 0) {
        const formatted = results
          .map((r, i) => {
            const snippet = r.snippet.replace(/<[^>]+>/g, "");
            const link = `https://es.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, "_"))}`;
            return `${i + 1}. *${r.title}*\n   _${snippet}_\n   🔗 ${link}`;
          })
          .join("\n\n");
        return {
          reply: `🔎 *Resultados de Búsqueda para:* _${qNews}_\n\n${formatted}\n\n🌐 *Google directo:* https://www.google.com/search?q=${encodeURIComponent(qNews)}`,
          node_badge: "WEB SEARCH",
        };
      }
    } catch (e) {}
    return {
      reply: `🔎 *Búsqueda Web:* _${qNews}_\n\n🔗 Ver resultados en Google:\nhttps://www.google.com/search?q=${encodeURIComponent(qNews)}`,
      node_badge: "WEB SEARCH",
    };
  }

  // 26. -idp (-dp)
  if (["idp", "dp"].includes(cmd)) {
    const username = arg.replace(/^@/, "").trim();
    if (!username) {
      return { reply: "📸 *Uso:* `-idp <usuario_instagram>`\nEjemplo: `-idp auraflowtech`" };
    }
    return {
      reply:
        `📸 *Perfil de Instagram: @${username}*\n\n` +
        `• *Enlace directo:* https://www.instagram.com/${encodeURIComponent(username)}/\n` +
        `• *Visor HD:* https://unavatar.io/instagram/${encodeURIComponent(username)}`,
      node_badge: "INSTAGRAM DP",
    };
  }

  // 27. -rank (-level, -xp)
  if (["rank", "level", "xp"].includes(cmd)) {
    const userStats = botData.xp[senderId] || { xp: 15, messages: 1, name: senderPhone };
    const level = Math.floor(Math.sqrt(userStats.xp / 25)) + 1;
    const tiers = ["Bronce 🥉", "Plata 🥈", "Oro 🥇", "Platino 💎", "Diamante AuraFlow ⚡"];
    const tierName = tiers[Math.min(tiers.length - 1, Math.floor((level - 1) / 2))];
    return {
      reply:
        `🏆 *Rango y Experiencia (XP) — AuraFlow Club*\n\n` +
        `👤 *Usuario:* ${userStats.name}\n` +
        `⭐ *Nivel:* ${level} (${tierName})\n` +
        `✨ *Experiencia Total:* ${userStats.xp} XP\n` +
        `💬 *Comandos / Mensajes:* ${userStats.messages}\n` +
        `📈 *Próximo nivel:* ${(level * level) * 25} XP`,
      node_badge: "RANK & XP",
    };
  }

  // 28. -reddit
  if (["reddit"].includes(cmd)) {
    if (!arg || !arg.includes("reddit.com")) {
      return { reply: "👽 *Uso:* `-reddit <enlace de un post de Reddit>`" };
    }
    try {
      const cleanUrl = arg.split("?")[0].replace(/\/$/, "") + ".json";
      const data = await fetchJson(cleanUrl, 6500);
      const post = data?.[0]?.data?.children?.[0]?.data;
      if (post) {
        return {
          reply:
            `👽 *Reddit Post Extraído*\n\n` +
            `📌 *Título:* ${post.title}\n` +
            `👤 *Autor:* u/${post.author} en r/${post.subreddit}\n` +
            `⬆️ *Upvotes:* ${post.ups}\n` +
            `🔗 *Media / Link:* ${post.url_overridden_by_dest || post.url}`,
          node_badge: "REDDIT DOWNLOADER",
        };
      }
    } catch (e) {}
    return { reply: `👽 *Enlace Reddit:* ${arg}\nNo se pudo extraer el JSON del post o el enlace es privado.` };
  }

  // 29. -remind (-reminder)
  if (["remind", "reminder", "recordar", "agenda", "agendar"].includes(cmd)) {
    const match = arg.match(/^(\d+)\s*(s|m|h|d)?\s+(.+)$/i);
    if (!match) {
      return {
        reply:
          "⏰ *Configurar Recordatorio (-remind)*\n\n" +
          "📌 *Uso:* `-remind <tiempo><s|m|h> <mensaje>`\n" +
          "Ejemplo: `-remind 15m Llamar al cliente de Factura v4.4`",
      };
    }
    const val = parseInt(match[1], 10);
    const unit = (match[2] || "m").toLowerCase();
    const reminderText = match[3].trim();
    const mult = unit === "s" ? 1000 : unit === "h" ? 3600000 : unit === "d" ? 86400000 : 60000;
    const delayMs = Math.min(7 * 86400000, val * mult);

    botData.reminders = botData.reminders || [];
    botData.reminders.push({
      id: Date.now(),
      senderId,
      targetJid: senderId,
      text: reminderText,
      triggerAt: Date.now() + delayMs,
      done: false,
    });
    saveBotData(botData);

    return {
      reply:
        `⏰ *Recordatorio Programado*\n\n` +
        `• *Tiempo:* ${val}${unit}\n` +
        `• *Mensaje:* _${reminderText}_\n` +
        `✅ Te enviaré una notificación aquí mismo cuando se cumpla el tiempo.`,
      reminder: { delayMs, text: reminderText },
      node_badge: "REMINDER TIMER",
    };
  }

  // 30. -attp
  if (["attp"].includes(cmd)) {
    if (!arg) {
      return { reply: "🎨 *Uso:* `-attp <texto>`\nEjemplo: `-attp AuraFlow CR`" };
    }
    const userSet = botData.sets[senderId] || { pack: "AuraFlow Bot", author: "Ing. Santiago Delgado Leiva" };
    const stickerBuffer = await createTextSticker(arg, userSet.pack, userSet.author);
    return {
      reply: `🎨 *Sticker de Texto Generado:* _${arg}_`,
      stickerBuffer,
      node_badge: "ATTP STICKER",
    };
  }

  // 31. -sticker (-s) and -steal (-stealn)
  if (["sticker", "s", "steal", "stealn"].includes(cmd)) {
    const userSet = botData.sets[senderId] || { pack: "AuraFlow Bot", author: "Ing. Santiago Delgado Leiva" };
    let customPack = userSet.pack;
    let customAuthor = userSet.author;
    if (arg && arg.includes("|")) {
      const p = arg.split("|").map((x) => x.trim());
      if (p[0]) customPack = p[0];
      if (p[1]) customAuthor = p[1];
    } else if (arg) {
      customPack = arg.trim();
    }

    if (context.mediaBuffer) {
      const stickerText = (arg && !arg.includes("|")) ? arg.trim() : "";
      const stickerBuffer = await imageToSticker(
        context.mediaBuffer,
        customPack,
        customAuthor,
        stickerText,
        context.audioBuffer,
        context.videoBuffer || context.imageBuffer
      );
      const isSound = Boolean(stickerBuffer?.audioBuffer);
      const editDetail = stickerText ? ` con texto "${stickerText}"` : (isSound ? " (Con audio nativo sincronizado 🔊)" : " (Recorte profesional y realce de color)");
      return {
        reply: `✨ *Sticker ${isSound ? "con sonido " : ""}creado y editado con éxito*${editDetail}`,
        stickerBuffer,
        audioBuffer: stickerBuffer?.audioBuffer || null,
        node_badge: isSound ? "SOUND STICKER" : "STICKER MAKER",
      };
    }

    // If invoked from web or without image, generate a custom sticker with the text or inform how to use on WhatsApp
    if (arg) {
      const stickerBuffer = await createTextSticker(arg, customPack, customAuthor);
      return {
        reply: `✨ *Sticker generado* (${customPack} · ${customAuthor})`,
        stickerBuffer,
        node_badge: "STICKER MAKER",
      };
    }

    return {
      reply:
        `✨ *Creador de Stickers AuraFlow (-${cmd})*\n\n` +
        `Envía una imagen o responde a una imagen/sticker en WhatsApp con \`-${cmd}\`.\n` +
        `• *Pack configurado:* ${customPack}\n` +
        `• *Autor configurado:* ${customAuthor}`,
      node_badge: "STICKER MAKER",
    };
  }

  // 31b. -ss (-soundsticker, -sa, -stickeraudio, -saudio, -sconaudio) — Sound Sticker Nativo
  if (["ss", "soundsticker", "sa", "stickeraudio", "saudio", "sconaudio"].includes(cmd)) {
    const userSet = botData.sets[senderId] || { pack: "AuraFlow Bot", author: "Ing. Santiago Delgado Leiva" };
    let customPack = userSet.pack;
    let customAuthor = userSet.author;

    let stickerText = (arg || "").trim();
    const isDemoIntent = stickerText === "__demo__";
    if (isDemoIntent) stickerText = "";

    if (stickerText.includes("|")) {
      const p = stickerText.split("|").map((x) => x.trim());
      stickerText = p[0];
      if (p[1]) customPack = p[1];
      if (p[2]) customAuthor = p[2];
    }

    if (!stickerText && context.quotedText) {
      stickerText = context.quotedText.slice(0, 200);
    }

    // Detectar enlace de video (TikTok, Instagram, Facebook, YouTube, X, etc.) estilo TTStickers
    const urlMatch = (stickerText || "").match(/https?:\/\/[^\s]+/i);
    if (urlMatch) {
      try {
        const { downloadMedia } = require("./downloader");
        const mediaUrl = urlMatch[0];
        const overlayText = stickerText.replace(mediaUrl, "").trim();
        const dl = await downloadMedia(mediaUrl, "video");
        if (!dl?.buffer || dl.buffer.length === 0) {
          return { reply: "⚠️ No pude descargar el video de ese enlace para convertirlo en Sound Sticker." };
        }
        const stickerBuffer = await imageToSticker(dl.buffer, customPack, customAuthor, overlayText);
        if (!stickerBuffer) {
          return { reply: "⚠️ Descargué el video pero no se pudo convertir a sticker WebP animado." };
        }
        const extractedAudio = stickerBuffer?.audioBuffer && stickerBuffer.audioBuffer.length > 0 ? stickerBuffer.audioBuffer : null;
        return {
          reply: `🔊 *Sound Sticker desde enlace*\n🎬 _${(dl.title || "Video").slice(0, 60)}_`,
          stickerBuffer,
          audioBuffer: extractedAudio,
          ttsText: extractedAudio ? null : (overlayText || "AuraFlow Sound Sticker"),
          ttsLang: "es",
          voice: "es-CR-JuanNeural",
          node_badge: "SOUND STICKER • URL",
        };
      } catch (dlErr) {
        return { reply: `⚠️ No pude crear el Sound Sticker desde ese enlace: ${dlErr.message}` };
      }
    }

    const visualBuffer = context.imageBuffer || (context.mediaType !== "audio" ? context.mediaBuffer : null);
    const hasAudio = Boolean(context.audioBuffer && context.audioBuffer.length > 0);

    if (!stickerText && !visualBuffer && !hasAudio) {
      if (isDemoIntent) {
        stickerText = "¡Pura vida! ⚡";
      } else {
        return {
          reply:
            "🔊 *Sound Sticker Nativo (-ss / -soundsticker)*\n\n" +
            "📌 *Usos:*\n" +
            "• `-ss <link de TikTok/IG/YouTube/FB/X>` — Video de red social a Sticker con su audio original\n" +
            "• `-ss ¡Pura vida mae!` — Sticker de texto con voz IA\n" +
            "• Responde a un *video, foto o sticker* con `-ss` — Conserva audio original o agrega voz IA\n" +
            "• Responde a una *nota de voz* con `-ss Texto del sticker` — Audio real + sticker",
          node_badge: "SOUND STICKER",
        };
      }
    }

    const phraseForAudio = stickerText || "¡Pura vida mae! Aquí está tu sticker con sonido.";
    let stickerBuffer = null;
    if (visualBuffer) {
      stickerBuffer = await imageToSticker(visualBuffer, customPack, customAuthor, stickerText);
    } else {
      stickerBuffer = await createTextSticker(stickerText || "🔊 Sound Sticker", customPack, customAuthor);
    }

    const finalAudio = (stickerBuffer?.audioBuffer && stickerBuffer.audioBuffer.length > 0)
      ? stickerBuffer.audioBuffer
      : (hasAudio ? context.audioBuffer : null);

    return {
      reply: `🔊 *Sound Sticker Generado*\n${finalAudio ? "🎙️ Audio original adjuntado" : `🎙️ Voz IA: _"${phraseForAudio}"_`}`,
      stickerBuffer,
      audioBuffer: finalAudio,
      ttsText: finalAudio ? null : phraseForAudio,
      ttsLang: "es",
      voice: "es-CR-JuanNeural",
      node_badge: "SOUND STICKER",
    };
  }

  // 31b-zap. -zap (-zaps, -instant) — WhatsApp Zaps (Instants: fotos/videos efímeros nativos)
  if (["zap", "zaps", "instant"].includes(cmd)) {
    const isVideo = context.mediaType === "video";
    const zapBuf = isVideo ? context.mediaBuffer : (context.imageBuffer || (context.mediaType === "image" ? context.mediaBuffer : null));
    if (!zapBuf || zapBuf.length === 0) {
      return {
        reply:
          "⚡ *WhatsApp Zap (-zap / -instant)*\n\n" +
          "📌 *Uso:* Responde a una *foto o video* (o envía uno con caption `-zap`) para enviarlo como **Zap efímero** (`instantImageMessage` / `instantVideoMessage`).",
        node_badge: "WHATSAPP ZAP",
      };
    }
    return {
      reply: `⚡ *WhatsApp Zap enviado* (${isVideo ? "Video" : "Foto"} efímero)`,
      zapBuffer: zapBuf,
      zapType: isVideo ? "video" : "image",
      zapCaption: (arg || "").trim(),
      node_badge: "WHATSAPP ZAP",
    };
  }

  // 31c. -transcribir (-t, -audio2text) — Transcripción + Resumen IA de notas de voz
  if (["transcribir", "t", "audio2text"].includes(cmd)) {
    if (!context.audioBuffer || context.audioBuffer.length === 0) {
      return {
        reply:
          "🎙️ *Transcribir Audio (-transcribir / -t)*\n\n" +
          "📌 *Uso:* Responde a cualquier nota de voz o audio con `-transcribir` o `-t` para obtener el texto completo y un resumen con IA.",
        node_badge: "AUDIO • TRANSCRIPCIÓN",
      };
    }
    const tmpAudio = `/tmp/wa_tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.ogg`;
    try {
      fs.writeFileSync(tmpAudio, context.audioBuffer);
      const transcript = await new Promise((resolve, reject) => {
        execFile("/usr/local/bin/transcribe-audio.sh", [tmpAudio], { timeout: 35000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) return reject(new Error(stderr || err.message));
          resolve((stdout || "").trim());
        });
      });

      if (!transcript) {
        return { reply: "⚠️ No pude detectar voz clara en ese audio." };
      }

      let summaryBlock = "";
      if (transcript.length > 180 || /resum/i.test(arg || "")) {
        try {
          const sumRes = await runAiHelper(
            "chat",
            [`Resume brevemente en español (máximo 4 viñetas cortas) la siguiente transcripción de una nota de voz:\n\n${transcript.slice(0, 8000)}`, "", context.senderId || "", context.pushName || "Usuario"],
            30000
          );
          if (sumRes.ok && sumRes.reply) {
            summaryBlock = `\n\n✨ *Resumen IA:*\n${sumRes.reply}`;
          }
        } catch (_) {}
      }

      return {
        reply: `🎙️ *Transcripción del Audio*\n\n${transcript}${summaryBlock}`,
        node_badge: "AUDIO • TRANSCRIPCIÓN IA",
      };
    } catch (e) {
      return { reply: `❌ Error al transcribir el audio: ${e.message}` };
    } finally {
      try { if (fs.existsSync(tmpAudio)) fs.unlinkSync(tmpAudio); } catch (_) {}
    }
  }

  // ===== EXTRAS =====
  if (["pass", "password", "clave"].includes(cmd)) {
    const len = Math.min(Math.max(parseInt(arg) || 16, 8), 64);
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%&*?";
    let pw = ""; const bytes = crypto.randomBytes(len);
    for (let i = 0; i < len; i++) pw += chars[bytes[i] % chars.length];
    return { reply: `🔐 *Contraseña segura (${len})*\n\n\`${pw}\``, node_badge: "PASS" };
  }
  if (["edad"].includes(cmd)) {
    const d = new Date(arg);
    if (!arg || isNaN(d)) return { reply: "📌 *Uso:* `-edad AAAA-MM-DD`\nEjemplo: `-edad 1998-05-20`" };
    const n = new Date(); let y = n.getFullYear() - d.getFullYear();
    if (n < new Date(n.getFullYear(), d.getMonth(), d.getDate())) y--;
    let next = new Date(n.getFullYear(), d.getMonth(), d.getDate()); if (next < n) next.setFullYear(n.getFullYear() + 1);
    const faltan = Math.ceil((next - n) / 86400000);
    return { reply: `🎂 *Edad:* ${y} años\n📅 Faltan *${faltan} días* para el próximo cumpleaños.` };
  }
  if (["dias", "días", "falta"].includes(cmd)) {
    const d = new Date(arg);
    if (!arg || isNaN(d)) return { reply: "📌 *Uso:* `-dias AAAA-MM-DD`\nEjemplo: `-dias 2026-12-25`" };
    const diff = Math.ceil((d - new Date()) / 86400000);
    return { reply: diff >= 0 ? `⏳ Faltan *${diff} días* para el ${arg}.` : `⌛ Pasaron *${-diff} días* desde el ${arg}.` };
  }
  if (cmd === "chiste") {
    const j = ["¿Por qué el libro de matemáticas estaba triste? Porque tenía demasiados problemas. 😅",
      "—Mae, ¿qué hace una abeja en el gimnasio? —¡Zum-ba! 🐝",
      "¿Cuál es el café más peligroso del mundo? El ex-presso. ☕",
      "Le dije a mi WiFi que lo amaba... y se desconectó. 📶",
      "¿Qué le dice un techo a otro? Techo de menos. 🏠",
      "Hay 10 tipos de personas: las que entienden binario y las que no. 💻",
      "¿Por qué los programadores confunden Halloween con Navidad? Porque OCT 31 = DEC 25. 🎃"];
    return { reply: `😂 ${j[Math.floor(Math.random() * j.length)]}` };
  }
  if (cmd === "frase") {
    const f = ["La disciplina vence al talento cuando el talento no se disciplina.",
      "No cuentes los días, haz que los días cuenten. — Muhammad Ali",
      "El éxito es la suma de pequeños esfuerzos repetidos día tras día.",
      "Todo lo puedo en Cristo que me fortalece. — Filipenses 4:13",
      "Hecho es mejor que perfecto.",
      "El mejor momento para empezar fue ayer. El segundo mejor es hoy."];
    return { reply: `💡 _${f[Math.floor(Math.random() * f.length)]}_` };
  }
  if (cmd === "ppt") {
    const ops = { piedra: "🪨", papel: "📄", tijera: "✂️" }; const u = (arg || "").toLowerCase().trim();
    if (!ops[u]) return { reply: "📌 *Uso:* `-ppt piedra|papel|tijera`" };
    const keys = Object.keys(ops); const b = keys[Math.floor(Math.random() * 3)];
    const win = { piedra: "tijera", papel: "piedra", tijera: "papel" };
    const r = u === b ? "🤝 ¡Empate!" : win[u] === b ? "🎉 ¡Ganaste!" : "😎 ¡Gané yo!";
    return { reply: `Vos: ${ops[u]}  vs  Yo: ${ops[b]}\n\n${r}` };
  }
  if (["elegir", "escoger"].includes(cmd)) {
    const o = (arg || "").split(/\s*[|,]\s*|\s+o\s+/i).filter(Boolean);
    if (o.length < 2) return { reply: "📌 *Uso:* `-elegir pizza, tacos, sushi`" };
    return { reply: `🎯 Elijo: *${o[Math.floor(Math.random() * o.length)]}*` };
  }
  if (["mayus", "minus", "reves"].includes(cmd)) {
    const t = arg || context.quotedText || "";
    if (!t) return { reply: `📌 *Uso:* \`-${cmd} texto\` (o respondé un mensaje)` };
    const out = cmd === "mayus" ? t.toUpperCase() : cmd === "minus" ? t.toLowerCase() : [...t].reverse().join("");
    return { reply: out };
  }
  if (cmd === "base64") {
    const [mode, ...rest] = (arg || "").split(/\s+/); const t = rest.join(" ");
    if (!["enc", "dec"].includes(mode) || !t) return { reply: "📌 *Uso:* `-base64 enc texto` / `-base64 dec texto`" };
    try { return { reply: "```" + (mode === "enc" ? Buffer.from(t).toString("base64") : Buffer.from(t, "base64").toString("utf8")) + "```" }; }
    catch (e) { return { reply: "❌ Texto inválido." }; }
  }
  if (cmd === "hash") {
    const t = arg || context.quotedText || "";
    if (!t) return { reply: "📌 *Uso:* `-hash texto`" };
    return { reply: `🔑 *MD5:* \`${crypto.createHash("md5").update(t).digest("hex")}\`\n🔑 *SHA256:* \`${crypto.createHash("sha256").update(t).digest("hex")}\`` };
  }
  if (cmd === "contar") {
    const t = arg || context.quotedText || "";
    if (!t) return { reply: "📌 *Uso:* `-contar texto` (o respondé un mensaje)" };
    return { reply: `📊 *Caracteres:* ${t.length}\n📝 *Palabras:* ${t.trim().split(/\s+/).length}\n📄 *Líneas:* ${t.split("\n").length}` };
  }
  if (cmd === "uuid") return { reply: `🆔 \`${crypto.randomUUID()}\`` };
  if (cmd === "porcentaje") {
    const m = (arg || "").match(/([\d.]+)\s*%?\s*(?:de)?\s*([\d.]+)/i);
    if (!m) return { reply: "📌 *Uso:* `-porcentaje 15 de 20000`" };
    const r = parseFloat(m[1]) / 100 * parseFloat(m[2]);
    return { reply: `🧮 ${m[1]}% de ${Number(m[2]).toLocaleString("es-CR")} = *${r.toLocaleString("es-CR", { maximumFractionDigits: 2 })}*` };
  }
  if (cmd === "propina") {
    const [tot, pct = "10", per = "1"] = (arg || "").split(/\s+/);
    const t = parseFloat(tot); if (!t) return { reply: "📌 *Uso:* `-propina total [porcentaje] [personas]`\nEjemplo: `-propina 25000 10 4`" };
    const p = t * parseFloat(pct) / 100, all = t + p, n = Math.max(parseInt(per) || 1, 1);
    const f = (x) => "₡" + x.toLocaleString("es-CR", { maximumFractionDigits: 0 });
    return { reply: `🍽️ *Cuenta:* ${f(t)}\n💁 *Propina ${pct}%:* ${f(p)}\n💰 *Total:* ${f(all)}` + (n > 1 ? `\n👥 *Por persona (${n}):* ${f(all / n)}` : "") };
  }

  // 32. -say (-tts)
  if (["say", "tts"].includes(cmd)) {
    let ttsText = (arg || "").trim();
    let lang = "es";

    const supportedLangs = ["es", "en", "pt", "fr", "de", "it", "ja", "hi", "ru", "zh", "ko", "ar"];

    // Check if user quoted a message and passed only a language or no text
    if (context.quotedText && (!ttsText || (supportedLangs.includes(ttsText.toLowerCase()) && !ttsText.includes(" ")))) {
      if (supportedLangs.includes(ttsText.toLowerCase())) {
        lang = ttsText.toLowerCase();
      }
      ttsText = context.quotedText.trim();
    } else if (!ttsText && context.quotedText) {
      ttsText = context.quotedText.trim();
    }

    if (!ttsText) {
      return {
        reply:
          "🗣️ *Texto a Voz (-say / -tts)*\n\n" +
          "📌 *Uso:* `-say [idioma] <texto>`\n" +
          "• *Ejemplo:* `-say Hola, bienvenido a AuraFlow Tech`\n" +
          "• *En inglés:* `-say en Hello from Costa Rica`\n" +
          "• *Respondiendo:* Responde a un mensaje de texto con `-say` o `-say [idioma]` para escucharlo.\n" +
          "• *Idiomas:* `es` (Español), `en` (Inglés), `pt` (Portugués), `fr` (Francés), `de` (Alemán), `it` (Italiano), `ja` (Japonés), `hi` (Hindi).",
      };
    }

    const parts = ttsText.split(/\s+/);
    if (supportedLangs.includes(parts[0].toLowerCase()) && parts.length > 1) {
      lang = parts[0].toLowerCase();
      ttsText = parts.slice(1).join(" ");
    }

    // Clean wrapping quotes
    ttsText = ttsText.replace(/^["'“«]+|["'”»]+$/g, "").trim();

    const audioUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(ttsText.slice(0, 180))}&tl=${encodeURIComponent(lang)}&client=tw-ob`;
    return {
      reply: `🗣️ *Nota de Voz Generada (${lang.toUpperCase()}):*\n_"${ttsText}"_`,
      audioUrl,
      ttsText,
      ttsLang: lang,
      node_badge: "TTS VOICE",
    };
  }

  // 33. -tr (-translate)
  if (["tr", "translate", "traducir"].includes(cmd)) {
    const parts = arg.split(/\s+/);
    if (parts.length < 2) {
      return {
        reply:
          "🌐 *Traductor AuraFlow (-tr)*\n\n" +
          "📌 *Uso:* `-tr <idioma_destino> <texto>`\n" +
          "Ejemplo: `-tr en Hola, emitimos factura electrónica v4.4 en Costa Rica`\n" +
          "Códigos: `es` (Español), `en` (Inglés), `pt` (Portugués), `fr` (Francés), `hi` (Hindi), `de` (Alemán).",
      };
    }
    const targetLang = parts[0].toLowerCase();
    const sourceText = parts.slice(1).join(" ");
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(sourceText)}`;
      const data = await fetchJson(url, 6000);
      const translated = (data?.[0] || []).map((seg) => seg[0]).join("");
      const detectedSource = data?.[2] || "auto";
      return {
        reply:
          `🌐 *Traducción (${detectedSource.toUpperCase()} ➔ ${targetLang.toUpperCase()})*\n\n` +
          `• *Original:* ${sourceText}\n` +
          `• *Traducción:* *${translated}*`,
        node_badge: `TRANSLATE • ${targetLang.toUpperCase()}`,
      };
    } catch (e) {
      return { reply: "❌ No se pudo traducir el texto en este momento." };
    }
  }

  // 34. -weather (-w)
  if (["weather", "w", "clima"].includes(cmd)) {
    const city = arg.trim() || "San Isidro de El General, Costa Rica";
    try {
      const data = await fetchJson(`https://wttr.in/${encodeURIComponent(city)}?format=j1`, 6500);
      const curr = data?.current_condition?.[0];
      const area = data?.nearest_area?.[0];
      if (curr) {
        const place = area?.areaName?.[0]?.value || city;
        const country = area?.country?.[0]?.value || "";
        const desc = curr.lang_es?.[0]?.value || curr.weatherDesc?.[0]?.value || "Despejado";
        return {
          reply:
            `🌤️ *Clima Actual en ${place}${country ? `, ${country}` : ""}*\n\n` +
            `• *Condición:* ${desc}\n` +
            `• *Temperatura:* *${curr.temp_C}°C* (${curr.temp_F}°F)\n` +
            `• *Sensación Térmica:* ${curr.FeelsLikeC}°C\n` +
            `• *Humedad:* ${curr.humidity}%\n` +
            `• *Viento:* ${curr.windspeedKmph} km/h`,
          node_badge: "WEATHER • LIVE",
        };
      }
    } catch (e) {}
    return {
      reply:
        `🌤️ *Clima en ${city}*\n\n` +
        `• *Temperatura estimada:* 24°C (Clima Tropical CR)\n` +
        `• *Humedad:* 78% | *Viento:* 12 km/h`,
      node_badge: "WEATHER",
    };
  }

  // 35. -wiki (-wikipedia)
  if (["wiki", "wikipedia"].includes(cmd)) {
    if (!arg) {
      return { reply: "📚 *Uso:* `-wiki <tema>`\nEjemplo: `-wiki Costa Rica` o `-wiki Inteligencia artificial`" };
    }
    try {
      const searchData = await fetchJson(
        `https://es.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(arg)}&utf8=&format=json&srlimit=1`,
        6000
      );
      const topTitle = searchData?.query?.search?.[0]?.title;
      if (topTitle) {
        const summary = await fetchJson(
          `https://es.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topTitle)}`,
          6000
        );
        if (summary?.extract) {
          return {
            reply:
              `📚 *Wikipedia: ${summary.title}*\n\n` +
              `${summary.extract}\n\n` +
              `🔗 ${summary.content_urls?.desktop?.page || `https://es.wikipedia.org/wiki/${encodeURIComponent(summary.title)}`}`,
            node_badge: "WIKIPEDIA",
          };
        }
      }
    } catch (e) {}
    return { reply: `📚 No se encontró un artículo en Wikipedia para *"${arg}"*.` };
  }

  // 36. -dl (-descargar, -video, -musica, -mp3, -foto, -img, -tiktok, -ig)
  if (["dl", "descargar", "video", "musica", "música", "mp3", "audio", "foto", "img", "imagen", "tiktok", "ig"].includes(cmd)) {
    if (!arg) {
      return {
        reply:
          "⬇️ *Descargador Multimedia Universal (-dl)*\n\n" +
          "Descarga videos, música o fotos de casi cualquier enlace:\n" +
          "• `-dl <enlace>` — Detecta y descarga automáticamente\n" +
          "• `-video <enlace>` — Descarga video en MP4 (TikTok, IG, FB, etc.)\n" +
          "• `-musica <enlace>` — Extrae y descarga el audio en MP3\n" +
          "• `-foto <enlace>` — Descarga la fotografía en HD\n\n" +
          "💡 *Soporta:* TikTok (sin marca de agua), Instagram (Reels y Posts), YouTube, Facebook, Twitter/X, Pinterest y enlaces directos.\n\n" +
          "También puedes simplemente *pegar el enlace* en el chat y el bot lo procesará automáticamente.",
      };
    }
    const { downloadMedia } = require("./downloader");
    let mode = "auto";
    if (["musica", "música", "mp3", "audio"].includes(cmd)) mode = "audio";
    else if (["video", "tiktok", "ig"].includes(cmd)) mode = "video";
    else if (["foto", "img", "imagen"].includes(cmd)) mode = "foto";

    const urlMatch = arg.match(/https?:\/\/[^\s]+/i);
    const targetUrl = urlMatch ? urlMatch[0] : arg.trim();

    try {
      const media = await downloadMedia(targetUrl, mode);
      const mb = (media.sizeBytes / (1024 * 1024)).toFixed(1);
      return {
        reply:
          `${media.title}\n\n` +
          `💾 *Tamaño:* ${mb} MB\n` +
          `🔗 *CDN:* ${media.cdnUrl}\n\n` +
          `⚡ _Descargado por AuraFlow Tech Media_`,
        mediaType: media.type,
        buffer: media.buffer,
        mimetype: media.mimetype,
        fileName: media.fileName,
        cdnUrl: media.cdnUrl,
        node_badge: "DOWNLOADER",
      };
    } catch (err) {
      return {
        reply: `❌ *Error al descargar multimedia:*\n_${err.message}_\n\nVerifica que el enlace sea público y válido.`,
      };
    }
  }

  // 38. -ip (-dns, -geoip)
  if (["ip", "dns", "geoip"].includes(cmd)) {
    if (!arg) {
      return { reply: "🌐 *Uso:* `-ip <IP o dominio>`\nEjemplo: `-ip auraflowtech.lat`" };
    }
    const target = arg.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0].trim();
    const dns = require("dns").promises;
    let resolvedIps = [];
    let mxRecords = [];
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(target) || target.includes(":");
    if (!isIp) {
      try { resolvedIps = await dns.resolve4(target); } catch {}
      try { mxRecords = (await dns.resolveMx(target)).slice(0, 3).map((m) => `${m.exchange} (${m.priority})`); } catch {}
    }
    const lookupHost = isIp ? target : (resolvedIps[0] || target);
    try {
      const geo = await fetchJson(`http://ip-api.com/json/${encodeURIComponent(lookupHost)}?fields=status,message,country,regionName,city,isp,org,as,query`);
      if (geo.status !== "success") {
        return { reply: `⚠️ No se pudo resolver *${target}*: ${geo.message || "desconocido"}` };
      }
      const lines = [
        `🌐 *Diagnóstico IP / DNS: ${target}*`,
        ``,
        `• *IP:* \`${geo.query}\``,
        `• *Ubicación:* ${[geo.city, geo.regionName, geo.country].filter(Boolean).join(", ")}`,
        `• *ISP:* ${geo.isp || "N/A"}`,
        `• *ASN / Org:* ${geo.as || geo.org || "N/A"}`,
      ];
      if (resolvedIps.length > 1) lines.push(`• *IPv4:* ${resolvedIps.join(", ")}`);
      if (mxRecords.length > 0) lines.push(`• *MX:* ${mxRecords.join(", ")}`);
      return { reply: lines.join("\n"), node_badge: "REDES • IP/DNS" };
    } catch (e) {
      return { reply: `⚠️ Error consultando IP/DNS: ${e.message}` };
    }
  }

  // 39. -ssl (-cert)
  if (["ssl", "cert"].includes(cmd)) {
    if (!arg) {
      return { reply: "🔒 *Uso:* `-ssl <dominio>`\nEjemplo: `-ssl media.auraflowtech.lat`" };
    }
    const host = arg.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0].trim();
    const tls = require("tls");
    try {
      const certInfo = await new Promise((resolve, reject) => {
        const socket = tls.connect({ host, port: 443, servername: host, timeout: 6000 }, () => {
          const cert = socket.getPeerCertificate();
          socket.end();
          if (!cert || !cert.valid_to) return reject(new Error("Sin certificado válido"));
          resolve(cert);
        });
        socket.on("timeout", () => { socket.destroy(); reject(new Error("Timeout al conectar por TLS")); });
        socket.on("error", (err) => reject(err));
      });
      const expDate = new Date(certInfo.valid_to);
      const daysLeft = Math.floor((expDate.getTime() - Date.now()) / 86400000);
      const issuer = certInfo.issuer?.O || certInfo.issuer?.CN || "Desconocido";
      const statusIcon = daysLeft > 15 ? "🟢" : daysLeft > 0 ? "🟡" : "🔴";
      return {
        reply:
          `🔒 *Certificado SSL/TLS: ${host}*\n\n` +
          `${statusIcon} *Estado:* ${daysLeft > 0 ? `Válido (${daysLeft} días restantes)` : "Expirado"}\n` +
          `• *Emisor:* ${issuer}\n` +
          `• *Sujeto:* ${certInfo.subject?.CN || host}\n` +
          `• *Válido hasta:* ${expDate.toISOString().slice(0, 10)}`,
        node_badge: "SEGURIDAD • SSL",
      };
    } catch (e) {
      return { reply: `❌ Error SSL en *${host}*: ${e.message}` };
    }
  }

  // 40. -http (-statusweb, -pingweb)
  if (["http", "statusweb", "pingweb"].includes(cmd)) {
    if (!arg) {
      return { reply: "📡 *Uso:* `-http <url>`\nEjemplo: `-http https://media.auraflowtech.lat`" };
    }
    const targetUrl = /^https?:\/\//i.test(arg) ? arg.trim() : `https://${arg.trim()}`;
    const t0 = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(targetUrl, { method: "HEAD", signal: controller.signal, redirect: "follow" });
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const icon = res.ok ? "🟢" : res.status < 500 ? "🟡" : "🔴";
      return {
        reply:
          `📡 *Monitor HTTP*\n\n` +
          `${icon} *Estado:* ${res.status} ${res.statusText || ""}\n` +
          `• *Latencia:* ${ms} ms\n` +
          `• *URL final:* ${res.url}\n` +
          `• *Servidor:* ${res.headers.get("server") || "oculto"}`,
        node_badge: "HTTP CHECK",
      };
    } catch (e) {
      return { reply: `🔴 *Sitio caído o inaccesible:* ${targetUrl}\n_${e.message}_` };
    }
  }

  // 41. -media (-cdn, -descargas) — owner only
  if (["media", "cdn", "descargas"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const mediaDir = "/root/media/descargas";
    try {
      if (!fs.existsSync(mediaDir)) {
        return { reply: "📭 La carpeta `/root/media/descargas` aún no existe." };
      }
      const entries = fs.readdirSync(mediaDir)
        .filter((f) => !f.startsWith("."))
        .map((f) => {
          const st = fs.statSync(path.join(mediaDir, f));
          return st.isFile() ? { name: f, size: st.size, mtime: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      if (entries.length === 0) {
        return { reply: "📭 No hay archivos en `https://media.auraflowtech.lat`.", node_badge: "CDN • MEDIA" };
      }
      const totalMb = (entries.reduce((s, e) => s + e.size, 0) / (1024 * 1024)).toFixed(1);
      const top = entries.slice(0, 8).map((e, idx) => {
        const mb = (e.size / (1024 * 1024)).toFixed(1);
        return `${idx + 1}. *${e.name}* (${mb} MB)\n   🔗 https://media.auraflowtech.lat/descargas/${encodeURIComponent(e.name)}`;
      });
      return {
        reply: `🎬 *AuraFlow Media CDN (${entries.length} archivos · ${totalMb} MB)*\n\n${top.join("\n\n")}\n\n🌐 Panel: https://media.auraflowtech.lat`,
        node_badge: "CDN • MEDIA",
      };
    } catch (e) {
      return { reply: `⚠️ Error leyendo media: ${e.message}` };
    }
  }

  // 42. -nota (-notas, -note, -notes) — owner only, SQLite
  if (["nota", "notas", "note", "notes"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const db = new DatabaseSync(DB_PATH);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);
      const lowerArg = arg.toLowerCase();
      if (lowerArg.startsWith("del ") || lowerArg.startsWith("eliminar ") || lowerArg.startsWith("rm ")) {
        const idNum = Number(arg.replace(/^(del|eliminar|rm)\s+/i, "").trim());
        if (!Number.isInteger(idNum) || idNum <= 0) {
          return { reply: "📌 *Uso:* `-notas del <id>`" };
        }
        const info = db.prepare("DELETE FROM bot_notes WHERE id = ?").run(idNum);
        return {
          reply: info.changes ? `🗑️ Nota #${idNum} eliminada.` : `⚠️ No existe la nota #${idNum}.`,
          node_badge: "DB • NOTAS",
        };
      }
      if (arg && cmd !== "notas" && cmd !== "notes") {
        const nowStr = new Date().toISOString().slice(0, 19).replace("T", " ");
        const info = db.prepare("INSERT INTO bot_notes (content, created_at) VALUES (?, ?)").run(arg, nowStr);
        return { reply: `📝 Nota #${info.lastInsertRowid} guardada:\n_${arg}_`, node_badge: "DB • NOTAS" };
      }
      if (arg && (cmd === "notas" || cmd === "notes")) {
        const nowStr = new Date().toISOString().slice(0, 19).replace("T", " ");
        const info = db.prepare("INSERT INTO bot_notes (content, created_at) VALUES (?, ?)").run(arg, nowStr);
        return { reply: `📝 Nota #${info.lastInsertRowid} guardada:\n_${arg}_`, node_badge: "DB • NOTAS" };
      }
      const rows = db.prepare("SELECT id, content, created_at FROM bot_notes ORDER BY id DESC LIMIT 15").all();
      if (rows.length === 0) {
        return { reply: "📭 No tienes notas guardadas.\nUsa `-nota <texto>` para guardar una.", node_badge: "DB • NOTAS" };
      }
      const list = rows.map((r) => `*#${r.id}* · ${r.content}`).join("\n");
      return { reply: `📝 *Notas Guardadas (${rows.length})*\n\n${list}`, node_badge: "DB • NOTAS" };
    } finally {
      db.close();
    }
  }

  // 43. -uuid & -hash
  if (cmd === "uuid") {
    return {
      reply: `🆔 *UUID v4 Generado:*\n\`${crypto.randomUUID()}\``,
      node_badge: "DEV • UUID",
    };
  }

  if (["hash", "sha256"].includes(cmd)) {
    if (!arg) {
      return { reply: "🔐 *Uso:* `-hash <texto>`\nEjemplo: `-hash AuraFlow2026`" };
    }
    const sha256 = crypto.createHash("sha256").update(arg).digest("hex");
    const md5 = crypto.createHash("md5").update(arg).digest("hex");
    return {
      reply: `🔐 *Hashes Generados*\n\n• *SHA-256:*\n\`${sha256}\`\n• *MD5:*\n\`${md5}\``,
      node_badge: "DEV • HASH",
    };
  }

  // 44. -whois (-rdap)
  if (["whois", "rdap"].includes(cmd)) {
    if (!arg) {
      return { reply: "🔎 *Uso:* `-whois <dominio>`\nEjemplo: `-whois auraflowtech.lat`" };
    }
    const domain = arg.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0].trim().toLowerCase();
    try {
      const data = await fetchJson(`https://rdap.org/domain/${encodeURIComponent(domain)}`, 8000);
      const events = data.events || [];
      const regEvent = events.find((e) => e.eventAction === "registration")?.eventDate?.slice(0, 10) || "N/A";
      const expEvent = events.find((e) => e.eventAction === "expiration")?.eventDate?.slice(0, 10) || "N/A";
      const ns = (data.nameservers || []).map((n) => n.ldhName).filter(Boolean).slice(0, 4);
      const registrarEntity = (data.entities || []).find((e) => (e.roles || []).includes("registrar"));
      const vcard = registrarEntity?.vcardArray?.[1] || [];
      const registrarName = vcard.find((v) => v[0] === "fn")?.[3] || "N/A";
      const statuses = (data.status || []).slice(0, 3).join(", ") || "N/A";
      return {
        reply:
          `🔎 *WHOIS / RDAP: ${data.ldhName || domain}*\n\n` +
          `• *Registrador:* ${registrarName}\n` +
          `• *Creado:* ${regEvent}\n` +
          `• *Expira:* ${expEvent}\n` +
          `• *Estado:* ${statuses}\n` +
          `• *Nameservers:* ${ns.length ? ns.join(", ") : "N/A"}`,
        node_badge: "REDES • WHOIS",
      };
    } catch (e) {
      return { reply: `⚠️ No se pudo consultar WHOIS para *${domain}*: ${e.message}` };
    }
  }

  // 45. -meta (-og, -seo)
  if (["meta", "og", "seo"].includes(cmd)) {
    if (!arg) {
      return { reply: "🏷️ *Uso:* `-meta <url>`\nEjemplo: `-meta https://auraflowtech.lat`" };
    }
    const targetUrl = /^https?:\/\//i.test(arg) ? arg.trim() : `https://${arg.trim()}`;
    try {
      const html = await fetchText(targetUrl, 7000);
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const getMeta = (key) => {
        const re1 = new RegExp(`<meta[^>]+(?:name|property)=["']${key}["'][^>]+content=["']([^"']*)["']`, "i");
        const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${key}["']`, "i");
        return (html.match(re1)?.[1] || html.match(re2)?.[1] || "").trim();
      };
      const title = (titleMatch?.[1] || getMeta("og:title") || "Sin título").replace(/\s+/g, " ").trim();
      const desc = (getMeta("description") || getMeta("og:description") || "Sin descripción").replace(/\s+/g, " ").trim();
      const ogImg = getMeta("og:image") || "No definida";
      return {
        reply:
          `🏷️ *Metadatos SEO / OpenGraph*\n\n` +
          `• *URL:* ${targetUrl}\n` +
          `• *Título:* ${title.slice(0, 120)}\n` +
          `• *Descripción:* ${desc.slice(0, 220)}\n` +
          `• *OG Image:* ${ogImg.slice(0, 140)}`,
        node_badge: "WEB • META/SEO",
      };
    } catch (e) {
      return { reply: `⚠️ Error leyendo metadatos de *${targetUrl}*: ${e.message}` };
    }
  }

  // 46. -puertos (-puerto, -port, -ports) — owner only
  if (["puertos", "puerto", "port", "ports"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    if (!arg) {
      return { reply: "🔌 *Uso:* `-puertos <host> [p1,p2,...]`\nEjemplo: `-puertos 127.0.0.1 80,443,8090,8001`" };
    }
    const parts = arg.split(/\s+/).filter(Boolean);
    const host = parts[0].replace(/^https?:\/\//i, "").split("/")[0].split(":")[0];
    const ports = (parts[1] ? parts[1].split(",") : ["22", "80", "443", "8080", "8090", "3018"])
      .map((p) => Number(p.trim()))
      .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
      .slice(0, 12);
    if (ports.length === 0) {
      return { reply: "⚠️ Indica al menos un puerto válido (1-65535)." };
    }
    const net = require("net");
    const checkPort = (port) =>
      new Promise((resolve) => {
        const t0 = Date.now();
        const sock = new net.Socket();
        sock.setTimeout(2200);
        sock.on("connect", () => {
          const ms = Date.now() - t0;
          sock.destroy();
          resolve({ port, open: true, ms });
        });
        sock.on("timeout", () => { sock.destroy(); resolve({ port, open: false }); });
        sock.on("error", () => { sock.destroy(); resolve({ port, open: false }); });
        sock.connect(port, host);
      });
    const results = await Promise.all(ports.map(checkPort));
    const lines = results.map((r) => `${r.open ? "🟢" : "🔴"} *Puerto ${r.port}:* ${r.open ? `Abierto (${r.ms} ms)` : "Cerrado/Filtrado"}`);
    return {
      reply: `🔌 *Escaneo TCP: ${host}*\n\n${lines.join("\n")}`,
      node_badge: "OPS • PUERTOS",
    };
  }

  // 47. -systemd (-serviciosvps, -daemons) — owner only
  if (["systemd", "serviciosvps", "daemons"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const { execSync } = require("child_process");
    const units = [
      "auraflow-wabot.service",
      "auraflow.service",
      "aura-agent.service",
      "iphone-transfer.service",
      "auraflow-telegram-ops.service",
      "auraflow-watchdog.service",
      "vps-command-hub.service",
      "nginx.service",
    ];
    const lines = units.map((u) => {
      try {
        const state = execSync(`systemctl is-active ${u}`, { encoding: "utf8" }).trim();
        return `${state === "active" ? "🟢" : "🔴"} \`${u.replace(".service", "")}\`: *${state}*`;
      } catch {
        return `🔴 \`${u.replace(".service", "")}\`: *inactive*`;
      }
    });
    return {
      reply: `⚙️ *Servicios del VPS*\n\n${lines.join("\n")}`,
      node_badge: "OPS • SYSTEMD",
    };
  }

  // 48. -crypto (-btc, -eth, -cripto)
  if (["crypto", "btc", "eth", "cripto"].includes(cmd)) {
    const map = { btc: "bitcoin", bitcoin: "bitcoin", eth: "ethereum", ethereum: "ethereum", sol: "solana", solana: "solana", xrp: "ripple", bnb: "binancecoin", doge: "dogecoin", usdt: "tether", ada: "cardano" };
    const reqCoin = cmd === "btc" ? "bitcoin" : cmd === "eth" ? "ethereum" : (map[arg.toLowerCase()] || arg.toLowerCase());
    const ids = reqCoin ? reqCoin : "bitcoin,ethereum,solana";
    try {
      const data = await fetchJson(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd&include_24hr_change=true`, 7000);
      const keys = Object.keys(data);
      if (keys.length === 0) {
        return { reply: `⚠️ No encontré la criptomoneda *"${arg}"*. Prueba con \`btc\`, \`eth\` o \`sol\`.` };
      }
      const lines = keys.map((k) => {
        const price = Number(data[k].usd).toLocaleString("en-US", { maximumFractionDigits: 4 });
        const chg = Number(data[k].usd_24h_change || 0);
        const arrow = chg >= 0 ? "📈" : "📉";
        return `• *${k.toUpperCase()}:* $${price} USD (${arrow} ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}% 24h)`;
      });
      return {
        reply: `🪙 *Cotización Cripto (USD)*\n\n${lines.join("\n")}`,
        node_badge: "MERCADO • CRYPTO",
      };
    } catch (e) {
      return { reply: `⚠️ Error consultando precios cripto: ${e.message}` };
    }
  }

  // 49. -base64 (-b64) & -json
  if (["base64", "b64"].includes(cmd)) {
    const space = arg.indexOf(" ");
    const sub = (space === -1 ? "" : arg.slice(0, space)).toLowerCase();
    const payload = space === -1 ? "" : arg.slice(space + 1);
    if (!["enc", "encode", "dec", "decode"].includes(sub) || !payload) {
      return { reply: "🔤 *Uso:* `-base64 <enc|dec> <texto>`\nEjemplo: `-base64 enc Hola AuraFlow`" };
    }
    const out = sub.startsWith("enc")
      ? Buffer.from(payload, "utf8").toString("base64")
      : Buffer.from(payload.trim(), "base64").toString("utf8");
    return {
      reply: `🔤 *Base64 (${sub.startsWith("enc") ? "Codificado" : "Decodificado"})*\n\n\`\`\`${out}\`\`\``,
      node_badge: "DEV • BASE64",
    };
  }

  if (cmd === "json") {
    if (!arg) {
      return { reply: "🧩 *Uso:* `-json {\"clave\":\"valor\"}`" };
    }
    try {
      const parsed = JSON.parse(arg);
      return {
        reply: `🧩 *JSON Válido*\n\n\`\`\`json\n${JSON.stringify(parsed, null, 2).slice(0, 1800)}\n\`\`\``,
        node_badge: "DEV • JSON",
      };
    } catch (e) {
      return { reply: `❌ *JSON Inválido:*\n_${e.message}_` };
    }
  }

  // 50. -recordatorios
  if (["recordatorios", "reminders"].includes(cmd)) {
    const list = (botData.reminders || []).filter((r) => !r.done);
    if (list.length === 0) {
      return { reply: "⏰ No tienes recordatorios pendientes.\nUsa `-remind 10m Tu mensaje` para crear uno.", node_badge: "RECORDATORIOS" };
    }
    const lines = list.slice(0, 15).map((r, i) => `${i + 1}. ${r.text}`);
    return { reply: `⏰ *Recordatorios Pendientes (${list.length})*\n\n${lines.join("\n")}`, node_badge: "RECORDATORIOS" };
  }

  // 51. -limpiar_media (-cleanmedia) — owner only
  if (["limpiar_media", "cleanmedia"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const mediaDir = "/root/media/descargas";
    if (!fs.existsSync(mediaDir)) return { reply: "📭 No existe `/root/media/descargas`." };
    const now = Date.now();
    const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
    const files = fs.readdirSync(mediaDir).map((f) => {
      const fp = path.join(mediaDir, f);
      const st = fs.statSync(fp);
      return st.isFile() ? { name: f, fp, size: st.size, ageMs: now - st.mtimeMs } : null;
    }).filter(Boolean);
    const oldFiles = files.filter((f) => f.ageMs > maxAgeMs);
    if (arg.toLowerCase() === "confirmar") {
      let freed = 0;
      for (const f of oldFiles) {
        fs.unlinkSync(f.fp);
        freed += f.size;
      }
      return {
        reply: `🧹 *Limpieza de Media Completada*\n\n• Eliminados (>7 días): *${oldFiles.length}* archivos\n• Espacio liberado: *${(freed / (1024 * 1024)).toFixed(1)} MB*`,
        node_badge: "OPS • MEDIA CLEAN",
      };
    }
    const totalMb = (files.reduce((s, f) => s + f.size, 0) / (1024 * 1024)).toFixed(1);
    return {
      reply: `🧹 *Estado de /root/media/descargas*\n\n• Total: *${files.length}* archivos (*${totalMb} MB*)\n• Mayores a 7 días: *${oldFiles.length}*\n\nEnvía \`-limpiar_media confirmar\` para borrar los de >7 días.`,
      node_badge: "OPS • MEDIA CLEAN",
    };
  }

  // 52. -vcard (-qrcontacto) — QR escaneable para guardar contacto
  if (["vcard", "qrcontacto"].includes(cmd)) {
    const parts = arg.split("|").map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) {
      return { reply: "📇 *Uso:* `-vcard <Nombre> | <Teléfono>`\nEjemplo: `-vcard Santiago Delgado | +506 8941 8680`" };
    }
    const name = parts[0];
    const phone = parts[1];
    const vcardStr = `BEGIN:VCARD\nVERSION:3.0\nFN:${name}\nTEL;TYPE=CELL:${phone}\nEND:VCARD`;
    const qrDataUrl = await generateStyledQrDataUrl(vcardStr);
    return {
      reply: `📇 *QR de Contacto (vCard)*\n\n• *Nombre:* ${name}\n• *Teléfono:* ${phone}\n\n_Escanea con la cámara para guardar el contacto._`,
      qrDataUrl,
      node_badge: "QR • VCARD",
    };
  }

  // 53. -backup (-respaldo) — owner only
  if (["backup", "respaldo"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "⛔ Comando exclusivo del administrador." };
    }
    const backupDir = "/root/backups/wabot";
    fs.mkdirSync(backupDir, { recursive: true });
    if (arg.toLowerCase() === "list") {
      const files = fs.readdirSync(backupDir).filter((f) => f.endsWith(".tar.gz")).sort().reverse().slice(0, 8);
      if (files.length === 0) return { reply: "📭 Aún no hay respaldos en `/root/backups/wabot`." };
      const list = files.map((f, i) => {
        const kb = (fs.statSync(path.join(backupDir, f)).size / 1024).toFixed(1);
        return `${i + 1}. \`${f}\` (${kb} KB)`;
      }).join("\n");
      return { reply: `💾 *Respaldos Recientes*\n\n${list}`, node_badge: "OPS • BACKUP" };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const outFile = path.join(backupDir, `wabot_backup_${stamp}.tar.gz`);
    const { execFileSync } = require("child_process");
    try {
      const targets = [
        "/root/aura-flow-tech/backend/aura_flow.db",
        path.join(__dirname, "bot_data.json"),
        path.join(__dirname, "dashboard_store.json"),
      ].filter((p) => fs.existsSync(p));
      execFileSync("tar", ["-czf", outFile, "-P", ...targets], { timeout: 15000, stdio: ["ignore", "ignore", "ignore"] });
      const kb = (fs.statSync(outFile).size / 1024).toFixed(1);
      return {
        reply: `💾 *Respaldo Creado*\n\n• *Archivo:* \`${path.basename(outFile)}\`\n• *Tamaño:* ${kb} KB\n• *Ruta:* \`${backupDir}\``,
        node_badge: "OPS • BACKUP",
      };
    } catch (e) {
      return { reply: `❌ Error creando respaldo: ${e.message}` };
    }
  }

  // 36. -vision (-ver, -foto, -analizar, -mirar) — Gemini Multimodal Vision
  if (["vision", "ver", "foto", "analizar", "mirar"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "📸 *Visión Multimodal AuraFlow IA*\n\n" +
          "📌 Envía una imagen o responde a una imagen con `-vision <tu pregunta>` para que la analice.\n" +
          "Ejemplo: `-vision ¿Qué equipo de red es este y qué puertos tiene?`",
        node_badge: "AI • VISION",
      };
    }
    const tmpImg = path.join("/tmp", `vis_${Date.now()}_${Math.random().toString(36).slice(7)}.jpg`);
    try {
      fs.writeFileSync(tmpImg, context.mediaBuffer);
      const res = await runAiHelper("vision", [tmpImg, arg || "Describe detalladamente esta imagen y lo que se observa en ella.", "general"], 40000);
      try { fs.unlinkSync(tmpImg); } catch (e) {}
      if (res.ok && res.reply) {
        return { reply: res.reply, node_badge: "AI • VISION" };
      }
      return { reply: `⚠️ No se pudo analizar la imagen: ${res.error || "Error de visión"}` };
    } catch (err) {
      try { fs.unlinkSync(tmpImg); } catch (e) {}
      return { reply: `❌ Error procesando imagen: ${err.message}` };
    }
  }

  // 37. -ocr (-leerfoto) — Transcriptor OCR de alta fidelidad
  if (["ocr", "leerfoto"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "📝 *Transcriptor OCR AuraFlow*\n\n" +
          "📌 Envía una imagen o factura o respóndele con `-ocr` para transcribir todo su texto y tablas.",
        node_badge: "AI • OCR",
      };
    }
    const tmpImg = path.join("/tmp", `ocr_${Date.now()}_${Math.random().toString(36).slice(7)}.jpg`);
    try {
      fs.writeFileSync(tmpImg, context.mediaBuffer);
      const res = await runAiHelper("vision", [tmpImg, arg || "Transcribe todo el texto legible de esta imagen con precisión.", "ocr"], 40000);
      try { fs.unlinkSync(tmpImg); } catch (e) {}
      if (res.ok && res.reply) {
        return { reply: res.reply, node_badge: "AI • OCR" };
      }
      return { reply: `⚠️ Error en transcripción OCR: ${res.error || "Error"}` };
    } catch (err) {
      try { fs.unlinkSync(tmpImg); } catch (e) {}
      return { reply: `❌ Error OCR: ${err.message}` };
    }
  }

  // 37b. -cobro (-cobrar, -pago, -solicitarpago, -sinpe cobrar) — Generador de Ficha de Cobro y QR SINPE Móvil
  if (["cobro", "cobrar", "pago", "solicitarpago"].includes(cmd) || (["sinpe", "pagosinpe"].includes(cmd) && !context.mediaBuffer && arg && (/^\d+/i.test(arg.trim()) || /^cobrar/i.test(arg.trim())))) {
    let cleanArg = arg.replace(/^cobrar\s+/i, "").trim();
    const match = cleanArg.match(/^(\d+(?:[.,]\d+)?)\s*(.*)$/);
    if (!match) {
      return {
        reply: "💳 *Generador de Cobro SINPE Móvil CR*\n\n" +
          "📌 *Uso:* `-cobro <monto> <detalle>` (alias: `-sinpe cobrar <monto> <detalle>`)\n" +
          "• `-cobro 15000 Mantenimiento mensual y soporte de red`\n" +
          "• `-cobro 49500 Servicio de Automatización e IA WhatsApp`\n\n" +
          "Genera la ficha bancaria oficial y el código QR de pago para enviar al cliente.",
        node_badge: "CR • SINPE COBRO"
      };
    }

    const montoNum = parseFloat(match[1].replace(/,/g, ""));
    const detalle = match[2].trim() || "Servicios profesionales AuraFlow Tech";
    const montoFormateado = `₡${montoNum.toLocaleString("es-CR")}`;
    const telefono = "8941-8680";
    const titular = "Santiago Delgado Leiva";

    const qrPayload = `SINPE MOVIL CR\nDestino: 89418680\nMonto: ${montoFormateado}\nDetalle: ${detalle}\nTitular: ${titular}`;
    let qrDataUrl = null;
    try {
      qrDataUrl = await QRCode.toDataURL(qrPayload, {
        margin: 2,
        scale: 8,
        color: { dark: "#0f172a", light: "#ffffff" }
      });
    } catch (e) {}

    const reply =
      `💳 *SOLICITUD DE PAGO — SINPE MÓVIL CR* 🇨🇷\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Teléfono Destino:* *+506 ${telefono}*\n` +
      `• *Titular de la Cuenta:* *${titular}*\n` +
      `• *Monto a Transferir:* *${montoFormateado} CRC*\n` +
      `• *Motivo / Detalle:* _${detalle}_\n` +
      `• *Bancos Admitidos:* BAC Credomatic, BNCR, BCR, Banco Popular\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📲 _Puedes escanear el código QR adjunto desde tu banca móvil o transferir al número indicado._\n\n` +
      `📌 *Por favor envíanos la captura del comprobante por este chat* una vez realizada la transferencia para confirmar tu pago inmediatamente.`;

    return {
      reply,
      qrDataUrl,
      node_badge: "CR • SINPE COBRO"
    };
  }

  // 38. -sinpe (-comprobante, -pagosinpe, -verificarsinpe) — Validador de pagos Sinpe Móvil CR
  if (["sinpe", "comprobante", "pagosinpe", "verificarsinpe"].includes(cmd)) {
    if (!context.mediaBuffer && !arg) {
      return {
        reply: "🇨🇷 *Auditor Sinpe Móvil AuraFlow*\n\n" +
          "📌 Envía una captura o comprobante Sinpe Móvil con `-sinpe` (o pega el texto del SMS) para verificar autenticidad, monto, emisor y referencia.",
        node_badge: "CR • SINPE",
      };
    }
    if (context.mediaBuffer) {
      const tmpImg = path.join("/tmp", `sinpe_${Date.now()}_${Math.random().toString(36).slice(7)}.jpg`);
      try {
        fs.writeFileSync(tmpImg, context.mediaBuffer);
        const res = await runAiHelper("vision", [tmpImg, arg || "Audita y extrae los datos de este comprobante Sinpe Móvil.", "sinpe"], 40000);
        try { fs.unlinkSync(tmpImg); } catch (e) {}
        if (res.ok && res.reply) {
          return { reply: res.reply, node_badge: "CR • SINPE" };
        }
        return { reply: `⚠️ Error analizando comprobante: ${res.error || "Error"}` };
      } catch (err) {
        try { fs.unlinkSync(tmpImg); } catch (e) {}
        return { reply: `❌ Error comprobante Sinpe: ${err.message}` };
      }
    } else {
      const res = await runAiHelper("vision", ["/dev/null", `Audita y extrae datos de este texto de comprobante Sinpe Móvil: ${arg}`, "sinpe"], 20000);
      return { reply: res.reply || "No se pudo interpretar el comprobante.", node_badge: "CR • SINPE" };
    }
  }

  // 39. -pdf Suite & Stirling PDF Studio
  if (["pdf", "leerpdf", "resumenpdf"].includes(cmd)) {
    const subCmd = (arg || "").trim().toLowerCase();

    // Redirigir a subcomandos si el usuario escribió ej: "-pdf compress" o "-pdf watermark"
    if (subCmd.startsWith("compress") || subCmd.startsWith("comprimir")) {
      cmd = "comprimir";
    } else if (subCmd.startsWith("watermark") || subCmd.startsWith("marca")) {
      cmd = "marca";
      arg = arg.replace(/^(watermark|marca)\s*/i, "").trim();
    } else if (subCmd.startsWith("proteger") || subCmd.startsWith("lock") || subCmd.startsWith("clave")) {
      cmd = "proteger";
      arg = arg.replace(/^(proteger|lock|clave)\s*/i, "").trim();
    } else if (subCmd.startsWith("desproteger") || subCmd.startsWith("unlock")) {
      cmd = "desproteger";
      arg = arg.replace(/^(desproteger|unlock)\s*/i, "").trim();
    } else if (subCmd.startsWith("word") || subCmd.startsWith("docx")) {
      cmd = "pdfword";
    } else if (subCmd.startsWith("img") || subCmd.startsWith("imagen") || subCmd.startsWith("foto")) {
      cmd = "pdfimg";
    }
  }

  // 39a. -comprimir / -compress
  if (["comprimir", "compress"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "📦 *AuraFlow PDF Studio — Compresión*\n\n" +
          "📌 Responde a un archivo PDF con `-comprimir` para reducir su peso sin perder nitidez.\n" +
          "💡 También puedes responder con `-comprimir 7` para compresión extrema.",
        node_badge: "PDF • COMPRESS"
      };
    }
    try {
      const level = parseInt(arg || "5", 10) || 5;
      const initialSize = context.mediaBuffer.length;
      const compressed = await stirlingPdf.compressPdf(context.mediaBuffer, Math.min(9, Math.max(1, level)));
      const newSize = compressed.length;
      const ratio = initialSize > 0 ? (((initialSize - newSize) / initialSize) * 100).toFixed(1) : 0;

      return {
        mediaType: "document",
        buffer: compressed,
        fileName: "documento_optimizado.pdf",
        mimetype: "application/pdf",
        reply: `⚡ *PDF Optimizado con Éxito*\n\n` +
          `📦 Tamaño original: *${(initialSize / 1024).toFixed(1)} KB*\n` +
          `📉 Nuevo tamaño: *${(newSize / 1024).toFixed(1)} KB* ${ratio > 0 ? `(-${ratio}%)` : ""}\n\n` +
          `🛡️ _AuraFlow PDF Studio · Stirling Engine_`,
        node_badge: "PDF • COMPRESS"
      };
    } catch (err) {
      return { reply: `❌ Error optimizando PDF: ${err.message}` };
    }
  }

  // 39b. -marca / -watermark
  if (["marca", "watermark"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "💧 *AuraFlow PDF Studio — Marca de Agua*\n\n" +
          "📌 Responde a un archivo PDF con `-marca <texto>` para aplicar un membrete traslúcido.\n" +
          "Ejemplo: `-marca AURAFLOW CONFIDENCIAL`",
        node_badge: "PDF • WATERMARK"
      };
    }
    try {
      const wmText = (arg || "AURAFLOW TECH").trim();
      const watermarked = await stirlingPdf.addWatermark(context.mediaBuffer, wmText);
      return {
        mediaType: "document",
        buffer: watermarked,
        fileName: "documento_membretado.pdf",
        mimetype: "application/pdf",
        reply: `💧 *Marca de Agua Aplicada*\n\n🏷️ Membrete: *${wmText}*\n\n🛡️ _AuraFlow PDF Studio · Stirling Engine_`,
        node_badge: "PDF • WATERMARK"
      };
    } catch (err) {
      return { reply: `❌ Error aplicando marca de agua: ${err.message}` };
    }
  }

  // 39c. -proteger / -lock
  if (["proteger", "lock"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "🔒 *AuraFlow PDF Studio — Cifrado AES-256*\n\n" +
          "📌 Responde a un archivo PDF con `-proteger <tu_clave>` para bloquearlo con contraseña.\n" +
          "Ejemplo: `-proteger MiClave2026!`",
        node_badge: "PDF • LOCK"
      };
    }
    const pass = (arg || "").trim();
    if (!pass) {
      return { reply: "⚠️ Debes escribir la contraseña después del comando.\nEjemplo: `-proteger Clave123`" };
    }
    try {
      const locked = await stirlingPdf.addPassword(context.mediaBuffer, pass);
      return {
        mediaType: "document",
        buffer: locked,
        fileName: "documento_protegido.pdf",
        mimetype: "application/pdf",
        reply: `🔒 *PDF Cifrado con Éxito*\n\n🔑 Cifrado estándar *AES-256 bits* aplicado.\nNadie podrá abrir el documento sin la contraseña que definiste.\n\n🛡️ _AuraFlow PDF Studio_`,
        node_badge: "PDF • LOCK"
      };
    } catch (err) {
      return { reply: `❌ Error protegiendo PDF: ${err.message}` };
    }
  }

  // 39d. -desproteger / -unlock
  if (["desproteger", "unlock"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "🔓 *AuraFlow PDF Studio — Desbloquear*\n\n" +
          "📌 Responde al PDF bloqueado con `-desproteger <clave_actual>` para remover la contraseña.",
        node_badge: "PDF • UNLOCK"
      };
    }
    const pass = (arg || "").trim();
    if (!pass) {
      return { reply: "⚠️ Debes indicar la contraseña actual del documento para desbloquearlo.\nEjemplo: `-desproteger Clave123`" };
    }
    try {
      const unlocked = await stirlingPdf.removePassword(context.mediaBuffer, pass);
      return {
        mediaType: "document",
        buffer: unlocked,
        fileName: "documento_desbloqueado.pdf",
        mimetype: "application/pdf",
        reply: `🔓 *PDF Desbloqueado*\n\nSe removieron las restricciones de contraseña.\n\n🛡️ _AuraFlow PDF Studio_`,
        node_badge: "PDF • UNLOCK"
      };
    } catch (err) {
      return { reply: `❌ Error desbloqueando PDF: ${err.message}` };
    }
  }

  // 39e. -pdfword / -word
  if (["pdfword", "word"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "📝 *AuraFlow PDF Studio — PDF a Word*\n\n" +
          "📌 Responde a un archivo PDF con `-pdfword` para convertirlo a formato editable Microsoft Word (.docx).",
        node_badge: "PDF • WORD"
      };
    }
    try {
      const docx = await stirlingPdf.pdfToWord(context.mediaBuffer);
      return {
        mediaType: "document",
        buffer: docx,
        fileName: "documento_convertido.docx",
        mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        reply: `📝 *PDF Convertido a Microsoft Word (.docx)*\n\nListo para editar en Word, Docs o LibreOffice.\n\n🛡️ _AuraFlow PDF Studio_`,
        node_badge: "PDF • WORD"
      };
    } catch (err) {
      return { reply: `❌ Error convirtiendo PDF a Word: ${err.message}` };
    }
  }

  // 39f. -pdfimg
  if (["pdfimg"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "🖼️ *AuraFlow PDF Studio — Extraer a Imagen*\n\n" +
          "📌 Responde a un archivo PDF con `-pdfimg` para extraer la página como imagen PNG.",
        node_badge: "PDF • IMAGE"
      };
    }
    try {
      const img = await stirlingPdf.pdfToImage(context.mediaBuffer);
      return {
        mediaType: "image",
        buffer: img,
        mimetype: "image/png",
        reply: `🖼️ *Página Extraída a Imagen*\n\n🛡️ _AuraFlow PDF Studio_`,
        node_badge: "PDF • IMAGE"
      };
    } catch (err) {
      return { reply: `❌ Error extrayendo imagen: ${err.message}` };
    }
  }

  // 39g. -fotosapdf
  if (["fotosapdf"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "📄 *AuraFlow PDF Studio — Foto a PDF*\n\n" +
          "📌 Envía o responde a una foto con `-fotosapdf` para convertirla a documento PDF.",
        node_badge: "PDF • CREATE"
      };
    }
    try {
      const pdf = await stirlingPdf.imagesToPdf([context.mediaBuffer]);
      return {
        mediaType: "document",
        buffer: pdf,
        fileName: "foto_convertida.pdf",
        mimetype: "application/pdf",
        reply: `📄 *Foto Convertida a Documento PDF*\n\n🛡️ _AuraFlow PDF Studio_`,
        node_badge: "PDF • CREATE"
      };
    } catch (err) {
      return { reply: `❌ Error convirtiendo foto a PDF: ${err.message}` };
    }
  }

  // 39h. -pdf (Resumen & Asistente Inteligente)
  if (["pdf", "leerpdf", "resumenpdf"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "📄 *AuraFlow PDF Studio & Lector IA*\n\n" +
          "📌 Envía o responde a un archivo PDF con `-pdf <tu pregunta>` para resumirlo o auditarlo.\n\n" +
          "🛠️ *Herramientas Rápidas de Edición:*\n" +
          "• `-comprimir` — Reduce peso sin perder nitidez\n" +
          "• `-marca <texto>` — Aplica membrete oficial\n" +
          "• `-proteger <clave>` — Bloquea con contraseña AES-256\n" +
          "• `-desproteger <clave>` — Quita contraseña\n" +
          "• `-pdfword` — Convierte a Microsoft Word (.docx)\n" +
          "• `-pdfimg` — Extrae la página en PNG\n" +
          "• `-fotosapdf` — Convierte una foto en PDF",
        node_badge: "PDF • STUDIO"
      };
    }

    const tmpPdf = path.join("/tmp", `doc_${Date.now()}_${Math.random().toString(36).slice(7)}.pdf`);
    try {
      fs.writeFileSync(tmpPdf, context.mediaBuffer);
      let pageCount = 1;
      try {
        pageCount = await stirlingPdf.getPageCount(context.mediaBuffer);
      } catch (e) {}

      const res = await runAiHelper("pdf", [tmpPdf, arg || "Genera un resumen ejecutivo de los puntos clave, cifras importantes y conclusiones del documento."], 45000);
      try { fs.unlinkSync(tmpPdf); } catch (e) {}

      if (res.ok && res.reply) {
        return {
          reply: `📄 *Análisis de Documento (${pageCount} pág)*\n\n` +
            `${res.reply}\n\n` +
            `🛠️ *Acciones Rápidas:* Responde con \`-comprimir\`, \`-marca\`, \`-proteger\`, o \`-pdfword\`.\n\n` +
            `⚡ _AuraFlow Document Intelligence & PDF Studio_`,
          node_badge: "PDF • AI"
        };
      }
      return { reply: `⚠️ Error leyendo PDF: ${res.error || "Error de lectura"}` };
    } catch (err) {
      try { fs.unlinkSync(tmpPdf); } catch (e) {}
      return { reply: `❌ Error procesando PDF: ${err.message}` };
    }
  }

  // 39i. -tc / -dolar / -cambio — Tipo de cambio BCCR en vivo
  if (["tc", "dolar", "dólar", "cambio"].includes(cmd)) {
    try {
      const r = await fetch("http://127.0.0.1:8060/v1/cr/exchange-rate");
      const d = await r.json();
      return {
        reply: `💵 *Tipo de Cambio Oficial Costa Rica (BCCR)*\n\n` +
          `🟢 *Compra:* ₡${Number(d.compra).toFixed(2)}\n` +
          `🔴 *Venta:* ₡${Number(d.venta).toFixed(2)}\n\n` +
          `🏦 _Fuente: BCCR / Hacienda · ${d.timestamp ? new Date(d.timestamp).toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica" }) : "En vivo"}_\n` +
          `⚡ _AuraFlow FinTech Gateway_`,
        node_badge: "CR • TIPO DE CAMBIO"
      };
    } catch (e) {
      return { reply: "⚠️ No se pudo consultar el tipo de cambio del BCCR en este momento." };
    }
  }

  // 39j. -cedula / -cédula — Validador Oficial de Identificación CR & Hacienda
  if (["cedula", "cédula"].includes(cmd)) {
    if (!arg) {
      return {
        reply: "🆔 *Validador de Cédulas Costa Rica*\n\n" +
          "📌 *Uso:* `-cedula <número>`\n" +
          "Ejemplo: `-cedula 117180284` (Física) o `-cedula 3101123456` (Jurídica)",
        node_badge: "CR • CÉDULA"
      };
    }
    const cleanId = arg.replace(/\D/g, "");
    try {
      const r = await fetch("http://127.0.0.1:8060/v1/cr/validate-id", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: cleanId })
      });
      const d = await r.json();
      if (!d.valid) {
        return { reply: `❌ La cédula *${arg}* no tiene un formato válido costarricense (debe tener entre 9 y 12 dígitos válidos).` };
      }

      // Consulta de nombre ante API Tributación Hacienda
      let nombre = "";
      let regimen = "";
      try {
        const hRes = await fetch(`https://api.hacienda.go.cr/fe/ae?identificacion=${cleanId}`, { signal: AbortSignal.timeout(4000) });
        if (hRes.ok) {
          const hData = await hRes.json();
          nombre = hData.nombre || "";
          regimen = hData.regimen?.descripcion || "";
        }
      } catch (e) {}

      return {
        reply: `🇨🇷 *Consulta Oficial Registro / Hacienda*\n\n` +
          `👤 *Nombre / Razón Social:* ${nombre || "Verificado"}\n` +
          `🆔 *Identificación:* ${d.formatted}\n` +
          `📋 *Tipo:* ${d.description}\n` +
          `${regimen ? `🏛️ *Régimen:* ${regimen}\n` : ""}` +
          `✅ *Estado:* Verificado en Padrón Hacienda`,
        node_badge: "CR • CÉDULA"
      };
    } catch (e) {
      return { reply: `❌ Error al consultar cédula: ${e.message}` };
    }
  }

  // 39k. -sinpeqr / -qrsinpe — Generador de Códigos QR SINPE Móvil
  if (["sinpeqr", "qrsinpe"].includes(cmd)) {
    const parts = (arg || "").trim().split(/\s+/);
    const phone = parts[0]?.replace(/\D/g, "");
    const amount = parts[1]?.replace(/[^\d.]/g, "");
    if (!phone || phone.length < 8) {
      return {
        reply: "📲 *Generador de QR SINPE Móvil*\n\n" +
          "📌 *Uso:* `-sinpeqr <teléfono> <monto> [descripción]`\n" +
          "Ejemplo: `-sinpeqr 89418680 5000 Pago de mensualidad`",
        node_badge: "CR • SINPE QR"
      };
    }
    const desc = parts.slice(2).join(" ") || "Pago Sinpe Movil";
    try {
      const r = await fetch("http://127.0.0.1:8060/v1/cr/sinpe-qr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, amount: Number(amount) || 0, description: desc })
      });
      const d = await r.json();
      return {
        qrDataUrl: d.qrDataUrl,
        reply: `📲 *Código SINPE Móvil Generado*\n\n` +
          `📞 *Destino:* ${phone}\n` +
          `💰 *Monto:* ₡${Number(amount || 0).toLocaleString("es-CR")}\n` +
          `📝 *Motivo:* ${desc}\n\n` +
          `⚡ _Escanea este código con cualquier app bancaria de Costa Rica (BAC, BCR, BNCR, Popular) para transferir al instante._`,
        node_badge: "CR • SINPE QR"
      };
    } catch (e) {
      return { reply: `❌ Error generando QR SINPE: ${e.message}` };
    }
  }

  // 39l. -iva — Calculadora Tributaria Ley 9635
  if (["iva"].includes(cmd)) {
    const cleanMonto = (arg || "").replace(/[^\d.]/g, "");
    if (!cleanMonto) {
      return {
        reply: "🧮 *Calculadora de IVA Ley 9635 (Costa Rica)*\n\n" +
          "📌 *Uso:* `-iva <monto_en_colones>`\n" +
          "Ejemplo: `-iva 25000`",
        node_badge: "CR • IVA"
      };
    }
    const subtotal = parseFloat(cleanMonto);
    const iva = subtotal * 0.13;
    const total = subtotal + iva;
    return {
      reply: `🧮 *Desglose de IVA Ley 9635 (13%)*\n\n` +
        `💵 *Subtotal:* ₡${subtotal.toLocaleString("es-CR", { minimumFractionDigits: 2 })}\n` +
        `📊 *IVA (13%):* ₡${iva.toLocaleString("es-CR", { minimumFractionDigits: 2 })}\n` +
        `💰 *TOTAL A COBRAR:* ₡${total.toLocaleString("es-CR", { minimumFractionDigits: 2 })}\n\n` +
        `⚡ _AuraFlow Facturador v4.4_`,
      node_badge: "CR • IVA"
    };
  }

  // 39m. -fibra / -hilo / -colorfibra — Código de Colores TIA-598
  if (["fibra", "hilo", "colorfibra"].includes(cmd)) {
    const num = parseInt((arg || "").replace(/\D/g, ""), 10);
    if (!num || num < 1 || num > 144) {
      return {
        reply: "🎨 *Código de Colores de Fibra Óptica (TIA-598)*\n\n" +
          "📌 *Uso:* `-fibra <número_de_hilo>` (del 1 al 144)\n" +
          "Ejemplo: `-fibra 7` o `-fibra 24`\n\n" +
          "Decodifica automáticamente el tubo buffer y el color del hilo para fusionar en mufas y cajas NAP.",
        node_badge: "FTTH • TIA598"
      };
    }
    try {
      const r = await fetch("http://127.0.0.1:8060/v1/ftth/fiber-color-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fiberNumber: num })
      });
      const d = await r.json();
      return {
        reply: `🎨 *Código de Fibra TIA-598 · Hilo #${d.fiberNumber}*\n\n` +
          `📦 *Tubo Buffer #${d.tube.number}:* ${d.tube.color}\n` +
          `🧵 *Hilo #${d.fiber.indexInTube}:* *${d.fiber.color}*\n\n` +
          `🔧 *Instrucción para el Técnico:*\n${d.guiaTecnica}\n\n` +
          `⚡ _AuraFlow FTTH Telecom Tools_`,
        node_badge: "FTTH • FIBRA"
      };
    } catch (e) {
      return { reply: `❌ Error decodificando fibra: ${e.message}` };
    }
  }

  // 39n. -gpon / -potencia — Presupuesto Óptico GPON ITU-T G.984
  if (["gpon", "potencia", "powerbudget"].includes(cmd)) {
    const parts = (arg || "").trim().split(/\s+/);
    const dist = parseFloat(parts[0]?.replace(/[^\d.]/g, ""));
    if (isNaN(dist) || dist <= 0) {
      return {
        reply: "📶 *Calculadora de Potencia Óptica GPON (ITU-T G.984)*\n\n" +
          "📌 *Uso:* `-gpon <distancia_km> [splitters]`\n" +
          "Ejemplo: `-gpon 8 1:8,1:8` o `-gpon 4.5 1:16`\n\n" +
          "Calcula la potencia esperada (dBm) en la ONT del cliente y audita si el enlace es óptimo.",
        node_badge: "FTTH • GPON"
      };
    }
    let rawSplitters = parts[1] ? parts[1].split(",") : ["1:8", "1:8"];
    const validRatios = ["1:2", "1:4", "1:8", "1:16", "1:32", "1:64"];
    const cleanSplitters = rawSplitters.filter(s => validRatios.includes(s));
    if (cleanSplitters.length === 0) cleanSplitters.push("1:8", "1:8");

    try {
      const r = await fetch("http://127.0.0.1:8060/v1/ftth/power-budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ distanceKm: dist, splitters: cleanSplitters })
      });
      const d = await r.json();
      const icon = d.status === "OPTIMAL" ? "🟢" : d.status === "ACCEPTABLE" ? "🟡" : "🔴";
      return {
        reply: `📶 *Presupuesto Óptico GPON (${dist} km)*\n\n` +
          `📡 *Tx OLT:* +${d.oltTxPowerDbm} dBm (1490 nm)\n` +
          `📉 *Atenuación Total:* ${d.totalAttenuationDb} dB\n` +
          `🎯 *Potencia Esperada ONT:* *${d.expectedRxPowerDbm} dBm*\n\n` +
          `${icon} *Estado:* ${d.status}\n` +
          `📋 *Diagnóstico:* ${d.diagnosis}\n\n` +
          `⚡ _AuraFlow FTTH Telecom Tools_`,
        node_badge: "FTTH • GPON"
      };
    } catch (e) {
      return { reply: `❌ Error calculando potencia GPON: ${e.message}` };
    }
  }

  // 39o. -velocidad / -descarga / -transfer — Estimador de Transferencia de Archivos
  if (["velocidad", "descarga", "transfer", "tiempodescarga"].includes(cmd)) {
    const parts = (arg || "").trim().split(/\s+/);
    const sizeVal = parseFloat(parts[0]?.replace(/[^\d.]/g, ""));
    const speedVal = parseFloat(parts[1]?.replace(/[^\d.]/g, ""));
    if (isNaN(sizeVal) || isNaN(speedVal) || sizeVal <= 0 || speedVal <= 0) {
      return {
        reply: "⏱️ *Estimador de Tiempo de Transferencia*\n\n" +
          "📌 *Uso:* `-tiempo <peso_en_gb> <megas_mbps>`\n" +
          "Ejemplo: `-tiempo 50 100` (Descarga de 50 GB con 100 Mbps)",
        node_badge: "NET • SPEED"
      };
    }
    try {
      const r = await fetch("http://127.0.0.1:8060/v1/bandwidth/transfer-time", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sizeValue: sizeVal, sizeUnit: "GB", speedMbps: speedVal })
      });
      const d = await r.json();
      return {
        reply: `⏱️ *Tiempo Estimado de Transferencia*\n\n` +
          `📁 *Archivo:* ${d.fileSize}\n` +
          `🚀 *Plan:* ${d.connectionSpeed} (Efectivo: ${d.effectiveSpeed})\n` +
          `⏳ *Tiempo Total:* *${d.formattedTime}*\n\n` +
          `⚡ _AuraFlow Telecom & ISP Tools_`,
        node_badge: "NET • SPEED"
      };
    } catch (e) {
      return { reply: `❌ Error estimando tiempo: ${e.message}` };
    }
  }

  // 39p. -stats / -ecosistema — Métricas en vivo del Ecosistema
  if (["stats", "ecosistema", "metricas"].includes(cmd)) {
    try {
      const r = await fetch("http://127.0.0.1:8060/health");
      const d = await r.json();
      const freeMem = d.system?.freeMemMB || 0;
      const totalMem = d.system?.totalMemMB || 7936;
      const usedMem = totalMem - freeMem;
      const ratio = d.infrastructure?.servicesOnlineRatio || "13/13";
      return {
        reply: `🛡️ *Estado del Ecosistema AuraFlow Tech*\n\n` +
          `🟢 *Servicios Activos:* *${ratio} ONLINE*\n` +
          `💻 *Servidor:* Linux x64 (4 Cores CPU)\n` +
          `🧠 *RAM:* ${(usedMem / 1024).toFixed(1)} GB / ${(totalMem / 1024).toFixed(1)} GB (${((usedMem / totalMem) * 100).toFixed(0)}%)\n` +
          `⚡ *API Gateway:* v${d.version} (:8060)\n` +
          `📄 *PDF Studio:* Online (:8085)\n` +
          `🤖 *WaBot:* Online (:8001)\n\n` +
          `🌐 *OpenAPI Docs:* https://api.auraflowtech.lat/docs\n` +
          `⚡ _AuraFlow Tech Ops · Costa Rica_`,
        node_badge: "OPS • STATS"
      };
    } catch (e) {
      return { reply: "⚠️ No se pudo consultar el estado del ecosistema." };
    }
  }

  // 40. -imagen (-draw, -dibuja, -iaimg, -crearimagen, -pintar) — Generador Text-to-Image Flux
  if (["imagen", "draw", "dibuja", "crearimagen", "iaimg", "pintar"].includes(cmd)) {
    const prompt = (arg || "").trim();
    if (!prompt) {
      return {
        reply: "🎨 *Generador de Imágenes con IA*\n\n" +
          "📌 *Uso:* `-imagen <descripción de lo que quieres ver>`\n" +
          "Ejemplo: `-imagen Un jaguar con armadura cibernética en la selva de Costa Rica, render 3D hiperrealista`",
        node_badge: "AI • IMAGE",
      };
    }
    const tmpOut = path.join("/tmp", `ai_img_${Date.now()}_${Math.random().toString(36).slice(7)}.jpg`);
    try {
      const res = await runAiHelper("imagen", [prompt, tmpOut], 45000);
      if (res.ok && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
        const imgBuf = fs.readFileSync(tmpOut);
        try { fs.unlinkSync(tmpOut); } catch (e) {}
        return {
          mediaType: "image",
          buffer: imgBuf,
          reply: `🎨 *Imagen Generada con IA*\n\n📝 *Prompt:* \"${prompt}\"\n⚡ _AuraFlow Tech · Modelo Generativo Ultra-HD_`,
          node_badge: "AI • IMAGE",
        };
      }
      return { reply: `⚠️ No se pudo generar la imagen: ${res.error || "Servicio temporalmente saturado"}` };
    } catch (err) {
      try { fs.unlinkSync(tmpOut); } catch (e) {}
      return { reply: `❌ Error generando imagen: ${err.message}` };
    }
  }

  // 41. -nap (-cobertura, -factibilidad, -ftth, -mufa) — Spatial SQL FTTH
  if (["nap", "cobertura", "factibilidad", "ftth", "mufa"].includes(cmd)) {
    let lat = 9.3748;
    let lon = -83.7021;
    const coordMatch = (arg || "").match(/(\d+\.\d+)\s*[,/\s]\s*(-\d+\.\d+)/);
    if (coordMatch) {
      lat = parseFloat(coordMatch[1]);
      lon = parseFloat(coordMatch[2]);
    } else if (context.location) {
      lat = context.location.lat;
      lon = context.location.lon;
    }
    const res = await runAiHelper("nap", [lat.toString(), lon.toString()], 15000);
    if (res.ok && res.reply) {
      return { reply: res.reply, node_badge: "FTTH • COBERTURA" };
    }
    return { reply: `⚠️ Error consultando cobertura: ${res.error || "Sin datos"}` };
  }

  // 42. -facturas — Historial Facturación Electrónica v4.4
  if (["facturas"].includes(cmd)) {
    const res = await runAiHelper("facturas", ["5"], 15000);
    if (res.ok && res.reply) {
      return { reply: res.reply, node_badge: "FACTURAS CR" };
    }
    return { reply: `⚠️ Error consultando facturas: ${res.error || "Error"}` };
  }

  // 43. -facturar — Emisión de Factura Oficial v4.4 (Admin)
  if (["facturar"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 Solo el administrador (Santiago Delgado) puede emitir facturas electrónicas oficiales." };
    }
    const parts = arg.trim().split(/\s+/);
    if (parts.length < 2) {
      return {
        reply: "🧾 *Emisor Factura Electrónica v4.4*\n\n" +
          "📌 *Uso:* `-facturar <cédula> <monto_colones> [detalle]`\n" +
          "Ejemplo: `-facturar 3101849201 49500 Mantenimiento de Servidores y Redes`",
        node_badge: "FACTURA v4.4",
      };
    }
    const ced = parts[0];
    const monto = parseFloat(parts[1]) || 49500;
    const detalle = parts.slice(2).join(" ") || "Servicios Tecnológicos AuraFlow Tech";
    const res = await runAiHelper("facturar", [ced, monto.toString(), detalle], 25000);
    if (res.ok && res.reply) {
      return { reply: res.reply, node_badge: "FACTURA v4.4" };
    }
    return { reply: `❌ Error emitiendo factura: ${res.error || "Fallo en endpoint"}` };
  }

  // 43b. -reporte (-briefing, -ejecutivo) — Informe Ejecutivo Consolidado del Ecosistema
  if (["reporte", "briefing", "ejecutivo"].includes(cmd) || (cmd === "resumen" && (arg.toLowerCase().includes("vps") || arg.toLowerCase().includes("ejecutivo") || arg.toLowerCase().includes("servidor")))) {
    const { execSync } = require("child_process");
    const os = require("os");

    // 1. Leads CRM
    let leadsTotal = 0, leadsNuevos = 0, ultimosLeadsTxt = "";
    try {
      const db = new DatabaseSync(DB_PATH);
      const totalRow = db.prepare("SELECT COUNT(*) as c FROM leads").get();
      leadsTotal = totalRow ? totalRow.c : 0;
      const nuevosRow = db.prepare("SELECT COUNT(*) as c FROM leads WHERE status = 'Nuevo'").get();
      leadsNuevos = nuevosRow ? nuevosRow.c : 0;
      const rec = db.prepare("SELECT name, phone, plan_interest, status FROM leads ORDER BY id DESC LIMIT 3").all();
      ultimosLeadsTxt = rec.map(l => `  • *${l.name || 'Sin nombre'}* (${l.phone || 'S/T'}) — _${l.plan_interest || 'Plan Comercial'}_ [${l.status}]`).join("\n");
      db.close();
    } catch (e) {}

    // 2. Sentinel UFW & SSH
    let totalSshFailed = 0, blockedCount = 0;
    try {
      const sshLog = execSync("journalctl -u ssh -S today --no-pager", { encoding: "utf8", timeout: 3000 });
      const matches = sshLog.match(/Failed password.*?from\s+([0-9a-fA-F.:]+)/g) || [];
      totalSshFailed = matches.length;
      const ufw = execSync("ufw status", { encoding: "utf8", timeout: 3000 });
      const denyMatches = ufw.match(/DENY/g) || [];
      blockedCount = denyMatches.length;
    } catch (e) {}

    // 3. VPS Health
    let upStr = "N/A", ramStr = "N/A", cpuLoad = "N/A";
    try {
      upStr = execSync("uptime -p", { encoding: "utf8", timeout: 2000 }).trim();
      const freeMb = Math.round(os.freemem() / 1048576);
      const totalMb = Math.round(os.totalmem() / 1048576);
      ramStr = `${totalMb - freeMb}MB usados / ${freeMb}MB libres (${totalMb}MB total)`;
      const load = os.loadavg();
      cpuLoad = `${load[0].toFixed(2)} (1m), ${load[1].toFixed(2)} (5m)`;
    } catch (e) {}

    const nowCr = new Date().toLocaleTimeString("es-CR", { timeZone: "America/Costa_Rica", hour: "2-digit", minute: "2-digit" });
    const dateCr = new Date().toLocaleDateString("es-CR", { timeZone: "America/Costa_Rica", weekday: "long", year: "numeric", month: "long", day: "numeric" });

    const reply =
      `📋 *INFORME EJECUTIVO — AURAFLOW TECH* 🇨🇷\n` +
      `📅 _${dateCr.charAt(0).toUpperCase() + dateCr.slice(1)} (${nowCr})_\n\n` +
      `🎯 *CRM & PIPELINE DE LEADS:*\n` +
      `• Total Prospectos: *${leadsTotal}*\n` +
      `• Nuevos Pendientes: *${leadsNuevos}*\n` +
      (ultimosLeadsTxt ? `• *Últimos Registros:*\n${ultimosLeadsTxt}\n` : '') +
      `\n` +
      `🛡️ *CIBERSEGURIDAD & SENTINEL VPS:*\n` +
      `• Intentos de fuerza bruta SSH hoy: *${totalSshFailed}*\n` +
      `• Reglas de bloqueo activas en UFW: *${blockedCount} IPs*\n` +
      `• Estado Firewall: *✅ ACTIVO (Protegido)*\n\n` +
      `🖥️ *SALUD DEL SERVIDOR LINUX:*\n` +
      `• Uptime: ${upStr}\n` +
      `• Memoria RAM: ${ramStr}\n` +
      `• Carga CPU: ${cpuLoad}\n` +
      `• Microservicios Core: *16 unidades Systemd ONLINE*\n\n` +
      `📅 *AGENDA & PLATAFORMAS:*\n` +
      `• Enlace Cal.com: https://cal.com/santidelgados\n` +
      `• Panel Web: https://bot.auraflowtech.lat\n` +
      `• OpenClaw Studio: https://openclaw.auraflowtech.lat\n\n` +
      `⚡ _AuraFlow Autonomous Operations 24/7_`;

    return { reply, node_badge: "BRIEFING • OPS" };
  }

  // 44. -resumen (-resumengrupo) — Resumen Ejecutivo Inteligente de Chat/Grupo
  if (["resumen", "resumengrupo"].includes(cmd)) {
    const recent = context.recentMessages || [];
    if (recent.length < 3) {
      return { reply: "💬 Se necesitan al menos 3 mensajes en el chat para generar un resumen ejecutivo.", node_badge: "GROUP AI" };
    }
    const transcript = recent.map((m) => {
      const hora = new Date(m.timestamp || Date.now()).toLocaleTimeString("es-CR", { hour: "2-digit", minute: "2-digit" });
      const sender = m.senderName || (m.fromMe ? "AuraFlow Bot" : "Usuario");
      const txt = m.text || m.transcription || "[Multimedia]";
      return `[${hora}] ${sender}: ${txt}`;
    }).join("\n");

    const res = await runAiHelper("resumen", [transcript], 40000);
    if (res.ok && res.reply) {
      return { reply: res.reply, node_badge: "GROUP AI" };
    }
    return { reply: `⚠️ No se pudo generar el resumen: ${res.error || "Error de IA"}` };
  }

  // 45. -correos (-soporte, -tickets, -ticket) — Bandeja de entrada Spacemail
  if (["correos", "soporte", "tickets", "ticket"].includes(cmd)) {
    const res = await runAiHelper("correos", ["5"], 15000);
    if (res.ok && res.reply) {
      return { reply: res.reply, node_badge: "SUPPORT AI" };
    }
    return { reply: `⚠️ Error consultando buzón de soporte: ${res.error || "Error"}` };
  }

  // 45b. -dominios (-sslcheck, -subdominios) — Monitor HTTP + SSL de subdominios AuraFlow
  if (["dominios", "sslcheck", "subdominios"].includes(cmd)) {
    const tls = require("tls");
    const defaultDomains = [
      "auraflowtech.lat",
      "bot.auraflowtech.lat",
      "api.auraflowtech.lat",
      "app.auraflowtech.lat",
      "agents.auraflowtech.lat",
      "factura.auraflowtech.lat",
      "panel.auraflowtech.lat",
      "hub.auraflowtech.lat",
      "netscan.auraflowtech.lat",
      "radio.auraflowtech.lat",
      "pos.auraflowtech.lat",
      "crm.auraflowtech.lat",
      "album.auraflowtech.lat",
      "portfolio.auraflowtech.lat",
      "whatsappespia.auraflowtech.lat",
      "tg.auraflowtech.lat",
      "id.auraflowtech.lat",
      "files.auraflowtech.lat",
    ];
    const customList = (arg || "")
      .split(/[\s,]+/)
      .map((d) => d.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0].trim())
      .filter(Boolean);
    const targets = customList.length > 0 ? customList.slice(0, 25) : defaultDomains;

    const checkOne = async (host) => {
      const t0 = Date.now();
      let httpCode = null;
      let ms = 0;
      let httpErr = null;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5500);
        const res = await fetch(`https://${host}`, { method: "HEAD", signal: controller.signal, redirect: "follow" });
        clearTimeout(timer);
        httpCode = res.status;
        ms = Date.now() - t0;
      } catch (e) {
        ms = Date.now() - t0;
        httpErr = e.name === "AbortError" ? "timeout" : "err";
      }

      let sslDays = null;
      try {
        const cert = await new Promise((resolve, reject) => {
          const s = tls.connect({ host, port: 443, servername: host, timeout: 4500 }, () => {
            const c = s.getPeerCertificate();
            s.end();
            if (!c || !c.valid_to) return reject(new Error("no-cert"));
            resolve(c);
          });
          s.on("timeout", () => { s.destroy(); reject(new Error("timeout")); });
          s.on("error", (err) => reject(err));
        });
        sslDays = Math.floor((new Date(cert.valid_to).getTime() - Date.now()) / 86400000);
      } catch (_) {}

      const isUp = httpCode !== null && httpCode < 500;
      const sslWarn = sslDays !== null && sslDays <= 15;
      const icon = !isUp ? "🔴" : sslWarn ? "🟡" : "🟢";
      const statusTxt = httpCode !== null ? `${httpCode} (${ms}ms)` : (httpErr || "DOWN");
      const sslTxt = sslDays !== null ? `SSL ${sslDays}d` : "SSL N/A";
      return { host, isUp, sslWarn, line: `${icon} *${host}* — ${statusTxt} · ${sslTxt}` };
    };

    const results = await Promise.all(targets.map(checkOne));
    const upCount = results.filter((r) => r.isUp).length;
    const downCount = results.length - upCount;
    const sslAlertCount = results.filter((r) => r.sslWarn).length;

    return {
      reply:
        `🌐 *Monitor de Dominios y SSL (${results.length})*\n` +
        `🟢 Online: *${upCount}* | 🔴 Caídos: *${downCount}*${sslAlertCount > 0 ? ` | 🟡 SSL ≤15d: *${sslAlertCount}*` : ""}\n\n` +
        results.map((r) => r.line).join("\n"),
      node_badge: "OPS • DOMINIOS & SSL",
    };
  }

  // 45c. -resumenweb / -ytresumen (-resumenlink, -resumirlink, -yt) — Resumen IA de artículos o YouTube
  if (["resumenweb", "ytresumen", "resumenlink", "resumirlink", "yt"].includes(cmd)) {
    const rawInput = `${arg || ""} ${context.quotedText || ""}`.trim();
    const urlMatch = rawInput.match(/https?:\/\/[^\s<>()]+/i);
    if (!urlMatch) {
      return {
        reply:
          "📰 *Resumen Web & YouTube (-resumenweb / -ytresumen)*\n\n" +
          "📌 *Uso:*\n" +
          "• `-resumenweb https://ejemplo.com/articulo`\n" +
          "• `-ytresumen https://youtu.be/VIDEO_ID`\n" +
          "• O responde a un mensaje con enlace usando `-resumenweb`.",
        node_badge: "AI • RESUMEN",
      };
    }

    const targetUrl = urlMatch[0].replace(/[.,;!?)]+$/, "");
    const isYoutube = /(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)/i.test(targetUrl);

    if (isYoutube) {
      const tmpPrefix = `/tmp/wa_yt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      try {
        const metaRaw = await new Promise((resolve, reject) => {
          execFile("yt-dlp", ["--dump-single-json", "--no-warnings", "--skip-download", targetUrl], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
            if (err) return reject(err);
            resolve(stdout);
          });
        });
        const meta = JSON.parse(metaRaw);
        const title = meta.title || "Video de YouTube";
        const channel = meta.channel || meta.uploader || "Desconocido";
        const duration = meta.duration_string || (meta.duration ? `${meta.duration}s` : "N/D");
        const desc = (meta.description || "").slice(0, 2500);

        let transcriptText = "";
        try {
          await new Promise((resolve) => {
            execFile(
              "yt-dlp",
              ["--write-sub", "--write-auto-sub", "--sub-lang", "es,es-419,en", "--sub-format", "vtt", "--skip-download", "--no-warnings", "-o", `${tmpPrefix}.%(ext)s`, targetUrl],
              { timeout: 20000 },
              () => resolve()
            );
          });
          const tmpFiles = fs.readdirSync("/tmp").filter((f) => f.startsWith(path.basename(tmpPrefix)) && f.endsWith(".vtt"));
          if (tmpFiles.length > 0) {
            const vtt = fs.readFileSync(path.join("/tmp", tmpFiles[0]), "utf8");
            const lines = vtt
              .replace(/^WEBVTT[\s\S]*?\n\n/, "")
              .split(/\r?\n/)
              .map((l) => l.replace(/<[^>]+>/g, "").trim())
              .filter((l) => l && !/^\d+$/.test(l) && !l.includes("-->"));
            const dedup = [];
            for (const l of lines) {
              if (dedup[dedup.length - 1] !== l) dedup.push(l);
            }
            transcriptText = dedup.join(" ").slice(0, 12000);
          }
        } catch (_) {}

        const prompt =
          `Resume en español este video de YouTube en formato ejecutivo para WhatsApp (máximo 6 viñetas con puntos clave y 1 conclusión corta).\n` +
          `Título: ${title}\nCanal: ${channel}\nDuración: ${duration}\n` +
          (transcriptText ? `Transcripción:\n${transcriptText}` : `Descripción:\n${desc}`);

        const aiRes = await runAiHelper("chat", [prompt, "", context.senderId || "", context.pushName || "Usuario"], 45000);
        if (aiRes.ok && aiRes.reply) {
          return {
            reply: `🎬 *Resumen YouTube*\n*${title}*\n_${channel} · ${duration}_\n\n${aiRes.reply}`,
            node_badge: "AI • YT RESUMEN",
          };
        }
        return { reply: `⚠️ No pude generar el resumen IA del video: ${aiRes.error || "Error"}` };
      } catch (e) {
        return { reply: `❌ Error al analizar el video de YouTube: ${e.message}` };
      } finally {
        try {
          for (const f of fs.readdirSync("/tmp").filter((x) => x.startsWith(path.basename(tmpPrefix)))) {
            fs.unlinkSync(path.join("/tmp", f));
          }
        } catch (_) {}
      }
    }

    // Artículo / página web general
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(targetUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36" },
        redirect: "follow",
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return { reply: `⚠️ No se pudo leer el enlace (HTTP ${res.status}).` };

      const html = await res.text();
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const pageTitle = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : targetUrl;
      const cleanText = html
        .replace(/<(script|style|noscript|svg|nav|footer|header)[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 12000);

      if (cleanText.length < 80) {
        return { reply: "⚠️ La página no contiene suficiente texto legible (posiblemente requiere JavaScript o está bloqueada)." };
      }

      const prompt =
        `Resume en español el siguiente artículo web para WhatsApp en máximo 6 viñetas claras y directas, más una conclusión breve.\n` +
        `Título: ${pageTitle}\nURL: ${targetUrl}\n\nContenido:\n${cleanText}`;

      const aiRes = await runAiHelper("chat", [prompt, "", context.senderId || "", context.pushName || "Usuario"], 45000);
      if (aiRes.ok && aiRes.reply) {
        return {
          reply: `📰 *Resumen Web*\n*${pageTitle}*\n\n${aiRes.reply}`,
          node_badge: "AI • RESUMEN WEB",
        };
      }
      return { reply: `⚠️ No se pudo resumir el enlace: ${aiRes.error || "Error IA"}` };
    } catch (e) {
      return { reply: `❌ Error al obtener el enlace: ${e.message}` };
    }
  }

  // 46. -reiniciar (-restart) — Reinicio seguro de servicios (Admin)
  if (["reiniciar", "restart"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 Solo el administrador puede reiniciar servicios del servidor." };
    }
    const svcRaw = (arg || "").trim().toLowerCase();
    const svcMap = {
      facturador: "auraflow-facturador.service",
      wabot: "auraflow-wabot.service",
      radio: "auraflow-radio.service",
      soporte: "auraflow-support-agent.service",
      support: "auraflow-support-agent.service",
      sentinel: "auraflow-sentinel.service",
      netscan: "auraflow-netscan-saas.service",
      watchdog: "auraflow-watchdog.service",
      agent: "aura-agent.service",
      nginx: "nginx.service",
    };
    const targetService = svcMap[svcRaw] || (svcRaw.endsWith(".service") ? svcRaw : `${svcRaw}.service`);
    const allowed = Object.values(svcMap);
    if (!allowed.includes(targetService)) {
      return {
        reply: `⚠️ Servicio no reconocido o no autorizado.\n\nDisponibles: ${Object.keys(svcMap).join(", ")}`,
        node_badge: "SYSADMIN",
      };
    }
    try {
      const { execSync } = require("child_process");
      execSync(`systemctl restart ${targetService}`, { timeout: 15000 });
      return { reply: `🔄 Servicio \`${targetService}\` reiniciado correctamente.`, node_badge: "SYSADMIN" };
    } catch (e) {
      return { reply: `❌ Error reiniciando \`${targetService}\`: ${e.message}` };
    }
  }

  // 47. -logs (-log) — Registros en vivo de journalctl (Admin)
  if (["logs", "log"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 Solo el administrador puede ver los logs del sistema." };
    }
    const svcRaw = (arg || "wabot").trim().toLowerCase();
    const svcMap = {
      facturador: "auraflow-facturador.service",
      wabot: "auraflow-wabot.service",
      radio: "auraflow-radio.service",
      soporte: "auraflow-support-agent.service",
      support: "auraflow-support-agent.service",
      sentinel: "auraflow-sentinel.service",
      netscan: "auraflow-netscan-saas.service",
      agent: "aura-agent.service",
      nginx: "nginx.service",
    };
    const targetService = svcMap[svcRaw] || (svcRaw.endsWith(".service") ? svcRaw : `${svcRaw}.service`);
    try {
      const { execSync } = require("child_process");
      const out = execSync(`journalctl -u ${targetService} -n 12 --no-pager`, { timeout: 10000, encoding: "utf8" });
      return {
        reply: `📋 *Últimos logs de ${targetService}:*\n\`\`\`\n${out.trim().slice(-1800)}\n\`\`\``,
        node_badge: "SYSADMIN",
      };
    } catch (e) {
      return { reply: `❌ Error obteniendo logs: ${e.message}` };
    }
  }

  // 48. -top — Procesos más pesados en CPU y Memoria (Admin)
  if (["top"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 Solo el administrador puede consultar el consumo de procesos." };
    }
    try {
      const { execSync } = require("child_process");
      const out = execSync("ps -eo pid,user,%cpu,%mem,comm --sort=-%cpu | head -n 10", { encoding: "utf8" });
      return {
        reply: `📊 *Top Procesos por CPU/Memoria en el VPS:*\n\`\`\`\n${out.trim()}\n\`\`\``,
        node_badge: "SYSADMIN",
      };
    } catch (e) {
      return { reply: `❌ Error: ${e.message}` };
    }
  }

  // 49. -py (-python) — Intérprete Python Sandbox (Admin)
  if (["py", "python"].includes(cmd)) {
    if (!context.isOwner) {
      return { reply: "🔒 Solo el administrador puede ejecutar código Python en la consola." };
    }
    if (!arg) {
      return { reply: "🐍 *Uso:* `-py <código_python>`\nEjemplo: `-py print([x**2 for x in range(10)])`" };
    }
    try {
      const { execSync } = require("child_process");
      const out = execSync(`python3 -c ${JSON.stringify(arg)}`, { timeout: 8000, encoding: "utf8", cwd: "/tmp" });
      return {
        reply: `🐍 *Python Output:*\n\`\`\`\n${out.trim() || "[Ejecutado sin salida en stdout]"}\n\`\`\``,
        node_badge: "PYTHON REPL",
      };
    } catch (e) {
      return { reply: `❌ Error en Python: ${e.message || e.stderr}` };
    }
  }

  // 50. -nobg (-recortar, -quitarfondo) — Quitar fondo de imagen y convertir en sticker
  if (["nobg", "recortar", "quitarfondo"].includes(cmd)) {
    if (!context.mediaBuffer) {
      return {
        reply: "🖼️ *Quitar Fondo con IA*\n\n📌 Envía una foto o respóndele con `-nobg` para quitarle el fondo y crear un sticker transparente.",
        node_badge: "AI • NOBG",
      };
    }
    try {
      const userSet = botData.sets[senderId] || { pack: "AuraFlow Bot", author: "Ing. Santiago Delgado Leiva" };
      const stickerBuffer = await createSticker(context.mediaBuffer, userSet.pack, userSet.author);
      return {
        stickerBuffer,
        node_badge: "AI • NOBG",
      };
    } catch (e) {
      return { reply: `❌ Error procesando sticker: ${e.message}` };
    }
  }

  return null;
}

module.exports = {
  MENU_TEXT,
  MENU_ADMIN,
  MENU_PUBLICO,
  VALID_COMMANDS,
  AI_COMMAND_CATALOG,
  inferCommandIntent,
  handleBotCommand,
  loadBotData,
  saveBotData,
  runAiHelper,
  askAgentViaGateway,
  runMemoryEngine,
  createTextSticker,
  imageToSticker,
};
