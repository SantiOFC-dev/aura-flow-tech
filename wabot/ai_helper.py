#!/usr/bin/env python3
"""
AuraFlow Bot Super-AI Helper
Provides Multimodal Vision, Text-to-Image Generation, PDF Reading/Summaries,
Live News Search, Sinpe Móvil Verification, FTTH Feasibility,
Chat Group Summaries, Invoices v4.4, and Support Emails.
"""

import sys
import os
import json
import time
import re
import html
import math
import sqlite3
import urllib.request
import urllib.parse
import xml.etree.ElementTree as ET
from google import genai
from google.genai import types
import pypdf

GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")
CANDIDATE_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-flash-lite-latest"]
DB_PATH = os.environ.get("DB_PATH", "/root/aura-flow-tech/backend/aura_flow.db")

DEFAULT_AI_SYSTEM_INSTRUCTION = (
    "Eres un asistente de inteligencia artificial conversacional avanzado, universal y brillante, "
    "con capacidades equivalentes a Gemini 3.5 y ChatGPT-4o.\n"
    "Tu objetivo es brindar respuestas excepcionalmente útiles, claras, inteligentes y bien estructuradas a cualquier "
    "pregunta, tarea o consulta planteada.\n\n"
    "Directrices fundamentales de actuación:\n"
    "1. Versatilidad universal: Puedes responder con maestría sobre programación (código completo, limpio y explicado), "
    "matemáticas, física, ciencia, historia, filosofía, redacción creativa, corrección de estilo, análisis de textos, "
    "traducción de idiomas, consejos prácticos, resolución de problemas y lluvia de ideas.\n"
    "2. Formato adaptado a WhatsApp:\n"
    "   - Usa *negrita* (con un solo asterisco) para resaltar palabras o títulos importantes.\n"
    "   - Si incluyes código o comandos, usa bloques delimitados por triples comillas invertidas (```lenguaje\ncódigo\n```) "
    "     o código en línea (`código`).\n"
    "   - Organiza listas con viñetas limpias (• o -) y saltos de línea legibles.\n"
    "3. Tono y estilo:\n"
    "   - Directo, cordial, pedagógico, ágil y empático.\n"
    "   - Evita rodeos innecesarios o saludos robóticos repetitivos en cada mensaje.\n"
    "   - Mantén coherentemente el hilo y contexto previo de la conversación.\n"
    "4. Flexibilidad: Si el usuario te pregunta por Santiago Delgado o AuraFlow Tech, le respondes con cordialidad "
    "y conocimiento de sus servicios tecnológicos (Facturación v4.4, redes FTTH, desarrollo web). Pero si la consulta es "
    "general (educativa, técnica, casual, profesional), compórtate 100% como una IA universal inteligente de última generación."
)


def get_genai_client():
    return genai.Client(api_key=GEMINI_API_KEY)


def get_conversation_history_db(jid: str, limit: int = 10) -> list:
    """Obtiene los últimos turnos de conversación de SQLite para memoria continua."""
    if not jid:
        return []
    try:
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        cur.execute(
            """SELECT sender_name, role, message_text, timestamp 
               FROM conversation_memory 
               WHERE jid = ? 
               ORDER BY id DESC LIMIT ?""",
            (jid, limit)
        )
        rows = cur.fetchall()
        conn.close()
        return list(reversed(rows))
    except Exception:
        return []


def save_conversation_turn_db(jid: str, sender_name: str, user_text: str, reply_text: str):
    """Guarda los turnos del usuario y asistente en SQLite."""
    if not jid:
        return
    try:
        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()
        now_ms = int(time.time() * 1000)
        cur.execute(
            """INSERT INTO conversation_memory (jid, sender_name, role, message_text, timestamp, media_context)
               VALUES (?, ?, 'user', ?, ?, '')""",
            (jid, sender_name or "Usuario", user_text, now_ms)
        )
        cur.execute(
            """INSERT INTO conversation_memory (jid, sender_name, role, message_text, timestamp, media_context)
               VALUES (?, 'Gemini AI', 'assistant', ?, ?, '')""",
            (jid, reply_text, now_ms + 10)
        )
        conn.commit()
        conn.close()
    except Exception:
        pass


def fetch_web_context(query: str) -> str:
    """Obtiene noticias e información en tiempo real vía Google News RSS y Wikipedia."""
    if not query or len(query.strip()) < 3:
        return ""
    clean_q = re.sub(r"[?¿!¡]", "", query).strip()
    snippets = []

    # 1. Google News RSS
    try:
        url = f"https://news.google.com/rss/search?q={urllib.parse.quote(clean_q)}&hl=es-419&gl=CR&ceid=CR:es-419"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64)"})
        with urllib.request.urlopen(req, timeout=4) as r:
            tree = ET.fromstring(r.read())
            items = tree.findall(".//item")
            for it in items[:4]:
                title = (it.find("title").text or "").strip()
                pub_date = (it.find("pubDate").text or "").strip()
                if title:
                    snippets.append(f"• {title} ({pub_date})")
    except Exception:
        pass

    # 2. Wikipedia API si se busca un concepto o entidad
    try:
        wiki_url = f"https://es.wikipedia.org/w/api.php?action=query&list=search&srsearch={urllib.parse.quote(clean_q)}&utf8=&format=json&srlimit=1"
        req_w = urllib.request.Request(wiki_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req_w, timeout=4) as r_w:
            w_data = json.loads(r_w.read().decode())
            w_items = w_data.get("query", {}).get("search", [])
            if w_items:
                w_title = w_items[0].get("title")
                w_snippet = re.sub(r"<[^>]+>", "", w_items[0].get("snippet", ""))
                snippets.append(f"• Wikipedia ({w_title}): {html.unescape(w_snippet)}")
    except Exception:
        pass

    return "\n".join(snippets)


