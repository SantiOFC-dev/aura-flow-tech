#!/usr/bin/env python3
"""
AuraFlow Tech - Memory & RAG Engine (3-Layer Architecture)
Layer 1: Short-term Context Window (token-bounded rolling history + recent media/files)
Layer 2: Long-term Persistent Memory (user preferences, facts, projects, instructions)
Layer 3: External Retrieval (RAG via SQLite FTS5 BM25 search across docs and notes)
"""

import sys
import os
import json
import time
import re
import sqlite3
from typing import List, Dict, Any, Optional

try:
    from google import genai
    from google.genai import types
except ImportError:
    genai = None

DB_PATH = os.environ.get("DB_PATH", "/root/aura-flow-tech/backend/aura_flow.db")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")
CANDIDATE_MODELS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-2.5-flash-lite"]


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def get_genai_client():
    if genai is None:
        return None
    return genai.Client(api_key=GEMINI_API_KEY)


# ==============================================================================
# LAYER 1: SHORT-TERM MEMORY (Ventana de Contexto + Archivos Recientes)
# ==============================================================================

def get_short_term_context(jid: str, max_turns: int = 10, max_tokens: int = 3500) -> Dict[str, Any]:
    """Recupera los últimos turnos de conversación respetando límite de tokens y archivos recientes."""
    if not jid:
        return {"turns": [], "recent_media": "", "estimated_tokens": 0}

    conn = get_db()
    cur = conn.cursor()
    cur.execute(
        """SELECT sender_name, role, message_text, media_context, timestamp 
           FROM conversation_memory 
           WHERE jid = ? 
           ORDER BY id DESC LIMIT ?""",
        (jid, max_turns * 2)
    )
    rows = cur.fetchall()
    conn.close()

    if not rows:
        return {"turns": [], "recent_media": "", "estimated_tokens": 0}

    # Invertir para orden cronológico
    chronological = list(reversed(rows))
    
    # Evaluar tokens acumulados desde el final hacia el inicio
    selected_turns = []
    total_tokens = 0
    recent_media_snippets = []
    
    # 30 minutos de vigencia para contexto de archivos recientes
    recent_threshold = int(time.time() * 1000) - (30 * 60 * 1000)

    for row in reversed(chronological):
        text = row["message_text"] or ""
        media = row["media_context"] or ""
        approx_tokens = (len(text) + len(media)) // 4
        
        if total_tokens + approx_tokens > max_tokens and selected_tokens:
            break
            
        total_tokens += approx_tokens
        selected_turns.append({
            "role": row["role"],
            "sender_name": row["sender_name"],
            "text": text,
            "media_context": media,
            "timestamp": row["timestamp"]
        })
        
        if media and row["timestamp"] >= recent_threshold:
            recent_media_snippets.append(media)

    selected_turns.reverse()
    
    recent_media_text = "\n---\n".join(recent_media_snippets) if recent_media_snippets else ""
    return {
        "turns": selected_turns,
        "recent_media": recent_media_text,
        "estimated_tokens": total_tokens
    }


def save_conversation_turn(jid: str, sender_name: str, user_text: str, assistant_reply: str, media_context: str = ""):
    """Guarda un intercambio completo en la memoria a corto plazo."""
    if not jid:
        return
    conn = get_db()
    cur = conn.cursor()
    now_ts = int(time.time() * 1000)
    
    # Mensaje de usuario (con contexto multimedia adjunto si existía)
    cur.execute(
        """INSERT INTO conversation_memory (jid, sender_name, role, message_text, media_context, timestamp) 
           VALUES (?, ?, 'user', ?, ?, ?)""",
        (jid, sender_name or "", str(user_text)[:4000], str(media_context)[:3000], now_ts)
    )
    
    # Mensaje de asistente
    if assistant_reply:
        cur.execute(
            """INSERT INTO conversation_memory (jid, sender_name, role, message_text, media_context, timestamp) 
               VALUES (?, 'AuraFlow Assistant', 'assistant', ?, '', ?)""",
            (jid, str(assistant_reply)[:4000], now_ts + 1)
        )
    conn.commit()
    conn.close()


# ==============================================================================
# LAYER 2: LONG-TERM MEMORY (Preferencias, Proyectos, Instrucciones)
# ==============================================================================

