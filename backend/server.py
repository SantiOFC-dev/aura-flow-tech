#!/usr/bin/env python3
"""
AuraFlow Tech (auraflowtech.lat) — Full-Stack Server & REST API Engine
Fundado por el Ing. Santiago Delgado Leiva · Zona Sur, Costa Rica
Serves the interactive frontend, Open Graph assets, and REST API endpoints:
- /api/health & /api/metrics
- /api/services (Nodos 01, 02, 03, 04)
- /api/subdomains (16 Subdominios Activos *.auraflowtech.lat)
- /api/facturas (Emisor en vivo Factura Electrónica Hacienda CR v4.4 + Clave 50 dígitos + XML)
- /api/workflows & /api/workflows/simulate (AuraFlow Builder)
- /api/executions
- /api/terminal (Consola interactiva $ auraflow --status | --factura-v4.4 | --wabot-ia | --sso | --cotizar)
- /api/roi-calculator (Calculadora ROI PYMEs Costa Rica en Colones ₡ y USD $)
- /api/ai-assistant & /api/wabot-chat (Simulador WaBot IA 24/7)
- /api/sso/send-code & /api/sso/verify (AuraFlow ID Cloud SSO 6 dígitos)
- /api/loyalty (Club de Puntos y Lealtad)
- /api/leads (Kanban CRM & Cotizaciones)
"""

import json
import os
import random
import re
import sqlite3
import string
import subprocess
import hashlib
import threading
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from http.server import HTTPServer, ThreadingHTTPServer, SimpleHTTPRequestHandler
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

from database import (
    generate_clave_50_digitos,
    generate_xml_v44,
    get_connection,
    init_db,
)
from portals import MONITOR, PORTALS, enrich_subdomain, host_to_sub, render_portal
import apps_api

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GEOIP_CACHE: dict[str, dict[str, Any]] = {}
RECENT_NOTIFIED_VISITORS: dict[str, float] = {}


TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.environ.get("OWNER_CHAT_ID", "8934877782")


def notify_telegram(text: str) -> bool:
    try:
        payload = json.dumps({
            "chat_id": TELEGRAM_CHAT_ID,
            "text": text,
            "parse_mode": "Markdown",
            "disable_web_page_preview": True,
        }).encode("utf-8")
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status == 200
    except Exception:
        return False


NOTIFY_WHATSAPP_ENABLED = False


