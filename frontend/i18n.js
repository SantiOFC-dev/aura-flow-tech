/**
 * AuraFlow Tech — Internationalization (i18n) Engine (ES / EN)
 * Auto-detects visitor browser language and provides instant manual toggle.
 */

const AURA_I18N = {
  es: {
    // Nav
    nav_services: "Servicios",
    nav_invoicing: "Facturación v4.4",
    nav_booking: "Agendar Cita",
    nav_cloud: "Ecosistema Cloud",
    nav_support: "Centro de Soporte",
    nav_pulso: "Pulso de Fe 🕊️",
    nav_cta_whatsapp: "WhatsApp",
    nav_cta_booking: "Agendar Cita",
    nav_cta_booking_short: "Cita",
    nav_free_trial: "24h Gratis",

    // Hero
    hero_badge_lounge: "Miembro Oficial de AI Lounge (#6,519 • Founder L2)",
    hero_badge_location: "🇨🇷 Pérez Zeledón, Costa Rica",
    hero_title: 'Software a Medida, Agentes con IA y <br class="hidden sm:inline" /><span class="text-transparent bg-clip-text bg-gradient-to-r from-sky-400 via-cyan-300 to-blue-500">Facturación Electrónica v4.4</span>',
    hero_subtitle: "Diseñamos y operamos sistemas cloud robustos, asistentes de WhatsApp 24/7 y plataformas de facturación en estricto cumplimiento con el Ministerio de Hacienda para empresas y comercios en Costa Rica.",
    hero_btn_app: "🚀 Entrar a la Plataforma (24h Gratis)",
    hero_btn_call: "📅 Agendar Videollamada (15 min)",
    hero_btn_wa: "💬 WhatsApp Directo (+506 8941-8680)",
    hero_btn_services: "💼 Catálogo de Servicios →",
    kpi_hacienda: "Hacienda CR v4.4",
    kpi_bots: "Bots con IA Activos",
    kpi_platforms: "Plataformas Cloud",
    kpi_support: "Soporte Pérez Zeledón",

    // Services
    serv_tag: "Especialidades",
    serv_title: "Servicios de Ingeniería y Software",
    serv_desc: "Soluciones de alta disponibilidad desarrolladas para la operación diaria de tu negocio.",

    serv_fac_tag: "Hacienda Costa Rica",
    serv_fac_title: "Facturación Electrónica v4.4",
    serv_fac_desc: "Emisión instantánea de Factura Electrónica, Tiquete Electrónico, Notas de Crédito y FEC. Totalmente integrada a tu Punto de Venta (POS), control de inventarios y reportes para contadores.",
    serv_fac_f1: "✅ Validación en vivo con llave criptográfica y API de Hacienda.",
    serv_fac_f2: "✅ Cero cobros ocultos por documento emitido.",
    serv_fac_f3: "✅ Instalación y acompañamiento técnico local.",
    btn_activate_fac: "🚀 Activar Facturador (24h Gratis) →",
    serv_fac_btn1: "📅 Agendar Asesoría Factura v4.4 →",
    serv_fac_btn2: "💬 Cotizar por WhatsApp",

    serv_soft_tag: "Desarrollo Web & Cloud",
    serv_soft_title: "Software a la Medida & APIs",
    serv_soft_desc: "Arquitectura e ingeniería de software para empresas que necesitan digitalizar sus procesos: portales administrativos, paneles en tiempo real, integración con bases de datos y APIs REST seguras.",
    serv_soft_f1: "✅ Código limpio, escalable y alojado en servidores dedicados.",
    serv_soft_f2: "✅ Paneles de control adaptados a las métricas de tu empresa.",
    serv_soft_f3: "✅ Seguridad SSL, respaldos automáticos y monitoreo continuo.",
    btn_start_platform: "🚀 Iniciar en la Plataforma →",
    serv_soft_btn1: "📅 Agendar Evaluación de Proyecto →",
    serv_soft_btn2: "Ver catálogo completo",

    serv_ai_tag: "Inteligencia Artificial",
    serv_ai_title: "Bots de WhatsApp & Agentes IA 24/7",
    serv_ai_desc: "Asistentes virtuales entrenados con la información de tu catálogo o servicios. Responden preguntas de clientes, procesan notas de voz, agendan citas y derivan a tu equipo sin fricción.",
    serv_ai_f1: "✅ Conexión multi-dispositivo sin riesgo de bloqueo.",
    serv_ai_f2: "✅ Comprensión de lenguaje natural y procesamiento de audio.",
    serv_ai_f3: "✅ Integración con bases de datos y sistemas de ventas.",
    btn_create_bot: "🚀 Crear mi Bot (24h Gratis) →",
    serv_ai_btn1: "💬 Explorar WaBot Control →",
    serv_ai_btn2: "⚡ AuraAgent Studio",

    serv_net_tag: "Infraestructura & Ops",
    serv_net_title: "Redes, Servidores Cloud & Streaming",
    serv_net_desc: "Operación y mantenimiento de servidores Linux, Docker, redes VPN seguras, diagnóstico de latencia FTTH con NetScan y plataformas de radio web Push-To-Talk con radar táctico.",
    serv_net_f1: "✅ Monitoreo de latencia y disponibilidad 24/7.",
    serv_net_f2: "✅ Servidores dedicados optimizados para alto tráfico.",
    serv_net_f3: "✅ Diagnóstico técnico presencial y remoto.",
    btn_netscan_saas: "🚀 NetScan Cloud SaaS →",
    serv_net_btn1: "📅 Agendar Soporte Técnico →",
    serv_net_btn2: "📡 Ver estado 24/7",

    // Booking
    book_tag: "Atención Directa",
    book_title: "Agenda una Videollamada con el Fundador",
    book_desc: "Selecciona el tipo de reunión que mejor se adapte a tu necesidad y reserva directamente en la agenda oficial del Ing. Santiago Delgado:",

    b1_title: "Demostración Rápida",
    b1_desc: "Videollamada breve para resolver dudas de software o cotizaciones.",
    b1_cta: "Reservar horario →",

    b2_title: "Facturación v4.4",
    b2_desc: "Asesoría de instalación y conexión con Hacienda para tu comercio.",
    b2_cta: "Reservar horario →",

    b3_title: "Consultoría Técnica",
    b3_desc: "Análisis de arquitectura, servidores o incidencias de software.",
    b3_cta: "Reservar horario →",

    b4_title: "Software a Medida",
    b4_desc: "Levantamiento de requerimientos y presupuesto de proyecto.",
    b4_cta: "Reservar horario →",

    // Ecosystem
    eco_tag: "Infraestructura en Producción",
    eco_title: "Ecosistema Cloud AuraFlow",
    eco_status: "Servicios 100% Operativos",

    eco_ai_desc: "Chat privado con múltiples modelos de inteligencia artificial.",
    eco_agent_desc: "Agentes autónomos con herramientas, código y memoria persistente.",
    eco_wabot_desc: "Asistente WhatsApp con IA, notas de voz, bloqueos y automatización.",
    eco_fac_desc: "Facturación electrónica Hacienda Costa Rica para comercios.",
    eco_netscan_desc: "Escaneo, latencia y diagnóstico para redes ISP y fibra óptica.",
    eco_radio_desc: "Walkie-talkie Push-To-Talk táctico con radar GPS en tiempo real.",
    eco_pulso_desc: "Ministerio cristiano, transmisiones en vivo y Biblia Online.",
    eco_support_desc: "Mesa de ayuda, estado y reservas con Ing. Santiago Delgado.",

    // Founder
    founder_name: "Ing. Santiago Delgado Leiva",
    founder_lounge: "AI Lounge Member #6,519 • Founder L2",
    founder_role: "Full Stack • AI & Cloud Architect",
    founder_bio: "Fundador de AuraFlow Tech. Especialista en arquitectura de software empresarial, automatización con agentes de Inteligencia Artificial, redes ISP/FTTH y sistemas de Facturación Electrónica v4.4 para comercios en Costa Rica.",
    founder_ai_lounge: "🟠 Perfil AI Lounge",
    founder_wa: "💬 WhatsApp Directo",
    founder_card: "📇 Tarjeta Digital",

    // Footer
    footer_tag: "San Isidro de El General, Pérez Zeledón, Costa Rica",
    footer_privacy: "Privacidad (Ley 8968)",
    footer_terms: "Términos y Contratación",
    footer_support: "Soporte y Citas",
    footer_radar: "🔒 Radar Privado",
    footer_status: "Estado",
    footer_rights: "© 2026 AuraFlow Tech • Ing. Santiago Delgado Leiva. Todos los derechos reservados.",
    footer_cloud_status: "Sistemas Cloud en Operación Continua",

    // Cookie Banner
    cookie_title: "Privacidad y Cookies en Costa Rica",
    cookie_desc: "En AuraFlow Tech usamos cookies técnicas esenciales y telemetría analítica anónima para optimizar la velocidad y seguridad de nuestros servicios, en estricto apego a la <strong>Ley N° 8968</strong> y supervisión de la <strong>PRODHAB</strong>.",
    cookie_policy: "Leer Política →",
    cookie_accept: "Aceptar",

    // Floating AI Chat Widget
    chat_trigger: "💬 Asistente IA 24/7",
    chat_trigger_title: "Abrir Asistente IA 24/7",
    chat_header_title: "Asistente AuraFlow IA",
    chat_header_sub: "Ing. Santiago Delgado • Costa Rica",
    chat_welcome_1: "👋 ¡Hola! Soy el <strong>Asistente Inteligente de AuraFlow Tech</strong>.",
    chat_welcome_2: "¿En qué puedo ayudarte hoy sobre nuestras soluciones o proyectos?",
    chat_qp_fac: "🧾 Facturación v4.4",
    chat_qp_bot: "🤖 Bots WhatsApp",
    chat_qp_trial: "🚀 Prueba 24h en App",
    chat_qp_call: "📅 Agendar Cita",
    chat_input_ph: "Escribe tu consulta...",
    chat_typing: "Escribiendo respuesta...",
    chat_error: "No pude conectar en este momento. Escríbenos directo a WhatsApp (+506 8941-8680).",
    chat_prompt_fac: "¿Cómo funciona la Facturación Electrónica v4.4 en Costa Rica?",
    chat_prompt_bot: "¿Cómo crear un bot de WhatsApp con IA para mi negocio?",
    chat_prompt_trial: "¿Cómo entro a la plataforma con las 24 horas gratis?",
    chat_prompt_call: "Quiero agendar una videollamada con el Ing. Santiago Delgado",
    btn_scroll_top: "Subir al inicio",
  },

  en: {
    // Nav
    nav_services: "Services",
    nav_invoicing: "Invoicing v4.4",
    nav_booking: "Book a Call",
    nav_cloud: "Cloud Ecosystem",
    nav_support: "Support Center",
    nav_pulso: "Pulso de Fe 🕊️",
    nav_cta_whatsapp: "WhatsApp",
    nav_cta_booking: "Book a Call",
    nav_cta_booking_short: "Book",
    nav_free_trial: "24h Free",

    // Hero
    hero_badge_lounge: "Official AI Lounge Member (#6,519 • Founder L2)",
    hero_badge_location: "🇨🇷 Pérez Zeledón, Costa Rica",
    hero_title: 'Custom Software, AI Agents & <br class="hidden sm:inline" /><span class="text-transparent bg-clip-text bg-gradient-to-r from-sky-400 via-cyan-300 to-blue-500">Electronic Invoicing v4.4</span>',
    hero_subtitle: "We architect and operate high-performance cloud infrastructure, 24/7 AI WhatsApp assistants, and tax-compliant invoicing systems for businesses across Costa Rica and international clients.",
    hero_btn_app: "🚀 Access Platform (24h Free)",
    hero_btn_call: "📅 Book Video Call (15 min)",
    hero_btn_wa: "💬 Direct WhatsApp (+506 8941-8680)",
    hero_btn_services: "💼 Services Catalog →",
    kpi_hacienda: "Hacienda CR v4.4",
    kpi_bots: "Active AI Bots",
    kpi_platforms: "Cloud Platforms",
    kpi_support: "Costa Rica Support",

    // Services
    serv_tag: "Core Capabilities",
    serv_title: "Software & Cloud Engineering Services",
    serv_desc: "Mission-critical, high-availability technology built for continuous business operations.",

    serv_fac_tag: "Costa Rica Tax Authority",
    serv_fac_title: "Electronic Invoicing v4.4",
    serv_fac_desc: "Instant issuance of Electronic Invoices, Tickets, Credit Notes, and FEC. Fully integrated with Point of Sale (POS), real-time inventory management, and CPA tax reporting.",
    serv_fac_f1: "✅ Live validation with cryptographic key (.p12) and Hacienda API.",
    serv_fac_f2: "✅ Zero hidden fees per emitted document.",
    serv_fac_f3: "✅ Fast deployment and direct engineer support in Costa Rica.",
    btn_activate_fac: "🚀 Activate Invoicing (24h Free) →",
    serv_fac_btn1: "📅 Schedule Invoicing Call →",
    serv_fac_btn2: "💬 Get WhatsApp Quote",

    serv_soft_tag: "Web & Cloud Development",
    serv_soft_title: "Custom Software & APIs",
    serv_soft_desc: "End-to-end software architecture for companies modernizing their workflows: admin portals, real-time telemetry dashboards, relational databases, and secure REST APIs.",
    serv_soft_f1: "✅ Clean, scalable codebase hosted on dedicated Linux instances.",
    serv_soft_f2: "✅ Bespoke control panels tailored to your company's KPIs.",
    serv_soft_f3: "✅ TLS/SSL encryption, automated backups, and 24/7 monitoring.",
    btn_start_platform: "🚀 Launch Platform →",
    serv_soft_btn1: "📅 Schedule Project Call →",
    serv_soft_btn2: "Full Services Catalog",

    serv_ai_tag: "Artificial Intelligence",
    serv_ai_title: "WhatsApp Bots & 24/7 AI Agents",
    serv_ai_desc: "Intelligent virtual agents trained on your business data. They handle inquiries, transcribe voice notes, schedule appointments, and seamlessly escalate to human staff.",
    serv_ai_f1: "✅ Multi-device WhatsApp connection without ban risk.",
    serv_ai_f2: "✅ Natural language understanding & audio voice note transcription.",
    serv_ai_f3: "✅ Direct database sync and automated CRM integration.",
    btn_create_bot: "🚀 Build My Bot (24h Free) →",
    serv_ai_btn1: "💬 Explore WaBot Control →",
    serv_ai_btn2: "⚡ AuraAgent Studio",

    serv_net_tag: "Infrastructure & Ops",
    serv_net_title: "Networks, Cloud Servers & Streaming",
    serv_net_desc: "Linux server administration, Docker container orchestration, secure WireGuard VPNs, NetScan FTTH latency auditing, and Push-To-Talk web radio platforms with live tactical radar.",
    serv_net_f1: "✅ 24/7 latency and uptime monitoring.",
    serv_net_f2: "✅ High-traffic dedicated Linux VPS deployments.",
    serv_net_f3: "✅ On-site and remote network diagnostics.",
    btn_netscan_saas: "🚀 NetScan Cloud SaaS →",
    serv_net_btn1: "📅 Book Technical Support →",
    serv_net_btn2: "📡 24/7 Network Status",

    // Booking
    book_tag: "Direct Consultation",
    book_title: "Schedule a Video Call with the Founder",
    book_desc: "Choose the meeting duration that best matches your goals and book directly on Ing. Santiago Delgado's official calendar:",

    b1_title: "Quick Demo",
    b1_desc: "Brief video meeting for software demonstrations or quotes.",
    b1_cta: "Book Time Slot →",

    b2_title: "Invoicing v4.4",
    b2_desc: "Setup and Costa Rica Hacienda tax integration advice.",
    b2_cta: "Book Time Slot →",

    b3_title: "Technical Consulting",
    b3_desc: "Architecture analysis, server auditing, or software troubleshooting.",
    b3_cta: "Book Time Slot →",

    b4_title: "Custom Software",
    b4_desc: "Requirements gathering and comprehensive project budgeting.",
    b4_cta: "Book Time Slot →",

    // Ecosystem
    eco_tag: "Production Infrastructure",
    eco_title: "AuraFlow Cloud Ecosystem",
    eco_status: "All Systems 100% Operational",

    eco_ai_desc: "Private multi-model artificial intelligence chat console.",
    eco_agent_desc: "Autonomous agents with tools, Python execution, and persistent memory.",
    eco_wabot_desc: "AI WhatsApp assistant with audio transcription and CRM flows.",
    eco_fac_desc: "Costa Rica Hacienda v4.4 compliant electronic invoicing.",
    eco_netscan_desc: "Network monitoring, latency inspection, and FTTH diagnostics.",
    eco_radio_desc: "Tactical Push-To-Talk walkie-talkie with live GPS radar.",
    eco_pulso_desc: "Christian ministry, live streaming, and Online Bible portal.",
    eco_support_desc: "Helpdesk, cloud status, and direct calendar bookings with Santiago.",

    // Founder
    founder_name: "Ing. Santiago Delgado Leiva",
    founder_lounge: "AI Lounge Member #6,519 • Founder L2",
    founder_role: "Full Stack • AI & Cloud Architect",
    founder_bio: "Founder of AuraFlow Tech. Specialist in enterprise software architecture, AI agent automation, ISP/FTTH networks, and v4.4 Electronic Invoicing for Costa Rican businesses.",
    founder_ai_lounge: "🟠 AI Lounge Profile",
    founder_wa: "💬 Direct WhatsApp",
    founder_card: "📇 Digital Contact Card",

    // Footer
    footer_tag: "San Isidro de El General, Pérez Zeledón, Costa Rica",
    footer_privacy: "Privacy Policy (Law 8968)",
    footer_terms: "Terms of Service",
    footer_support: "Support & Bookings",
    footer_radar: "🔒 Radar Privado",
    footer_status: "Status",
    footer_rights: "© 2026 AuraFlow Tech • Ing. Santiago Delgado Leiva. All rights reserved.",
    footer_cloud_status: "Continuous Cloud Operations",

    // Cookie Banner
    cookie_title: "Privacy & Cookies Notice",
    cookie_desc: "At AuraFlow Tech we utilize essential technical cookies and anonymous telemetry to optimize system speed and security, in full compliance with Costa Rica <strong>Law N° 8968</strong> and <strong>PRODHAB</strong>.",
    cookie_policy: "Read Policy →",
    cookie_accept: "Accept",

    // Floating AI Chat Widget
    chat_trigger: "💬 24/7 AI Assistant",
    chat_trigger_title: "Open 24/7 AI Assistant",
    chat_header_title: "AuraFlow AI Assistant",
    chat_header_sub: "Ing. Santiago Delgado • Costa Rica",
    chat_welcome_1: "👋 Hi! I am the <strong>AuraFlow Tech AI Assistant</strong>.",
    chat_welcome_2: "How can I assist you today with our software solutions or projects?",
    chat_qp_fac: "🧾 Invoicing v4.4",
    chat_qp_bot: "🤖 WhatsApp Bots",
    chat_qp_trial: "🚀 24h App Trial",
    chat_qp_call: "📅 Book a Call",
    chat_input_ph: "Type your question here...",
    chat_typing: "Typing response...",
    chat_error: "Unable to connect right now. Message us directly on WhatsApp (+506 8941-8680).",
    chat_prompt_fac: "How does Electronic Invoicing v4.4 in Costa Rica work?",
    chat_prompt_bot: "How can I set up an AI WhatsApp bot for my business?",
    chat_prompt_trial: "How do I access the platform with the 24-hour free trial?",
    chat_prompt_call: "I want to schedule a video call with Eng. Santiago Delgado",
    btn_scroll_top: "Back to top",
  }
};

