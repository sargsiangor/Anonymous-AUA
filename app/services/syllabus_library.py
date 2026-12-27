"""Token-efficient AUA Course Syllabus Library parser, duplicate detector, and file manager.

Key optimization & security principles:
- Accepts strictly `.pdf` and `.docx` up to 8 MB, validated via magic bytes + parser / zip-bomb checks.
- Extracts text locally first (`pypdf` for PDF, `zipfile` + XML for DOCX including headers) and computes
  both `file_sha256` and normalized `content_sha256` BEFORE any AI call so duplicates cost 0 tokens.
- Trims extracted text to a high-signal ~6,000-char excerpt (~1,400 input tokens) focusing on the
  syllabus header/overview plus grading/attendance/exam/policy sections — cutting token usage ~85-95%.
- For scanned image-only PDFs (< 80 extracted chars), slices only the first 3 pages before vision OCR.
- Calls `gemini-2.5-flash-lite` with `thinking_budget=0` and `max_output_tokens=480` (falling back to
  `gemini-2.5-flash` only on model error), plus a 30-min in-memory scan cache so retries cost 0 tokens.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import re
import secrets
import time
import unicodedata
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote
import xml.etree.ElementTree as ET
import zipfile

from pydantic import BaseModel, Field
from pypdf import PdfReader, PdfWriter

from app.config import settings

try:
    from google import genai
    from google.genai import types as genai_types
except Exception:  # pragma: no cover
    genai = None  # type: ignore
    genai_types = None  # type: ignore

logger = logging.getLogger("aua_syllabus_library")

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
SYLLABUS_LIBRARY_DIR = PROJECT_ROOT / "syllabus_library"
SYLLABUS_STAGING_DIR = SYLLABUS_LIBRARY_DIR / "_staging"
SYLLABUS_LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
SYLLABUS_STAGING_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_LIBRARY_EXTENSIONS = {".pdf", ".docx"}
MAX_LIBRARY_UPLOAD_BYTES = 8 * 1024 * 1024  # 8 MB
MAX_DOCX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024  # 25 MB zip-bomb defense
MAX_DOCX_ZIP_ENTRIES = 500

STAGING_TTL_SECONDS = 45 * 60  # 45 minutes to review & publish after scan
SCAN_CACHE_TTL_SECONDS = 30 * 60  # 30 minutes scan cache to avoid repeat token spend

# In-memory TTL stores
_STAGED_SCANS: Dict[str, Dict[str, Any]] = {}
_SCAN_RESULT_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}

# High-signal keywords for token-minimizing syllabus excerpt selection
_HIGH_SIGNAL_RE = re.compile(
    r"(grad(?:ing|e|es)|weight|%|exam|midterm|final|quiz|homework|assignment|project|"
    r"attendance|absen(?:ce|t)|tardy|participat|late\s+(?:work|submission|policy)|"
    r"drop(?:ped)?\s+lowest|curve|bonus|extra\s+credit|plagiarism|academic\s+integrity|"
    r"ai\s+policy|chatgpt|office\s+hours|prerequisite|credit|textbook|required\s+reading|"
    r"pass(?:ing)?\s+(?:grade|threshold)|mandatory|evaluation|assessment|breakdown)",
    re.IGNORECASE,
)


class SyllabusLibraryAIError(Exception):
    """Raised when Gemini scanning fails due to upstream API error or timeout."""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


class _LibrarySyllabusScanSchema(BaseModel):
    is_valid_syllabus: bool = Field(
        description="True ONLY if the document is a university course syllabus, course outline, or official course description. False for unrelated documents (memes, textbooks, resumes, random essays, blank pages)."
    )
    rejection_reason: Optional[str] = Field(
        default=None,
        description="If is_valid_syllabus is false, a concise 1-sentence reason.",
    )
    course_code: Optional[str] = Field(
        default=None,
        description="Official course code like 'CS 121', 'CHSS 241', 'BUS 101', 'EC 111'. Null if absent.",
    )
    course_name: Optional[str] = Field(
        default=None,
        description="Clean course title WITHOUT repeating the course code (e.g. 'Data Structures').",
    )
    instructor: Optional[str] = Field(
        default=None,
        description="Instructor / professor full name(s) if stated (e.g. 'Arpi Sargsyan'). Null if absent.",
    )
    term_label: Optional[str] = Field(
        default=None,
        description="Semester & year or date if stated (e.g. 'Fall 2026', 'Spring 2027', 'Summer 2025'). Null if absent.",
    )
    summary: str = Field(
        default="",
        description="Very short 1-2 sentence overview of what this course is about (<= 220 chars).",
    )
    highlights: List[str] = Field(
        default_factory=list,
        description="3 to 5 ultra-concise bullet points of the MOST important things students should consider: grading breakdown/weights, exams/final, attendance/absence rules, late/drop policies, major projects/prerequisites. Each bullet <= 130 chars.",
    )


def normalize_course_code(raw: Optional[str]) -> str:
    """Normalize codes like 'cs121', 'CS-121', 'chss 241a' -> 'CS 121', 'CHSS 241A'."""
    text = re.sub(r"\s+", " ", (raw or "").strip().upper())
    if not text:
        return ""
    m = re.match(r"^([A-Z]{2,6})\s*[-_/]?\s*(\d{2,4}[A-Z]?)(?:\b.*)?$", text)
    if m:
        return f"{m.group(1)} {m.group(2)}"[:32]
    # Clean general fallback
    cleaned = re.sub(r"[^A-Z0-9 \-]", "", text).strip()
    return re.sub(r"\s+", " ", cleaned)[:32]


def extract_subject_prefix(course_code: str) -> str:
    """Derive subject/department prefix (e.g. 'CS 121' -> 'CS', 'CHSS 241' -> 'CHSS')."""
    clean = (course_code or "").strip().upper()
    m = re.match(r"^([A-Z]{2,8})", clean)
    if m:
        return m.group(1)[:16]
    return "OTHER"


def normalize_term_label(raw: Optional[str]) -> Optional[str]:
    """Normalize common semester strings (e.g. 'fall2026', 'SPRING 2027' -> 'Fall 2026', 'Spring 2027')."""
    text = re.sub(r"\s+", " ", (raw or "").strip())
    if not text:
        return None
    m = re.match(r"^(fall|spring|summer|winter)\s*[-/,]?\s*(20\d{2})$", text, re.IGNORECASE)
    if m:
        return f"{m.group(1).capitalize()} {m.group(2)}"
    m_rev = re.match(r"^(20\d{2})\s*[-/,]?\s*(fall|spring|summer|winter)$", text, re.IGNORECASE)
    if m_rev:
        return f"{m_rev.group(2).capitalize()} {m_rev.group(1)}"
    return text[:64]


def clean_highlights_list(raw_highlights: Any) -> List[str]:
    """Normalize highlights into a clean deduplicated list of concise student takeaways."""
    if isinstance(raw_highlights, str):
        items = [ln.strip() for ln in raw_highlights.splitlines() if ln.strip()]
    elif isinstance(raw_highlights, list):
        items = [str(x or "").strip() for x in raw_highlights]
    else:
        items = []

    out: List[str] = []
    seen = set()
    for item in items:
        clean = re.sub(r"^[\-\*•·\d\.\)\s]+", "", item).strip()
        clean = re.sub(r"\s+", " ", clean)[:220]
        if len(clean) < 3:
            continue
        low = clean.lower()
        if low in seen:
            continue
        seen.add(low)
        out.append(clean)
        if len(out) >= 8:
            break
    return out


def _sanitize_filename_segment(value: Optional[str], max_len: int = 64) -> str:
    if not value:
        return ""
    s = unicodedata.normalize("NFKC", str(value))
    # Replace path separators & unsafe filesystem characters with spaces
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", s)
    s = re.sub(r"\s+", " ", s).strip(" .-_")
    return s[:max_len].strip(" .-_")


def build_download_filename(
    course_code: str,
    course_name: str,
    instructor: Optional[str],
    term_label: Optional[str],
    file_ext: str,
) -> str:
    """Build meaningful filename: 'CS 121 - Data Structures - Arpi Sargsyan - Fall 2026.pdf'."""
    ext = file_ext.lower() if file_ext.startswith(".") else f".{file_ext.lower()}"
    if ext not in ALLOWED_LIBRARY_EXTENSIONS:
        ext = ".pdf"

    parts: List[str] = []
    c_code = _sanitize_filename_segment(course_code, max_len=24)
    c_name = _sanitize_filename_segment(course_name, max_len=68)
    c_inst = _sanitize_filename_segment(instructor, max_len=42)
    c_term = _sanitize_filename_segment(term_label, max_len=24)

    if c_code:
        parts.append(c_code)
    if c_name:
        # Avoid duplicating code inside name if name starts with code
        if c_code and c_name.upper().startswith(c_code.upper()):
            trimmed = c_name[len(c_code):].lstrip(" -–—:")
            if trimmed:
                parts.append(trimmed)
        else:
            parts.append(c_name)
    if c_inst:
        parts.append(c_inst)
    if c_term:
        parts.append(c_term)

    stem = " - ".join(parts) if parts else "AUA_Syllabus"
    if len(stem) > 150:
        stem = stem[:150].rstrip(" -_.")
    return f"{stem}{ext}"


def build_content_disposition_header(filename: str, inline: bool = False) -> str:
    """Build RFC 6266 / RFC 5987 safe Content-Disposition header supporting UTF-8 & ASCII fallback."""
    disposition = "inline" if inline else "attachment"
    safe_utf8 = re.sub(r"[\r\n\"\\]+", " ", filename).strip() or "syllabus.pdf"
    ascii_fallback = (
        unicodedata.normalize("NFKD", safe_utf8)
        .encode("ascii", "ignore")
        .decode("ascii")
        .strip()
    )
    ascii_fallback = re.sub(r"[^A-Za-z0-9 ._\-()]+", "_", ascii_fallback).strip(" ._") or "syllabus.pdf"
    encoded_utf8 = quote(safe_utf8, safe="")
    return f'{disposition}; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded_utf8}'


def validate_library_file(data: bytes, ext: str) -> Tuple[bool, str, str]:
    """Strictly validate PDF or DOCX magic bytes, parser integrity, and zip-bomb/macro safety."""
    if not data:
        return False, "", "Uploaded file is empty."
    if len(data) > MAX_LIBRARY_UPLOAD_BYTES:
        return False, "", "File exceeds the 8 MB limit."

    ext_low = ext.lower() if ext.startswith(".") else f".{ext.lower()}"
    if ext_low == ".pdf":
        if len(data) < 5 or not data.startswith(b"%PDF-"):
            return False, "", "Invalid PDF file signature."
        try:
            reader = PdfReader(io.BytesIO(data))
            if reader.is_encrypted:
                try:
                    reader.decrypt("")
                except Exception:
                    return False, "", "Encrypted/password-protected PDFs are not supported."
            if len(reader.pages) == 0:
                return False, "", "PDF contains no pages."
        except Exception:
            return False, "", "Corrupted or unreadable PDF file."
        return True, "application/pdf", ""

    if ext_low == ".docx":
        if len(data) < 4 or not data.startswith(b"PK\x03\x04"):
            return False, "", "Invalid DOCX file signature."
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                infos = zf.infolist()
                if len(infos) > MAX_DOCX_ZIP_ENTRIES:
                    return False, "", "DOCX archive is too complex or unsafe."
                total_uncompressed = sum(max(0, int(info.file_size)) for info in infos)
                if total_uncompressed > MAX_DOCX_UNCOMPRESSED_BYTES:
                    return False, "", "DOCX uncompressed content exceeds safety limits."
                names = set(zf.namelist())
                if "word/document.xml" not in names:
                    return False, "", "Invalid DOCX document structure."
                if any(n.lower().endswith("vbaproject.bin") for n in names):
                    return False, "", "Macro-enabled Word documents are not permitted."
        except Exception:
            return False, "", "Corrupted or invalid DOCX archive."
        return (
            True,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "",
        )

    return False, "", "Unsupported format. Only .pdf and .docx syllabuses are allowed."


def extract_library_document_text(data: bytes, ext: str) -> str:
    """Extract readable text locally from `.pdf` (via pypdf) or `.docx` (headers + body XML)."""
    ext_low = ext.lower() if ext.startswith(".") else f".{ext.lower()}"

    if ext_low == ".docx":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                names = zf.namelist()
                target_xmls = sorted(
                    n for n in names if re.match(r"^word/header\d*\.xml$", n, re.IGNORECASE)
                )
                if "word/document.xml" in names:
                    target_xmls.append("word/document.xml")

                lines: List[str] = []
                for xml_name in target_xmls:
                    xml_bytes = zf.read(xml_name)
                    root = ET.fromstring(xml_bytes)
                    # Extract paragraph by paragraph so structure/line breaks stay clean
                    for para in root.iter():
                        tag = para.tag.rsplit("}", 1)[-1] if "}" in para.tag else para.tag
                        if tag == "p":
                            parts: List[str] = []
                            for node in para.iter():
                                ntag = node.tag.rsplit("}", 1)[-1] if "}" in node.tag else node.tag
                                if ntag == "t" and node.text:
                                    parts.append(node.text)
                                elif ntag == "tab":
                                    parts.append(" ")
                                elif ntag == "br":
                                    parts.append("\n")
                            joined = "".join(parts).strip()
                            if joined:
                                lines.append(re.sub(r"[ \t]+", " ", joined))
                return "\n".join(lines).strip()
        except Exception as exc:
            logger.warning("DOCX text extraction failed: %s", exc)
            return ""

    if ext_low == ".pdf":
        try:
            reader = PdfReader(io.BytesIO(data))
            if reader.is_encrypted:
                try:
                    reader.decrypt("")
                except Exception:
                    return ""
            pages_text: List[str] = []
            max_pages = min(len(reader.pages), 20)
            total_chars = 0
            for idx in range(max_pages):
                try:
                    pg = reader.pages[idx].extract_text() or ""
                except Exception:
                    pg = ""
                pg = pg.strip()
                if pg:
                    pages_text.append(pg)
                    total_chars += len(pg)
                    if total_chars >= 60_000:
                        break
            return "\n\n".join(pages_text).strip()
        except Exception as exc:
            logger.warning("PDF text extraction failed: %s", exc)
            return ""

    return ""


def compute_content_sha256(extracted_text: str) -> Optional[str]:
    """Compute a format-agnostic SHA-256 hash of normalized syllabus text.

    Catches identical syllabus content even when converted between `.docx` and `.pdf`
    or re-saved with different PDF metadata/timestamps.
    """
    if not extracted_text:
        return None
    norm = unicodedata.normalize("NFKC", extracted_text).lower()
    norm = re.sub(r"[^a-z0-9\u0531-\u058f]+", " ", norm).strip()
    if len(norm) < 120:
        return None
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


def build_compact_syllabus_excerpt(extracted_text: str, max_chars: int = 6000) -> str:
    """Compress a long syllabus into a high-signal <=6,000-char excerpt (~1,400 input tokens).

    Preserves the opening pages (code, title, instructor, term, overview) + high-signal
    grading/attendance/exam/policy lines from later pages while skipping verbose weekly schedules.
    """
    if not extracted_text:
        return ""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in extracted_text.splitlines()]
    lines = [ln for ln in lines if ln]
    full_clean = "\n".join(lines)
    if len(full_clean) <= max_chars:
        return full_clean

    head_budget = int(max_chars * 0.62)  # ~3,720 chars from the top
    tail_budget = max_chars - head_budget - 40

    head_lines: List[str] = []
    head_len = 0
    split_idx = 0
    for idx, ln in enumerate(lines):
        if head_len + len(ln) + 1 > head_budget and head_lines:
            split_idx = idx
            break
        head_lines.append(ln)
        head_len += len(ln) + 1
    else:
        split_idx = len(lines)

    signal_lines: List[str] = []
    signal_len = 0
    seen_low = {ln.lower() for ln in head_lines}
    for ln in lines[split_idx:]:
        if not _HIGH_SIGNAL_RE.search(ln):
            continue
        low = ln.lower()
        if low in seen_low:
            continue
        seen_low.add(low)
        clipped = ln[:260]
        if signal_len + len(clipped) + 1 > tail_budget:
            break
        signal_lines.append(clipped)
        signal_len += len(clipped) + 1

    if signal_lines:
        return "\n".join(head_lines) + "\n\n[KEY POLICY & GRADING EXCERPTS]\n" + "\n".join(signal_lines)
    return "\n".join(head_lines)[:max_chars]


def extract_first_pdf_pages_bytes(raw_bytes: bytes, max_pages: int = 3) -> bytes:
    """Slice only the first N pages of a scanned PDF so vision OCR stays cheap and fast."""
    try:
        reader = PdfReader(io.BytesIO(raw_bytes))
        if len(reader.pages) <= max_pages:
            return raw_bytes
        writer = PdfWriter()
        for idx in range(max_pages):
            writer.add_page(reader.pages[idx])
        out = io.BytesIO()
        writer.write(out)
        sliced = out.getvalue()
        return sliced if sliced else raw_bytes
    except Exception:
        return raw_bytes


def heuristic_extract_syllabus_metadata(extracted_text: str, filename: str) -> Dict[str, Any]:
    """Zero-token deterministic fallback extractor for tests or when Gemini is unconfigured."""
    text = (extracted_text or "").strip()
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    low_full = text.lower()

    syllabus_markers = (
        "syllabus",
        "course outline",
        "grading",
        "instructor",
        "credit",
        "midterm",
        "final exam",
        "attendance",
        "course description",
        "learning outcomes",
        "office hours",
    )
    marker_hits = sum(1 for kw in syllabus_markers if kw in low_full)
    has_code = bool(re.search(r"\b[A-Z]{2,5}\s*[-]?\s*\d{3}[A-Za-z]?\b", text))
    is_valid = marker_hits >= 2 or (marker_hits >= 1 and has_code)

    if not is_valid:
        return {
            "is_valid_syllabus": False,
            "rejection_reason": "This file does not appear to be a university course syllabus.",
            "course_code": "",
            "course_name": "",
            "instructor": None,
            "term_label": None,
            "summary": "",
            "highlights": [],
            "ai_used": False,
        }

    course_code = ""
    course_name = ""
    for ln in lines[:20]:
        m = re.search(r"\b([A-Z]{2,5}\s*[-]?\s*\d{3}[A-Za-z]?)\b(?:\s*[:\-–—]\s*(.+))?", ln)
        if m:
            course_code = normalize_course_code(m.group(1))
            if m.group(2):
                course_name = m.group(2).strip(" :-–—|")[:160]
            break

    if not course_name:
        for ln in lines[:12]:
            m_title = re.match(r"^(?:course\s+(?:title|name))\s*[:\-]\s*(.+)$", ln, re.IGNORECASE)
            if m_title:
                course_name = m_title.group(1).strip()[:160]
                break
    if not course_name:
        stem = Path(filename or "Course").stem.replace("_", " ").replace("-", " ").strip()
        course_name = stem[:140] or "Untitled Course"

    instructor: Optional[str] = None
    for ln in lines[:35]:
        m_inst = re.match(
            r"^(?:instructor|professor|lecturer|faculty|taught\s+by)\s*[:\-]\s*(.+)$",
            ln,
            re.IGNORECASE,
        )
        if m_inst:
            cand = re.split(r"[|;\(\[]|\bemail\b|\boffice\b", m_inst.group(1), maxsplit=1, flags=re.IGNORECASE)[0].strip(" ,:-")
            if cand:
                instructor = cand[:120]
                break

    term_label: Optional[str] = None
    for ln in lines[:35]:
        m_term = re.search(r"\b(Fall|Spring|Summer|Winter)\s*,?\s*(20\d{2})\b", ln, re.IGNORECASE)
        if m_term:
            term_label = normalize_term_label(f"{m_term.group(1)} {m_term.group(2)}")
            break

    highlights: List[str] = []
    for ln in lines:
        if _HIGH_SIGNAL_RE.search(ln) and 12 <= len(ln) <= 180:
            highlights.append(ln)
            if len(highlights) >= 5:
                break

    summary = f"Course syllabus for {course_code + ' — ' if course_code else ''}{course_name}."
    return {
        "is_valid_syllabus": True,
        "rejection_reason": None,
        "course_code": course_code,
        "course_name": course_name,
        "instructor": instructor,
        "term_label": term_label,
        "summary": summary[:240],
        "highlights": clean_highlights_list(highlights),
        "ai_used": False,
    }


def _prune_scan_cache() -> None:
    now = time.monotonic()
    expired = [k for k, (ts, _) in _SCAN_RESULT_CACHE.items() if now - ts > SCAN_CACHE_TTL_SECONDS]
    for k in expired:
        _SCAN_RESULT_CACHE.pop(k, None)


async def scan_syllabus_with_ai(
    *,
    raw_bytes: bytes,
    ext: str,
    mime_type: str,
    extracted_text: str,
    filename: str,
    file_sha256: str,
    content_sha256: Optional[str],
) -> Dict[str, Any]:
    """Extract syllabus metadata & key takeaways with minimal Gemini token spend."""
    _prune_scan_cache()
    cache_keys = [k for k in (file_sha256, content_sha256) if k]
    for ck in cache_keys:
        cached = _SCAN_RESULT_CACHE.get(ck)
        if cached is not None:
            return dict(cached[1])

    api_key = (getattr(settings, "GEMINI_API_KEY", "") or "").strip()
    is_placeholder = (
        not api_key
        or api_key.startswith("your_")
        or api_key in ("placeholder", "test", "none")
    )
    if genai is None or genai_types is None or is_placeholder:
        result = heuristic_extract_syllabus_metadata(extracted_text, filename)
        for ck in cache_keys:
            _SCAN_RESULT_CACHE[ck] = (time.monotonic(), dict(result))
        return result

    compact_text = build_compact_syllabus_excerpt(extracted_text, max_chars=6000)
    is_scanned_pdf = ext.lower() == ".pdf" and len(compact_text) < 80

    # Deliberately short prompt to minimize input tokens while keeping extraction accurate
    prompt = (
        "Extract metadata from this AUA course syllabus into JSON.\n"
        "Rules:\n"
        "- Set is_valid_syllabus=false if this is NOT a course syllabus/outline.\n"
        "- course_code: e.g. 'CS 121', 'CHSS 241' (null if absent).\n"
        "- course_name: clean title without repeating code.\n"
        "- instructor: professor name(s) only (no emails/titles unless needed; null if absent).\n"
        "- term_label: e.g. 'Fall 2026', 'Spring 2027' (null if absent).\n"
        "- summary: 1-2 short sentences on what the course covers (<=220 chars).\n"
        "- highlights: 3-5 short bullets (<=130 chars each) of the MOST important things students should consider: "
        "grading weights/exams, attendance/absence rules, late/drop/curve policies, major projects/prereqs."
    )

    contents: List[Any] = []
    if is_scanned_pdf:
        sliced_pdf = await asyncio.to_thread(extract_first_pdf_pages_bytes, raw_bytes, 3)
        contents.append(genai_types.Part.from_bytes(data=sliced_pdf, mime_type=mime_type))
        contents.append(f"Filename: {filename}\n{prompt}")
    else:
        contents.append(f"Filename: {filename}\n\n{compact_text}\n\n{prompt}")

    client = genai.Client(api_key=api_key)
    config_kwargs: Dict[str, Any] = {
        "temperature": 0.0,
        "response_mime_type": "application/json",
        "response_schema": _LibrarySyllabusScanSchema,
        "max_output_tokens": 520,
    }
    if hasattr(genai_types, "ThinkingConfig"):
        try:
            config_kwargs["thinking_config"] = genai_types.ThinkingConfig(thinking_budget=0)
        except Exception:
            pass
    config = genai_types.GenerateContentConfig(**config_kwargs)

    # Prefer ultra-low-cost gemini-2.5-flash-lite first; fallback to gemini-2.5-flash if needed
    models_to_try = ("gemini-2.5-flash-lite", "gemini-2.5-flash")
    parsed_obj: Optional[Dict[str, Any]] = None
    last_exc: Optional[Exception] = None

    for model_name in models_to_try:
        try:
            response = await asyncio.wait_for(
                client.aio.models.generate_content(
                    model=model_name,
                    contents=contents,
                    config=config,
                ),
                timeout=30.0,
            )
            parsed_attr = getattr(response, "parsed", None)
            if isinstance(parsed_attr, BaseModel):
                parsed_obj = parsed_attr.model_dump()
            elif isinstance(parsed_attr, dict):
                parsed_obj = parsed_attr
            else:
                raw_json_text = (getattr(response, "text", "") or "").strip()
                if not raw_json_text:
                    raise ValueError("Empty Gemini JSON body")
                parsed_obj = json.loads(raw_json_text)
            break
        except asyncio.TimeoutError as exc:
            last_exc = exc
            logger.warning("Syllabus scan timed out on %s for %s", model_name, filename)
        except Exception as exc:
            last_exc = exc
            logger.warning("Syllabus scan failed on %s for %s: %s", model_name, filename, exc)

    if parsed_obj is None:
        # Graceful local heuristic fallback if we have rich extracted text
        if len(compact_text) >= 120:
            fallback = heuristic_extract_syllabus_metadata(extracted_text, filename)
            if fallback.get("is_valid_syllabus"):
                return fallback
        raise SyllabusLibraryAIError(
            "AI syllabus scanner is temporarily unavailable. Please try again in a moment.",
            status_code=503 if isinstance(last_exc, asyncio.TimeoutError) else 502,
        )

    is_valid = bool(parsed_obj.get("is_valid_syllabus"))
    if not is_valid:
        reason = (str(parsed_obj.get("rejection_reason") or "").strip()[:240]) or (
            "This file does not appear to be a university course syllabus."
        )
        result = {
            "is_valid_syllabus": False,
            "rejection_reason": reason,
            "course_code": "",
            "course_name": "",
            "instructor": None,
            "term_label": None,
            "summary": "",
            "highlights": [],
            "ai_used": True,
        }
        return result

    course_code = normalize_course_code(parsed_obj.get("course_code"))
    course_name = re.sub(r"\s+", " ", str(parsed_obj.get("course_name") or "").strip())[:200]
    if not course_name:
        course_name = Path(filename or "Course").stem.replace("_", " ").replace("-", " ").strip()[:160]
    instructor = re.sub(r"\s+", " ", str(parsed_obj.get("instructor") or "").strip())[:160] or None
    term_label = normalize_term_label(parsed_obj.get("term_label"))
    summary = re.sub(r"\s+", " ", str(parsed_obj.get("summary") or "").strip())[:600]
    highlights = clean_highlights_list(parsed_obj.get("highlights"))

    result = {
        "is_valid_syllabus": True,
        "rejection_reason": None,
        "course_code": course_code,
        "course_name": course_name,
        "instructor": instructor,
        "term_label": term_label,
        "summary": summary,
        "highlights": highlights,
        "ai_used": True,
    }
    for ck in cache_keys:
        _SCAN_RESULT_CACHE[ck] = (time.monotonic(), dict(result))
    return result


# ==============================================================================
# Staging & Disk Persistence Helpers
# ==============================================================================

def cleanup_expired_staged_syllabuses() -> None:
    """Remove expired in-memory staging tickets and orphaned files in _staging/."""
    now = time.monotonic()
    expired_tokens = [
        tok for tok, meta in list(_STAGED_SCANS.items()) if now - float(meta.get("created_mono", 0)) > STAGING_TTL_SECONDS
    ]
    for tok in expired_tokens:
        meta = _STAGED_SCANS.pop(tok, None)
        if meta:
            try:
                Path(meta["staging_path"]).unlink(missing_ok=True)
            except Exception:
                pass

    # Sweep orphaned staging files older than TTL (e.g. after server restart)
    wall_now = time.time()
    try:
        SYLLABUS_STAGING_DIR.mkdir(parents=True, exist_ok=True)
        for fp in SYLLABUS_STAGING_DIR.iterdir():
            if fp.is_file() and (wall_now - fp.stat().st_mtime) > STAGING_TTL_SECONDS:
                fp.unlink(missing_ok=True)
    except Exception:
        pass


def stage_scanned_syllabus(
    *,
    raw_bytes: bytes,
    ext: str,
    mime_type: str,
    file_sha256: str,
    content_sha256: Optional[str],
    owner_key: str,
    turnstile_verified: bool,
    extracted_meta: Optional[Dict[str, Any]] = None,
) -> str:
    """Persist validated file to temporary staging and return a single-use scan_token."""
    cleanup_expired_staged_syllabuses()
    SYLLABUS_STAGING_DIR.mkdir(parents=True, exist_ok=True)
    scan_token = secrets.token_urlsafe(24)
    ext_low = ext.lower() if ext.startswith(".") else f".{ext.lower()}"
    staging_path = SYLLABUS_STAGING_DIR / f"{scan_token}{ext_low}"
    staging_path.write_bytes(raw_bytes)
    _STAGED_SCANS[scan_token] = {
        "staging_path": str(staging_path),
        "file_ext": ext_low,
        "mime_type": mime_type,
        "file_size_bytes": len(raw_bytes),
        "file_sha256": file_sha256,
        "content_sha256": content_sha256,
        "owner_key": owner_key,
        "turnstile_verified": bool(turnstile_verified),
        "extracted_meta": dict(extracted_meta or {}),
        "created_mono": time.monotonic(),
    }
    return scan_token


def peek_staged_syllabus(scan_token: str, owner_key: str) -> Optional[Dict[str, Any]]:
    cleanup_expired_staged_syllabuses()
    meta = _STAGED_SCANS.get(scan_token)
    if not meta:
        return None
    if meta.get("owner_key") != owner_key:
        return None
    if not Path(meta["staging_path"]).is_file():
        _STAGED_SCANS.pop(scan_token, None)
        return None
    return meta


def pop_staged_syllabus(scan_token: str, owner_key: str) -> Optional[Dict[str, Any]]:
    meta = peek_staged_syllabus(scan_token, owner_key)
    if not meta:
        return None
    return _STAGED_SCANS.pop(scan_token, None)


def persist_staged_file(staging_path: str, file_ext: str) -> str:
    """Move a staged syllabus atomically into permanent `syllabus_library/` with a random UUID name."""
    SYLLABUS_LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    ext_low = file_ext.lower() if file_ext.startswith(".") else f".{file_ext.lower()}"
    stored_filename = f"{int(time.time())}_{secrets.token_hex(12)}{ext_low}"
    dest = SYLLABUS_LIBRARY_DIR / stored_filename
    Path(staging_path).replace(dest)
    return stored_filename


def delete_stored_syllabus_file(stored_filename: str) -> None:
    """Safely remove a stored syllabus file from `syllabus_library/` (path-traversal protected)."""
    safe_base = Path(stored_filename or "").name
    if not safe_base or safe_base != stored_filename:
        return
    target = SYLLABUS_LIBRARY_DIR / safe_base
    try:
        if target.is_file():
            target.unlink(missing_ok=True)
    except Exception as exc:
        logger.warning("Could not delete syllabus file %s: %s", safe_base, exc)


# ==============================================================================
# Zero-Token Deterministic Request Matching & Verification Helpers
# ==============================================================================

_INSTRUCTOR_TITLE_RE = re.compile(
    r"\b(?:dr|prof|professor|lecturer|instructor|mr|mrs|ms|phd|ph\.d|assoc|asst|adjunct)\b\.?",
    re.IGNORECASE,
)


def _normalize_armenian_token(tok: str) -> str:
    """Normalize minor Armenian transliteration variants (e.g. -ian/-yan, ph/f)."""
    t = tok.lower().strip()
    if len(t) >= 5 and t.endswith("ian"):
        t = t[:-3] + "yan"
    return t


def normalize_instructor_tokens(name: Optional[str]) -> List[str]:
    """Return cleaned, title-stripped lowercase name tokens for fuzzy instructor matching."""
    if not name:
        return []
    cleaned = unicodedata.normalize("NFKC", str(name))
    cleaned = _INSTRUCTOR_TITLE_RE.sub(" ", cleaned)
    cleaned = re.sub(r"[^a-zA-Z\u0531-\u058f]+", " ", cleaned).strip().lower()
    raw_tokens = [_normalize_armenian_token(t) for t in cleaned.split() if t]
    return [t for t in raw_tokens if len(t) >= 1]


def normalize_instructor_for_key(name: Optional[str]) -> str:
    tokens = normalize_instructor_tokens(name)
    return " ".join(tokens)


def instructors_match(requested: Optional[str], candidate: Optional[str]) -> bool:
    """Return True if candidate instructor matches requested instructor (handles titles, initials, -ian/-yan)."""
    req_tokens = normalize_instructor_tokens(requested)
    if not req_tokens:
        return True  # Any Instructor requested

    cand_tokens = normalize_instructor_tokens(candidate)
    if not cand_tokens:
        return False

    if req_tokens == cand_tokens:
        return True

    req_set = set(req_tokens)
    cand_set = set(cand_tokens)

    # All non-initial tokens of the shorter side appear in the other side
    req_words = [t for t in req_tokens if len(t) >= 2]
    cand_words = [t for t in cand_tokens if len(t) >= 2]
    if not req_words or not cand_words:
        return bool(req_set & cand_set)

    # Check surname / shared word overlap
    shared_words = set(req_words) & set(cand_words)
    if not shared_words:
        # Allow 1-char edit distance on surnames (>= 5 chars) for minor typos (e.g. Sargsyan vs Sarkisyan? check prefix/dist)
        def _close(a: str, b: str) -> bool:
            if a == b:
                return True
            if len(a) < 5 or len(b) < 5 or abs(len(a) - len(b)) > 1:
                return False
            # Simple Levenshtein <= 1 check
            if len(a) == len(b):
                return sum(1 for x, y in zip(a, b) if x != y) <= 1
            shorter, longer = (a, b) if len(a) < len(b) else (b, a)
            i = j = diffs = 0
            while i < len(shorter) and j < len(longer):
                if shorter[i] == longer[j]:
                    i += 1
                    j += 1
                else:
                    diffs += 1
                    j += 1
                    if diffs > 1:
                        return False
            return True

        matched_pairs = [
            (rw, cw) for rw in req_words for cw in cand_words if _close(rw, cw)
        ]
        if not matched_pairs:
            return False
        shared_words = {rw for rw, _ in matched_pairs}

    # If requester gave only a surname (1 word), surname match is sufficient
    if len(req_words) == 1:
        return True

    # If candidate gave only a surname (1 word), surname match is sufficient
    if len(cand_words) == 1:
        return True

    # Both have >=2 words (e.g. first + last): require all words match OR surname matches + first initial matches
    if len(shared_words) >= min(len(req_words), len(cand_words)):
        return True

    # Check initial match (e.g., "A. Sargsyan" vs "Arpi Sargsyan")
    req_non_shared = [t for t in req_tokens if t not in shared_words]
    cand_non_shared = [t for t in cand_tokens if t not in shared_words]
    for rt in req_non_shared:
        for ct in cand_non_shared:
            if rt[0] == ct[0] and (len(rt) == 1 or len(ct) == 1 or rt[:3] == ct[:3]):
                return True
    return False


def terms_match(requested: Optional[str], candidate: Optional[str]) -> bool:
    """Return True if candidate semester/date matches requested semester (empty = Any Semester)."""
    req_norm = normalize_term_label(requested)
    if not req_norm:
        return True
    cand_norm = normalize_term_label(candidate)
    if not cand_norm:
        return False
    rl = req_norm.lower()
    cl = cand_norm.lower()
    if rl == cl:
        return True
    # Allow year-only request like "2026" matching "Fall 2026"
    if re.fullmatch(r"20\d{2}", rl) and rl in cl:
        return True
    return False


def build_request_dedup_key(
    course_code: str,
    instructor: Optional[str] = None,
    term_label: Optional[str] = None,
) -> str:
    """Build deterministic dedup key so identical open requests merge into a single upvoted card."""
    code = normalize_course_code(course_code).upper()
    inst = normalize_instructor_for_key(instructor)
    term = (normalize_term_label(term_label) or "").lower()
    return f"{code}|{inst}|{term}"[:256]


def verify_syllabus_matches_request(
    *,
    req_course_code: str,
    req_instructor: Optional[str],
    req_term_label: Optional[str],
    ext_course_code: Optional[str],
    ext_instructor: Optional[str],
    ext_term_label: Optional[str],
) -> Tuple[bool, List[str]]:
    """Verify (at 0 extra AI token cost) whether an AI-scanned syllabus satisfies a specific request."""
    mismatches: List[str] = []

    req_code = normalize_course_code(req_course_code)
    ext_code = normalize_course_code(ext_course_code)
    if not ext_code:
        mismatches.append(f"Course code could not be detected in the uploaded syllabus (expected {req_code}).")
    elif req_code.replace(" ", "") != ext_code.replace(" ", ""):
        mismatches.append(f"Course code mismatch: uploaded syllabus is {ext_code}, requested {req_code}.")

    req_inst_clean = (req_instructor or "").strip()
    if req_inst_clean and not instructors_match(req_inst_clean, ext_instructor):
        found_inst = (ext_instructor or "").strip() or "not listed"
        mismatches.append(f"Instructor mismatch: uploaded syllabus lists {found_inst}, requested {req_inst_clean}.")

    req_term_clean = normalize_term_label(req_term_label)
    if req_term_clean and not terms_match(req_term_clean, ext_term_label):
        found_term = normalize_term_label(ext_term_label) or "not listed"
        mismatches.append(f"Semester mismatch: uploaded syllabus is {found_term}, requested {req_term_clean}.")

    return len(mismatches) == 0, mismatches
