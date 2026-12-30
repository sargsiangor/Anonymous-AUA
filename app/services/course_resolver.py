"""Standardizes messy free-text course names (e.g. from JenzaReviews) to official AUA courses.

Pipeline:
1. Build catalog index from `courses` (Sonis), `gened_catalog_courses`, and `course_syllabuses`,
   plus a professor -> taught-courses map used as a high-precision tiebreaker.
2. Pass 1 (Zero-token deterministic):
   - Split multi-course strings (`PG102, PG104`, `Calc 1, 3`, `Discrete Math, Linear Algebra`).
   - Direct/normalized course code match (`EC104` -> `EC 104`).
   - Curated AUA abbreviation/slang alias map (`FS1`, `FS2`, `Calc 1`, `Intro to CS`, `OOP`, etc.).
   - Exact normalized title match + fuzzy token/SequenceMatcher similarity with professor tiebreaking.
3. Pass 2 (Optional one-time batched Gemini pass, strictly validated against real catalog codes):
   - Resolves remaining typos/nicknames in cheap batches via `gemini-2.5-flash-lite` (`thinking_budget=0`).
4. Every mapping is persisted in `course_alias_cache` so future 5-min sync cycles cost 0 AI tokens.
"""

from __future__ import annotations

import asyncio
from difflib import SequenceMatcher
import json
import logging
import re
from typing import Any, Dict, List, Optional, Set, Tuple

from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database.models import (
    AcademicFeedback,
    Course,
    CourseAliasCache,
    CourseSyllabus,
    GenEdCatalogCourse,
)
from app.services.syllabus_library import normalize_course_code

try:
    from google import genai
    from google.genai import types as genai_types
except Exception:  # pragma: no cover
    genai = None  # type: ignore
    genai_types = None  # type: ignore

logger = logging.getLogger("aua_course_resolver")

_STOPWORDS = {"and", "of", "the", "to", "in", "for", "with", "on", "a", "an", "introduction", "intro", "principles", "basics"}

# Curated AUA student slang / abbreviations -> verified Sonis canonical codes & titles
_AUA_SHORTHAND_MAP: Dict[str, List[str]] = {
    "fs1": ["EC 101", "freshman seminar 1"],
    "fs 1": ["EC 101", "freshman seminar 1"],
    "freshman sem 1": ["EC 101", "freshman seminar 1"],
    "freshman seminar 1": ["EC 101", "freshman seminar 1"],
    "fs2": ["EC 102", "freshman seminar 2"],
    "fs 2": ["EC 102", "freshman seminar 2"],
    "freshman sem 2": ["EC 102", "freshman seminar 2"],
    "freshman seminar 2": ["EC 102", "freshman seminar 2"],
    "calc 1": ["CS 100", "calculus 1", "BAB 109"],
    "calc1": ["CS 100", "calculus 1", "BAB 109"],
    "calculus 1": ["CS 100", "calculus 1"],
    "calc 2": ["CS 101", "calculus 2"],
    "calc2": ["CS 101", "calculus 2"],
    "calculus 2": ["CS 101", "calculus 2"],
    "calc 3": ["CS 102", "calculus 3"],
    "calc3": ["CS 102", "calculus 3"],
    "calculus 3": ["CS 102", "calculus 3"],
    "intro to cs": ["CS 110", "introduction to computer science"],
    "intro cs": ["CS 110", "introduction to computer science"],
    "oop": ["CS 120", "introduction to object-oriented programming"],
    "data structures": ["CS 121", "DS 115", "data structures"],
    "discrete math": ["CS 111", "discrete mathematics"],
    "linear algebra": ["CS 104", "linear algebra"],
    "probability": ["CS 107", "probability"],
    "applied statistics": ["BAB 110", "IESM 324", "applied statistics"],
    "microeconomics": ["ECON 121", "principles of microeconomics", "ECON 221"],
    "macroeconomics": ["ECON 122", "principles of macroeconomics", "ECON 222"],
    "financial accounting": ["BAB 145", "MBA 345", "financial accounting"],
    "managerial accounting": ["BAB 146", "managerial accounting"],
    "operations management": ["BAB 280", "MSMA 070", "operations management"],
    "arm lang 1": ["CHSS 103", "armenian language and literature 1"],
    "arm lang 2": ["CHSS 104", "armenian language and literature 2"],
    "armenian history 1": ["CHSS 223", "armenian history 1"],
    "armenian history 2": ["CHSS 224", "armenian history 2"],
    "history 1": ["CHSS 223", "armenian history 1"],
    "history 2": ["CHSS 224", "armenian history 2"],
    "arm government": ["PG 113", "introduction to armenian government"],
    "intro to business": ["BAB 101", "introduction to business"],
    "programming for ds": ["DS 120", "programming for data science"],
    "programming for data science": ["DS 120", "programming for data science"],
    "first aid": ["FND 152", "first aid"],
    "civil defense": ["FND 153", "civil defense"],
}