def save_long_term_fact(jid: str, key: str, content: str, category: str = "fact", source: str = "chat") -> bool:
    """Guarda o actualiza un hecho/preferencia/instrucción a largo plazo."""
    if not jid or not key or not content:
        return False
    key_clean = re.sub(r"[^\w\-\.]+", "_", key.strip().lower())[:64]
    conn = get_db()
    cur = conn.cursor()
    now_ts = int(time.time())
    
    cur.execute(
        """INSERT INTO long_term_memory (jid, category, key, content, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(jid, key) DO UPDATE SET
             content = excluded.content,
             category = excluded.category,
             source = excluded.source,
             updated_at = excluded.updated_at""",
        (jid, category, key_clean, content.strip(), source, now_ts, now_ts)
    )
    conn.commit()
    conn.close()
    return True


def get_long_term_memories(jid: str) -> List[Dict[str, Any]]:
    """Obtiene todos los recuerdos persistentes para un JID específico o globales."""
    conn = get_db()
    cur = conn.cursor()
    cur.execute(
        """SELECT category, key, content, updated_at 
           FROM long_term_memory 
           WHERE jid = ? OR jid = 'global'
           ORDER BY category, updated_at DESC""",
        (jid,)
    )
    rows = cur.fetchall()
    conn.close()
    return [dict(r) for r in rows]


def delete_long_term_memory(jid: str, key: str) -> bool:
    """Borra un recuerdo específico por clave."""
    key_clean = re.sub(r"[^\w\-\.]+", "_", key.strip().lower())[:64]
    conn = get_db()
    cur = conn.cursor()
    cur.execute("DELETE FROM long_term_memory WHERE (jid = ? OR jid = 'global') AND key = ?", (jid, key_clean))
    deleted = cur.rowcount > 0
    conn.commit()
    conn.close()
    return deleted


def auto_extract_and_save_facts(jid: str, user_text: str, client: Optional[any] = None) -> List[Dict[str, str]]:
    """Detecta si el usuario está dando instrucciones permanentes, preferencias o datos clave."""
    if not user_text or len(user_text) < 8:
        return []

    # Heurística rápida por regex
    triggers = [
        r"(?:recuerda|guarda|apunta|memoriza)\s+(?:que|esto:?)\s+(.+)",
        r"(?:mi\s+(?:nombre|correo|empresa|cedula|cédula|teléfono|telefono|tarifa|dirección|direccion|cliente))\s+es\s+(.+)",
        r"(?:siempre|a partir de ahora|de ahora en adelante)\s+(.+)"
    ]
    
    extracted = []
    for pattern in triggers:
        match = re.search(pattern, user_text, re.IGNORECASE)
        if match:
            raw_fact = match.group(1).strip()
            # Derivar key simple
            first_words = "_".join(re.findall(r"\w+", raw_fact.lower())[:3]) or "dato"
            save_long_term_fact(jid, first_words, raw_fact, category="user_preference", source="auto_extract")
            extracted.append({"key": first_words, "content": raw_fact})
            break

    return extracted


# ==============================================================================
# LAYER 3: EXTERNAL RETRIEVAL (RAG con FTS5 BM25 sobre Documentos y Notas)
# ==============================================================================

def index_knowledge_document(title: str, category: str, content: str, source: str = "manual") -> bool:
    """Indexa un documento o fragmento en la tabla virtual FTS5 para búsqueda RAG."""
    if not title or not content:
        return False
    conn = get_db()
    cur = conn.cursor()
    cur.execute(
        """INSERT INTO knowledge_rag (title, category, content, source) 
           VALUES (?, ?, ?, ?)""",
        (title.strip(), category.strip(), content.strip(), source.strip())
    )
    conn.commit()
    conn.close()
    return True