/**
 * Detect user's preferred language:
 * 1. Stored choice in localStorage ('es' or 'en')
 * 2. Browser language (navigator.language)
 * 3. Default to 'es'
 */
function detectPreferredLanguage() {
  try {
    const saved = localStorage.getItem("aura_lang");
    if (saved === "es" || saved === "en") return saved;
    const browserLang = (navigator.language || (navigator.languages && navigator.languages[0]) || "es").toLowerCase();
    if (browserLang.startsWith("en")) return "en";
  } catch (e) {}
  return "es";
}

/**
 * Apply selected language to all data-i18n elements
 */
function setAuraLang(lang, persist = true) {
  const currentLang = (lang === "en") ? "en" : "es";
  if (persist) {
    try {
      localStorage.setItem("aura_lang", currentLang);
    } catch (e) {}
  }

  document.documentElement.lang = currentLang;

  // Update navbar pill buttons
  const btnEs = document.getElementById("lang-btn-es");
  const btnEn = document.getElementById("lang-btn-en");
  if (btnEs && btnEn) {
    if (currentLang === "es") {
      btnEs.className = "px-2.5 py-1 rounded-lg transition-all text-sky-400 bg-sky-500/20 font-black text-[11px] shadow-sm";
      btnEn.className = "px-2.5 py-1 rounded-lg transition-all text-slate-400 hover:text-white font-medium text-[11px]";
    } else {
      btnEn.className = "px-2.5 py-1 rounded-lg transition-all text-sky-400 bg-sky-500/20 font-black text-[11px] shadow-sm";
      btnEs.className = "px-2.5 py-1 rounded-lg transition-all text-slate-400 hover:text-white font-medium text-[11px]";
    }
  }

  const dict = AURA_I18N[currentLang] || AURA_I18N.es;

  // Translate all [data-i18n]
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const val = dict[key];
    if (val !== undefined) {
      if (val.includes("<") && val.includes(">")) {
        el.innerHTML = val;
      } else {
        el.textContent = val;
      }
    }
  });

  // Translate all [data-i18n-ph] (placeholders)
  document.querySelectorAll("[data-i18n-ph]").forEach((el) => {
    const key = el.getAttribute("data-i18n-ph");
    const val = dict[key];
    if (val !== undefined) {
      el.setAttribute("placeholder", val);
    }
  });

  // Translate all [data-i18n-title]
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    const key = el.getAttribute("data-i18n-title");
    const val = dict[key];
    if (val !== undefined) {
      el.setAttribute("title", val);
    }
  });

  // Dispatch custom event for dynamic components
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("aura-lang-changed", { detail: { lang: currentLang } }));
  }
}

function getAuraText(key) {
  const lang = (typeof document !== "undefined" && document.documentElement && document.documentElement.lang) || "es";
  const dict = AURA_I18N[lang] || AURA_I18N.es;
  return dict[key] !== undefined ? dict[key] : key;
}

if (typeof window !== "undefined") {
  window.AURA_I18N = AURA_I18N;
  window.setAuraLang = setAuraLang;
  window.detectPreferredLanguage = detectPreferredLanguage;
  window.getAuraText = getAuraText;
}

// Auto-run on script load in browser
(function () {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const initial = detectPreferredLanguage();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setAuraLang(initial, false));
  } else {
    setAuraLang(initial, false);
  }
})();