# Genuinely generic/ambiguous strings that should NEVER be forced to a wrong course code
_AMBIGUOUS_SINGLE_WORDS = {
    "special topics",
    "freshman seminar",
    "calc",
    "calculus",
    "math",
    "english",
    "armenian",
    "history",
    "law",
    "finance",
    "economics",
    "business",
    "cs",
    "ds",
    "pe",
    "general",
    "elective",
    "gened",
    "gen ed",
    "seminar",
    "lab",
    "all",
    "many",
    "several",
    "multiple",
    "none",
    "n/a",
    "na",
}


def canonical_course_code(raw: Optional[str]) -> str:
    """Return canonical uppercase spaced code like 'CS 121' or 'CHSS 241'."""
    return normalize_course_code(raw)


def compact_course_code(raw: Optional[str]) -> str:
    """Return compact uppercase key like 'CS121' for indexing."""
    return canonical_course_code(raw).replace(" ", "").upper()


def _norm_text(s: str) -> str:
    s = re.sub(r"\([^)]*\)", " ", (s or "").lower())
    s = re.sub(r"\bintro\b\.?", "introduction", s)
    s = re.sub(r"\barm\b\.?", "armenian", s)
    s = re.sub(r"\bsem\b\.?", "seminar", s)
    s = re.sub(r"\bmgmt\b\.?", "management", s)
    s = re.sub(r"\bstats?\b\.?", "statistics", s)
    s = re.sub(r"\bprob\b\.?", "probability", s)
    s = re.sub(r"\bprog\b\.?", "programming", s)
    s = re.sub(r"\beng\b\.?", "english", s)
    s = re.sub(r"\blang\b\.?", "language", s)
    s = re.sub(r"\bii\b", "2", s)
    s = re.sub(r"\biii\b", "3", s)
    s = re.sub(r"\bi\b", "1", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


def _norm_prof(name: Optional[str]) -> str:
    cleaned = re.sub(r"\b(?:dr|prof|professor|mr|ms|mrs)\.?\b", "", (name or "").lower())
    return " ".join(re.sub(r"[^a-z\u0531-\u058f]+", " ", cleaned).split())


def split_raw_course_segments(raw: str) -> List[str]:
    """Split multi-course strings like 'PG102, PG104', 'Calc 1, 3', 'Discrete Math, Linear Algebra'."""
    text = re.sub(r"\s+", " ", (raw or "").strip())
    if not text:
        return []
    # Expand shorthand like "Calc 1, 3" or "Calc 1, 2" or "FS 1, 2"
    m_num_list = re.match(r"^([A-Za-z][A-Za-z\s]{1,22}?)\s*(\d)\s*[,/&]\s*(\d)(?:\s*[,/&]\s*(\d))?$", text)
    if m_num_list:
        prefix = m_num_list.group(1).strip()
        nums = [m_num_list.group(2), m_num_list.group(3)]
        if m_num_list.group(4):
            nums.append(m_num_list.group(4))
        return [f"{prefix} {n}" for n in nums]

    # Split on comma, semicolon, slash, or ' & ' (unless it's a known single course title containing 'and' / '&')
    parts = [p.strip(" -–—;:,/") for p in re.split(r"[;,/\n]+", text) if p.strip(" -–—;:,/")]
    return parts[:5]


class CourseCatalogIndex:
    """In-memory index of official AUA courses + professor teaching history for fast standardization."""

    def __init__(self) -> None:
        self.by_compact_code: Dict[str, Dict[str, str]] = {}  # "CS121" -> {"code": "CS 121", "title": "..."}
        self.by_norm_title: Dict[str, List[str]] = {}  # norm_title -> ["CS121", ...]
        self.title_tokens: Dict[str, Set[str]] = {}  # "CS121" -> set of tokens
        self.prof_courses: Dict[str, Set[str]] = {}  # norm_prof -> {"CS121", ...}
        self.prof_surname_courses: Dict[str, Set[str]] = {}  # surname -> {"CS121", ...}

    def add_course(self, code: str, title: str, instructor: Optional[str] = None) -> None:
        canon = canonical_course_code(code)
        if not canon:
            return
        comp = canon.replace(" ", "").upper()
        clean_title = re.sub(r"\s+", " ", (title or "").strip())
        # Strip "(Previously XXX)" suffix from display title? Keep full official title, use both for matching
        existing = self.by_compact_code.get(comp)
        if not existing or (len(clean_title) > len(existing["title"]) and not existing["title"]):
            self.by_compact_code[comp] = {"code": canon, "title": clean_title or canon}
        elif clean_title and not existing["title"]:
            existing["title"] = clean_title

        if clean_title:
            nt = _norm_text(clean_title)
            if nt:
                lst = self.by_norm_title.setdefault(nt, [])
                if comp not in lst:
                    lst.append(comp)
                toks = {t for t in nt.split() if len(t) >= 2 and t not in _STOPWORDS}
                if toks:
                    self.title_tokens[comp] = toks
            # Also index "(Previously CS 123)" old codes from GenEd catalog!
            for m_prev in re.finditer(r"previously\s+([A-Z]{2,6}\s*\d{2,4}[A-Z]?)", clean_title, re.IGNORECASE):
                prev_comp = compact_course_code(m_prev.group(1))
                if prev_comp and prev_comp not in self.by_compact_code:
                    self.by_compact_code[prev_comp] = {"code": canon, "title": clean_title}

        if instructor:
            np = _norm_prof(instructor)
            if np and np not in ("tba", "tbd", "staff"):
                self.prof_courses.setdefault(np, set()).add(comp)
                toks = np.split()
                if toks:
                    self.prof_surname_courses.setdefault(toks[-1], set()).add(comp)

    def _get_prof_taught(self, professor_name: Optional[str]) -> Set[str]:
        np = _norm_prof(professor_name)
        if not np:
            return set()
        if np in self.prof_courses:
            return self.prof_courses[np]
        toks = np.split()
        if toks and toks[-1] in self.prof_surname_courses:
            return self.prof_surname_courses[toks[-1]]
        return set()

    def _pick_best(self, candidates: List[str], prof_taught: Set[str]) -> Optional[Dict[str, str]]:
        valid = [c for c in candidates if c in self.by_compact_code]
        if not valid:
            return None
        if prof_taught:
            prof_hits = [c for c in valid if c in prof_taught]
            if prof_hits:
                return dict(self.by_compact_code[prof_hits[0]])
        return dict(self.by_compact_code[valid[0]])

    def resolve_single_segment(
        self,
        segment: str,
        professor_name: Optional[str] = None,
    ) -> Optional[Dict[str, str]]:
        raw = re.sub(r"\s+", " ", (segment or "").strip())
        if len(raw) < 2:
            return None

        prof_taught = self._get_prof_taught(professor_name)

        # 1. Explicit course code anywhere in segment (e.g., "EC104", "DS150 Physics and Chemistry", "CHSS 152")
        m_code = re.search(r"\b([A-Za-z]{2,6})\s*[-]?\s*(\d{3}[A-Za-z]?)\b", raw)
        if m_code:
            comp = f"{m_code.group(1).upper()}{m_code.group(2).upper()}"
            if comp in self.by_compact_code:
                return dict(self.by_compact_code[comp])

        low_raw = raw.lower().strip()
        if low_raw in _AMBIGUOUS_SINGLE_WORDS:
            # Only resolve generic word like "calc" or "freshman seminar" if THIS professor teaches exactly 1 matching course!
            if prof_taught:
                nt_amb = _norm_text(raw)
                prof_matches = [
                    c for c in prof_taught
                    if nt_amb in _norm_text(self.by_compact_code[c]["title"])
                ]
                if len(prof_matches) == 1:
                    return dict(self.by_compact_code[prof_matches[0]])
            return None

        # 2. Curated AUA shorthand map
        alias_hints = _AUA_SHORTHAND_MAP.get(low_raw) or _AUA_SHORTHAND_MAP.get(_norm_text(raw))
        if alias_hints:
            code_cands: List[str] = []
            for h in alias_hints:
                hc = compact_course_code(h)
                if hc in self.by_compact_code:
                    code_cands.append(hc)
                else:
                    hn = _norm_text(h)
                    for comp, info in self.by_compact_code.items():
                        if hn and hn in _norm_text(info["title"]):
                            code_cands.append(comp)
            picked = self._pick_best(code_cands, prof_taught)
            if picked:
                return picked

        # 3. Exact normalized title match
        nt = _norm_text(raw)
        if not nt:
            return None
        if nt in self.by_norm_title:
            return self._pick_best(self.by_norm_title[nt], prof_taught)

        # 4. High-confidence fuzzy title match (strong boost if professor teaches it!)
        q_tokens = {t for t in nt.split() if len(t) >= 2 and t not in _STOPWORDS}
        best_comp: Optional[str] = None
        best_score = 0.0

        for comp, info in self.by_compact_code.items():
            title_norm = _norm_text(info["title"])
            if not title_norm:
                continue
            seq_ratio = SequenceMatcher(None, nt, title_norm).ratio()
            t_tokens = self.title_tokens.get(comp, set())
            tok_overlap = 0.0
            if q_tokens and t_tokens:
                inter = len(q_tokens & t_tokens)
                tok_overlap = inter / max(len(q_tokens), len(t_tokens))
                # Substring bonus when query is a crisp phrase inside full title (e.g. "Energy Sources" -> "Introduction to Energy Sources")
                if len(nt) >= 8 and nt in title_norm:
                    seq_ratio = max(seq_ratio, 0.88)

            score = max(seq_ratio, tok_overlap * 0.96)
            if comp in prof_taught and score >= 0.56:
                score += 0.20  # Strong professor tiebreaker

            if score > best_score:
                best_score = score
                best_comp = comp

        # Require high threshold so we never mislabel unrelated courses
        if best_comp and best_score >= 0.80:
            return dict(self.by_compact_code[best_comp])
        return None

    def resolve_raw_course(
        self,
        raw_course: Optional[str],
        professor_name: Optional[str] = None,
    ) -> List[Dict[str, str]]:
        """Resolve a raw course string into 0..N deduplicated official {'code', 'title'} entries."""
        if not raw_course or not raw_course.strip():
            return []

        # 0. Check for multiple explicit valid catalog codes (e.g. "PG102, PG104", "CS110 / CS120")
        multi_codes = re.findall(r"\b([A-Za-z]{2,6})\s*[-]?\s*(\d{3}[A-Za-z]?)\b", raw_course)
        if len(multi_codes) >= 2:
            found_multi: List[Dict[str, str]] = []
            seen_m: Set[str] = set()
            for subj, num in multi_codes:
                comp = f"{subj.upper()}{num.upper()}"
                if comp in self.by_compact_code and comp not in seen_m:
                    seen_m.add(comp)
                    found_multi.append(dict(self.by_compact_code[comp]))
            if len(found_multi) >= 2:
                return found_multi

        # 1. Try whole string FIRST when it matches an exact title or single code cleanly
        #    (prevents splitting official titles with commas like "Causes, Treatment and Prevention of Cancer")
        segments = split_raw_course_segments(raw_course)
        if len(segments) >= 2:
            # Check if multiple segments resolve to DISTINCT courses (e.g. "Discrete Math, Linear Algebra")
            seg_hits: List[Dict[str, str]] = []
            seen_s: Set[str] = set()
            for seg in segments:
                hit = self.resolve_single_segment(seg, professor_name=professor_name)
                if hit and hit["code"] not in seen_s:
                    seen_s.add(hit["code"])
                    seg_hits.append(hit)
            if len(seg_hits) >= 2:
                return seg_hits

        whole = self.resolve_single_segment(raw_course, professor_name=professor_name)
        if whole:
            return [whole]

        if len(segments) >= 2:
            resolved: List[Dict[str, str]] = []
            seen_codes: Set[str] = set()
            for seg in segments:
                hit = self.resolve_single_segment(seg, professor_name=professor_name)
                if hit and hit["code"] not in seen_codes:
                    seen_codes.add(hit["code"])
                    resolved.append(hit)
            return resolved
        return []


async def build_course_catalog_index(session: AsyncSession) -> CourseCatalogIndex:
    """Load all official AUA courses across Sonis, GenEd catalog, and Syllabuses into an index."""
    idx = CourseCatalogIndex()

    sonis_rows = (
        await session.execute(select(Course.course_code, Course.course_title, Course.instructor))
    ).all()
    for code, title, inst in sonis_rows:
        idx.add_course(code or "", title or "", instructor=inst)

    gened_rows = (
        await session.execute(select(GenEdCatalogCourse.course_code, GenEdCatalogCourse.course_title))
    ).all()
    for code, title in gened_rows:
        idx.add_course(code or "", title or "")

    syl_rows = (
        await session.execute(select(CourseSyllabus.course_code, CourseSyllabus.course_name, CourseSyllabus.instructor))
    ).all()
    for code, title, inst in syl_rows:
        idx.add_course(code or "", title or "", instructor=inst)

    return idx


def make_alias_cache_key(raw_course: str, professor_name: Optional[str] = None) -> str:
    base = re.sub(r"\s+", " ", (raw_course or "").strip().lower())[:180]
    prof = _norm_prof(professor_name)[:80]
    return f"{base}|{prof}" if prof else base


class _BatchAliasItem(BaseModel):
    idx: int = Field(description="Index of the input entry")
    course_codes: List[str] = Field(
        default_factory=list,
        description="Official AUA course code(s) from the provided catalog (e.g. ['ENGS 115']). Empty list [] if genuinely ambiguous or not in catalog.",
    )


class _BatchAliasResponse(BaseModel):
    mappings: List[_BatchAliasItem] = Field(default_factory=list)


async def _batch_resolve_with_gemini(
    unmatched_items: List[Tuple[str, str, Optional[str]]],  # (cache_key, raw_text, prof_name)
    catalog: CourseCatalogIndex,
) -> Dict[str, List[Dict[str, str]]]:
    """One-time cheap batched Gemini resolution for typos/nicknames, strictly validated against catalog."""
    api_key = (getattr(settings, "GEMINI_API_KEY", "") or "").strip()
    if (
        not unmatched_items
        or genai is None
        or genai_types is None
        or not api_key
        or api_key.startswith("your_")
    ):
        return {}

    # Compact catalog list (only code: title) for accurate grounding
    catalog_lines = [
        f"{info['code']}: {info['title']}"
        for _, info in sorted(catalog.by_compact_code.items(), key=lambda x: x[0])
    ]
    catalog_str = "\n".join(catalog_lines)

    client = genai.Client(api_key=api_key)
    config_kwargs: Dict[str, Any] = {
        "temperature": 0.0,
        "response_mime_type": "application/json",
        "response_schema": _BatchAliasResponse,
        "max_output_tokens": 2048,
    }
    if hasattr(genai_types, "ThinkingConfig"):
        try:
            config_kwargs["thinking_config"] = genai_types.ThinkingConfig(thinking_budget=0)
        except Exception:
            pass
    config = genai_types.GenerateContentConfig(**config_kwargs)

    results: Dict[str, List[Dict[str, str]]] = {}
    batch_size = 40

    for start in range(0, len(unmatched_items), batch_size):
        batch = unmatched_items[start : start + batch_size]
        lines = []
        for i, (_, raw_txt, prof) in enumerate(batch):
            prof_part = f" (Instructor: {prof})" if prof else ""
            lines.append(f"{i}: {raw_txt}{prof_part}")
        entries_block = "\n".join(lines)

        prompt = (
            "Map each messy student-typed AUA course string below to its EXACT official course code(s) "
            "from the AUA Course Catalog provided.\n"
            "Rules:\n"
            "- ONLY output codes that exist verbatim in the AUA Course Catalog below.\n"
            "- Fix typos/nicknames (e.g. 'Basics of Healhty Lifestyle' -> matching catalog code).\n"
            "- If a string clearly lists 2 courses, return both codes.\n"
            "- If a string is genuinely ambiguous (e.g. 'Special Topics', 'Freshman Seminar' without 1/2, 'Fitness', 'Law') "
            "or NOT in the catalog, return []. Never guess blindly.\n\n"
            f"AUA Course Catalog:\n{catalog_str}\n\n"
            f"Student Strings:\n{entries_block}"
        )

        parsed_obj: Optional[Dict[str, Any]] = None
        for model_name in ("gemini-2.5-flash",):
            try:
                resp = await asyncio.wait_for(
                    client.aio.models.generate_content(
                        model=model_name,
                        contents=[prompt],
                        config=config,
                    ),
                    timeout=35.0,
                )
                pa = getattr(resp, "parsed", None)
                if isinstance(pa, BaseModel):
                    parsed_obj = pa.model_dump()
                elif isinstance(pa, dict):
                    parsed_obj = pa
                else:
                    raw_j = (getattr(resp, "text", "") or "").strip()
                    if raw_j:
                        parsed_obj = json.loads(raw_j)
                break
            except Exception as exc:
                logger.warning("Gemini batch course alias resolution failed on %s: %s", model_name, exc)

        if not parsed_obj:
            continue

        for item in parsed_obj.get("mappings") or []:
            try:
                idx_i = int(item.get("idx"))
            except (TypeError, ValueError):
                continue
            if idx_i < 0 or idx_i >= len(batch):
                continue
            ckey = batch[idx_i][0]
            validated: List[Dict[str, str]] = []
            seen = set()
            for raw_code in item.get("course_codes") or []:
                comp = compact_course_code(str(raw_code))
                if comp in catalog.by_compact_code and comp not in seen:
                    seen.add(comp)
                    validated.append(dict(catalog.by_compact_code[comp]))
            results[ckey] = validated

    return results


async def resolve_and_cache_courses_for_feedbacks(
    session: AsyncSession,
    *,
    use_gemini_for_unmatched: bool = False,
    limit_only_missing: bool = True,
) -> Dict[str, int]:
    """Standardize `course_code`, `course_title`, `instructor_name`, and `linked_courses_json` on AcademicFeedback rows."""
    catalog = await build_course_catalog_index(session)

    # Load existing alias cache (with resolver_source so Gemini pass can upgrade det_unmatched)
    cache_rows = (await session.execute(select(CourseAliasCache))).scalars().all()
    alias_cache: Dict[str, Tuple[List[Dict[str, str]], str]] = {}
    for cr in cache_rows:
        try:
            parsed = json.loads(cr.resolved_courses_json or "[]")
            alias_cache[cr.raw_key] = (parsed if isinstance(parsed, list) else [], cr.resolver_source or "deterministic")
        except Exception:
            alias_cache[cr.raw_key] = ([], cr.resolver_source or "unmatched")

    stmt = select(AcademicFeedback)
    if limit_only_missing:
        stmt = stmt.where(
            AcademicFeedback.course_name.is_not(None),
            AcademicFeedback.course_name != "",
            AcademicFeedback.course_code.is_(None),
        )
    feedbacks = list((await session.execute(stmt)).scalars().all())

    new_cache_entries: Dict[str, Tuple[str, List[Dict[str, str]], str]] = {}
    unmatched_for_gemini: Dict[str, Tuple[str, str, Optional[str]]] = {}
    resolved_count = 0

    for fb in feedbacks:
        if fb.target_type == "instructor" and not fb.instructor_name and fb.target_title:
            fb.instructor_name = fb.target_title.strip()[:160]

        raw_course = (fb.course_name or "").strip()
        if not raw_course:
            continue

        prof_hint = fb.instructor_name or (fb.target_title if fb.target_type == "instructor" else None)
        ckey = make_alias_cache_key(raw_course, prof_hint)
        cached_entry = alias_cache.get(ckey)
        if cached_entry is not None and not (
            use_gemini_for_unmatched and not cached_entry[0] and cached_entry[1] in ("det_unmatched", "unmatched")
        ):
            resolved = cached_entry[0]
        else:
            resolved = catalog.resolve_raw_course(raw_course, professor_name=prof_hint)
            if resolved:
                alias_cache[ckey] = (resolved, "deterministic")
                new_cache_entries[ckey] = (raw_course[:256], resolved, "deterministic")
            elif use_gemini_for_unmatched:
                unmatched_for_gemini[ckey] = (ckey, raw_course[:256], prof_hint)
            else:
                alias_cache[ckey] = ([], "det_unmatched")
                new_cache_entries[ckey] = (raw_course[:256], [], "det_unmatched")

        if resolved:
            fb.course_code = resolved[0]["code"][:32]
            fb.course_title = resolved[0]["title"][:256]
            fb.linked_courses_json = json.dumps(resolved, ensure_ascii=False)
            resolved_count += 1

    gemini_resolved_keys = 0
    if use_gemini_for_unmatched and unmatched_for_gemini:
        gemini_map = await _batch_resolve_with_gemini(list(unmatched_for_gemini.values()), catalog)
        for ckey, (_, raw_txt, _) in unmatched_for_gemini.items():
            hits = gemini_map.get(ckey, [])
            src = "gemini" if hits else "gemini_unmatched"
            alias_cache[ckey] = (hits, src)
            new_cache_entries[ckey] = (raw_txt, hits, src)
            if hits:
                gemini_resolved_keys += 1

        # Second pass apply Gemini-resolved entries to feedbacks
        for fb in feedbacks:
            if fb.course_code:
                continue
            raw_course = (fb.course_name or "").strip()
            if not raw_course:
                continue
            prof_hint = fb.instructor_name or (fb.target_title if fb.target_type == "instructor" else None)
            ckey = make_alias_cache_key(raw_course, prof_hint)
            hits = (alias_cache.get(ckey) or ([], ""))[0]
            if hits:
                fb.course_code = hits[0]["code"][:32]
                fb.course_title = hits[0]["title"][:256]
                fb.linked_courses_json = json.dumps(hits, ensure_ascii=False)
                resolved_count += 1

    # Persist new alias cache rows
    if new_cache_entries:
        cache_vals = [
            {
                "raw_key": ck,
                "raw_text": raw_t,
                "resolved_courses_json": json.dumps(res_list, ensure_ascii=False),
                "resolver_source": src,
            }
            for ck, (raw_t, res_list, src) in new_cache_entries.items()
        ]
        for i in range(0, len(cache_vals), 200):
            batch_v = cache_vals[i : i + 200]
            ins = pg_insert(CourseAliasCache).values(batch_v)
            ins = ins.on_conflict_do_update(
                index_elements=[CourseAliasCache.raw_key],
                set_={
                    "resolved_courses_json": ins.excluded.resolved_courses_json,
                    "resolver_source": ins.excluded.resolver_source,
                },
            )
            await session.execute(ins)

    await session.commit()
    return {
        "scanned": len(feedbacks),
        "resolved": resolved_count,
        "cached_new": len(new_cache_entries),
        "gemini_resolved_keys": gemini_resolved_keys,
    }