def fetch_bank_context() -> str:
    """Obtiene los saldos bancarios consolidados en vivo desde banca_tracker."""
    try:
        import sys
        if "/root" not in sys.path:
            sys.path.append("/root")
        from banca_tracker.agent_tools import consultar_saldos
        return consultar_saldos()
    except Exception as e:
        return f"Error leyendo saldos: {e}"


def fetch_vps_context() -> str:
    """Obtiene métricas de telemetría en vivo del VPS."""
    try:
        import psutil
        import subprocess
        mem = psutil.virtual_memory()
        disk = psutil.disk_usage('/')
        load = psutil.getloadavg()
        d_out = subprocess.check_output(['docker', 'ps', '--format', '{{.Names}}']).decode().strip().split()
        return (
            f"• RAM: {mem.used/1024**3:.2f} GB / {mem.total/1024**3:.2f} GB ({mem.percent}% en uso, {mem.available/1024**3:.2f} GB disponible)\n"
            f"• Disco (/): {disk.used/1024**3:.1f} GB / {disk.total/1024**3:.1f} GB ({disk.percent}% en uso, {disk.free/1024**3:.1f} GB libre)\n"
            f"• Carga CPU (Load Avg): {load[0]:.2f}, {load[1]:.2f}, {load[2]:.2f}\n"
            f"• Contenedores Docker activos ({len(d_out)}): {', '.join(d_out[:8])}"
        )
    except Exception as e:
        return f"Error leyendo telemetría VPS: {e}"