def rag_search(query: str, limit: int = 3) -> List[Dict[str, Any]]:
    """Búsqueda semántica/léxica con FTS5 BM25 ranking."""
    if not query:
        return []
    
    # Extraer palabras alfanuméricas limpias (mínimo 3 letras)
    words = re.findall(r"\b[A-Za-z0-9áéíóúÁÉÍÓÚñÑ]{3,}\b", query)
    if not words:
        return []
    
    # Construir consulta OR para FTS5
    fts_query = " OR ".join([f'"{w}"*' for w in words[:6]])
    
    conn = get_db()
    cur = conn.cursor()
    results = []
    
    try:
        cur.execute(
            """SELECT title, category, content, source, bm25(knowledge_rag) as rank 
               FROM knowledge_rag 
               WHERE knowledge_rag MATCH ? 
               ORDER BY rank ASC 
               LIMIT ?""",
            (fts_query, limit)
        )
        for r in cur.fetchall():
            results.append({
                "title": r["title"],
                "category": r["category"],
                "content": r["content"],
                "source": r["source"],
                "rank": round(float(r["rank"]), 3)
            })
    except Exception as e:
        # Fallback a LIKE si FTS5 diera algún problema de sintaxis
        pass

    # Buscar también en notas rápidas (bot_notes)
    try:
        for w in words[:3]:
            cur.execute(
                """SELECT content, created_at FROM bot_notes 
                   WHERE content LIKE ? ORDER BY id DESC LIMIT 2""",
                (f"%{w}%",)
            )
            for row in cur.fetchall():
                results.append({
                    "title": "Nota Rápida Guardada",
                    "category": "bot_note",
                    "content": row["content"],
                    "source": f"bot_notes ({row['created_at']})",
                    "rank": 0.5
                })
    except Exception:
        pass

    conn.close()
    return results[:limit]


# ==============================================================================
# PIPELINE UNIFICADO: EJECUCIÓN CON LAS 3 CAPAS
# ==============================================================================

def execute_smart_chat(jid: str, user_prompt: str, sender_name: str = "", recent_media: str = "") -> Dict[str, Any]:
    """
    Ejecuta el pipeline completo de IA combinando:
    1. Memoria a corto plazo (turnos previos + contexto de archivos recientes).
    2. Memoria a largo plazo (preferencias y hechos recordados).
    3. Recuperación externa RAG (documentos relevantes indexados).
    """
    if not user_prompt.strip():
        return {"ok": False, "error": "Prompt vacío"}

    client = get_genai_client()
    if not client:
        return {"ok": False, "error": "Google GenAI SDK no disponible"}

    # 1. Capa 1: Contexto a corto plazo
    short_term = get_short_term_context(jid, max_turns=8, max_tokens=3000)
    
    # 2. Capa 2: Memoria a largo plazo
    long_term = get_long_term_memories(jid)
    
    # Auto-extraer hechos si el usuario declaró algo explícito
    newly_extracted = auto_extract_and_save_facts(jid, user_prompt, client)

    # 3. Capa 3: Búsqueda RAG
    rag_matches = rag_search(user_prompt, limit=3)

    # Construir bloque de memoria a largo plazo
    ltm_section = ""
    if long_term:
        ltm_section = "🧠 [MEMORIA A LARGO PLAZO Y PREFERENCIAS DEL USUARIO]:\n" + "\n".join(
            [f"- {m['key']} ({m['category']}): {m['content']}" for m in long_term]
        ) + "\n\n"

    # Construir bloque RAG
    rag_section = ""
    if rag_matches:
        rag_section = "📚 [DOCUMENTOS Y DATOS RECUPERADOS EXTERNOS (RAG)]:\n" + "\n".join(
            [f"• [{m['category'].upper()}] {m['title']}: {m['content']}" for m in rag_matches]
        ) + "\n\n"

    # Contexto de archivos recientes (si el usuario mandó un PDF o imagen antes)
    media_context_active = recent_media or short_term.get("recent_media", "")
    media_section = ""
    if media_context_active:
        media_section = f"📎 [CONTEXTO DE ARCHIVO RECIENTE EN ESTA SESIÓN]:\n{media_context_active}\n\n"

    # Historial de turnos
    history_section = ""
    if short_term["turns"]:
        history_section = "💬 [HISTORIAL RECIENTE DE LA CONVERSACIÓN]:\n" + "\n".join(
            [f"{t['sender_name'] or t['role']}: {t['text']}" for t in short_term["turns"]]
        ) + "\n\n"

    system_instruction = (
        "Eres el Asistente Inteligente de Santiago Delgado y AuraFlow Tech en WhatsApp.\n"
        "Cuentas con arquitectura de triple memoria:\n"
        "1. Memoria a corto plazo (recuerdas lo que se habló recién y archivos enviados).\n"
        "2. Memoria a largo plazo (recuerdas datos, preferencias del cliente y proyectos pasados).\n"
        "3. Recuperación externa RAG (usas datos de la base de conocimiento cuando aplica).\n\n"
        "Instrucciones de respuesta:\n"
        "- Responde en tono natural, cálido y conciso al estilo costarricense.\n"
        "- Si el usuario te pregunta por algo que está en tu Memoria a Largo Plazo o en los Documentos RAG, utilízalo con precisión sin inventar.\n"
        "- Sé directo y resolutivo. Si la respuesta requiere pasos, usa viñetas cortas."
    )

    full_prompt = (
        f"{ltm_section}"
        f"{rag_section}"
        f"{media_section}"
        f"{history_section}"
        f"Mensaje actual del usuario ({sender_name or 'Usuario'}):\n{user_prompt}"
    )

    last_err = None
    response_text = ""
    used_model = ""

    for model_name in CANDIDATE_MODELS:
        try:
            resp = client.models.generate_content(
                model=model_name,
                contents=full_prompt,
                config=types.GenerateContentConfig(
                    system_instruction=system_instruction,
                    temperature=0.4,
                    max_output_tokens=1200
                )
            )
            if resp and resp.text:
                response_text = resp.text.strip()
                used_model = model_name
                break
        except Exception as e:
            last_err = str(e)
            continue

    if not response_text:
        return {"ok": False, "error": last_err or "No se pudo generar respuesta con Gemini"}

    # Guardar en memoria a corto plazo
    save_conversation_turn(jid, sender_name, user_prompt, response_text, media_context=recent_media)

    return {
        "ok": True,
        "reply": response_text,
        "model": used_model,
        "long_term_count": len(long_term),
        "rag_sources": [m["title"] for m in rag_matches],
        "newly_saved_facts": newly_extracted
    }


