/**
 * AuraFlow Tech — Cookies Consent, Lead Capture & Source Code Protection
 * Diseñado para auraflowtech.lat · Ley N° 8968 Costa Rica & PRODHAB
 * Desarrollado por Ing. Santiago Delgado Leiva
 */

(function () {
  'use strict';

  /* ==========================================================================
     1. PROTECCIÓN DE CÓDIGO FUENTE E INSPECCIÓN (ANTI-DEVTOOLS & ANTI-INSPECTION)
     ========================================================================== */
  function initSourceCodeProtection() {
    // 1.1 Deshabilitar Menú Contextual (Clic Derecho)
    document.addEventListener('contextmenu', function (e) {
      var target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      e.preventDefault();
      showSecurityToast('🛡️ El código fuente y recursos están protegidos por AuraFlow Tech.');
      return false;
    }, { capture: true });

    // 1.2 Deshabilitar atajos de teclado clave
    document.addEventListener('keydown', function (e) {
      var isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      var ctrl = isMac ? e.metaKey : e.ctrlKey;
      var shift = e.shiftKey;
      var key = e.key ? e.key.toUpperCase() : '';
      var keyCode = e.keyCode;

      // F12
      if (keyCode === 123 || key === 'F12') {
        e.preventDefault();
        e.stopPropagation();
        showSecurityToast('🛡️ Herramientas de desarrollador bloqueadas.');
        return false;
      }

      // Ctrl+Shift+I / Cmd+Opt+I (Inspector)
      // Ctrl+Shift+J / Cmd+Opt+J (Consola)
      // Ctrl+Shift+C / Cmd+Opt+C (Selector)
      if (ctrl && shift && (key === 'I' || key === 'J' || key === 'C')) {
        e.preventDefault();
        e.stopPropagation();
        showSecurityToast('🛡️ Inspección de código restringida.');
        return false;
      }

      // Ctrl+U / Cmd+Opt+U (Ver código fuente)
      if (ctrl && key === 'U') {
        e.preventDefault();
        e.stopPropagation();
        showSecurityToast('🛡️ Visualización del código fuente no permitida.');
        return false;
      }

      // Ctrl+S / Cmd+S (Guardar página)
      if (ctrl && key === 'S') {
        e.preventDefault();
        e.stopPropagation();
        showSecurityToast('🛡️ Guardado de página deshabilitado.');
        return false;
      }
    }, { capture: true });

    // 1.3 Deshabilitar arrastre no deseado de imágenes
    document.addEventListener('dragstart', function (e) {
      if (e.target && e.target.tagName === 'IMG') {
        e.preventDefault();
        return false;
      }
    });

    // 1.4 Advertencia y limpieza en consola
    try {
      console.clear();
      var bannerStyle1 = 'background: #020617; color: #00f0ff; font-size: 16px; font-weight: 900; padding: 10px 18px; border: 2px solid #00f0ff; border-radius: 8px; text-shadow: 0 0 10px #00f0ff;';
      var bannerStyle2 = 'background: #0f172a; color: #94a3b8; font-size: 12px; padding: 8px 12px; line-height: 1.5;';
      console.log('%c⚡ AuraFlow Tech CR — Arquitectura Segura v4.4', bannerStyle1);
      console.log('%cTodos los derechos reservados © Ing. Santiago Delgado Leiva.\nEl acceso no autorizado, descarga de código o ingeniería inversa está monitorizado y restringido conforme a la legislación de Costa Rica.', bannerStyle2);
    } catch (err) {}
  }

  // Notificación flotante de seguridad
  var toastTimeout = null;
  function showSecurityToast(msg) {
    var toast = document.getElementById('aura-security-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'aura-security-toast';
      toast.style.cssText = 'position:fixed;top:20px;left:50%;transform:translateX(-50%);background:rgba(2,6,23,0.92);color:#38bdf8;padding:10px 20px;border-radius:12px;border:1px solid rgba(56,189,248,0.4);font-size:12px;font-weight:700;box-shadow:0 10px 25px -5px rgba(0,0,0,0.7), 0 0 15px rgba(56,189,248,0.2);z-index:9999999;backdrop-filter:blur(8px);pointer-events:none;transition:all 0.3s cubic-bezier(0.16, 1, 0.3, 1);opacity:0;display:flex;align-items:center;gap:8px;font-family:system-ui,-apple-system,sans-serif;';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.opacity = '1';
    toast.style.top = '25px';
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(function () {
      toast.style.opacity = '0';
      toast.style.top = '10px';
    }, 2800);
  }

  /* ==========================================================================
     2. VENTANA EN GRANDE DE PREFERENCIAS DE PRIVACIDAD & COOKIES AL INICIAR
     ========================================================================== */
  var CONSENT_STORAGE_KEY = 'auraflow_cookie_consent_v1';

  function getStoredConsent() {
    try {
      var raw = localStorage.getItem(CONSENT_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function saveConsent(status, preferences) {
    try {
      var data = {
        status: status,
        preferences: preferences || { essential: true, analytics: status === 'all', marketing: status === 'all' },
        timestamp: new Date().toISOString()
      };
      localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify(data));
      applyCookiePreferences(data.preferences);
    } catch (e) {}
  }

  function applyCookiePreferences(prefs) {
    if (prefs && prefs.analytics) {
      window.auraAnalyticsEnabled = true;
    } else {
      window.auraAnalyticsEnabled = false;
    }
  }

  function createBigCookieModal() {
    if (document.getElementById('auraflow-cookie-container')) return;

    var container = document.createElement('div');
    container.id = 'auraflow-cookie-container';
    container.innerHTML = `
      <style>
        #auraflow-big-cookie-modal {
          font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .aura-big-glass {
          background: rgba(2, 6, 23, 0.96);
          backdrop-filter: blur(20px);
          -webkit-backdrop-filter: blur(20px);
          border: 1px solid rgba(56, 189, 248, 0.35);
          box-shadow: 0 25px 60px -15px rgba(0, 0, 0, 0.95), 0 0 35px rgba(56, 189, 248, 0.18);
        }
        .aura-btn-primary-big {
          background: linear-gradient(135deg, #00f0ff 0%, #0284c7 100%);
          color: #020617;
          font-weight: 900;
          transition: all 0.25s cubic-bezier(0.16, 1, 0.3, 1);
        }
        .aura-btn-primary-big:hover {
          filter: brightness(1.15);
          transform: translateY(-2px);
          box-shadow: 0 6px 20px rgba(0, 240, 255, 0.4);
        }
        .aura-btn-sec-big {
          background: rgba(15, 23, 42, 0.85);
          color: #94a3b8;
          border: 1px solid rgba(51, 65, 85, 0.85);
          transition: all 0.2s ease;
        }
        .aura-btn-sec-big:hover {
          background: rgba(30, 41, 59, 0.95);
          color: #ffffff;
          border-color: rgba(56, 189, 248, 0.6);
        }
        .aura-pulse-glow {
          animation: auraGlow 2.8s infinite;
        }
        @keyframes auraGlow {
          0%, 100% { box-shadow: 0 0 15px rgba(0, 240, 255, 0.2); }
          50% { box-shadow: 0 0 30px rgba(0, 240, 255, 0.5); }
        }
        .aura-switch {
          position: relative;
          display: inline-block;
          width: 44px;
          height: 24px;
          margin: 0;
        }
        .aura-switch input {
          opacity: 0;
          width: 0;
          height: 0;
        }
        .aura-slider {
          position: absolute;
          cursor: pointer;
          top: 0; left: 0; right: 0; bottom: 0;
          background-color: #334155;
          transition: .3s;
          border-radius: 24px;
        }
        .aura-slider:before {
          position: absolute;
          content: "";
          height: 18px;
          width: 18px;
          left: 3px;
          bottom: 3px;
          background-color: white;
          transition: .3s;
          border-radius: 50%;
        }
        input:checked + .aura-slider {
          background-color: #0284c7;
        }
        input:checked + .aura-slider:before {
          transform: translateX(20px);
          background-color: #ffffff;
        }
      </style>

      <!-- VENTANA EN GRANDE (MODAL CENTRADO EN PANTALLA COMPLETA) -->
      <div id="auraflow-big-cookie-modal" style="position: fixed; inset: 0; background: rgba(2, 6, 23, 0.88); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); z-index: 9999999; display: flex; align-items: center; justify-content: center; padding: 16px;">
        <div class="aura-big-glass aura-pulse-glow rounded-3xl p-6 sm:p-8 max-w-2xl w-full text-slate-100" style="max-height: 92vh; overflow-y: auto; position: relative;">
          
          <!-- Botón de Cerrar Superior -->
          <button id="aura-big-close-x" style="position: absolute; top: 20px; right: 20px; background: rgba(15, 23, 42, 0.6); border: 1px solid #334155; border-radius: 50%; width: 34px; height: 34px; color: #94a3b8; font-size: 16px; cursor: pointer; display: flex; align-items: center; justify-content: center; transition: all 0.2s;" title="Cerrar">
            ✕
          </button>

          <!-- ENCABEZADO EN GRANDE -->
          <div style="display: flex; align-items: center; gap: 16px; margin-bottom: 18px; border-bottom: 1px solid rgba(56, 189, 248, 0.2); pb: 16px; padding-bottom: 16px;">
            <div style="width: 52px; height: 52px; border-radius: 18px; background: rgba(0, 240, 255, 0.12); border: 1px solid rgba(0, 240, 255, 0.35); display: flex; align-items: center; justify-content: center; font-size: 28px; flex-shrink: 0;">
              🍪
            </div>
            <div>
              <div style="display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px; border-radius: 9999px; background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.3); font-size: 10px; font-weight: 800; color: #38bdf8; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 4px;">
                <span>🇨🇷</span> Ley N° 8968 &amp; PRODHAB · Costa Rica
              </div>
              <h2 style="margin: 0; font-size: 20px; sm:font-size: 24px; font-weight: 900; color: #ffffff; letter-spacing: -0.02em;">
                Preferencias de Privacidad &amp; Cookies
              </h2>
              <span style="font-size: 12px; color: #94a3b8; font-weight: 500;">
                AuraFlow Tech · Plataforma de Ingeniería de Software e IA
              </span>
            </div>
          </div>

          <!-- DESCRIPCIÓN -->
          <p style="margin: 0 0 18px 0; font-size: 13px; line-height: 1.6; color: #cbd5e1;">
            En <strong>AuraFlow Tech</strong>, plataforma fundada por el <strong>Ing. Santiago Delgado Leiva</strong> en Pérez Zeledón, Costa Rica, protegemos tu privacidad. Utilizamos cookies esenciales para la navegación segura y módulos analíticos para garantizar el óptimo desempeño de nuestros sistemas de facturación v4.4, inteligencia artificial y bots de WhatsApp. Consulta nuestra 
            <a href="/privacidad" target="_blank" style="color: #38bdf8; text-decoration: underline; font-weight: 700;">Política de Privacidad</a>.
          </p>

          <!-- SECCIÓN DE OPCIONES Y CATEGORÍAS -->
          <div style="display: flex; flex-direction: column; gap: 12px; margin-bottom: 20px;">
            
            <!-- 1. Esenciales -->
            <div style="background: rgba(15, 23, 42, 0.7); border: 1px solid rgba(56, 189, 248, 0.2); border-radius: 16px; padding: 14px;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                <span style="font-weight: 800; color: #ffffff; font-size: 13px; display: flex; align-items: center; gap: 8px;">
                  <span>🔒</span> Cookies Técnicas &amp; Esenciales
                </span>
                <span style="font-size: 10px; background: rgba(56, 189, 248, 0.2); color: #38bdf8; padding: 3px 8px; border-radius: 8px; font-weight: 800; border: 1px solid rgba(56, 189, 248, 0.3);">
                  SIEMPRE ACTIVAS
                </span>
              </div>
              <p style="margin: 0; color: #94a3b8; font-size: 11px; line-height: 1.5;">
                Obligatorias para la protección criptográfica HTTPS, prevención de ataques DDoS, sesiones de usuario y funcionamiento del facturador v4.4.
              </p>
            </div>

            <!-- 2. Rendimiento y Telemetría -->
            <div style="background: rgba(15, 23, 42, 0.7); border: 1px solid #334155; border-radius: 16px; padding: 14px;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                <span style="font-weight: 800; color: #ffffff; font-size: 13px; display: flex; align-items: center; gap: 8px;">
                  <span>📊</span> Telemetría de Rendimiento y Análisis
                </span>
                <label class="aura-switch">
                  <input type="checkbox" id="aura-big-pref-analytics" checked>
                  <span class="aura-slider"></span>
                </label>
              </div>
              <p style="margin: 0; color: #94a3b8; font-size: 11px; line-height: 1.5;">
                Recopila métricas de latencia de red, tiempo de carga y uso anónimo para acelerar la entrega de datos en Costa Rica e internacional.
              </p>
            </div>

            <!-- 3. Comercial y Asesoría -->
            <div style="background: rgba(15, 23, 42, 0.7); border: 1px solid #334155; border-radius: 16px; padding: 14px;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                <span style="font-weight: 800; color: #ffffff; font-size: 13px; display: flex; align-items: center; gap: 8px;">
                  <span>🎯</span> Preferencias Comerciales &amp; Asesoría IA
                </span>
                <label class="aura-switch">
                  <input type="checkbox" id="aura-big-pref-marketing" checked>
                  <span class="aura-slider"></span>
                </label>
              </div>
              <p style="margin: 0; color: #94a3b8; font-size: 11px; line-height: 1.5;">
                Permite enviarte cotizaciones a la medida, actualizaciones de software y recordatorios de citas con el Ing. Santiago Delgado Leiva.
              </p>
            </div>

          </div>

          <!-- SECCIÓN DE CAPTURA DE CONTACTO / LEAD -->
          <div style="background: linear-gradient(135deg, rgba(2, 132, 199, 0.15) 0%, rgba(15, 23, 42, 0.8) 100%); border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 18px; padding: 14px 18px; margin-bottom: 22px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
              <span style="font-size: 12px; font-weight: 800; color: #f8fafc; display: flex; align-items: center; gap: 8px;">
                <span>🎁</span> ¿Deseas consultoría o novedades sobre IA y Facturación v4.4?
              </span>
              <span style="font-size: 10px; background: #0284c7; color: #ffffff; padding: 2px 8px; border-radius: 6px; font-weight: 800;">
                GRATIS
              </span>
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <input type="text" id="aura-big-lead-contact" placeholder="Tu correo electrónico o WhatsApp (+506)..." style="flex: 1; min-width: 240px; background: #020617; border: 1px solid #334155; border-radius: 12px; padding: 9px 14px; font-size: 12px; color: #ffffff; outline: none;" />
              <button id="aura-big-lead-btn" style="background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); color: #ffffff; border: 1px solid rgba(56, 189, 248, 0.4); border-radius: 12px; padding: 9px 18px; font-size: 12px; font-weight: 800; cursor: pointer; display: flex; align-items: center; gap: 6px; transition: all 0.2s;">
                <span>Conectar</span> 🚀
              </button>
            </div>
            <p id="aura-big-lead-msg" style="margin: 6px 0 0 0; font-size: 11px; display: none; font-weight: 600;"></p>
          </div>

          <!-- BOTONES PRINCIPALES DE ACCIÓN -->
          <div style="display: flex; align-items: center; justify-content: flex-end; gap: 10px; flex-wrap: wrap; border-top: 1px solid rgba(56, 189, 248, 0.2); padding-top: 18px;">
            <button id="aura-big-btn-essential" class="aura-btn-sec-big" style="border-radius: 12px; padding: 11px 18px; font-size: 12px; font-weight: 700; cursor: pointer;">
              Solo Necesarias
            </button>
            <button id="aura-big-btn-save" class="aura-btn-sec-big" style="border-radius: 12px; padding: 11px 20px; font-size: 12px; font-weight: 800; cursor: pointer; color: #38bdf8; border-color: rgba(56, 189, 248, 0.4);">
              ⚙️ Guardar Selección
            </button>
            <button id="aura-big-btn-all" class="aura-btn-primary-big" style="border-radius: 12px; border: none; padding: 11px 26px; font-size: 13px; cursor: pointer;">
              Aceptar Todas las Cookies ⚡
            </button>
          </div>

        </div>
      </div>

      <!-- BOTÓN DISCRETO FLOTANTE PARA REABRIR LA VENTANA EN CUALQUIER MOMENTO -->
      <button id="aura-cookie-trigger" title="Reabrir Preferencias de Privacidad y Cookies" style="position: fixed; bottom: 20px; left: 20px; z-index: 99998; width: 40px; height: 40px; border-radius: 14px; background: rgba(2, 6, 23, 0.88); border: 1px solid rgba(56, 189, 248, 0.4); color: #38bdf8; display: flex; align-items: center; justify-content: center; cursor: pointer; box-shadow: 0 4px 20px rgba(0,0,0,0.6); backdrop-filter: blur(10px); transition: all 0.25s ease;">
        <span style="font-size: 18px;">🍪</span>
      </button>
    `;

    document.body.appendChild(container);
    attachBigModalEvents();
  }

  function attachBigModalEvents() {
    var modal = document.getElementById('auraflow-big-cookie-modal');
    var trigger = document.getElementById('aura-cookie-trigger');
    var btnAll = document.getElementById('aura-big-btn-all');
    var btnSave = document.getElementById('aura-big-btn-save');
    var btnEss = document.getElementById('aura-big-btn-essential');
    var btnCloseX = document.getElementById('aura-big-close-x');
    var leadBtn = document.getElementById('aura-big-lead-btn');
    var leadInput = document.getElementById('aura-big-lead-contact');
    var leadMsg = document.getElementById('aura-big-lead-msg');

    // Botón Aceptar Todas
    if (btnAll) {
      btnAll.addEventListener('click', function () {
        saveConsent('all', { essential: true, analytics: true, marketing: true });
        modal.style.display = 'none';
        showSecurityToast('✅ Preferencias guardadas: Todas las cookies aceptadas.');
      });
    }

    // Botón Guardar Selección (Personalizado)
    if (btnSave) {
      btnSave.addEventListener('click', function () {
        var analytics = document.getElementById('aura-big-pref-analytics') ? document.getElementById('aura-big-pref-analytics').checked : false;
        var marketing = document.getElementById('aura-big-pref-marketing') ? document.getElementById('aura-big-pref-marketing').checked : false;
        saveConsent('custom', { essential: true, analytics: analytics, marketing: marketing });
        modal.style.display = 'none';
        showSecurityToast('✅ Tus preferencias personalizadas han sido guardadas.');
      });
    }

    // Botón Solo Necesarias
    if (btnEss) {
      btnEss.addEventListener('click', function () {
        saveConsent('essential', { essential: true, analytics: false, marketing: false });
        modal.style.display = 'none';
        showSecurityToast('🛡️ Guardado: Solo cookies técnicas esenciales activadas.');
      });
    }

    // Botón Cerrar X
    if (btnCloseX) {
      btnCloseX.addEventListener('click', function () {
        modal.style.display = 'none';
      });
    }

    // Botón flotante para reabrir en grande
    if (trigger) {
      trigger.addEventListener('click', function () {
        modal.style.display = 'flex';
      });
    }

    // Captura de Contacto / Correo del Visitante
    if (leadBtn && leadInput) {
      leadBtn.addEventListener('click', function (e) {
        e.preventDefault();
        submitLeadContact();
      });
      leadInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitLeadContact();
        }
      });
    }

    function submitLeadContact() {
      var val = (leadInput.value || '').trim();
      if (!val || val.length < 4) {
        leadMsg.style.display = 'block';
        leadMsg.style.color = '#f87171';
        leadMsg.textContent = '⚠️ Ingresa un correo electrónico o WhatsApp válido.';
        return;
      }

      leadBtn.disabled = true;
      leadBtn.style.opacity = '0.6';
      leadBtn.innerHTML = 'Enviando...';

      fetch('/api/visitor-contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contacto: val,
          nombre: 'Visitante AuraFlow',
          fuente: 'Ventana en Grande de Privacidad & Cookies',
          interes: 'Consultoría y Novedades Tecnológicas'
        })
      })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        leadBtn.disabled = false;
        leadBtn.style.opacity = '1';
        leadBtn.innerHTML = '¡Listo! ✅';
        leadMsg.style.display = 'block';
        if (data.ok) {
          leadMsg.style.color = '#38bdf8';
          leadMsg.textContent = '🎉 ¡Gracias! Hemos registrado tu contacto. Te escribiremos pronto.';
          leadInput.value = '';
          saveConsent('lead_subscriber', { essential: true, analytics: true, marketing: true });
          setTimeout(function () {
            if (modal) modal.style.display = 'none';
          }, 3000);
        } else {
          leadMsg.style.color = '#f87171';
          leadMsg.textContent = data.error || 'No se pudo registrar. Intenta de nuevo.';
        }
      })
      .catch(function () {
        leadBtn.disabled = false;
        leadBtn.style.opacity = '1';
        leadBtn.innerHTML = 'Conectar 🚀';
        leadMsg.style.display = 'block';
        leadMsg.style.color = '#f87171';
        leadMsg.textContent = 'Hubo un error de conexión. Intenta de nuevo.';
      });
    }

    // Verificar si ya dio consentimiento
    var stored = getStoredConsent();
    if (stored) {
      applyCookiePreferences(stored.preferences);
      modal.style.display = 'none';
    } else {
      // Mostrar EN GRANDE directamente al iniciar / entrar
      modal.style.display = 'flex';
    }
  }

  /* ==========================================================================
     3. INICIALIZACIÓN AUTOMÁTICA
     ========================================================================== */
  function boot() {
    initSourceCodeProtection();
    createBigCookieModal();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