def reset_chat_memory(jid: str) -> dict:
    """Borra el historial de conversación en SQLite para reiniciar el chat."""
    if not jid:
        return {"ok": False, "error": "JID no especificado"}
    try:
        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()
        cur.execute("DELETE FROM conversation_memory WHERE jid = ?", (jid,))
        deleted = cur.rowcount
        conn.commit()
        conn.close()
        return {"ok": True, "deleted": deleted, "reply": "🧹 *Nuevo Chat Iniciado*\n\nHe reiniciado la memoria de nuestra conversación. ¿En qué te puedo ayudar hoy? ✨"}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def chat_gemini(user_prompt: str, system_instruction: str = "", jid: str = "", sender_name: str = "") -> dict:
    """Genera respuesta inteligente con Gemini recordando contexto multi-turno continuo y búsqueda web."""
    if not user_prompt or not user_prompt.strip():
        return {"ok": False, "error": "Prompt vacío"}

    client = get_genai_client()
    sys_inst = system_instruction.strip() if system_instruction and system_instruction.strip() else DEFAULT_AI_SYSTEM_INSTRUCTION

    # 1. Búsqueda web automática si la pregunta requiere datos de actualidad / hoy / noticias
    web_snippet = ""
    is_live_query = bool(re.search(r"\b(noticias?|última hora|hoy|actualidad|quién ganó|cuándo juega|precio hoy|qué pasó|sucedió|clima|resultados?|elecciones)\b", user_prompt, re.IGNORECASE))
    if is_live_query:
        web_snippet = fetch_web_context(user_prompt)

    # 2. Contexto financiero en vivo si pregunta por bancos o saldos
    bank_snippet = ""
    is_bank_query = bool(re.search(r"\b(saldo|saldos|cuánto dinero|cuanto dinero|cuánto tengo|cuanto tengo|mis cuentas|banco|bancos|bac|popular|bpdc|plata)\b", user_prompt, re.IGNORECASE))
    if is_bank_query:
        bank_snippet = fetch_bank_context()

    # 3. Contexto de telemetría de VPS en vivo si pregunta por el servidor
    vps_snippet = ""
    is_vps_query = bool(re.search(r"\b(servidor|vps|memoria ram|disco duro|carga cpu|load average|telemetría|telemetria|docker|contenedores)\b", user_prompt, re.IGNORECASE))
    if is_vps_query:
        vps_snippet = fetch_vps_context()

    # 4. Contexto de Aniversario, Natacha y Racha de Amor (nuestro1410.lat)
    aniversario_snippet = ""
    is_aniversario_query = bool(re.search(
        r"\b(aniversario|relaci[oó]n|cu[aá]nto llevo|cuanto llevo|novia|pareja|natacha|natachita|racha|1410|nuestro1410|enamorad[oa]|cu[aá]nto tiempo llevamos)\b",
        user_prompt, re.IGNORECASE
    ))
    if is_aniversario_query:
        try:
            from datetime import date
            today = date.today()
            start_date = date(2026, 10, 14)
            dias_racha = (today - start_date).days
            racha_file = "/var/www/aniversario/racha.json"
            racha_info = {}
            if os.path.exists(racha_file):
                with open(racha_file, "r", encoding="utf-8") as f:
                    racha_info = json.load(f)
            aniversario_snippet = (
                f"Información Oficial de la Relación:\n"
                f"- Pareja: Santiago Delgado (1.80m) y Natacha 'Natachita' (1.46m).\n"
                f"- Fecha de inicio: 14 de octubre de 2026 (se unieron jugando Among Us para no dejarla sola).\n"
                f"- Racha actual: Día {dias_racha} (al día de hoy {today.strftime('%d/%m/%Y')}).\n"
                f"- Hitos: Primeras desveladas por videollamada, partidas de Roblox, salidas en Pérez Zeledón a comer rico, apoyo en sus prácticas de Fudebiol y pasión por las uñas, el sueño de la casita de Navidad y viaje a Corcovado.\n"
                f"- Notificación diaria: 14:10 (2:10 PM) todos los días.\n"
                f"- Misión de hoy: {racha_info.get('daily_mission', 'Hacer feliz a su pareja')}."
                f"- Sitio web: https://nuestro1410.lat\n"
                f"(Instrucción obligatoria: Responde directamente indicando los días exactos de racha que llevan con Natacha y la fecha de inicio, con tono cariñoso y seguro)."
            )
        except Exception as e:
            aniversario_snippet = "Santiago y Natacha (Natachita) iniciaron su relación el 14 de octubre de 2026 (portal https://nuestro1410.lat)."

    # Recuperar turnos previos de memoria SQLite si jid está presente
    history_rows = get_conversation_history_db(jid, limit=8) if jid else []
    
    contents = []
    if history_rows:
        for r in history_rows:
            role = "model" if r["role"] in ("assistant", "model") else "user"
            txt = (r["message_text"] or "").strip()
            if txt:
                contents.append(types.Content(
                    role=role,
                    parts=[types.Part.from_text(text=txt)]
                ))
    
    # Preparar mensaje actual del usuario con contextos dinámicos si aplican
    effective_user_prompt = user_prompt
    if web_snippet:
        effective_user_prompt += f"\n\n[🌐 INFORMACIÓN EN TIEMPO REAL DESDE LA WEB / NOTICIAS]:\n{web_snippet}\n(Responde de forma natural incorporando estos datos actualizados)"
    if bank_snippet:
        effective_user_prompt += f"\n\n[💳 SALDOS BANCARIOS REALES EN VIVO (BAC Y BANCO POPULAR)]:\n{bank_snippet}\n(Responde de forma clara y ordenada con estos saldos reales de Santiago)"
    if vps_snippet:
        effective_user_prompt += f"\n\n[🖥️ TELEMETRÍA EN VIVO DEL VPS]:\n{vps_snippet}\n(Responde con el estado técnico real del servidor)"
    if aniversario_snippet:
        effective_user_prompt += f"\n\n[❤️ DATOS DE RELACIÓN Y ANIVERSARIO (SANTIAGO & NATACHA)]:\n{aniversario_snippet}\n"

    contents.append(types.Content(
        role="user",
        parts=[types.Part.from_text(text=effective_user_prompt)]
    ))

    last_err = None
    for model_name in CANDIDATE_MODELS:
        try:
            resp = client.models.generate_content(
                model=model_name,
                contents=contents,
                config=types.GenerateContentConfig(
                    system_instruction=sys_inst,
                    temperature=0.7,
                    max_output_tokens=2048,
                )
            )
            text = (resp.text or "").strip()
            if text:
                # Normalizar formato Markdown para WhatsApp
                formatted = re.sub(r"\*\*(.*?)\*\*", r"*\1*", text)
                if jid:
                    save_conversation_turn_db(jid, sender_name, user_prompt, formatted)
                return {"ok": True, "model": model_name, "reply": formatted, "web_search": bool(web_snippet)}
        except Exception as e:
            last_err = str(e)
            continue

    return {"ok": False, "error": last_err or "No se pudo generar respuesta con Gemini."}


def chat_text(user_prompt: str, system_instruction: str = "") -> dict:
    """Wrapper para compatibilidad con código existente."""
    return chat_gemini(user_prompt, system_instruction)