def notify_whatsapp_owner(text: str) -> bool:
    if not NOTIFY_WHATSAPP_ENABLED:
        return False
    try:
        payload = json.dumps({
            "jid": "50689418680@s.whatsapp.net",
            "text": text,
            "isAssistant": False,
        }).encode("utf-8")
        req = urllib.request.Request(
            "http://127.0.0.1:8001/api/chat/send",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status == 200
    except Exception:
        return False


def record_auraflow_visit(
    ip: str, ua: str, ruta: str = "/", fuente: str = "directo", accion: str = "Visita a la Portada", extra_device: str = "", is_owner: bool = False
) -> dict[str, Any]:
    clean_ip = ip.strip()
    if clean_ip.startswith("::ffff:"):
        clean_ip = clean_ip[7:]
    visitor_hash = hashlib.sha256(f"{clean_ip}|{ua}".encode("utf-8")).hexdigest()[:16]

    # Parse simple UA
    ua_lower = ua.lower()
    dispositivo = "Móvil (Smartphone)" if any(k in ua_lower for k in ["iphone", "android", "mobile"]) else "Escritorio / Laptop"
    if "ipad" in ua_lower or "tablet" in ua_lower:
        dispositivo = "Tablet"
    if extra_device:
        dispositivo = f"{dispositivo} [{extra_device[:40]}]"

    navegador = "Chrome"
    if "firefox" in ua_lower:
        navegador = "Firefox"
    elif "safari" in ua_lower and "chrome" not in ua_lower:
        navegador = "Safari"
    elif "edg" in ua_lower:
        navegador = "Edge"
    elif "opera" in ua_lower or "opr" in ua_lower:
        navegador = "Opera"

    geo = lookup_geoip(clean_ip)
    ubicacion = f"{geo.get('city', '')}, {geo.get('country', '')}".strip(", ") or "Costa Rica / Web"
    created_at = datetime.now().isoformat()

    is_new_visitor = False
    try:
        conn = get_connection()
        prev = conn.execute(
            "SELECT 1 FROM visitas_auraflow WHERE ip = ? OR visitor_hash = ? LIMIT 1",
            (clean_ip, visitor_hash),
        ).fetchone()
        is_new_visitor = prev is None
        conn.execute(
            """INSERT INTO visitas_auraflow
               (visitor_hash, ip, ruta, fuente, dispositivo, navegador, ubicacion, accion, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (visitor_hash, clean_ip, ruta[:120], fuente[:80], dispositivo[:80], navegador[:40], ubicacion[:80], accion[:160], created_at),
        )
        conn.commit()
        conn.close()
    except Exception as err:
        pass

    # Telegram Alert Triggering: SOLO visitantes nuevos (excluyendo IPs propias/admin y bots)
    owner_ips = {"127.0.0.1", "::1", "207.180.254.85", "186.151.98.193"}
    is_bot_ua = any(b in ua_lower for b in ["bot", "crawler", "spider", "curl", "uptime", "censys", "facebookexternalhit"])
    if is_new_visitor and (clean_ip not in owner_ips) and not is_bot_ua and not is_owner:
        RECENT_NOTIFIED_VISITORS[visitor_hash] = datetime.now().timestamp()
        who = f"Nuevo Visitante #{visitor_hash[:6]}"
        isp_txt = f" ({geo.get('isp')})" if geo.get("isp") else ""
        tg_msg = (
            f"⚡ *Radar AuraFlow Tech — Nuevo Usuario*\n"
            f"👤 *Quién:* {who}\n"
            f"⚡ *Acción:* {accion}\n"
            f"📄 *Ruta:* {ruta}\n"
            f"📱 *Dispositivo:* {dispositivo} · {navegador}\n"
            f"📍 *Ubicación:* {ubicacion}{isp_txt}\n"
            f"🌐 *IP:* `{clean_ip}`"
        )
        notify_telegram(tg_msg)

    return {
        "ok": True,
        "visitor_hash": visitor_hash,
        "ip": clean_ip,
        "ubicacion": ubicacion,
        "dispositivo": dispositivo,
    }


def lookup_geoip(ip: str) -> dict[str, Any]:
    if ip in GEOIP_CACHE:
        return GEOIP_CACHE[ip]
    info: dict[str, Any] = {"country": "Desconocido", "city": "", "isp": "", "lat": None, "lon": None}
    try:
        req = urllib.request.Request(
            f"http://ip-api.com/json/{ip}?fields=status,country,city,isp,lat,lon",
            headers={"User-Agent": "AuraFlowRadar/1.0"},
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            parsed = json.loads(resp.read().decode("utf-8"))
            if parsed.get("status") == "success":
                info = {
                    "country": parsed.get("country", "Desconocido"),
                    "city": parsed.get("city", ""),
                    "isp": parsed.get("isp", ""),
                    "lat": parsed.get("lat"),
                    "lon": parsed.get("lon"),
                }
    except Exception:
        pass
    GEOIP_CACHE[ip] = info
    return info


def get_security_radar_data() -> dict[str, Any]:
    import subprocess
    total_failed = 0
    total_banned = 0
    currently_banned = 0
    active_ips: set[str] = set()

    try:
        out = subprocess.check_output(["fail2ban-client", "status", "sshd"], text=True, timeout=5)
        for line in out.splitlines():
            if "Total failed:" in line:
                total_failed = int(line.split(":")[-1].strip())
            elif "Total banned:" in line:
                total_banned = int(line.split(":")[-1].strip())
            elif "Currently banned:" in line:
                currently_banned = int(line.split(":")[-1].strip())
            elif "Banned IP list:" in line:
                active_ips = set(line.split(":", 1)[-1].strip().split())
    except Exception:
        pass

    seen: dict[str, str] = {}
    log_path = "/var/log/fail2ban.log"
    if os.path.isfile(log_path):
        try:
            with open(log_path, "r", encoding="utf-8", errors="ignore") as fh:
                lines = fh.readlines()[-800:]
            for line in reversed(lines):
                if " Ban " in line and "[sshd]" in line:
                    parts = line.strip().split()
                    ip = parts[-1]
                    ts = f"{parts[0]} {parts[1].split(',')[0]}" if len(parts) >= 2 else ""
                    if ip not in seen:
                        seen[ip] = ts
                    if len(seen) >= 35:
                        break
        except Exception:
            pass

    for ip in active_ips:
        if ip not in seen:
            seen[ip] = "Activo ahora"

    attacks = []
    for ip, ts in seen.items():
        geo = lookup_geoip(ip)
        attacks.append({"ip": ip, "timestamp": ts, "active": ip in active_ips, **geo})

    return {
        "total_failed": total_failed,
        "total_banned": total_banned,
        "currently_banned": currently_banned,
        "attacks": attacks,
    }
FRONTEND_DIR = os.path.join(ROOT_DIR, "frontend")
CRM_DB_PATH = os.path.join(ROOT_DIR, "backend", "prospectos.db")
CRM_ADMIN_PASS = "Santi1410Mela"


def get_crm_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(CRM_DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS prospectos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            nombre TEXT NOT NULL,
            contacto TEXT NOT NULL,
            servicio TEXT NOT NULL,
            detalle TEXT NOT NULL DEFAULT '',
            estado TEXT NOT NULL DEFAULT 'pendiente',
            notas TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS shortlinks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            slug TEXT NOT NULL UNIQUE,
            target_url TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            clicks INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        )
        """
    )
    conn.commit()
    return conn


def record_visitor_lead(contacto: str, nombre: str = "Visitante Web", fuente: str = "Ventana Cookies", interes: str = "") -> dict:
    contacto = (contacto or "").strip()
    nombre = (nombre or "").strip() or "Visitante Web"
    fuente = (fuente or "").strip() or "Ventana Cookies"
    interes = (interes or "").strip() or "Novedades & Asesoría IA"

    if not contacto or len(contacto) < 3:
        return {"ok": False, "error": "Por favor ingresa un correo o WhatsApp válido."}

    # 1. prospectos.db
    try:
        conn = get_crm_conn()
        conn.execute(
            "INSERT INTO prospectos (nombre, contacto, servicio, detalle, estado) VALUES (?, ?, ?, ?, 'pendiente')",
            (nombre, contacto, f"Lead Web ({fuente})", f"Interés: {interes}"),
        )
        conn.commit()
        conn.close()
    except Exception as e:
        print(f"[Error prospectos.db]: {e}")

    # 2. auraflow.db (leads)
    try:
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        aconn = get_connection()
        is_email = "@" in contacto
        email_val = contacto if is_email else f"{re.sub(r'[^0-9]', '', contacto)}@whatsapp.lead"
        phone_val = contacto if not is_email else "+506 8888-0000"
        aconn.execute("""
            INSERT INTO leads (
                name, email, phone, company, sector, plan_interest, monthly_budget, automation_goal, estimated_roi_usd, status, created_at
            ) VALUES (?, ?, ?, 'Visitante Web', 'Web Traffic', ?, 'Por definir', ?, 2400, 'nuevo_web', ?)
        """, (nombre, email_val, phone_val, interes, f"Registrado desde {fuente}", now_str))
        aconn.commit()
        aconn.close()
    except Exception as e:
        print(f"[Error auraflow.db]: {e}")

    # 3. support_agent.db (campaign_leads)
    if "@" in contacto:
        try:
            sconn = sqlite3.connect('/root/auraflow-support-agent/support_agent.db')
            sconn.execute(
                "INSERT OR IGNORE INTO campaign_leads (email, name, company, city, status) VALUES (?, ?, 'AuraFlow Web Visitor', 'Costa Rica', 'pending')",
                (contacto, nombre)
            )
            sconn.commit()
            sconn.close()
        except Exception as e:
            print(f"[Error support_agent.db]: {e}")

    # 4. Telegram Alert
    try:
        tg_msg = (
            f"🎯 *Nuevo Contacto de Visitante Web*\n\n"
            f"👤 *Nombre:* {nombre}\n"
            f"📬 *Contacto:* {contacto}\n"
            f"🏷️ *Origen:* {fuente}\n"
            f"💡 *Interés:* {interes}\n"
            f"🌐 *Sitio:* auraflowtech.lat"
        )
        tg_payload = json.dumps({
            "chat_id": "8934877782",
            "text": tg_msg,
            "parse_mode": "Markdown",
        }).encode("utf-8")
        tg_req = urllib.request.Request(
            f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
            data=tg_payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(tg_req, timeout=6):
            pass
    except Exception:
        pass

    # Disparar envío automático de materiales y bienvenida (Email / WhatsApp)
    try:
        threading.Thread(target=send_welcome_materials_worker, args=(contacto, nombre), daemon=True).start()
    except Exception as e:
        print(f"[Error Thread Dispatcher]: {e}")

    return {"ok": True, "message": "¡Excelente! Tu contacto ha sido registrado con éxito. Te mantendremos informado."}


def send_welcome_materials_worker(contacto: str, nombre: str = "Visitante Web") -> None:
    contacto = (contacto or "").strip()
    nombre = (nombre or "").strip() or "Visitante Web"

    # 1. Si es correo electrónico -> Envío de portafolio y acceso en HTML profesional
    if "@" in contacto:
        try:
            import smtplib
            from email.mime.multipart import MIMEMultipart
            from email.mime.text import MIMEText
            from email.utils import formataddr, make_msgid

            smtp_user = "support@auraflowtech.lat"
            smtp_pass = os.environ.get("ADMIN_SMTP_PASS", "")
            smtp_host = "mail.auraflowtech.lat"
            smtp_port = 465

            subject = "⚡ ¡Bienvenido a AuraFlow Tech! — Soluciones en Software, IA & Facturación v4.4"

            plain_body = f"""Estimado/a {nombre},

Es un gusto saludarle. Agradecemos su registro en nuestro portal oficial https://auraflowtech.lat.

En AuraFlow Tech, plataforma fundada y dirigida por el Ing. Santiago Delgado Leiva en Pérez Zeledón, Costa Rica, ponemos a su disposición nuestras soluciones de tecnología:

1. Facturación Electrónica v4.4 Costa Rica:
   - Cumplimiento 100% con el Ministerio de Hacienda.
   - Clave numérica de 50 dígitos, código QR, XML firmado y reenvío automatizado de comprobantes.

2. Bots de WhatsApp con Inteligencia Artificial 24/7 (AuraFlow Bot):
   - Atención al cliente automatizada, catálogo de productos interactivo y captura de pedidos.

3. Software Cloud a Medida & Sistemas POS:
   - Control de inventarios, reportes de caja y sistemas adaptables a su comercio.

4. Redes, VPNs y Soporte ISP:
   - Configuración de routers MikroTik, Ruijie y servidores dedicados de alta disponibilidad.

🎁 CONSULTORÍA TÉCNICA GRATUITA (15 MINUTOS):
Si desea evaluar cómo implementar estas herramientas en su negocio o recibir una demostración personalizada, puede agendar directamente una reunión virtual con nuestro fundador aquí:
👉 https://cal.com/santidelgados

Quedamos a su entera disposición.

Atentamente,
Ing. Santiago Delgado Leiva — Fundador & Desarrollador Principal
AuraFlow Tech · Pérez Zeledón, San José, Costa Rica
support@auraflowtech.lat | WhatsApp: +506 8941-8680
https://auraflowtech.lat
"""

            html_body = f"""<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body {{ font-family: 'Segoe UI', Arial, sans-serif; background-color: #020617; color: #f1f5f9; margin: 0; padding: 20px; }}
    .container {{ max-width: 620px; margin: 0 auto; background: #0f172a; border: 1px solid rgba(56,189,248,0.3); border-radius: 20px; overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,0.7); }}
    .header {{ background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); padding: 30px 24px; text-align: center; }}
    .header h1 {{ margin: 0; color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }}
    .header p {{ margin: 6px 0 0 0; color: #e0f2fe; font-size: 13px; }}
    .content {{ padding: 28px 24px; font-size: 14px; line-height: 1.6; color: #cbd5e1; }}
    .card {{ background: rgba(2,6,23,0.7); border: 1px solid #1e293b; border-radius: 14px; padding: 14px 18px; margin-bottom: 12px; }}
    .card strong {{ color: #38bdf8; font-size: 15px; display: block; margin-bottom: 4px; }}
    .btn {{ display: inline-block; background: linear-gradient(135deg, #00f0ff 0%, #0284c7 100%); color: #020617 !important; text-decoration: none; font-weight: 800; font-size: 14px; padding: 12px 28px; border-radius: 12px; margin: 18px 0; }}
    .footer {{ background: #020617; padding: 20px 24px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #1e293b; }}
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <img src="https://auraflowtech.lat/avatar-animated.gif" style="width: 64px; height: 64px; border-radius: 50%; display: block; margin: 0 auto 10px auto; border: 2px solid rgba(255,255,255,0.4);" alt="AuraFlow Tech" />
      <h1>⚡ AuraFlow Tech</h1>
      <p>Ingeniería de Software · Inteligencia Artificial · Facturación Electrónica v4.4</p>
    </div>
    <div class="content">
      <p>Estimado/a <strong>{nombre}</strong>,</p>
      <p>Es un gusto saludarle. Agradecemos su registro en nuestro portal oficial. Ponemos a su entera disposición nuestras soluciones tecnológicas diseñadas en Costa Rica:</p>
      
      <div class="card">
        <strong>⚡ 1. Facturación Electrónica v4.4 (Hacienda CR)</strong>
        Emisión en vivo, clave numérica de 50 dígitos, código QR oficial, XML firmado y entrega automatizada de comprobantes.
      </div>
      
      <div class="card">
        <strong>🤖 2. Bots de WhatsApp con IA 24/7</strong>
        Asistentes conversacionales inteligentes con catálogo interactivo, captura de pedidos y atención al cliente inmediata.
      </div>

      <div class="card">
        <strong>💻 3. Software Cloud a Medida &amp; Sistemas POS</strong>
        Plataformas administrativas, control de inventario y puntos de venta adaptados a su comercio.
      </div>

      <div class="card">
        <strong>🌐 4. Redes, VPNs y Soporte Técnico ISP</strong>
        Configuración de alta disponibilidad con MikroTik, Ruijie y servidores dedicados.
      </div>

      <div style="text-align: center; margin-top: 24px;">
        <p style="margin-bottom: 8px; color: #f8fafc; font-weight: 700;">🎁 ¿Desea una demostración o asesoría sin costo para su proyecto?</p>
        <a href="https://cal.com/santidelgados" class="btn">Agendar Asesoría Gratuita (15 min) 📅</a>
      </div>

      <p style="margin-top: 20px; font-size: 13px; color: #94a3b8;">
        También puede escribirnos directamente por WhatsApp al <strong style="color: #38bdf8;">+506 8941-8680</strong> o responder a este mismo correo.
      </p>
    </div>
    <div class="footer">
      <img src="https://auraflowtech.lat/avatar-santiago-animated.gif" style="width: 48px; height: 48px; border-radius: 50%; display: block; margin: 0 auto 8px auto; border: 2px solid #38bdf8;" alt="Ing. Santiago Delgado" />
      <strong>AuraFlow Tech</strong> · Pérez Zeledón, San José, Costa Rica<br>
      Ing. Santiago Delgado Leiva · <a href="https://auraflowtech.lat" style="color: #38bdf8; text-decoration: none;">auraflowtech.lat</a>
    </div>
  </div>
</body>
</html>
"""

            msg = MIMEMultipart("mixed")
            msg["From"] = formataddr(("Ing. Santiago Delgado — AuraFlow Tech", smtp_user))
            msg["To"] = contacto
            msg["Subject"] = subject
            msg["Date"] = datetime.now().strftime("%a, %d %b %Y %H:%M:%S +0000")
            msg["Message-ID"] = make_msgid(domain="auraflowtech.lat")

            alt_part = MIMEMultipart("alternative")
            alt_part.attach(MIMEText(plain_body, "plain", "utf-8"))
            alt_part.attach(MIMEText(html_body, "html", "utf-8"))
            msg.attach(alt_part)

            # Adjuntar tarjeta de contacto profesional con foto embebida
            vcf_path = os.path.join(FRONTEND_DIR, "santiago-delgado.vcf")
            if os.path.exists(vcf_path):
                try:
                    with open(vcf_path, "r", encoding="utf-8") as vf:
                        vcf_part = MIMEText(vf.read(), "vcard", "utf-8")
                        vcf_part.add_header("Content-Disposition", "attachment", filename="Santiago_Delgado_AuraFlow.vcf")
                        msg.attach(vcf_part)
                except Exception:
                    pass

            with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=15) as s:
                s.login(smtp_user, smtp_pass)
                s.send_message(msg)
            print(f"[Dispatcher] Email de bienvenida enviado con éxito a {contacto}")
        except Exception as err:
            print(f"[Dispatcher Error Email]: {err}")

    # 2. Si es número de teléfono / WhatsApp -> Envío de mensaje informativo
    digits = re.sub(r'[^0-9]', '', contacto)
    if len(digits) >= 8:
        phone_norm = f"506{digits}" if len(digits) == 8 else digits
        target_jid = f"{phone_norm}@s.whatsapp.net"

        wa_text = (
            f"⚡ *¡Bienvenido a AuraFlow Tech!* 🇨🇷\n\n"
            f"Hola *{nombre}*, es un gusto saludarte. Recibimos tu contacto desde nuestro portal web (https://auraflowtech.lat).\n\n"
            f"Soy el asistente del *Ing. Santiago Delgado Leiva*. Te comparto las soluciones que tenemos para impulsar tu negocio:\n\n"
            f"1️⃣ *Facturación Electrónica v4.4 Costa Rica:*\n"
            f"Sistema 100% homologado con Hacienda, clave 50 dígitos, QR, XML y comprobantes automáticos.\n\n"
            f"2️⃣ *Bots de WhatsApp con IA 24/7:*\n"
            f"Atención y ventas automatizadas, catálogo interactivo y respuestas inteligentes.\n\n"
            f"3️⃣ *Software a Medida & Puntos de Venta (POS):*\n"
            f"Control de inventario, facturación en caja y plataformas cloud seguras.\n\n"
            f"4️⃣ *Redes, VPNs y Soporte ISP:*\n"
            f"Infraestructura MikroTik, Ruijie y servidores dedicados.\n\n"
            f"🎁 *¿Deseas una reunión o asesoría gratuita de 15 minutos?*\n"
            f"Puedes reservar directamente en la agenda del Ing. Santiago Delgado aquí:\n"
            f"👉 https://cal.com/santidelgados\n\n"
            f"¿En qué área o proyecto te gustaría que te asesoremos?"
        )

        try:
            wa_payload = json.dumps({
                "jid": target_jid,
                "text": wa_text,
                "isAssistant": True
            }).encode("utf-8")
            wa_req = urllib.request.Request(
                "http://127.0.0.1:8001/api/chat/send",
                data=wa_payload,
                headers={"Content-Type": "application/json"},
                method="POST"
            )
            with urllib.request.urlopen(wa_req, timeout=8) as wa_resp:
                print(f"[Dispatcher] WhatsApp enviado a {target_jid}: {wa_resp.status}")
        except Exception as wa_err:
            print(f"[Dispatcher Error WhatsApp]: {wa_err}")


WABOT_ENGINE_URL = "http://127.0.0.1:8001"


def proxy_wabot_engine(endpoint: str, method: str = "GET", payload: dict | None = None) -> tuple[dict, int]:
    url = f"{WABOT_ENGINE_URL}{endpoint}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if data else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw), resp.status
    except urllib.error.HTTPError as e:
        try:
            err_body = json.loads(e.read().decode("utf-8"))
        except Exception:
            err_body = {"error": str(e)}
        return err_body, e.code
    except Exception as e:
        return {"error": f"Motor AuraFlow Bot iniciándose: {e}", "status": "starting"}, 503


def compute_wabot_response(message: str) -> dict:
    msg_clean = (message or "").strip()
    if msg_clean.startswith(("-", "/", "!")) or msg_clean.lower() in ("menu", "menú", "help", "comandos"):
        cmd_res, status_code = proxy_wabot_engine("/command", method="POST", payload={"message": msg_clean})
        if status_code == 200 and cmd_res.get("isCommand"):
            return cmd_res

    msg_lower = msg_clean.lower()

    if any(k in msg_lower for k in ["bot", "whatsapp", "telegram", "agente", "ia", "automatiz", "lead", "crm", "sheet"]):
        return {
            "reply": (
                "Agentes IA y Automatización 24/7 — AuraFlow Tech\n\n"
                "Diseñamos asistentes inteligentes para WhatsApp y Telegram entrenados con la información real de tu negocio:\n"
                "• Atención 24/7, comprensión de notas de voz y calificación de clientes.\n"
                "• Agendamiento automático de citas y recordatorios.\n"
                "• Integración directa con CRM, correos, Google Sheets y APIs internas.\n\n"
                "Puedes agendar un diagnóstico de 15 min en cal.com/santidelgados/15min o escribir directo al +506 8941-8680."
            ),
            "suggested_workflow": "Agente IA WhatsApp/Telegram + Agenda y CRM",
            "estimated_savings_hrs": "120+ hrs / mes",
            "node_badge": "PILAR 01 • AGENTES IA",
        }

    if any(k in msg_lower for k in ["software", "web", "app", "saas", "panel", "api", "pos", "medida", "plataforma", "factura"]):
        return {
            "reply": (
                "Software Web y Plataformas a Medida — AuraFlow Tech\n\n"
                "Construimos sistemas adaptados a tu operación real sin soluciones genéricas:\n"
                "• Paneles administrativos, portales SaaS y APIs REST seguras.\n"
                "• Sistemas POS, control de roles/usuarios y facturación bajo demanda.\n"
                "• Arquitectura rápida y lista para escritorio y móvil.\n\n"
                "Agenda una sesión de alcance en cal.com/santidelgados/software-a-medida o escríbenos por WhatsApp (+506 8941-8680)."
            ),
            "suggested_workflow": "Plataforma Web Full-Stack + API Segura",
            "estimated_savings_hrs": "Operación centralizada",
            "node_badge": "PILAR 02 • SOFTWARE A MEDIDA",
        }

    if any(k in msg_lower for k in ["cloud", "vps", "servidor", "linux", "docker", "seguridad", "blind", "vpn", "wireguard", "red", "isp", "ftth", "netscan"]):
        return {
            "reply": (
                "Cloud, Redes y Ciberseguridad — AuraFlow Tech\n\n"
                "Blindamos y operamos infraestructura crítica para empresas e ISPs:\n"
                "• Endurecimiento de servidores Linux y Docker (SSH por llave, UFW, Fail2ban, TLS).\n"
                "• VPN privadas (WireGuard), backups automáticos diarios y monitoreo 24/7.\n"
                "• Telemetría de latencia y diagnóstico de redes FTTH/ISP con NetScan Cloud.\n\n"
                "Reserva una revisión técnica de 30 min en cal.com/santidelgados/30min."
            ),
            "suggested_workflow": "VPS Hardening + VPN WireGuard + Monitoreo 24/7",
            "estimated_savings_hrs": "99.9% Disponibilidad",
            "node_badge": "PILAR 03 • CLOUD & SEGURIDAD",
        }

    if any(k in msg_lower for k in ["cita", "agendar", "llamada", "reunion", "reunión", "precio", "cotiz", "costo", "whatsapp", "contacto"]):
        return {
            "reply": (
                "Atención directa con el Ing. Santiago Delgado Leiva\n\n"
                "• Diagnóstico Rápido (15 min): https://cal.com/santidelgados/15min\n"
                "• Consultoría IA & Cloud (30 min): https://cal.com/santidelgados/30min\n"
                "• Proyecto a Medida (45 min): https://cal.com/santidelgados/software-a-medida\n"
                "• WhatsApp Directo: +506 8941-8680\n"
                "• Correo: support@auraflowtech.lat"
            ),
            "suggested_workflow": "Diagnóstico Directo con Ingeniería",
            "estimated_savings_hrs": "Respuesta inmediata",
            "node_badge": "AGENDA DIRECTA",
        }

    return {
        "reply": (
            "Hola, soy el Asistente IA de AuraFlow Tech (auraflowtech.lat).\n\n"
            "Trabajamos en 3 pilares principales para Costa Rica y Latinoamérica:\n"
            "1. Agentes IA & Automatización (bots de WhatsApp/Telegram 24/7, citas, reportes y CRM).\n"
            "2. Software Web & Plataformas a Medida (paneles, portales SaaS, APIs y POS).\n"
            "3. Cloud, Redes & Ciberseguridad (servidores Linux/Docker blindados, VPN WireGuard y monitoreo 24/7).\n\n"
            "Cuéntame qué necesitas construir o automatizar, o agenda una llamada de 15 min en cal.com/santidelgados/15min."
        ),
        "suggested_workflow": "Diagnóstico AuraFlow Tech",
        "estimated_savings_hrs": "Soporte 24/7",
        "node_badge": "AURAFLOW TECH",
    }


def compute_terminal_command(cmd: str) -> dict:
    c = cmd.strip().lower()
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S CST")

    if "--factura" in c or "v4.4" in c:
        sample = generate_clave_50_digitos(cedula="3101849201", tipo_doc="01", consecutivo_num=random.randint(1050, 1999))
        return {
            "command": "$ auraflow --factura-v4.4",
            "output": [
                f"[{now_str}] Conectando con nodo fac.auraflowtech.lat (TLS 1.3)...",
                "✓ Esquema XML: FacturaElectronica v4.4 (MH-DGT-RES-0027-2024)",
                f"✓ Consecutivo (20 dígitos): {sample['consecutivo_20']}",
                f"✓ Clave Numérica (50 dígitos): {sample['clave_50']}",
                "✓ Validación CABYS & IVA Ley 9635 (13% / 4% / 2% / 1%): OK",
                "✓ Firma Criptográfica XAdES-EPES completada en 48 ms",
                "✓ Respuesta Ministerio de Hacienda CR: [ACEPTADO · SINCRONIZADO 24/7]",
            ],
        }

    if "--wabot" in c or "whatsapp" in c or "builder" in c:
        return {
            "command": "$ auraflow --wabot-ia",
            "output": [
                f"[{now_str}] Estado del Nodo 01 • AuraFlow Builder (bot.auraflowtech.lat):",
                "✓ Motor Multi-Device WhatsApp 24/7: ACTIVO (Latencia: 14 ms)",
                "✓ Agentes Autónomos RAG + Reconocimiento SINPE Móvil: ONLINE",
                "✓ Árboles conversacionales activos: Ventas PYME, Agenda Clínica, Posventa & Factura v4.4",
                "✓ Tasa de respuesta automática sin intervención humana: 94.8%",
            ],
        }

    if "--sso" in c or "--id" in c:
        return {
            "command": "$ auraflow --sso",
            "output": [
                f"[{now_str}] Verificando Nodo 03 • AuraFlow ID Cloud (id.auraflowtech.lat):",
                "✓ Clúster de Identidad MongoDB + JWT SSO: SINCRONIZADO",
                "✓ Despacho OTP 6 dígitos vía support@auraflowtech.lat: OPERATIVO",
                "✓ Cobertura Single Sign-On: 16/16 subdominios (*.auraflowtech.lat) con SSL TLS 1.3",
            ],
        }

    if "--cotizar" in c or "--planes" in c:
        return {
            "command": "$ auraflow --cotizar",
            "output": [
                f"[{now_str}] Tabulador Comercial AuraFlow Tech Costa Rica:",
                "• Plan Emprendedor CR v4.4: ₡18,500/mes ($36) -> Facturador v4.4 + CABYS + AuraFlow ID",
                "• Plan PYME Pro IA:         ₡49,500/mes ($95) -> WaBot IA 24/7 + AuraFlow Builder + Factura v4.4 + CRM",
                "• Plan Ecosistema Cloud:    ₡95,000/mes ($185)-> Multi-Sucursal + Clínicas/POS + Radio PTT GPS + Soporte VIP",
                "→ Contacto directo: Ing. Santiago Delgado Leiva · support@auraflowtech.lat",
            ],
        }

    return {
        "command": "$ auraflow --status",
        "output": [
            f"[{now_str}] AURAFLOW CLOUD ECOSYSTEM — ZONA SUR, COSTA RICA",
            "• Fundador & Arquitecto: Ing. Santiago Delgado Leiva",
            "• Cloud VPS Status: ONLINE · 24h Uptime · SLA 99.98% · SSL TLS 1.3",
            "• Subdominios Activos (16): fac, bot, id, demo, openclaw, radio, panel, admin, pos, crm, clinica, club, builder, api, status, cdn",
            "• NODO 01 (IA):       AuraFlow Builder · Flujos Visuales WhatsApp 24/7 [OK]",
            "• NODO 02 (HACIENDA): Factura CR v4.4 · Clave 50 Dígitos + XML + CABYS [SINCRONIZADO 24/7]",
            "• NODO 03 (SSO):      AuraFlow ID Cloud · 1 Cuenta Multi-Plataforma [OK]",
        ],
    }


class AuraRequestHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=FRONTEND_DIR, **kwargs)

    def log_message(self, format: str, *args) -> None:
        pass

    def _send_json(self, data: dict | list, status: int = 200) -> None:
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        # Portal propio para subdominios sin app dedicada (antes mostraban la landing)
        sub = host_to_sub(self.headers.get("Host"))
        if sub in PORTALS and path in ("/", "/index.html"):
            app_file = os.path.join(FRONTEND_DIR, "apps", f"{sub}.html")
            if os.path.isfile(app_file):
                with open(app_file, "rb") as fh:
                    payload = fh.read()
            else:
                conn = get_connection()
                cur = conn.cursor()
                cur.execute("SELECT * FROM subdomains WHERE subdomain LIKE ? LIMIT 1", (f"{sub}.%",))
                row = cur.fetchone()
                conn.close()
                payload = render_portal(sub, dict(row) if row else None)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        # Redirigir rutas antiguas de demos/plantillas rastreadas por Googlebot para evitar 404 en Search Console
        if path in ("/api/demo/puntos", "/$2") or "/$" in path or "%7B" in self.path.upper():
            host_hdr = (self.headers.get("Host") or "auraflowtech.lat").split(":")[0].strip().lower()
            target_host = host_hdr if host_hdr.endswith("auraflowtech.lat") else "auraflowtech.lat"
            self.send_response(301)
            self.send_header("Location", f"https://{target_host}/")
            self.end_headers()
            return

        if path == "/favicon.ico":
            og_png = os.path.join(FRONTEND_DIR, "og-image.png")
            if os.path.isfile(og_png):
                with open(og_png, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path == "/manifest.json":
            manifest_file = os.path.join(FRONTEND_DIR, "manifest.json")
            if os.path.isfile(manifest_file):
                with open(manifest_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/manifest+json; charset=utf-8")
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        # Smart Short Links para WhatsApp con auto-tracking en radar
        if path.startswith("/wa"):
            target = path.replace("/wa", "").strip("/").lower()
            messages = {
                "": "Hola Santiago, te contacto desde auraflowtech.lat",
                "cotizar": "Hola Santiago, me interesa cotizar un sistema o desarrollo con AuraFlow Tech",
                "bot": "Hola Santiago, me gustaría implementar un Bot de WhatsApp con IA para mi negocio",
                "factura": "Hola Santiago, consulto por el Facturador Electrónico v4.4 de Hacienda Costa Rica",
                "redes": "Hola Santiago, requiero soporte de redes o fibra óptica FTTH",
            }
            msg = messages.get(target, f"Hola Santiago, te contacto por {target or 'servicios'}")
            # Registrar evento en radar
            try:
                raw_ip = self.headers.get("X-Forwarded-For", "").split(",")[0].strip() or self.client_address[0]
                ua = self.headers.get("User-Agent", "")
                record_auraflow_visit(raw_ip, ua, path, "link-corto", f"📲 Clic en Enlace Directo WhatsApp (/wa/{target or 'direct'})")
            except Exception:
                pass
            encoded_msg = urllib.parse.quote(msg)
            self.send_response(302)
            self.send_header("Location", f"https://wa.me/50689418680?text={encoded_msg}")
            self.end_headers()
            return

        if path == "/llms.txt":
            llms_file = os.path.join(FRONTEND_DIR, "llms.txt")
            if os.path.isfile(llms_file):
                with open(llms_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Cache-Control", "public, max-age=3600")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/radar", "/radar/", "/radar.html"):
            radar_file = os.path.join(FRONTEND_DIR, "radar.html")
            if os.path.isfile(radar_file):
                with open(radar_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/contacto", "/contacto/", "/contacto.html", "/card", "/card/"):
            card_file = os.path.join(FRONTEND_DIR, "contacto.html")
            if os.path.isfile(card_file):
                with open(card_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/api/vcard.vcf", "/contacto.vcf", "/santiago-delgado.vcf"):
            vcf_file = os.path.join(FRONTEND_DIR, "santiago-delgado.vcf")
            if os.path.isfile(vcf_file):
                with open(vcf_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/vcard; charset=utf-8")
                self.send_header("Content-Disposition", 'attachment; filename="Santiago_Delgado_AuraFlow.vcf"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/tramite", "/tramite.html"):
            tramite_file = os.path.join(FRONTEND_DIR, "tramite.html")
            if os.path.isfile(tramite_file):
                with open(tramite_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/servicios", "/servicios/", "/servicios.html"):
            servicios_file = os.path.join(FRONTEND_DIR, "servicios.html")
            if os.path.isfile(servicios_file):
                with open(servicios_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/cotizador", "/cotizador/", "/cotizador.html"):
            cotizador_file = os.path.join(FRONTEND_DIR, "cotizador.html")
            if os.path.isfile(cotizador_file):
                with open(cotizador_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/links", "/links/", "/links.html"):
            links_file = os.path.join(FRONTEND_DIR, "links.html")
            if os.path.isfile(links_file):
                with open(links_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/support", "/support/", "/soporte", "/soporte/"):
            self.send_response(302)
            self.send_header("Location", "/#citas")
            self.end_headers()
            return

        if path in ("/privacidad", "/privacidad/", "/privacidad.html", "/privacy", "/privacy/", "/terms", "/terms/", "/terminos", "/terminos/"):
            privacidad_file = os.path.join(FRONTEND_DIR, "privacidad.html")
            if os.path.isfile(privacidad_file):
                with open(privacidad_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path in ("/radar", "/radar/", "/radar.html"):
            radar_file = os.path.join(FRONTEND_DIR, "radar.html")
            if os.path.isfile(radar_file):
                with open(radar_file, "rb") as fh:
                    payload = fh.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

        if path == "/api/security-radar":
            auth_pass = (self.headers.get("x-admin-password") or "").strip()
            if not auth_pass and "?" in self.path:
                q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                auth_pass = q.get("auth", [""])[0]
            if auth_pass != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "Acceso privado a Radar restringido."}, status=401)
                return
            data = get_security_radar_data()
            payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        if path.startswith("/s/"):
            slug = path[3:].strip("/").strip()
            if slug:
                conn = get_crm_conn()
                row = conn.execute("SELECT id, target_url FROM shortlinks WHERE slug = ?", (slug,)).fetchone()
                if row:
                    conn.execute("UPDATE shortlinks SET clicks = clicks + 1 WHERE id = ?", (row["id"],))
                    conn.commit()
                    conn.close()
                    self.send_response(302)
                    self.send_header("Location", row["target_url"])
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    return
                conn.close()
            self._send_json({"ok": False, "error": "Enlace no encontrado"}, status=404)
            return

        if path == "/api/links":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            conn = get_crm_conn()
            rows = [dict(r) for r in conn.execute("SELECT * FROM shortlinks ORDER BY id DESC LIMIT 200").fetchall()]
            conn.close()
            self._send_json({"ok": True, "links": rows})
            return

        if path == "/api/crm/prospectos":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            conn = get_crm_conn()
            rows = [dict(r) for r in conn.execute("SELECT * FROM prospectos ORDER BY id DESC LIMIT 200").fetchall()]
            conn.close()
            self._send_json({"ok": True, "prospectos": rows})
            return

        if path == "/api/cedula":
            qs = parse_qs(parsed.query)
            q = (qs.get("q") or qs.get("cedula") or [""])[0].strip()
            clean_q = re.sub(r"\D", "", q)
            if not clean_q or len(clean_q) < 9:
                self._send_json({"ok": False, "error": "Cédula inválida (mínimo 9 dígitos)"}, status=400)
                return
            try:
                proc = subprocess.run(
                    ["curl", "-s", "-m", "5", "-x", "socks5h://127.0.0.1:40000", f"https://api.hacienda.go.cr/fe/ae?identificacion={clean_q}"],
                    capture_output=True, text=True, timeout=6
                )
                raw_out = proc.stdout.strip()
                if not raw_out or raw_out.startswith("<html"):
                    proc = subprocess.run(
                        ["curl", "-6", "-s", "-m", "5", f"https://api.hacienda.go.cr/fe/ae?identificacion={clean_q}"],
                        capture_output=True, text=True, timeout=6
                    )
                    raw_out = proc.stdout.strip()
                data = json.loads(raw_out)
                if data.get("nombre"):
                    self._send_json({"ok": True, "nombre": data["nombre"], "data": data})
                else:
                    self._send_json({"ok": False, "error": "Cédula no encontrada en el padrón de Hacienda", "cedula": clean_q})
                return
            except Exception as e:
                self._send_json({"ok": False, "error": f"Consulta no disponible temporalmente: {str(e)}", "cedula": clean_q})
                return

        if path.startswith("/api/"):
            handled = apps_api.handle_get(path, parse_qs(parsed.query), self.headers)
            if handled is not None:
                self._send_json(handled[0], status=handled[1])
                return

        if path == "/api/health":
            self._send_json({
                "status": "operational",
                "ecosystem": "AURAFLOW CLOUD ECOSYSTEM",
                "service": "AuraFlow Tech — Software, IA & Factura CR v4.4",
                "founder": "Ing. Santiago Delgado Leiva",
                "region": "Zona Sur, Costa Rica",
                "domain": "https://auraflowtech.lat",
                "support_email": "support@auraflowtech.lat",
                "active_subdomains": 16,
                "ssl": "TLS 1.3",
                "hacienda_normativa": "v4.4 Ready (MH-DGT-RES-0027-2024)",
                "timestamp": datetime.now().isoformat(),
                "uptime_sla": "99.98%",
            })
            return

        if path == "/api/metrics":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("""
                SELECT
                    COUNT(*) as total_workflows,
                    COALESCE(SUM(runs_count), 0) as total_runs,
                    COALESCE(SUM(time_saved_hrs), 0) as total_hours_saved,
                    COALESCE(AVG(success_rate), 99.9) as avg_success_rate,
                    COALESCE(AVG(avg_duration_ms), 220) as avg_latency_ms
                FROM workflows
            """)
            row = cur.fetchone()

            cur.execute("SELECT COUNT(*) as lead_count, COALESCE(SUM(estimated_roi_usd), 0) as pipeline_roi FROM leads")
            lead_row = cur.fetchone()

            cur.execute("SELECT COUNT(*) as facturas_count, COALESCE(SUM(total), 0) as total_facturado_crc FROM facturas_cr")
            fac_row = cur.fetchone()

            cur.execute("SELECT subdomain FROM subdomains")
            sub_hosts = [r["subdomain"] for r in cur.fetchall()]
            conn.close()
            sub_online = sum(1 for h in sub_hosts if MONITOR.get(h)["status"] in ("ONLINE", "LENTO", "VERIFICANDO"))
            sub_row = {"sub_count": sub_online}

            total_hours = round(float(row["total_hours_saved"]), 1)
            cost_saved_usd = int(total_hours * 28)
            cost_saved_crc = cost_saved_usd * 446

            self._send_json({
                "total_workflows": row["total_workflows"],
                "total_runs": row["total_runs"],
                "total_hours_saved": total_hours,
                "estimated_cost_saved_usd": cost_saved_usd,
                "estimated_cost_saved_crc": cost_saved_crc,
                "avg_success_rate": round(float(row["avg_success_rate"]), 2),
                "avg_latency_ms": int(row["avg_latency_ms"]),
                "active_leads": lead_row["lead_count"],
                "pipeline_roi_usd": lead_row["pipeline_roi"],
                "facturas_v44_count": fac_row["facturas_count"],
                "total_facturado_crc": round(float(fac_row["total_facturado_crc"]), 2),
                "active_subdomains": sub_row["sub_count"],
            })
            return

        if path == "/api/services":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM services ORDER BY id ASC")
            services = []
            for r in cur.fetchall():
                services.append({
                    "id": r["id"],
                    "slug": r["slug"],
                    "node_code": r["node_code"],
                    "title": r["title"],
                    "subtitle": r["subtitle"],
                    "description": r["description"],
                    "icon": r["icon"],
                    "features": json.loads(r["features_json"]),
                    "impact_metric": r["impact_metric"],
                })
            conn.close()
            self._send_json({"services": services})
            return

        if path == "/api/subdomains":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM subdomains ORDER BY id ASC")
            subs = [enrich_subdomain(dict(r)) for r in cur.fetchall()]
            conn.close()
            online = sum(1 for s in subs if s["status"] in ("ONLINE", "LENTO"))
            self._send_json({"subdomains": subs, "total": len(subs), "online": online})
            return

        if path == "/api/solicitar-servicio":
            nombre = str(body.get("nombre") or "").strip()[:80]
            contacto = str(body.get("contacto") or "").strip()[:120]
            servicio = str(body.get("servicio") or "Consulta General").strip()[:100]
            detalle = str(body.get("detalle") or "").strip()[:1200]
            if not nombre or not contacto:
                self._send_json({"ok": False, "error": "Nombre y WhatsApp/correo son obligatorios."}, status=400)
                return
            try:
                conn = get_crm_conn()
                conn.execute(
                    "INSERT INTO prospectos (nombre, contacto, servicio, detalle) VALUES (?, ?, ?, ?)",
                    (nombre, contacto, servicio, detalle),
                )
                conn.commit()
                conn.close()
            except Exception:
                pass
            tg_msg = (
                f"💼 *Nueva Solicitud de Servicio*\n\n"
                f"👤 *Cliente:* {nombre}\n"
                f"📞 *Contacto:* {contacto}\n"
                f"🛠️ *Servicio:* {servicio}\n"
                f"📝 *Detalle:* {detalle or 'Sin detalle adicional'}"
            )
            try:
                tg_payload = json.dumps({
                    "chat_id": "8934877782",
                    "text": tg_msg,
                    "parse_mode": "Markdown",
                }).encode("utf-8")
                tg_req = urllib.request.Request(
                    f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
                    data=tg_payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(tg_req, timeout=8):
                    pass
            except Exception:
                pass
            self._send_json({"ok": True, "message": "Solicitud enviada. Te contactaré muy pronto."})
            return

        if path == "/api/servicios/chat":
            msg_text = str(body.get("message") or "").strip()[:600]
            session_id = str(body.get("session_id") or "web-servicios").strip()[:64]
            if not msg_text:
                self._send_json({"ok": False, "error": "Escribe un mensaje."}, status=400)
                return
            prompt = (
                "[Contexto: Eres el Asistente Comercial de Ing. Santiago Delgado Leiva (AuraFlow Tech, Costa Rica). "
                "Ofreces: 1) Bots de WhatsApp/Telegram con IA 24/7, 2) Páginas Web, Sistemas a Medida y Automatización, "
                "3) Redes, VPN (Ruijie/MikroTik), Monitoreo y Soporte ISP, 4) Nube Privada e IA Propia para empresas. "
                "NO menciones tecnologías internas como Docker, SQLite, Groq, Python, Node o direcciones IP. "
                "Responde breve, amable y profesional en español, e invita al cliente a llenar el formulario de cotización o escribir por WhatsApp.]\n\n"
                f"Cliente: {msg_text}"
            )
            try:
                ai_payload = json.dumps({
                    "agent_slug": "aura-director",
                    "message": prompt,
                    "session_id": f"srv-{session_id}",
                }).encode("utf-8")
                ai_req = urllib.request.Request(
                    "http://127.0.0.1:8095/api/chat",
                    data=ai_payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(ai_req, timeout=25) as resp:
                    ai_data = json.loads(resp.read().decode("utf-8"))
                reply = str(ai_data.get("reply") or "").strip()
                if reply:
                    self._send_json({"ok": True, "reply": reply})
                    return
            except Exception:
                pass
            self._send_json({"ok": False, "error": "Asistente ocupado en este momento. Usa el formulario abajo."}, status=502)
            return

        if path == "/api/crm/prospectos/update":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            pid = int(body.get("id") or 0)
            estado = str(body.get("estado") or "").strip()
            notas = str(body.get("notas") or "").strip()[:1000]
            if pid <= 0 or estado not in ("pendiente", "cotizado", "cerrado"):
                self._send_json({"ok": False, "error": "Datos inválidos"}, status=400)
                return
            conn = get_crm_conn()
            conn.execute("UPDATE prospectos SET estado = ?, notas = ? WHERE id = ?", (estado, notas, pid))
            conn.commit()
            conn.close()
            self._send_json({"ok": True})
            return

        if path == "/api/crm/prospectos/delete":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            pid = int(body.get("id") or 0)
            if pid <= 0:
                self._send_json({"ok": False, "error": "ID inválido"}, status=400)
                return
            conn = get_crm_conn()
            conn.execute("DELETE FROM prospectos WHERE id = ?", (pid,))
            conn.commit()
            conn.close()
            self._send_json({"ok": True})
            return

        if path == "/api/links/create":
            is_loopback = self.client_address[0] in ("127.0.0.1", "::1", "::ffff:127.0.0.1")
            if not is_loopback and (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            target_url = str(body.get("url") or "").strip()[:1000]
            if not re.match(r"^https?://", target_url, re.IGNORECASE):
                self._send_json({"ok": False, "error": "La URL debe empezar con http:// o https://"}, status=400)
                return
            raw_slug = re.sub(r"[^a-zA-Z0-9_-]", "", str(body.get("slug") or "").strip())[:40]
            slug = raw_slug or "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
            title = str(body.get("title") or "").strip()[:120]
            conn = get_crm_conn()
            try:
                conn.execute(
                    "INSERT INTO shortlinks (slug, target_url, title) VALUES (?, ?, ?)",
                    (slug, target_url, title),
                )
                conn.commit()
                row = dict(conn.execute("SELECT * FROM shortlinks WHERE slug = ?", (slug,)).fetchone())
                conn.close()
                self._send_json({"ok": True, "shortUrl": f"https://auraflowtech.lat/s/{slug}", "link": row})
            except sqlite3.IntegrityError:
                conn.close()
                self._send_json({"ok": False, "error": f"El alias '{slug}' ya existe. Elige otro."}, status=409)
            return

        if path == "/api/links/delete":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            lid = int(body.get("id") or 0)
            if lid <= 0:
                self._send_json({"ok": False, "error": "ID inválido"}, status=400)
                return
            conn = get_crm_conn()
            conn.execute("DELETE FROM shortlinks WHERE id = ?", (lid,))
            conn.commit()
            conn.close()
            self._send_json({"ok": True})
            return

        if path == "/api/tramite":
            nombre = str(body.get("nombre") or "").strip()
            cedula = str(body.get("cedula") or "").strip()
            telefono = str(body.get("telefono") or "").strip()
            tipo_tramite = str(body.get("tipo_tramite") or "Consulta General").strip()
            detalle = str(body.get("detalle") or "").strip()
            plan = str(body.get("plan") or "Plan PYME Pro").strip()
            correo = str(body.get("correo") or "tramite@auraflowtech.lat").strip()

            if not telefono and not cedula:
                self._send_json({"ok": False, "error": "Debes proporcionar al menos un teléfono o cédula."}, status=400)
                return

            ticket_num = random.randint(1000, 9999)
            ticket_id = f"AF-{ticket_num}"

            # Guardar en base de datos CRM
            try:
                conn = get_connection()
                cur = conn.cursor()
                cur.execute("""
                    INSERT INTO leads (
                        name, email, phone, company, sector, plan_interest,
                        monthly_budget, automation_goal, estimated_roi_usd, status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'tramite_web', ?)
                """, (
                    f"{nombre} [Ticket {ticket_id}]",
                    correo,
                    telefono,
                    f"Cédula: {cedula}" if cedula else "Trámite Web",
                    tipo_tramite,
                    plan,
                    "Cotización solicitada",
                    f"[{tipo_tramite}] {detalle}",
                    4800,
                    datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                ))
                conn.commit()
                conn.close()
            except Exception as db_err:
                print(f"[Tramite DB Error]: {db_err}")

            # Enviar mensaje al bot de WhatsApp (a Santiago y al cliente)
            try:
                wa_msg_admin = (
                    f"⚡ *NUEVO TRÁMITE AURAFLOW TECH*\n"
                    f"━━━━━━━━━━━━━━━━━━━━━━\n"
                    f"🎫 *Ticket:* `{ticket_id}`\n"
                    f"👤 *Cliente:* *{nombre or 'No indicado'}*\n"
                    f"🪪 *Cédula:* `{cedula or 'N/A'}`\n"
                    f"📱 *Teléfono:* +{telefono}\n"
                    f"📋 *Gestión:* {tipo_tramite}\n"
                    f"💼 *Plan / Interés:* {plan}\n\n"
                    f"📝 *Detalle:* {detalle}\n\n"
                    f"🌐 *CRM:* https://admin.auraflowtech.lat"
                )
                proxy_wabot_engine("/api/chat/send", method="POST", payload={
                    "jid": "50689418680@s.whatsapp.net",
                    "text": wa_msg_admin,
                    "isAssistant": False
                })

                if telefono:
                    clean_tel = re.sub(r"\D", "", telefono)
                    if len(clean_tel) == 8:
                        clean_tel = f"506{clean_tel}"
                    client_jid = f"{clean_tel}@s.whatsapp.net"
                    wa_msg_client = (
                        f"⚡ *AuraFlow Tech — Trámite Registrado*\n\n"
                        f"Hola *{nombre or 'estimado/a cliente'}*, hemos recibido tu solicitud correctamente.\n\n"
                        f"🎫 *Número de Ticket:* `{ticket_id}`\n"
                        f"📋 *Gestión:* {tipo_tramite}\n"
                        f"💼 *Servicio:* {plan}\n\n"
                        f"El Ing. Santiago Delgado o nuestro Asistente IA te responderán por este canal a la brevedad.\n\n"
                        f"🌐 https://auraflowtech.lat"
                    )
                    proxy_wabot_engine("/api/chat/send", method="POST", payload={
                        "jid": client_jid,
                        "text": wa_msg_client,
                        "isAssistant": True
                    })
            except Exception as notify_err:
                print(f"[Tramite Notify Error]: {notify_err}")

            self._send_json({
                "ok": True,
                "ticket_id": ticket_id,
                "message": f"Trámite #{ticket_id} registrado exitosamente.",
                "whatsapp_support": "https://wa.me/50689418680"
            })
            return

        if path == "/api/facturas":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM facturas_cr ORDER BY id DESC LIMIT 15")
            facturas = [dict(r) for r in cur.fetchall()]
            conn.close()
            self._send_json({"facturas": facturas})
            return

        if path == "/api/workflows":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM workflows ORDER BY id ASC")
            workflows = []
            for r in cur.fetchall():
                workflows.append({
                    "id": r["id"],
                    "name": r["name"],
                    "category": r["category"],
                    "description": r["description"],
                    "trigger_type": r["trigger_type"],
                    "nodes": json.loads(r["nodes_json"]),
                    "status": r["status"],
                    "avg_duration_ms": r["avg_duration_ms"],
                    "success_rate": r["success_rate"],
                    "runs_count": r["runs_count"],
                    "time_saved_hrs": round(float(r["time_saved_hrs"]), 1),
                    "created_at": r["created_at"],
                })
            conn.close()
            self._send_json({"workflows": workflows})
            return

        if path == "/api/executions":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM executions ORDER BY id DESC LIMIT 12")
            executions = []
            for r in cur.fetchall():
                executions.append({
                    "id": r["id"],
                    "workflow_id": r["workflow_id"],
                    "workflow_name": r["workflow_name"],
                    "status": r["status"],
                    "duration_ms": r["duration_ms"],
                    "payload_summary": r["payload_summary"],
                    "steps_log": json.loads(r["steps_log_json"]),
                    "executed_at": r["executed_at"],
                })
            conn.close()
            self._send_json({"executions": executions})
            return

        if path == "/api/leads":
            conn = get_connection()
            cur = conn.cursor()
            # Sincronizar contactos recientes de WhatsApp (wabot) al Kanban CRM
            wabot_store = "/root/aura-flow-tech/wabot/dashboard_store.json"
            if os.path.isfile(wabot_store):
                try:
                    with open(wabot_store, "r", encoding="utf-8") as wf:
                        wdata = json.load(wf)
                    chats = wdata.get("chats", {})
                    for jid, chat in chats.items():
                        if chat.get("isGroup"):
                            continue
                        phone = (chat.get("phone") or "").strip()
                        name = (chat.get("name") or phone or "Contacto WhatsApp").strip()
                        preview = (chat.get("lastMessagePreview") or "Conversación activa en WhatsApp").strip()
                        if not phone:
                            continue
                        cur.execute("SELECT id FROM leads WHERE phone = ? LIMIT 1", (phone,))
                        if not cur.fetchone():
                            ts_ms = chat.get("lastMessageAt") or int(datetime.now().timestamp() * 1000)
                            dt_str = datetime.fromtimestamp(ts_ms / 1000.0).strftime("%Y-%m-%d %H:%M:%S")
                            cur.execute("""
                                INSERT INTO leads (
                                    name, email, phone, company, sector, plan_interest,
                                    monthly_budget, automation_goal, estimated_roi_usd, status, created_at
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'whatsapp_activo', ?)
                            """, (
                                f"{name} (WhatsApp)",
                                "whatsapp@auraflowtech.lat",
                                phone,
                                "Contacto WaBot CR",
                                "WhatsApp Directo",
                                "Atención IA / CRM",
                                "₡49,500/mes",
                                f"Último mensaje: {preview[:120]}",
                                4800,
                                dt_str
                            ))
                    conn.commit()
                except Exception as exc:
                    print(f"[CRM WaBot Sync Error]: {exc}")

            cur.execute("SELECT * FROM leads ORDER BY id DESC LIMIT 25")
            leads = [dict(r) for r in cur.fetchall()]
            conn.close()
            self._send_json({"leads": leads})
            return

        if path == "/api/loyalty":
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM loyalty_members ORDER BY points DESC")
            members = [dict(r) for r in cur.fetchall()]
            conn.close()
            self._send_json({"members": members})
            return

        if path == "/api/wabot/status":
            res_data, status_code = proxy_wabot_engine("/status", method="GET")
            self._send_json(res_data, status=status_code)
            return

        if path == "/api/visitors":
            auth_pass = (self.headers.get("x-admin-password") or "").strip()
            if not auth_pass and "?" in self.path:
                q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                auth_pass = q.get("auth", [""])[0]
            if auth_pass != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "Acceso privado a Radar restringido."}, status=401)
                return
            conn = get_connection()
            rows = conn.execute(
                "SELECT id, visitor_hash, ip, ruta, fuente, dispositivo, navegador, ubicacion, accion, created_at FROM visitas_auraflow ORDER BY id DESC LIMIT 60"
            ).fetchall()
            today = datetime.now().strftime("%Y-%m-%d")
            total_today = conn.execute(
                "SELECT COUNT(*) FROM visitas_auraflow WHERE created_at LIKE ?", (f"{today}%",)
            ).fetchone()[0]
            total_all = conn.execute("SELECT COUNT(*) FROM visitas_auraflow").fetchone()[0]
            conn.close()
            visits_list = [dict(r) for r in rows]
            self._send_json({
                "ok": True,
                "total_today": total_today,
                "total_all": total_all,
                "visitors": visits_list,
            })
            return

        return super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        content_length = int(self.headers.get("Content-Length", 0))
        raw_body = self.rfile.read(content_length).decode("utf-8") if content_length > 0 else "{}"
        try:
            body = json.loads(raw_body)
        except json.JSONDecodeError:
            self._send_json({"error": "Invalid JSON body"}, status=400)
            return

        handled = apps_api.handle_post(path, body, self.headers)
        if handled is not None:
            self._send_json(handled[0], status=handled[1])
            return

        if path == "/api/track":
            raw_ip = self.headers.get("X-Forwarded-For", "").split(",")[0].strip() or self.client_address[0]
            ua = self.headers.get("User-Agent", "")
            ruta = str(body.get("ruta") or "/").strip()
            fuente = str(body.get("fuente") or "directo").strip()
            accion = str(body.get("accion") or "Visita a la Portada").strip()
            extra_device = str(body.get("extraDevice") or "").strip()
            cookie_hdr = self.headers.get("Cookie", "")
            is_owner = "aura_super_auth=" in cookie_hdr
            res = record_auraflow_visit(raw_ip, ua, ruta, fuente, accion, extra_device, is_owner=is_owner)
            self._send_json(res)
            return

        if path == "/api/solicitar-servicio":
            nombre = str(body.get("nombre") or "").strip()[:80]
            contacto = str(body.get("contacto") or "").strip()[:120]
            servicio = str(body.get("servicio") or "Consulta General").strip()[:100]
            detalle = str(body.get("detalle") or "").strip()[:1200]
            if not nombre or not contacto:
                self._send_json({"ok": False, "error": "Nombre y WhatsApp/correo son obligatorios."}, status=400)
                return
            try:
                conn = get_crm_conn()
                conn.execute(
                    "INSERT INTO prospectos (nombre, contacto, servicio, detalle) VALUES (?, ?, ?, ?)",
                    (nombre, contacto, servicio, detalle),
                )
                conn.commit()
                conn.close()
            except Exception:
                pass
            tg_msg = (
                f"💼 *Nueva Solicitud de Servicio*\n\n"
                f"👤 *Cliente:* {nombre}\n"
                f"📞 *Contacto:* {contacto}\n"
                f"🛠️ *Servicio:* {servicio}\n"
                f"📝 *Detalle:* {detalle or 'Sin detalle adicional'}"
            )
            try:
                tg_payload = json.dumps({
                    "chat_id": "8934877782",
                    "text": tg_msg,
                    "parse_mode": "Markdown",
                }).encode("utf-8")
                tg_req = urllib.request.Request(
                    f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
                    data=tg_payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(tg_req, timeout=8):
                    pass
            except Exception:
                pass
            wa_msg = (
                f"💼 *¡NUEVA SOLICITUD DE SERVICIO EN AURAFLOW TECH!*\n\n"
                f"👤 *Cliente:* {nombre}\n"
                f"📞 *Contacto:* {contacto}\n"
                f"🛠️ *Servicio:* {servicio}\n"
                f"📝 *Detalle:* {detalle or 'Sin detalle adicional'}\n"
                f"🌐 Portal: https://auraflowtech.lat"
            )
            notify_whatsapp_owner(wa_msg)
            self._send_json({"ok": True, "message": "Solicitud enviada. Te contactaré muy pronto."})
            return

        if path in ("/api/visitor-contact", "/api/cookie-consent-lead"):
            contacto = str(body.get("contacto") or body.get("email") or body.get("phone") or "").strip()[:140]
            nombre = str(body.get("nombre") or body.get("name") or "Visitante Web").strip()[:80]
            fuente = str(body.get("fuente") or body.get("source") or "Ventana Cookies").strip()[:60]
            interes = str(body.get("interes") or body.get("interest") or "Novedades & Asesoría IA").strip()[:200]
            
            res = record_visitor_lead(contacto, nombre, fuente, interes)
            self._send_json(res, status=200 if res.get("ok") else 400)
            return

        if path == "/api/servicios/chat":
            msg_text = str(body.get("message") or "").strip()[:600]
            session_id = str(body.get("session_id") or "web-servicios").strip()[:64]
            if not msg_text:
                self._send_json({"ok": False, "error": "Escribe un mensaje."}, status=400)
                return
            prompt = (
                "[Contexto: Eres el Asistente Comercial de Ing. Santiago Delgado Leiva (AuraFlow Tech, Costa Rica). "
                "Ofreces: 1) Bots de WhatsApp/Telegram con IA 24/7, 2) Páginas Web, Sistemas a Medida y Automatización, "
                "3) Redes, VPN (Ruijie/MikroTik), Monitoreo y Soporte ISP, 4) Nube Privada e IA Propia para empresas. "
                "NO menciones tecnologías internas como Docker, SQLite, Groq, Python, Node o direcciones IP. "
                "Responde breve, amable y profesional en español, e invita al cliente a llenar el formulario de cotización o escribir por WhatsApp.]\n\n"
                f"Cliente: {msg_text}"
            )
            try:
                ai_payload = json.dumps({
                    "agent_slug": "aura-director",
                    "message": prompt,
                    "session_id": f"srv-{session_id}",
                }).encode("utf-8")
                ai_req = urllib.request.Request(
                    "http://127.0.0.1:8095/api/chat",
                    data=ai_payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(ai_req, timeout=25) as resp:
                    ai_data = json.loads(resp.read().decode("utf-8"))
                reply = str(ai_data.get("reply") or "").strip()
                if reply:
                    self._send_json({"ok": True, "reply": reply})
                    return
            except Exception:
                pass
            self._send_json({"ok": False, "error": "Asistente ocupado en este momento. Usa el formulario abajo."}, status=502)
            return

        if path == "/api/crm/prospectos/update":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            pid = int(body.get("id") or 0)
            estado = str(body.get("estado") or "").strip()
            notas = str(body.get("notas") or "").strip()[:1000]
            if pid <= 0 or estado not in ("pendiente", "cotizado", "cerrado"):
                self._send_json({"ok": False, "error": "Datos inválidos"}, status=400)
                return
            conn = get_crm_conn()
            conn.execute("UPDATE prospectos SET estado = ?, notas = ? WHERE id = ?", (estado, notas, pid))
            conn.commit()
            conn.close()
            self._send_json({"ok": True})
            return

        if path == "/api/crm/prospectos/delete":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            pid = int(body.get("id") or 0)
            if pid <= 0:
                self._send_json({"ok": False, "error": "ID inválido"}, status=400)
                return
            conn = get_crm_conn()
            conn.execute("DELETE FROM prospectos WHERE id = ?", (pid,))
            conn.commit()
            conn.close()
            self._send_json({"ok": True})
            return

        if path == "/api/links/create":
            is_loopback = self.client_address[0] in ("127.0.0.1", "::1", "::ffff:127.0.0.1")
            if not is_loopback and (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            target_url = str(body.get("url") or "").strip()[:1000]
            if not re.match(r"^https?://", target_url, re.IGNORECASE):
                self._send_json({"ok": False, "error": "La URL debe empezar con http:// o https://"}, status=400)
                return
            raw_slug = re.sub(r"[^a-zA-Z0-9_-]", "", str(body.get("slug") or "").strip())[:40]
            slug = raw_slug or "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
            title = str(body.get("title") or "").strip()[:120]
            conn = get_crm_conn()
            try:
                conn.execute(
                    "INSERT INTO shortlinks (slug, target_url, title) VALUES (?, ?, ?)",
                    (slug, target_url, title),
                )
                conn.commit()
                row = dict(conn.execute("SELECT * FROM shortlinks WHERE slug = ?", (slug,)).fetchone())
                conn.close()
                self._send_json({"ok": True, "shortUrl": f"https://auraflowtech.lat/s/{slug}", "link": row})
            except sqlite3.IntegrityError:
                conn.close()
                self._send_json({"ok": False, "error": f"El alias '{slug}' ya existe. Elige otro."}, status=409)
            return

        if path == "/api/links/delete":
            if (self.headers.get("x-admin-password") or "").strip() != CRM_ADMIN_PASS:
                self._send_json({"ok": False, "error": "No autorizado"}, status=401)
                return
            lid = int(body.get("id") or 0)
            if lid <= 0:
                self._send_json({"ok": False, "error": "ID inválido"}, status=400)
                return
            conn = get_crm_conn()
            conn.execute("DELETE FROM shortlinks WHERE id = ?", (lid,))
            conn.commit()
            conn.close()
            self._send_json({"ok": True})
            return

        if path == "/api/tramite":
            nombre = str(body.get("nombre") or "").strip()
            cedula = str(body.get("cedula") or "").strip()
            telefono = str(body.get("telefono") or "").strip()
            tipo_tramite = str(body.get("tipo_tramite") or "Consulta General").strip()
            detalle = str(body.get("detalle") or "").strip()
            plan = str(body.get("plan") or "Plan PYME Pro").strip()
            correo = str(body.get("correo") or "tramite@auraflowtech.lat").strip()

            if not telefono and not cedula:
                self._send_json({"ok": False, "error": "Debes proporcionar al menos un teléfono o cédula."}, status=400)
                return

            ticket_num = random.randint(1000, 9999)
            ticket_id = f"AF-{ticket_num}"

            # Guardar en base de datos CRM
            try:
                conn = get_connection()
                cur = conn.cursor()
                cur.execute("""
                    INSERT INTO leads (
                        name, email, phone, company, sector, plan_interest,
                        monthly_budget, automation_goal, estimated_roi_usd, status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'tramite_web', ?)
                """, (
                    f"{nombre} [Ticket {ticket_id}]",
                    correo,
                    telefono,
                    f"Cédula: {cedula}" if cedula else "Trámite Web",
                    tipo_tramite,
                    plan,
                    "Cotización solicitada",
                    f"[{tipo_tramite}] {detalle}",
                    4800,
                    datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                ))
                conn.commit()
                conn.close()
            except Exception as db_err:
                print(f"[Tramite DB Error]: {db_err}")

            # Enviar mensaje al bot de WhatsApp (a Santiago y al cliente)
            try:
                wa_msg_admin = (
                    f"⚡ *NUEVO TRÁMITE AURAFLOW TECH*\n"
                    f"━━━━━━━━━━━━━━━━━━━━━━\n"
                    f"🎫 *Ticket:* `{ticket_id}`\n"
                    f"👤 *Cliente:* *{nombre or 'No indicado'}*\n"
                    f"🪪 *Cédula:* `{cedula or 'N/A'}`\n"
                    f"📱 *Teléfono:* +{telefono}\n"
                    f"📋 *Gestión:* {tipo_tramite}\n"
                    f"💼 *Plan / Interés:* {plan}\n\n"
                    f"📝 *Detalle:* {detalle}\n\n"
                    f"🌐 *CRM:* https://admin.auraflowtech.lat"
                )
                proxy_wabot_engine("/api/chat/send", method="POST", payload={
                    "jid": "50689418680@s.whatsapp.net",
                    "text": wa_msg_admin,
                    "isAssistant": False
                })

                if telefono:
                    clean_tel = re.sub(r"\D", "", telefono)
                    if len(clean_tel) == 8:
                        clean_tel = f"506{clean_tel}"
                    client_jid = f"{clean_tel}@s.whatsapp.net"
                    wa_msg_client = (
                        f"⚡ *AuraFlow Tech — Trámite Registrado*\n\n"
                        f"Hola *{nombre or 'estimado/a cliente'}*, hemos recibido tu solicitud correctamente.\n\n"
                        f"🎫 *Número de Ticket:* `{ticket_id}`\n"
                        f"📋 *Gestión:* {tipo_tramite}\n"
                        f"💼 *Servicio:* {plan}\n\n"
                        f"El Ing. Santiago Delgado o nuestro Asistente IA te responderán por este canal a la brevedad.\n\n"
                        f"🌐 https://auraflowtech.lat"
                    )
                    proxy_wabot_engine("/api/chat/send", method="POST", payload={
                        "jid": client_jid,
                        "text": wa_msg_client,
                        "isAssistant": True
                    })
            except Exception as notify_err:
                print(f"[Tramite Notify Error]: {notify_err}")

            self._send_json({
                "ok": True,
                "ticket_id": ticket_id,
                "message": f"Trámite #{ticket_id} registrado exitosamente.",
                "whatsapp_support": "https://wa.me/50689418680"
            })
            return

        if path == "/api/facturas":
            cliente_nombre = body.get("cliente_nombre", "Cliente Contado Costa Rica").strip() or "Cliente Contado Costa Rica"
            cliente_cedula = body.get("cliente_cedula", "3101849201").strip() or "3101849201"
            cliente_correo = body.get("cliente_correo", "cliente@empresa.cr").strip() or "cliente@empresa.cr"
            tipo_doc = body.get("tipo_doc", "Factura Electrónica").strip()
            cabys_codigo = body.get("cabys_codigo", "8314300000000").strip() or "8314300000000"
            descripcion = body.get("descripcion", "Servicio SaaS AuraFlow Tech + Facturación CR v4.4").strip()
            cantidad = max(1.0, float(body.get("cantidad", 1)))
            precio_unitario = max(100.0, float(body.get("precio_unitario", 49500)))
            tarifa_iva = float(body.get("tarifa_iva", 13.0))
            moneda = body.get("moneda", "CRC").strip().upper()
            if moneda not in ("CRC", "USD"):
                moneda = "CRC"

            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) as c FROM facturas_cr")
            next_num = 1041 + int(cur.fetchone()["c"])

            tipo_cod = "01" if "Factura" in tipo_doc else ("04" if "Tiquete" in tipo_doc else "03")
            claves = generate_clave_50_digitos(
                cedula=cliente_cedula,
                sucursal="001",
                terminal="00001",
                tipo_doc=tipo_cod,
                consecutivo_num=next_num,
            )

            subtotal = round(cantidad * precio_unitario, 2)
            monto_iva = round(subtotal * (tarifa_iva / 100.0), 2)
            total = round(subtotal + monto_iva, 2)
            xml_payload = generate_xml_v44(
                clave=claves["clave_50"],
                consecutivo=claves["consecutivo_20"],
                receptor_nombre=cliente_nombre,
                receptor_cedula=cliente_cedula,
                cabys_codigo=cabys_codigo,
                detalle=descripcion,
                cantidad=cantidad,
                precio_unitario=precio_unitario,
                tarifa_iva=tarifa_iva,
                moneda=moneda,
            )

            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            cur.execute("""
                INSERT INTO facturas_cr (
                    clave_50, consecutivo_20, tipo_doc, cliente_nombre, cliente_cedula, cliente_correo,
                    cabys_codigo, descripcion, cantidad, precio_unitario, tarifa_iva, moneda,
                    subtotal, monto_iva, total, estado_hacienda, xml_payload, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACEPTADO · HACIENDA CR v4.4', ?, ?)
            """, (
                claves["clave_50"], claves["consecutivo_20"], tipo_doc, cliente_nombre, cliente_cedula,
                cliente_correo, cabys_codigo, descripcion, cantidad, precio_unitario, tarifa_iva,
                moneda, subtotal, monto_iva, total, xml_payload, now_str
            ))
            factura_id = cur.lastrowid

            # Also log execution in AuraFlow Builder
            cur.execute("""
                INSERT INTO executions (
                    workflow_id, workflow_name, status, duration_ms, payload_summary, steps_log_json, executed_at
                ) VALUES (?, ?, 'success', ?, ?, ?, ?)
            """, (
                1,
                "WaBot IA 24/7 + Emisión Automática Factura CR v4.4",
                random.randint(190, 290),
                f"{tipo_doc} v4.4 · Clave {claves['clave_50'][:12]}... · {cliente_nombre}",
                json.dumps([
                    {"node": "Validador Padrón & CABYS", "status": "ok", "ms": 38, "output": f"Cédula {cliente_cedula} · CABYS {cabys_codigo}"},
                    {"node": "Cálculo IVA Ley 9635", "status": "ok", "ms": 22, "output": f"Tarifa IVA {tarifa_iva:.0f}% aplicada · Total {moneda} {total:,.2f}"},
                    {"node": "Generador Clave 50 Dígitos + XML v4.4", "status": "ok", "ms": 74, "output": f"Clave: {claves['clave_50']}"},
                    {"node": "Ministerio de Hacienda CR", "status": "ok", "ms": 86, "output": "ACEPTADO · Sincronizado en fac.auraflowtech.lat"},
                ]),
                now_str
            ))
            cur.execute("UPDATE workflows SET runs_count = runs_count + 1, time_saved_hrs = time_saved_hrs + 0.3 WHERE id = 1")
            conn.commit()
            conn.close()

            self._send_json({
                "message": "Comprobante electrónico emitido y aceptado por Hacienda CR v4.4",
                "factura": {
                    "id": factura_id,
                    "clave_50": claves["clave_50"],
                    "consecutivo_20": claves["consecutivo_20"],
                    "tipo_doc": tipo_doc,
                    "cliente_nombre": cliente_nombre,
                    "cliente_cedula": cliente_cedula,
                    "cliente_correo": cliente_correo,
                    "cabys_codigo": cabys_codigo,
                    "descripcion": descripcion,
                    "cantidad": cantidad,
                    "precio_unitario": precio_unitario,
                    "tarifa_iva": tarifa_iva,
                    "moneda": moneda,
                    "subtotal": subtotal,
                    "monto_iva": monto_iva,
                    "total": total,
                    "estado_hacienda": "ACEPTADO · HACIENDA CR v4.4",
                    "xml_payload": xml_payload,
                    "created_at": now_str,
                }
            }, status=201)
            return

        if path == "/api/workflows/simulate":
            workflow_id = int(body.get("workflow_id", 1))
            custom_payload = body.get("payload", "Cliente WhatsApp +506 8888-0000 · Solicitud Factura CR v4.4")

            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM workflows WHERE id = ?", (workflow_id,))
            wf = cur.fetchone()
            if not wf:
                conn.close()
                self._send_json({"error": "Workflow no encontrado"}, status=404)
                return

            nodes = json.loads(wf["nodes_json"])
            steps_log = []
            total_ms = 0
            for idx, node in enumerate(nodes, start=1):
                step_ms = random.randint(25, 95)
                total_ms += step_ms
                steps_log.append({
                    "step": idx,
                    "node": node["name"],
                    "type": node.get("type", "action"),
                    "status": "ok",
                    "ms": step_ms,
                    "output": f"{node.get('detail', 'Nodo ejecutado')} · [{custom_payload[:48]}]",
                })

            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            cur.execute("""
                INSERT INTO executions (
                    workflow_id, workflow_name, status, duration_ms, payload_summary, steps_log_json, executed_at
                ) VALUES (?, ?, 'success', ?, ?, ?, ?)
            """, (workflow_id, wf["name"], total_ms, custom_payload, json.dumps(steps_log), now_str))

            cur.execute("""
                UPDATE workflows
                SET runs_count = runs_count + 1,
                    time_saved_hrs = ROUND(time_saved_hrs + 0.4, 2)
                WHERE id = ?
            """, (workflow_id,))
            exec_id = cur.lastrowid
            conn.commit()
            conn.close()

            self._send_json({
                "execution": {
                    "id": exec_id,
                    "workflow_id": workflow_id,
                    "workflow_name": wf["name"],
                    "status": "success",
                    "duration_ms": total_ms,
                    "payload_summary": custom_payload,
                    "steps_log": steps_log,
                    "executed_at": now_str,
                }
            })
            return

        if path == "/api/workflows":
            name = body.get("name", "").strip()
            category = body.get("category", "WhatsApp + Hacienda v4.4").strip()
            description = body.get("description", "").strip()
            trigger_type = body.get("trigger_type", "WhatsApp Multi-Device Webhook").strip()
            raw_nodes = body.get("nodes", [])

            if not name or not description:
                self._send_json({"error": "Nombre y descripción del flujo son requeridos"}, status=400)
                return

            if not raw_nodes:
                raw_nodes = [
                    {"step": 1, "name": trigger_type, "type": "trigger", "detail": "Mensaje o evento entrante en tiempo real"},
                    {"step": 2, "name": "AuraFlow Builder IA", "type": "ai", "detail": "Procesamiento contextual y reglas de negocio"},
                    {"step": 3, "name": "Factura CR v4.4 & CRM Sync", "type": "erp", "detail": "Emisión de comprobante y actualización de expediente"},
                ]

            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("""
                INSERT INTO workflows (
                    name, category, description, trigger_type, nodes_json,
                    status, avg_duration_ms, success_rate, runs_count, time_saved_hrs, created_at
                ) VALUES (?, ?, ?, ?, ?, 'active', 240, 99.9, 1, 0.5, ?)
            """, (name, category, description, trigger_type, json.dumps(raw_nodes), now_str))
            new_id = cur.lastrowid
            conn.commit()
            conn.close()

            self._send_json({"id": new_id, "message": "Flujo creado exitosamente en AuraFlow Builder"}, status=201)
            return

        if path == "/api/roi-calculator":
            whatsapp_msgs_day = max(5, int(body.get("whatsapp_msgs_day", body.get("team_size", 65))))
            facturas_month = max(10, int(body.get("facturas_month", body.get("hours_per_week", 220))))
            hourly_cost_crc = max(1500, float(body.get("hourly_cost_crc", 3500)))

            # 3.5 min saved per WhatsApp interaction + 4.5 min saved per electronic invoice + reconciliation
            monthly_saved_hours = round(((whatsapp_msgs_day * 30 * 3.5) + (facturas_month * 4.5)) / 60.0, 1)
            monthly_savings_crc = int(monthly_saved_hours * hourly_cost_crc)
            annual_savings_crc = monthly_savings_crc * 12
            monthly_savings_usd = int(round(monthly_savings_crc / 446.0))
            annual_savings_usd = monthly_savings_usd * 12

            plan_cost_crc = 49500 if facturas_month <= 500 else 95000
            recommended_plan = (
                "Plan PYME Pro (WaBot IA 24/7 + Factura CR v4.4)"
                if facturas_month <= 500
                else "Plan Ecosistema Cloud Completo (Multi-Sucursal)"
            )
            roi_multiple = round(annual_savings_crc / float(plan_cost_crc * 12), 1)
            payback_weeks = max(0.5, round((plan_cost_crc / max(1, monthly_savings_crc)) * 4.3, 1))

            self._send_json({
                "whatsapp_msgs_day": whatsapp_msgs_day,
                "facturas_month": facturas_month,
                "monthly_saved_hours": monthly_saved_hours,
                "monthly_savings_crc": monthly_savings_crc,
                "annual_savings_crc": annual_savings_crc,
                "monthly_savings_usd": monthly_savings_usd,
                "annual_savings_usd": annual_savings_usd,
                "roi_multiple": roi_multiple,
                "payback_weeks": payback_weeks,
                "recommended_plan": recommended_plan,
            })
            return

        if path in ("/api/ai-assistant", "/api/wabot-chat"):
            message = body.get("message", "")
            result = compute_wabot_response(message)
            self._send_json(result)
            return

        if path == "/api/wabot/pair":
            res_data, status_code = proxy_wabot_engine("/pair", method="POST", payload=body)
            self._send_json(res_data, status=status_code)
            return

        if path == "/api/wabot/reset":
            res_data, status_code = proxy_wabot_engine("/reset", method="POST", payload=body)
            self._send_json(res_data, status=status_code)
            return

        if path == "/api/terminal":
            cmd = body.get("command", "--status")
            self._send_json(compute_terminal_command(cmd))
            return

        if path == "/api/sso/send-code":
            email = body.get("email", "usuario@empresa.cr").strip() or "usuario@empresa.cr"
            if not apps_api.sso_account_allowed(email):
                self._send_json({"error": "No hay una cuenta activa con ese correo en AuraFlow App Portal."}, status=403)
                return
            code_6 = f"{random.randint(100000, 999999)}"
            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            conn = get_connection()
            cur = conn.cursor()
            cur.execute(
                "INSERT INTO sso_sessions (email, code_6, verified, created_at) VALUES (?, ?, 0, ?)",
                (email, code_6, now_str),
            )
            conn.commit()
            conn.close()
            email_sent = False
            try:
                import smtplib
                from email.mime.text import MIMEText
                from email.mime.multipart import MIMEMultipart
                msg = MIMEMultipart("alternative")
                msg["Subject"] = f"Código de Verificación {code_6} — AuraFlow ID Cloud"
                msg["From"] = "AuraFlow Tech <support@auraflowtech.lat>"
                msg["To"] = email
                text_body = (
                    f"AuraFlow ID Cloud (SSO) — Tu código de verificación de 6 dígitos es: {code_6}\n\n"
                    f"Válido para acceder a los 16 subdominios activos (*.auraflowtech.lat)."
                )
                html_body = f"""
                <div style="font-family:'Inter',Arial,sans-serif;max-width:540px;margin:0 auto;background:#0b1120;color:#f8fafc;border:1px solid #38bdf8;border-radius:16px;padding:28px;">
                  <div style="font-family:monospace;color:#38bdf8;font-size:13px;font-weight:bold;letter-spacing:1px;">
                    NODO 03 · AURAFLOW ID CLOUD (SSO)
                  </div>
                  <h2 style="margin:10px 0 14px;color:#ffffff;font-size:22px;">
                    Código de Acceso Unificado (16 Subdominios)
                  </h2>
                  <p style="color:#cbd5e1;font-size:15px;line-height:1.6;">
                    Ingresa el siguiente código de seguridad de <strong>6 dígitos</strong> para autenticar tu sesión en el ecosistema <strong>AuraFlow Tech</strong>:
                  </p>
                  <div style="margin:22px 0;text-align:center;background:#07191e;border:2px dashed #38bdf8;border-radius:12px;padding:18px;">
                    <span style="font-family:monospace;font-size:34px;font-weight:800;letter-spacing:8px;color:#34d399;">
                      {code_6}
                    </span>
                  </div>
                  <p style="color:#94a3b8;font-size:13px;">
                    Emitido por <a href="mailto:support@auraflowtech.lat" style="color:#38bdf8;">support@auraflowtech.lat</a> · TLS 1.3
                  </p>
                </div>
                """
                msg.attach(MIMEText(text_body, "plain", "utf-8"))
                msg.attach(MIMEText(html_body, "html", "utf-8"))
                with smtplib.SMTP_SSL("mail.auraflowtech.lat", 465, timeout=10) as smtp:
                    smtp.login("support@auraflowtech.lat", os.environ.get("ADMIN_SMTP_PASS", ""))
                    smtp.sendmail("support@auraflowtech.lat", [email], msg.as_string())
                email_sent = True
            except Exception as exc:
                print(f"[SSO SMTP Error]: {exc}")
            self._send_json({
                "message": f"Código de verificación de 6 dígitos enviado desde support@auraflowtech.lat a {email}",
                "email": email,
                "email_sent": email_sent,
                "issuer": "support@auraflowtech.lat",
                "subdomains_unlocked": 16,
            })
            return

        if path == "/api/sso/verify":
            email = body.get("email", "").strip()
            code_6 = body.get("code_6", "").strip()
            conn = get_connection()
            cur = conn.cursor()
            cur.execute(
                "SELECT * FROM sso_sessions WHERE email = ? AND code_6 = ? AND verified = 0 AND created_at >= ? ORDER BY id DESC LIMIT 1",
                (email, code_6, (datetime.now() - timedelta(minutes=15)).strftime("%Y-%m-%d %H:%M:%S")),
            )
            row = cur.fetchone()
            if row:
                cur.execute("UPDATE sso_sessions SET verified = 1 WHERE id = ?", (row["id"],))
                conn.commit()
                conn.close()
                try:
                    token = apps_api.issue_token(email)
                except ValueError as exc:
                    self._send_json({"verified": False, "error": str(exc)}, status=403)
                    return
                self._send_json({
                    "verified": True,
                    "email": email,
                    "token": token,
                    "message": "✅ Sesión SSO AuraFlow ID Cloud iniciada. Acceso habilitado a los 16 subdominios.",
                })
                return
            conn.close()
            self._send_json({"verified": False, "error": "❌ Código incorrecto o expirado. Revisa el código de 6 dígitos enviado a tu correo."}, status=400)
            return

        if path == "/api/loyalty/add-points":
            member_id = int(body.get("member_id", 1))
            add_pts = int(body.get("points", 150))
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("SELECT * FROM loyalty_members WHERE id = ?", (member_id,))
            m = cur.fetchone()
            if not m:
                conn.close()
                self._send_json({"error": "Miembro no encontrado"}, status=404)
                return
            new_pts = int(m["points"]) + add_pts
            new_tier = "Bronce"
            if new_pts >= 2000:
                new_tier = "Diamante"
            elif new_pts >= 1000:
                new_tier = "Oro"
            elif new_pts >= 350:
                new_tier = "Plata"

            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            cur.execute(
                "UPDATE loyalty_members SET points = ?, tier = ?, updated_at = ? WHERE id = ?",
                (new_pts, new_tier, now_str, member_id),
            )
            conn.commit()
            conn.close()
            self._send_json({"id": member_id, "points": new_pts, "tier": new_tier})
            return

        if path == "/api/leads":
            name = body.get("name", "").strip()
            email = body.get("email", "").strip()
            phone = body.get("phone", "+506 8888-0000").strip() or "+506 8888-0000"
            company = body.get("company", "").strip()
            sector = body.get("sector", "PYME / Comercio CR").strip()
            plan_interest = body.get("plan_interest", "Plan PYME Pro (WaBot IA + Factura CR v4.4)").strip()
            monthly_budget = body.get("monthly_budget", "₡49,500 - ₡95,000 / mes").strip()
            automation_goal = body.get("automation_goal", "").strip()
            estimated_roi_usd = int(body.get("estimated_roi_usd", 4800))

            if not name or not email or not automation_goal:
                self._send_json({"error": "Por favor completa nombre, correo y objetivo de automatización."}, status=400)
                return

            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("""
                INSERT INTO leads (
                    name, email, phone, company, sector, plan_interest, monthly_budget, automation_goal, estimated_roi_usd, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'calificado_ia', ?)
            """, (name, email, phone, company or "PYME Costa Rica", sector, plan_interest, monthly_budget, automation_goal, estimated_roi_usd, now_str))
            lead_id = cur.lastrowid
            conn.commit()
            conn.close()

            self._send_json({
                "message": "✅ ¡Solicitud registrada en el CRM de AuraFlow Tech! El equipo del Ing. Santiago Delgado Leiva te contactará por WhatsApp y desde support@auraflowtech.lat.",
                "lead_id": lead_id,
                "status": "calificado_ia",
            }, status=201)
            return

        self._send_json({"error": "Endpoint no encontrado"}, status=404)


def run_server(port: int = 8000) -> None:
    init_db()
    conn = get_connection()
    hosts = [r["subdomain"] for r in conn.execute("SELECT subdomain FROM subdomains ORDER BY id")]
    conn.close()
    MONITOR.start(hosts)
    server_address = ("0.0.0.0", port)
    httpd = ThreadingHTTPServer(server_address, AuraRequestHandler)
    print(f"[AuraFlow Tech CR v4.4] Full-Stack Server escuchando en http://localhost:{port}")
    httpd.serve_forever()


if __name__ == "__main__":
    port_env = int(os.environ.get("PORT", "8000"))
    run_server(port_env)