# ==============================================================================
# CLI HANDLER (Para llamadas desde Node.js o shell)
# ==============================================================================

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Acción requerida"}))
        sys.exit(1)

    action = sys.argv[1]

    if action == "chat":
        # python3 memory_engine.py chat <jid> <user_prompt> [sender_name] [media_context]
        jid = sys.argv[2] if len(sys.argv) > 2 else ""
        prompt = sys.argv[3] if len(sys.argv) > 3 else ""
        sender_name = sys.argv[4] if len(sys.argv) > 4 else ""
        media_ctx = sys.argv[5] if len(sys.argv) > 5 else ""
        res = execute_smart_chat(jid, prompt, sender_name, media_ctx)
        print(json.dumps(res, ensure_ascii=False))

    elif action == "save_fact":
        # python3 memory_engine.py save_fact <jid> <key> <content> [category]
        jid = sys.argv[2] if len(sys.argv) > 2 else ""
        key = sys.argv[3] if len(sys.argv) > 3 else ""
        content = sys.argv[4] if len(sys.argv) > 4 else ""
        cat = sys.argv[5] if len(sys.argv) > 5 else "fact"
        ok = save_long_term_fact(jid, key, content, cat)
        print(json.dumps({"ok": ok, "key": key}))

    elif action == "get_memories":
        # python3 memory_engine.py get_memories <jid>
        jid = sys.argv[2] if len(sys.argv) > 2 else ""
        mems = get_long_term_memories(jid)
        print(json.dumps({"ok": True, "memories": mems}, ensure_ascii=False))

    elif action == "delete_fact":
        # python3 memory_engine.py delete_fact <jid> <key>
        jid = sys.argv[2] if len(sys.argv) > 2 else ""
        key = sys.argv[3] if len(sys.argv) > 3 else ""
        ok = delete_long_term_memory(jid, key)
        print(json.dumps({"ok": ok}))

    elif action == "rag_index":
        # python3 memory_engine.py rag_index <title> <category> <content> [source]
        title = sys.argv[2] if len(sys.argv) > 2 else ""
        cat = sys.argv[3] if len(sys.argv) > 3 else ""
        content = sys.argv[4] if len(sys.argv) > 4 else ""
        src = sys.argv[5] if len(sys.argv) > 5 else "manual"
        ok = index_knowledge_document(title, cat, content, src)
        print(json.dumps({"ok": ok, "title": title}))

    elif action == "rag_search":
        # python3 memory_engine.py rag_search <query> [limit]
        query = sys.argv[2] if len(sys.argv) > 2 else ""
        lim = int(sys.argv[3]) if len(sys.argv) > 3 else 3
        matches = rag_search(query, lim)
        print(json.dumps({"ok": True, "matches": matches}, ensure_ascii=False))

    else:
        print(json.dumps({"ok": False, "error": f"Acción desconocida: {action}"}))


if __name__ == "__main__":
    main()