def analyze_vision(image_path: str, user_prompt: str = "", mode: str = "general") -> dict:
    """Analiza una imagen con Gemini Vision (OCR, Sinpe Móvil, diagnóstico o general)."""
    if not image_path or image_path in ("/dev/null", "none", "null") or not os.path.isfile(image_path):
        return chat_text(user_prompt)

    with open(image_path, "rb") as f:
        img_bytes = f.read()

    ext = os.path.splitext(image_path)[1].lower()
    mime = "image/jpeg"
    if ext == ".png":
        mime = "image/png"
    elif ext == ".webp":
        mime = "image/webp"

    client = get_genai_client()
    part = types.Part.from_bytes(data=img_bytes, mime_type=mime)

    if mode == "sinpe":
        system_instruction = (
            "Eres un auditor y validador bancario experto en comprobantes Sinpe Móvil y transferencias bancarias de Costa Rica. "
            "Examina detalladamente la imagen del comprobante o captura de pantalla. "
            "Extrae con precisión milimétrica los siguientes datos en formato limpio y profesional para WhatsApp:\n"
            "🏦 *Entidad / Banco Emisor*\n"
            "🔢 *Número de Comprobante / Referencia / Clave*\n"
            "💰 *Monto Exacto* (ej: ₡25,000 CRC o $50 USD)\n"
            "👤 *Emisor / Pagador* (Nombre y teléfono si aparece)\n"
            "🎯 *Destinatario* (Nombre y teléfono)\n"
            "📅 *Fecha y Hora de la Transacción*\n"
            "📝 *Detalle / Motivo del Pago*\n"
            "✅ *Veredicto de Legitimidad*: Indica si parece un comprobante oficial legítimo o si tiene signos de edición/falsificación."
        )
        prompt_text = user_prompt or "Analiza y extrae los datos de este comprobante Sinpe Móvil."
    elif mode == "ocr":
        system_instruction = (
            "Eres un transcriptor OCR de alta precisión. Extrae TODO el texto visible en la imagen con fidelidad absoluta. "
            "Mantén la estructura, títulos, tablas o listas tal como aparecen. "
            "Si es una factura o recibo, desglosa los montos, subtotales, IVA y total."
        )
        prompt_text = user_prompt or "Transcribe todo el texto legible de esta imagen."
    else:
        system_instruction = (
            "Eres el Asistente IA Visual de AuraFlow Tech (Ing. Santiago Delgado Leiva · auraflowtech.lat). "
            "Analizas fotos, capturas de pantalla, diagramas técnicos, equipos de telecomunicaciones (routers, fibras, OLT, ONUs, switches), "
            "código fuente o documentos con claridad, detalle técnico y en perfecto español (tono cercano y profesional costarricense). "
            "Formatea tus respuestas con negritas y emojis aptos para WhatsApp."
        )
        prompt_text = user_prompt or "Describe detalladamente esta imagen y responde a lo que se observe en ella."

    last_err = None
    for model_name in CANDIDATE_MODELS:
        try:
            resp = client.models.generate_content(
                model=model_name,
                contents=[prompt_text, part],
                config=types.GenerateContentConfig(
                    system_instruction=system_instruction,
                    temperature=0.3,
                )
            )
            text = resp.text.strip()
            if text:
                return {"ok": True, "model": model_name, "reply": text}
        except Exception as e:
            last_err = str(e)
            continue

    return {"ok": False, "error": last_err or "No se pudo procesar la imagen con los modelos de visión."}


def analyze_pdf(pdf_path: str, user_prompt: str = "") -> dict:
    """Lee y extrae texto de un archivo PDF y genera resumen o respuestas con Gemini."""
    if not os.path.isfile(pdf_path):
        return {"ok": False, "error": f"Archivo PDF no encontrado: {pdf_path}"}

    try:
        reader = pypdf.PdfReader(pdf_path)
        total_pages = len(reader.pages)
        pages_to_read = min(total_pages, 25)
        extracted_text = []

        for i in range(pages_to_read):
            page_text = reader.pages[i].extract_text() or ""
            if page_text.strip():
                extracted_text.append(f"--- PÁGINA {i+1} ---\n{page_text.strip()}")

        full_text = "\n\n".join(extracted_text)
        if not full_text.strip():
            return {"ok": False, "error": "El documento PDF no contiene texto digital legible (podría ser un escaneo o imagen pura; intenta enviarlo como imagen para OCR)."}

        text_chunk = full_text[:40000]

        client = get_genai_client()
        system_instruction = (
            "Eres el Analista de Documentos de AuraFlow Tech. Analizas contratos, informes, facturas, manuales técnicos y documentos en PDF. "
            "Genera respuestas claras, concisas y ejecutivas formateadas para WhatsApp, con viñetas y negritas destacadas."
        )

        prompt = (
            f"El usuario te adjuntó un documento PDF de {total_pages} páginas. "
            f"Consulta del usuario: \"{user_prompt or 'Genera un resumen ejecutivo de los puntos clave, cifras importantes y conclusiones del documento.'}\"\n\n"
            f"CONTENIDO DEL DOCUMENTO:\n\"\"\"\n{text_chunk}\n\"\"\""
        )

        last_err = None
        for model_name in CANDIDATE_MODELS:
            try:
                resp = client.models.generate_content(
                    model=model_name,
                    contents=prompt,
                    config=types.GenerateContentConfig(
                        system_instruction=system_instruction,
                        temperature=0.3,
                    )
                )
                text = resp.text.strip()
                if text:
                    return {
                        "ok": True,
                        "pages": total_pages,
                        "analyzed_pages": pages_to_read,
                        "model": model_name,
                        "reply": text,
                    }
            except Exception as e:
                last_err = str(e)
                continue

        return {"ok": False, "error": last_err or "Error analizando el contenido del PDF con Gemini."}
    except Exception as exc:
        return {"ok": False, "error": f"Error leyendo archivo PDF: {exc}"}


def search_live_news(query: str = "Costa Rica") -> dict:
    """Busca noticias de última hora en vivo vía Google News RSS y resúmenes de Wikipedia."""
    clean_q = query.strip() or "Costa Rica"
    results = []

    try:
        url = f"https://news.google.com/rss/search?q={urllib.parse.quote(clean_q)}&hl=es-419&gl=CR&ceid=CR:es-419"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64)"})
        with urllib.request.urlopen(req, timeout=7) as r:
            tree = ET.fromstring(r.read())
            items = tree.findall(".//item")
            for it in items[:6]:
                title = (it.find("title").text or "").strip()
                pub_date = (it.find("pubDate").text or "").strip()
                link = (it.find("link").text or "").strip()
                if title:
                    results.append({"title": title, "date": pub_date, "link": link})
    except Exception:
        pass

    wiki_res = None
    try:
        wiki_url = f"https://es.wikipedia.org/w/api.php?action=query&list=search&srsearch={urllib.parse.quote(clean_q)}&utf8=&format=json&srlimit=1"
        req_w = urllib.request.Request(wiki_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req_w, timeout=5) as r_w:
            w_data = json.loads(r_w.read().decode())
            w_items = w_data.get("query", {}).get("search", [])
            if w_items:
                w_title = w_items[0].get("title")
                w_snippet = re.sub(r"<[^>]+>", "", w_items[0].get("snippet", ""))
                wiki_res = {"title": w_title, "snippet": html.unescape(w_snippet)}
    except Exception:
        pass

    if not results and not wiki_res:
        return {"ok": False, "query": clean_q, "error": f"No se encontraron noticias ni información reciente sobre '{clean_q}'."}

    lines = [f"📰 *Noticias y Búsqueda en Vivo: {clean_q}*", ""]
    for i, it in enumerate(results[:5], 1):
        lines.append(f"{i}. *{it['title']}*")
        if it.get("date"):
            lines.append(f"   🕒 _{it['date'][:16]}_")
        lines.append("")

    if wiki_res:
        lines.append(f"📚 *Referencia Enciclopédica ({wiki_res['title']}):*")
        lines.append(f"{wiki_res['snippet']}...")
        lines.append("")

    lines.append("⚡ _Búsqueda en tiempo real · AuraFlow Tech_")
    return {"ok": True, "query": clean_q, "reply": "\n".join(lines).strip()}


def generate_ai_image(prompt: str, out_path: str = "") -> dict:
    """Genera una imagen con IA a partir de texto y la guarda en out_path."""
    clean_prompt = prompt.strip()
    if not clean_prompt:
        return {"ok": False, "error": "Debes especificar qué imagen deseas generar."}

    if not out_path:
        out_dir = "/root/aura-flow-tech/wabot/public/media/images"
        os.makedirs(out_dir, exist_ok=True)
        import time
        out_path = os.path.join(out_dir, f"ai_img_{int(time.time()*1000)}.jpg")

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)

    encoded_prompt = urllib.parse.quote(clean_prompt)
    img_url = f"https://image.pollinations.ai/prompt/{encoded_prompt}?width=1024&height=1024&model=flux&nologo=true&enhance=true"
    req = urllib.request.Request(img_url, headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64)"})

    try:
        with urllib.request.urlopen(req, timeout=35) as resp:
            data = resp.read()
            if len(data) < 1000:
                return {"ok": False, "error": "La imagen generada está vacía o falló el servicio de renderizado."}
            with open(out_path, "wb") as f_out:
                f_out.write(data)
            return {"ok": True, "prompt": clean_prompt, "path": out_path, "bytes": len(data)}
    except Exception as e:
        try:
            fallback_url = f"https://image.pollinations.ai/prompt/{encoded_prompt}?width=768&height=768&model=turbo&nologo=true"
            req2 = urllib.request.Request(fallback_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req2, timeout=25) as resp2:
                data2 = resp2.read()
                if len(data2) >= 1000:
                    with open(out_path, "wb") as f_out:
                        f_out.write(data2)
                    return {"ok": True, "prompt": clean_prompt, "path": out_path, "bytes": len(data2)}
        except Exception:
            pass
        return {"ok": False, "error": f"Error generando imagen: {e}"}


def check_nap_feasibility(lat: float, lon: float, radio_max_m: float = 1500.0) -> dict:
    """Calcula la distancia geodésica a todas las cajas NAP de la red de fibra."""
    db_path = "/root/aura-agent-framework/reycom_naps_local.db"
    if not os.path.isfile(db_path):
        return {"ok": False, "error": "Base de datos de NAPs de red no encontrada."}

    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("SELECT codigo, tipo, sector, puertos_totales, puertos_libres, potencia_dbm, splitter_ratio, latitud, longitud, estado, notas FROM puntos_red")
    rows = cur.fetchall()
    conn.close()

    results = []
    R = 6371000.0
    phi1 = math.radians(lat)

    for r in rows:
        n_lat, n_lon = r[7], r[8]
        phi2 = math.radians(n_lat)
        dphi = math.radians(n_lat - lat)
        dlambda = math.radians(n_lon - lon)
        a = math.sin(dphi / 2)**2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2)**2
        c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
        dist_m = R * c
        if dist_m <= radio_max_m:
            results.append({
                "codigo": r[0],
                "tipo": r[1],
                "sector": r[2],
                "puertos_totales": r[3],
                "puertos_libres": r[4],
                "potencia_dbm": r[5],
                "splitter_ratio": r[6],
                "lat": n_lat,
                "lon": n_lon,
                "estado": r[9],
                "notas": r[10],
                "distancia_m": round(dist_m, 1),
            })

    results.sort(key=lambda x: x["distancia_m"])

    if not results:
        return {
            "ok": True,
            "factible": False,
            "lat": lat,
            "lon": lon,
            "reply": f"📍 *Evaluación Cobertura Fibra Óptica (FTTH)*\n\nCoordenadas: `{lat:.4f}, {lon:.4f}`\n\n🔴 *FUERA DE COBERTURA DIRECTA*\nNo se encontraron cajas NAP en un radio de {int(radio_max_m)} metros.\nSe requiere diseño o ampliación de red troncal para llegar a este punto."
        }

    top = results[0]
    dist = top["distancia_m"]
    is_factible = dist <= 300.0
    is_extendido = 300.0 < dist <= 600.0

    if is_factible:
        estado_badge = "🟢 *FACTIBLE PARA INSTALACIÓN INMEDIATA*"
        det_dist = f"• 📏 *Distancia de acometida (Drop):* {dist} metros (Óptimo ≤ 300m)"
    elif is_extendido:
        estado_badge = "🟡 *FACTIBLE CON DROP EXTENDIDO*"
        det_dist = f"• 📏 *Distancia de acometida (Drop):* {dist} metros (Requiere bobina extendida 300-600m)"
    else:
        estado_badge = "🔴 *REQUIERE VALIDACIÓN TÉCNICA ESPECIAL*"
        det_dist = f"• 📏 *Distancia a la caja más cercana:* {dist} metros (> 600m)"

    lines = [
        "📍 *Estudio de Factibilidad FTTH — AuraFlow*",
        f"Coordenadas GPS: `{lat:.5f}, {lon:.5f}`",
        "",
        estado_badge,
        f"• 📦 *Caja NAP:* `{top['codigo']}` ({top['sector']})",
        det_dist,
        f"• 🔌 *Puertos Libres:* {top['puertos_libres']} de {top['puertos_totales']} (Splitter {top['splitter_ratio']})",
        f"• ⚡ *Nivel Óptico Estimado:* {top['potencia_dbm']} dBm",
        f"• 🏷️ *Referencia de Poste:* {top['notas']}",
        f"• 🛠️ *Estado Operativo:* {top['estado']}",
        "",
        "⚡ _Sistema Spatial SQL FTTH · AuraFlow Tech_"
    ]
    return {
        "ok": True,
        "factible": is_factible or is_extendido,
        "distancia_m": dist,
        "top_nap": top,
        "reply": "\n".join(lines)
    }


def summarize_chat_messages(chat_transcript: str) -> dict:
    """Resume un hilo o grupo de WhatsApp usando Gemini Flash."""
    if not chat_transcript.strip():
        return {"ok": False, "error": "No hay mensajes recientes suficientes para resumir."}

    client = get_genai_client()
    system_instruction = (
        "Eres el Asistente Ejecutivo de AuraFlow Tech. Tu tarea es analizar los mensajes recientes de un grupo o chat de WhatsApp "
        "y generar un resumen ejecutivo ultra-claro, conciso y accionable. "
        "Formatea tu respuesta con negritas y emojis aptos para WhatsApp en 3 partes:\n"
        "1. 📌 *Temas Principales Discutidos*\n"
        "2. 🤝 *Acuerdos y Decisiones Tomadas*\n"
        "3. 📋 *Tareas Pendientes o Próximos Pasos (quién hace qué)*"
    )

    prompt = f"Analiza esta conversación reciente de WhatsApp y genera el resumen ejecutivo:\n\n\"\"\"\n{chat_transcript[:35000]}\n\"\"\""

    for m in CANDIDATE_MODELS:
        try:
            resp = client.models.generate_content(
                model=m,
                contents=prompt,
                config=types.GenerateContentConfig(system_instruction=system_instruction, temperature=0.3)
            )
            text = resp.text.strip()
            if text:
                return {"ok": True, "model": m, "reply": f"📊 *Resumen Ejecutivo del Chat / Grupo*\n\n{text}\n\n⚡ _AuraFlow Group Intelligence_"}
        except Exception:
            continue
    return {"ok": False, "error": "No se pudo generar el resumen con los modelos de IA."}


def get_support_tickets_summary(limit: int = 5) -> dict:
    """Consulta los correos y tickets recientes del agente de soporte Spacemail."""
    db_path = "/root/auraflow-support-agent/support_agent.db"
    if not os.path.isfile(db_path):
        return {"ok": False, "error": "Base de datos de soporte no encontrada."}

    try:
        conn = sqlite3.connect(db_path)
        cur = conn.cursor()
        cur.execute("SELECT sender, subject, category, summary, status, replied_at FROM processed_emails ORDER BY rowid DESC LIMIT ?", (limit,))
        rows = cur.fetchall()
        conn.close()

        if not rows:
            return {"ok": True, "reply": "📬 *Buzón de Soporte (support@auraflowtech.lat)*\n\nNo hay tickets o correos recientes registrados."}

        lines = ["📬 *Buzón de Soporte Oficial (support@auraflowtech.lat)*\n_Últimos tickets atendidos por el Agente Autónomo_\n"]
        for i, r in enumerate(rows, 1):
            sender, subj, cat, summ, st, rep_at = r
            icon = "✅" if "enviado" in (st or "").lower() or "auto" in (st or "").lower() else "⏳"
            lines.append(f"{i}. {icon} *{subj}*")
            lines.append(f"   👤 *De:* {sender}")
            lines.append(f"   🏷️ *Categoría:* {cat} · *Estado:* {st}")
            lines.append(f"   📝 *Resumen:* _{summ}_")
            lines.append("")

        lines.append("⚡ _AuraFlow Support Email Agent v2.0_")
        return {"ok": True, "reply": "\n".join(lines)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def get_recent_invoices(limit: int = 5) -> dict:
    """Obtiene las últimas facturas electrónicas emitidas en el Facturador Oficial o ERP."""
    fact_db = "/root/auraflow-facturador/data/facturador.db"
    if os.path.isfile(fact_db):
        try:
            conn = sqlite3.connect(fact_db)
            cur = conn.cursor()
            cur.execute("SELECT clave, consecutive, client_name, total, currency, status, issue_date FROM invoices ORDER BY id DESC LIMIT ?", (limit,))
            rows = cur.fetchall()
            cur.execute("SELECT COUNT(*), COALESCE(SUM(total), 0) FROM invoices")
            total_count, total_crc = cur.fetchone()
            conn.close()
            if rows:
                lines = [
                    "🧾 *Facturación Electrónica Hacienda CR v4.4*",
                    f"📊 *Historial Global:* {total_count} comprobantes registrados (Total: ₡{total_crc:,.2f} CRC)",
                    "🌐 *Portal Oficial:* https://factura.auraflowtech.lat",
                    "",
                    "_Últimos comprobantes emitidos:_"
                ]
                for i, r in enumerate(rows, 1):
                    c50, c20, client, tot, mon, st, dt = r
                    clean_dt = dt.split("T")[0] if "T" in str(dt) else str(dt)
                    lines.append(f"{i}. *{client}*")
                    lines.append(f"   💰 *Total:* ₡{tot:,.2f} {mon}")
                    lines.append(f"   📄 *Consecutivo:* `{c20}`")
                    lines.append(f"   🏛️ *Estado:* {st.upper()}")
                    lines.append(f"   🕒 *Fecha:* {clean_dt}")
                    lines.append("")
                lines.append("⚡ _AuraFlow Facturador Electrónico v4.4_")
                return {"ok": True, "reply": "\n".join(lines)}
        except Exception:
            pass

    db_path = "/root/aura-flow-tech/backend/aura_flow.db"
    if not os.path.isfile(db_path):
        return {"ok": False, "error": "Base de datos ERP no encontrada."}
    try:
        conn = sqlite3.connect(db_path)
        cur = conn.cursor()
        cur.execute("SELECT clave_50, consecutivo_20, cliente_nombre, total, moneda, estado_hacienda, created_at FROM facturas_cr ORDER BY id DESC LIMIT ?", (limit,))
        rows = cur.fetchall()
        cur.execute("SELECT COUNT(*), COALESCE(SUM(total), 0) FROM facturas_cr")
        total_count, total_crc = cur.fetchone()
        conn.close()

        if not rows:
            return {"ok": True, "reply": "🧾 No hay facturas electrónicas registradas en el sistema.\nPuedes emitir y consultar en: https://factura.auraflowtech.lat"}

        lines = [
            "🧾 *Facturación Electrónica Hacienda CR v4.4*",
            f"📊 *Historial Global:* {total_count} facturas emitidas (Total: ₡{total_crc:,.2f} CRC)",
            "",
            "_Últimos comprobantes generados:_"
        ]
        for i, r in enumerate(rows, 1):
            c50, c20, client, tot, mon, st, dt = r
            lines.append(f"{i}. *{client}*")
            lines.append(f"   💰 *Total:* {tot:,.2f} {mon}")
            lines.append(f"   📄 *Consecutivo:* `{c20}`")
            lines.append(f"   🏛️ *Estado:* {st}")
            lines.append(f"   🕒 *Fecha:* {dt}")
            lines.append("")

        lines.append("⚡ _AuraFlow Facturador Electrónico v4.4_")
        return {"ok": True, "reply": "\n".join(lines)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def emit_invoice_v44(cedula: str, monto: float, detalle: str = "Servicios Tecnológicos AuraFlow Tech", cliente_nombre: str = "") -> dict:
    """Emite una nueva factura electrónica v4.4 a través del API del Facturador (puerto 8000)."""
    clean_ced = re.sub(r"\D", "", cedula)
    if not clean_ced:
        return {"ok": False, "error": "Número de cédula inválido."}

    # Si no se pasó nombre, consultar en Hacienda primero
    if not cliente_nombre:
        try:
            url_h = f"https://api.hacienda.go.cr/fe/ae?identificacion={clean_ced}"
            req_h = urllib.request.Request(url_h, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req_h, timeout=4) as r_h:
                h_data = json.loads(r_h.read().decode())
                cliente_nombre = h_data.get("nombre") or f"Cliente Cédula {clean_ced}"
        except Exception:
            cliente_nombre = f"Cliente Cédula {clean_ced}"

    payload = {
        "cliente_nombre": cliente_nombre,
        "cliente_cedula": clean_ced,
        "cliente_correo": "facturacion@auraflowtech.lat",
        "tipo_doc": "Factura Electrónica",
        "cabys_codigo": "8314300000000",
        "descripcion": detalle,
        "cantidad": 1.0,
        "precio_unitario": monto,
        "tarifa_iva": 13.0,
        "moneda": "CRC",
    }

    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8000/api/facturas",
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            out = json.loads(resp.read().decode("utf-8"))
            fac = out.get("factura", {})
            return {
                "ok": True,
                "factura": fac,
                "reply": (
                    f"✅ *Factura Electrónica v4.4 Emitida Exitosamente*\n\n"
                    f"• 👤 *Cliente:* {fac.get('cliente_nombre')}\n"
                    f"• 🆔 *Cédula:* {fac.get('cliente_cedula')}\n"
                    f"• 💰 *Subtotal:* ₡{fac.get('subtotal', 0):,.2f}\n"
                    f"• 📊 *IVA (13%):* ₡{fac.get('monto_iva', 0):,.2f}\n"
                    f"• 💵 *Total:* ₡{fac.get('total', 0):,.2f} CRC\n"
                    f"• 📄 *Consecutivo:* `{fac.get('consecutivo_20')}`\n"
                    f"• 🏛️ *Estado Hacienda:* {fac.get('estado_hacienda')}\n"
                    f"• 🔑 *Clave 50:* `{fac.get('clave_50')}`\n\n"
                    f"⚡ _AuraFlow Facturador Oficial CR v4.4_"
                )
            }
    except Exception as e:
        return {"ok": False, "error": f"Error conectando con el Facturador (puerto 8000): {e}"}


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Argumentos insuficientes"}))
        sys.exit(1)

    action = sys.argv[1].lower()

    if action == "vision":
        img_p = sys.argv[2] if len(sys.argv) > 2 else ""
        user_p = sys.argv[3] if len(sys.argv) > 3 else ""
        v_mode = sys.argv[4] if len(sys.argv) > 4 else "general"
        res = analyze_vision(img_p, user_p, v_mode)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "chat":
        user_p = sys.argv[2] if len(sys.argv) > 2 else ""
        sys_p = sys.argv[3] if len(sys.argv) > 3 else ""
        jid = sys.argv[4] if len(sys.argv) > 4 else ""
        sender = sys.argv[5] if len(sys.argv) > 5 else ""
        res = chat_gemini(user_p, sys_p, jid, sender)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "reset":
        jid = sys.argv[2] if len(sys.argv) > 2 else ""
        res = reset_chat_memory(jid)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "pdf":
        pdf_p = sys.argv[2] if len(sys.argv) > 2 else ""
        user_p = sys.argv[3] if len(sys.argv) > 3 else ""
        res = analyze_pdf(pdf_p, user_p)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "news":
        q = sys.argv[2] if len(sys.argv) > 2 else "Costa Rica"
        res = search_live_news(q)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "imagen":
        p = sys.argv[2] if len(sys.argv) > 2 else "Paisaje de Costa Rica"
        out_p = sys.argv[3] if len(sys.argv) > 3 else ""
        res = generate_ai_image(p, out_p)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "nap":
        lat = float(sys.argv[2]) if len(sys.argv) > 2 else 9.3748
        lon = float(sys.argv[3]) if len(sys.argv) > 3 else -83.7021
        res = check_nap_feasibility(lat, lon)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "resumen":
        text_transcript = sys.argv[2] if len(sys.argv) > 2 else ""
        res = summarize_chat_messages(text_transcript)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "correos":
        lim = int(sys.argv[2]) if len(sys.argv) > 2 else 5
        res = get_support_tickets_summary(lim)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "facturas":
        lim = int(sys.argv[2]) if len(sys.argv) > 2 else 5
        res = get_recent_invoices(lim)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "facturar":
        ced = sys.argv[2] if len(sys.argv) > 2 else "3101849201"
        monto = float(sys.argv[3]) if len(sys.argv) > 3 else 49500.0
        det = sys.argv[4] if len(sys.argv) > 4 else "Servicio SaaS AuraFlow Tech"
        cli = sys.argv[5] if len(sys.argv) > 5 else ""
        res = emit_invoice_v44(ced, monto, det, cli)
        print(json.dumps(res, ensure_ascii=False))

    else:
        print(json.dumps({"ok": False, "error": f"Acción desconocida: {action}"}))
