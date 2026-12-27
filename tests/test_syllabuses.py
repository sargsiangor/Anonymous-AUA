"""Automated unit & integration tests for the Course Syllabuses Library feature."""

import html
import io
import secrets
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
import zipfile

from aiohttp import FormData
from aiohttp.test_utils import TestClient, TestServer
from pypdf import PdfWriter
from sqlalchemy import delete, select

from app.database.models import CourseSyllabus, SyllabusRequest, UserNotification, WebUser
from app.database.session import engine, get_db_session, init_db
from app.services.syllabus_library import (
    SYLLABUS_LIBRARY_DIR,
    build_compact_syllabus_excerpt,
    build_content_disposition_header,
    build_download_filename,
    compute_content_sha256,
    extract_library_document_text,
    extract_subject_prefix,
    instructors_match,
    normalize_course_code,
    normalize_term_label,
    terms_match,
    validate_library_file,
    verify_syllabus_matches_request,
)
from app.web.server import create_jwt_token, create_web_app


def _make_docx_bytes(paragraphs: list[str], extra_files: dict[str, bytes] | None = None) -> bytes:
    """Create a valid minimal .docx archive in memory for testing."""
    buf = io.BytesIO()
    body_xml = "".join(
        f"<w:p><w:r><w:t>{html.escape(p)}</w:t></w:r></w:p>" for p in paragraphs
    )
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body_xml}</w:body></w:document>"
    ).encode("utf-8")
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml)
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        )
        if extra_files:
            for name, content in extra_files.items():
                zf.writestr(name, content)
    return buf.getvalue()


def _make_minimal_pdf_bytes() -> bytes:
    """Create a valid minimal 1-page PDF in memory."""
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


class TestSyllabusLibraryUnit(unittest.TestCase):
    def test_normalization_and_download_filename(self) -> None:
        self.assertEqual(normalize_course_code("cs121"), "CS 121")
        self.assertEqual(normalize_course_code("chss-241a"), "CHSS 241A")
        self.assertEqual(extract_subject_prefix("CHSS 241A"), "CHSS")
        self.assertEqual(normalize_term_label("fall2026"), "Fall 2026")
        self.assertEqual(normalize_term_label("2027 spring"), "Spring 2027")

        fn_full = build_download_filename(
            "CS 121", "Data Structures", "Arpi Sargsyan", "Fall 2026", ".pdf"
        )
        self.assertEqual(fn_full, "CS 121 - Data Structures - Arpi Sargsyan - Fall 2026.pdf")

        fn_partial = build_download_filename(
            "CS 121", "CS 121: Data Structures", None, None, ".docx"
        )
        self.assertEqual(fn_partial, "CS 121 - Data Structures.docx")

        cd = build_content_disposition_header(fn_full, inline=False)
        self.assertTrue(cd.startswith('attachment; filename="CS 121 - Data Structures'))
        self.assertIn("filename*=UTF-8''", cd)

    def test_token_minimizing_excerpt_and_content_hash(self) -> None:
        filler = "\n".join([f"Week {i}: Reading chapter {i} and discussing historical details." for i in range(1, 220)])
        text = (
            "CS 121: Data Structures\nInstructor: Arpi Sargsyan\nTerm: Fall 2026\n"
            + filler
            + "\nGrading Breakdown: Midterm 25%, Final Exam 35%, Homework 30%, Attendance 10%.\n"
            + "Attendance Policy: More than 3 unexcused absences reduces final grade by 10%.\n"
        )
        excerpt = build_compact_syllabus_excerpt(text, max_chars=4000)
        self.assertLessEqual(len(excerpt), 4100)
        self.assertIn("CS 121: Data Structures", excerpt)
        self.assertIn("Midterm 25%", excerpt)
        self.assertIn("unexcused absences", excerpt)

        h1 = compute_content_sha256("CS 121 — Data Structures!\n" + " ".join(["syllabus content word"] * 25))
        h2 = compute_content_sha256("cs 121   data structures   " + "  ".join(["SYLLABUS CONTENT WORD"] * 25))
        self.assertIsNotNone(h1)
        self.assertEqual(h1, h2)

    def test_strict_file_validation(self) -> None:
        valid_docx = _make_docx_bytes(["CS 121 Syllabus", "Grading: Final 50%"])
        ok, mime, err = validate_library_file(valid_docx, ".docx")
        self.assertTrue(ok, err)
        self.assertIn("wordprocessingml", mime)

        macro_docx = _make_docx_bytes(["CS 121"], extra_files={"word/vbaProject.bin": b"MACRO"})
        ok_m, _, err_m = validate_library_file(macro_docx, ".docx")
        self.assertFalse(ok_m)
        self.assertIn("Macro", err_m)

        ok_fake_pdf, _, _ = validate_library_file(b"NOT A PDF", ".pdf")
        self.assertFalse(ok_fake_pdf)

        ok_txt, _, _ = validate_library_file(b"hello", ".txt")
        self.assertFalse(ok_txt)

        valid_pdf = _make_minimal_pdf_bytes()
        ok_pdf, mime_pdf, _ = validate_library_file(valid_pdf, ".pdf")
        self.assertTrue(ok_pdf)
        self.assertEqual(mime_pdf, "application/pdf")

    def test_zero_token_request_matcher(self) -> None:
        self.assertTrue(instructors_match(None, "Anyone"))
        self.assertTrue(instructors_match("Arpi Sargsyan", "Dr. A. Sargsian"))
        self.assertTrue(instructors_match("Sargsyan", "Prof. Arpi Sargsyan"))
        self.assertFalse(instructors_match("Arpi Sargsyan", "Gayane Tonoyan"))
        self.assertFalse(instructors_match("Arpi Sargsyan", None))

        self.assertTrue(terms_match(None, "Fall 2026"))
        self.assertTrue(terms_match("fall2026", "Fall 2026"))
        self.assertFalse(terms_match("Spring 2027", "Fall 2026"))

        ok, reasons = verify_syllabus_matches_request(
            req_course_code="CS 211",
            req_instructor="Arpi Sargsyan",
            req_term_label="Fall 2026",
            ext_course_code="CS211",
            ext_instructor="Prof. A. Sargsian",
            ext_term_label="Fall 2026",
        )
        self.assertTrue(ok, reasons)

        ok_bad, reasons_bad = verify_syllabus_matches_request(
            req_course_code="CS 211",
            req_instructor="Arpi Sargsyan",
            req_term_label="Fall 2026",
            ext_course_code="CS 107",
            ext_instructor="Gayane Tonoyan",
            ext_term_label="Spring 2027",
        )
        self.assertFalse(ok_bad)
        self.assertEqual(len(reasons_bad), 3)


class TestSyllabusesAPI(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        await engine.dispose()
        await init_db()
        self._tag = secrets.token_hex(4)
        self.created_syllabus_ids: list[int] = []
        self.created_request_ids: list[int] = []
        self.stored_files: list[str] = []
        self.user_id = None
        self.user2_id = None

        async with get_db_session() as session:
            u = WebUser(
                name=f"Syl Tester {self._tag}",
                email=f"syl_test_{self._tag}@edu.aua.am",
                password_hash="hashed",
            )
            u2 = WebUser(
                name=f"Syl Uploader {self._tag}",
                email=f"syl_up_{self._tag}@edu.aua.am",
                password_hash="hashed",
            )
            session.add_all([u, u2])
            await session.flush()
            self.user_id = u.id
            self.user2_id = u2.id
            await session.commit()

    async def asyncTearDown(self) -> None:
        async with get_db_session() as session:
            if self.created_request_ids:
                await session.execute(
                    delete(SyllabusRequest).where(SyllabusRequest.id.in_(self.created_request_ids))
                )
            if self.created_syllabus_ids:
                await session.execute(
                    delete(CourseSyllabus).where(CourseSyllabus.id.in_(self.created_syllabus_ids))
                )
            uids = [u for u in (self.user_id, self.user2_id) if u]
            if uids:
                await session.execute(delete(UserNotification).where(UserNotification.recipient_id.in_(uids)))
                await session.execute(delete(WebUser).where(WebUser.id.in_(uids)))
            await session.commit()
        for fn in self.stored_files:
            try:
                (SYLLABUS_LIBRARY_DIR / fn).unlink(missing_ok=True)
            except Exception:
                pass
        await engine.dispose()

    def _auth_hdr(self, uid: int | None = None) -> dict:
        return {"Authorization": f"Bearer {create_jwt_token(uid or self.user_id, token_version=1)}"}

    async def test_full_upload_duplicate_detection_download_preview_edit_delete(self) -> None:
        app = create_web_app()
        unique_code = f"CS {int(self._tag[:3], 16) % 700 + 200}"
        syllabus_paragraphs = [
            f"{unique_code}: Algorithmic Thinking {self._tag}",
            "Instructor: Dr. Test Professor",
            "Term: Fall 2026",
            "Course Syllabus & Overview: Covers graph algorithms, dynamic programming, and NP-completeness.",
            "Grading Breakdown: Midterm 25%, Final Exam 40%, Homeworks 25%, Quizzes 10% (lowest quiz dropped).",
            "Attendance Policy: Mandatory attendance; more than 3 unexcused absences incur a 5% penalty.",
            "Late Submission Policy: 10% deduction per day late, up to 2 days maximum.",
        ]
        docx_v1 = _make_docx_bytes(syllabus_paragraphs)
        # Different bytes (extra custom XML metadata file) but IDENTICAL text content -> catches content_sha256!
        docx_same_content = _make_docx_bytes(
            syllabus_paragraphs,
            extra_files={"docProps/custom_meta.txt": f"re-exported-{self._tag}".encode("utf-8")},
        )
        self.assertNotEqual(docx_v1, docx_same_content)
        h_v1 = compute_content_sha256(extract_library_document_text(docx_v1, ".docx"))
        h_v2 = compute_content_sha256(extract_library_document_text(docx_same_content, ".docx"))
        self.assertIsNotNone(h_v1)
        self.assertEqual(h_v1, h_v2)

        mock_ai = AsyncMock(
            return_value={
                "is_valid_syllabus": True,
                "rejection_reason": None,
                "course_code": unique_code,
                "course_name": f"Algorithmic Thinking {self._tag}",
                "instructor": "Dr. Test Professor",
                "term_label": "Fall 2026",
                "summary": "Core algorithms course covering dynamic programming and graphs.",
                "highlights": [
                    "Grading: Midterm 25%, Final 40%, HW 25%, Quizzes 10% (lowest dropped)",
                    "Attendance: Max 3 unexcused absences before 5% penalty",
                ],
                "ai_used": True,
            }
        )

        with patch("app.web.server._require_turnstile_if_enabled", new=AsyncMock(return_value=None)), \
             patch("app.web.server.scan_syllabus_with_ai", new=mock_ai):
            async with TestClient(TestServer(app)) as client:
                # 1. Guest Step 1: Scan valid DOCX
                fd1 = FormData()
                fd1.add_field(
                    "file",
                    docx_v1,
                    filename="orig_syllabus.docx",
                    content_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                )
                r_scan = await client.post("/api/syllabuses/scan", data=fd1)
                self.assertEqual(r_scan.status, 200, await r_scan.text())
                scan_data = await r_scan.json()
                self.assertTrue(scan_data["ok"])
                self.assertEqual(scan_data["extracted"]["course_code"], unique_code)
                self.assertEqual(mock_ai.await_count, 1)
                scan_token = scan_data["scan_token"]

                # 2. Guest Step 2: Publish syllabus
                r_pub = await client.post(
                    "/api/syllabuses",
                    json={
                        "scan_token": scan_token,
                        "course_code": unique_code,
                        "course_name": f"Algorithmic Thinking {self._tag}",
                        "instructor": "Dr. Test Professor",
                        "term_label": "Fall 2026",
                        "summary": "Core algorithms course covering dynamic programming and graphs.",
                        "highlights": [
                            "Grading: Midterm 25%, Final 40%, HW 25%, Quizzes 10%",
                            "Attendance: Max 3 unexcused absences",
                        ],
                    },
                )
                self.assertEqual(r_pub.status, 200, await r_pub.text())
                pub_data = await r_pub.json()
                self.assertTrue(pub_data["ok"])
                manage_token = pub_data["manage_token"]
                syl = pub_data["syllabus"]
                syl_id = syl["id"]
                self.created_syllabus_ids.append(syl_id)
                self.assertEqual(
                    syl["download_filename"],
                    f"{unique_code} - Algorithmic Thinking {self._tag} - Dr. Test Professor - Fall 2026.docx",
                )

                # 3. Duplicate EXACT file upload -> 409 with existing_syllabus & ZERO extra AI calls!
                fd_dup1 = FormData()
                fd_dup1.add_field("file", docx_v1, filename="copy.docx")
                r_dup1 = await client.post("/api/syllabuses/scan", data=fd_dup1)
                self.assertEqual(r_dup1.status, 409)
                d1 = await r_dup1.json()
                self.assertTrue(d1["duplicate"])
                self.assertEqual(d1["match_type"], "exact_file")
                self.assertEqual(d1["existing_syllabus"]["id"], syl_id)
                self.assertEqual(mock_ai.await_count, 1)  # Zero extra AI tokens spent!

                # 4. Duplicate SAME CONTENT (different bytes!) -> 409 with match_type='same_content' & ZERO extra AI calls!
                fd_dup2 = FormData()
                fd_dup2.add_field("file", docx_same_content, filename="reexported.docx")
                r_dup2 = await client.post("/api/syllabuses/scan", data=fd_dup2)
                self.assertEqual(r_dup2.status, 409)
                d2 = await r_dup2.json()
                self.assertTrue(d2["duplicate"])
                self.assertEqual(d2["match_type"], "same_content")
                self.assertEqual(d2["existing_syllabus"]["id"], syl_id)
                self.assertEqual(mock_ai.await_count, 1)  # Still 0 extra AI tokens!

                # 5. Public browse/search & filter without signing in
                r_list = await client.get(f"/api/syllabuses?q={self._tag}&subject=CS&term=Fall+2026")
                self.assertEqual(r_list.status, 200)
                list_data = await r_list.json()
                self.assertEqual(list_data["total"], 1)
                self.assertEqual(list_data["syllabuses"][0]["id"], syl_id)

                # 6. Download returns meaningful renamed filename + noindex + sandbox CSP & bumps counter
                r_dl = await client.get(f"/api/syllabuses/{syl_id}/download")
                self.assertEqual(r_dl.status, 200)
                self.assertIn("noindex", r_dl.headers.get("X-Robots-Tag", ""))
                self.assertEqual(r_dl.headers.get("Content-Security-Policy"), "sandbox")
                self.assertIn(unique_code, r_dl.headers.get("Content-Disposition", ""))
                self.assertIn("Dr. Test Professor", r_dl.headers.get("Content-Disposition", ""))
                dl_bytes = await r_dl.read()
                self.assertEqual(dl_bytes, docx_v1)

                r_get = await client.get(f"/api/syllabuses/{syl_id}")
                self.assertEqual((await r_get.json())["syllabus"]["download_count"], 1)

                # 7. Guest Edit with manage token succeeds & updates download filename; unauthorized rejected
                r_unauth_edit = await client.put(
                    f"/api/syllabuses/{syl_id}",
                    json={"course_code": unique_code, "course_name": "Hacked"},
                )
                self.assertEqual(r_unauth_edit.status, 401)

                r_edit = await client.put(
                    f"/api/syllabuses/{syl_id}",
                    headers={"X-Manage-Token": manage_token},
                    json={
                        "course_code": unique_code,
                        "course_name": f"Algorithms Updated {self._tag}",
                        "instructor": "Prof. Updated",
                        "term_label": "Spring 2027",
                        "summary": "Updated summary.",
                        "highlights": ["Final exam 50%"],
                    },
                )
                self.assertEqual(r_edit.status, 200, await r_edit.text())
                updated = (await r_edit.json())["syllabus"]
                self.assertIn("Prof. Updated", updated["download_filename"])
                self.assertIn("Spring 2027", updated["download_filename"])

                # 8. Guest Delete removes DB row & stored disk file
                r_del = await client.delete(
                    f"/api/syllabuses/{syl_id}",
                    headers={"X-Manage-Token": manage_token},
                )
                self.assertEqual(r_del.status, 200)
                r_gone = await client.get(f"/api/syllabuses/{syl_id}")
                self.assertEqual(r_gone.status, 404)

    async def test_pdf_preview_inline_and_non_syllabus_rejection(self) -> None:
        app = create_web_app()
        pdf_bytes = _make_minimal_pdf_bytes()
        unique_code = f"BUS {int(self._tag[:3], 16) % 500 + 100}"

        # Non-syllabus rejected with 422
        mock_reject = AsyncMock(
            return_value={
                "is_valid_syllabus": False,
                "rejection_reason": "This file looks like a blank page, not a syllabus.",
                "course_code": "",
                "course_name": "",
                "instructor": None,
                "term_label": None,
                "summary": "",
                "highlights": [],
                "ai_used": True,
            }
        )
        mock_ok_pdf = AsyncMock(
            return_value={
                "is_valid_syllabus": True,
                "rejection_reason": None,
                "course_code": unique_code,
                "course_name": f"Strategy PDF {self._tag}",
                "instructor": "Prof. Bus",
                "term_label": "Spring 2027",
                "summary": "Business strategy syllabus.",
                "highlights": ["Case studies 40%", "Final project 60%"],
                "ai_used": True,
            }
        )

        async with TestClient(TestServer(app)) as client:
            with patch("app.web.server.scan_syllabus_with_ai", new=mock_reject):
                fd_bad = FormData()
                fd_bad.add_field("file", pdf_bytes, filename="random.pdf", content_type="application/pdf")
                r_bad = await client.post("/api/syllabuses/scan", headers=self._auth_hdr(), data=fd_bad)
                self.assertEqual(r_bad.status, 422)

            with patch("app.web.server.scan_syllabus_with_ai", new=mock_ok_pdf):
                fd_ok = FormData()
                fd_ok.add_field("file", pdf_bytes, filename="strategy.pdf", content_type="application/pdf")
                r_scan = await client.post("/api/syllabuses/scan", headers=self._auth_hdr(), data=fd_ok)
                self.assertEqual(r_scan.status, 200, await r_scan.text())
                tok = (await r_scan.json())["scan_token"]

                r_pub = await client.post(
                    "/api/syllabuses",
                    headers=self._auth_hdr(),
                    json={
                        "scan_token": tok,
                        "course_code": unique_code,
                        "course_name": f"Strategy PDF {self._tag}",
                        "instructor": "Prof. Bus",
                        "term_label": "Spring 2027",
                        "summary": "Business strategy syllabus.",
                        "highlights": ["Case studies 40%"],
                    },
                )
                self.assertEqual(r_pub.status, 200, await r_pub.text())
                syl = (await r_pub.json())["syllabus"]
                self.created_syllabus_ids.append(syl["id"])
                self.assertTrue(syl["can_preview_pdf"])

                # Preview inline serves inline Content-Disposition & application/pdf without bumping download_count
                r_prev = await client.get(f"/api/syllabuses/{syl['id']}/download?inline=1")
                self.assertEqual(r_prev.status, 200)
                self.assertTrue(r_prev.headers.get("Content-Disposition", "").startswith("inline;"))
                self.assertEqual(r_prev.headers.get("Content-Type"), "application/pdf")
                self.assertIn("noindex", r_prev.headers.get("X-Robots-Tag", ""))

                r_after = await client.get(f"/api/syllabuses/{syl['id']}")
                self.assertEqual((await r_after.json())["syllabus"]["download_count"], 0)

                # Cleanup via signed-in owner delete
                r_del = await client.delete(f"/api/syllabuses/{syl['id']}", headers=self._auth_hdr())
                self.assertEqual(r_del.status, 200)

    async def test_syllabus_requests_merge_mismatch_fulfill_and_notify(self) -> None:
        app = create_web_app()
        req_code = f"EC {int(self._tag[:3], 16) % 500 + 300}"
        wrong_code = f"CS {int(self._tag[:3], 16) % 500 + 301}"
        docx_wrong = _make_docx_bytes(
            [f"{wrong_code}: Wrong Course {self._tag}", "Instructor: Other Prof", "Term: Spring 2027", "Grading: Final 100%"]
        )
        docx_match = _make_docx_bytes(
            [f"{req_code}: Econometrics {self._tag}", "Instructor: Dr. M. Petrosian", "Term: Fall 2026", "Grading: Midterm 40%, Final 60%"]
        )

        mock_wrong = AsyncMock(
            return_value={
                "is_valid_syllabus": True,
                "rejection_reason": None,
                "course_code": wrong_code,
                "course_name": f"Wrong Course {self._tag}",
                "instructor": "Other Prof",
                "term_label": "Spring 2027",
                "summary": "Unrelated course.",
                "highlights": ["Final 100%"],
                "ai_used": True,
            }
        )
        mock_match = AsyncMock(
            return_value={
                "is_valid_syllabus": True,
                "rejection_reason": None,
                "course_code": req_code,
                "course_name": f"Econometrics {self._tag}",
                "instructor": "Dr. M. Petrosian",
                "term_label": "Fall 2026",
                "summary": "Applied econometrics syllabus.",
                "highlights": ["Midterm 40%, Final 60%"],
                "ai_used": True,
            }
        )

        with patch("app.web.server._require_turnstile_if_enabled", new=AsyncMock(return_value=None)):
            async with TestClient(TestServer(app)) as client:
                # 1. Request catalog returns courses, instructors, semesters
                r_cat = await client.get("/api/syllabuses/request-catalog")
                self.assertEqual(r_cat.status, 200)
                cat = await r_cat.json()
                self.assertIn("courses", cat)
                self.assertIn("instructors", cat)
                self.assertIn("semesters", cat)

                # 2. Signed-in user1 creates request
                r_req1 = await client.post(
                    "/api/syllabuses/requests",
                    headers=self._auth_hdr(self.user_id),
                    json={
                        "course_code": req_code,
                        "course_name": f"Econometrics {self._tag}",
                        "instructor": "Mariam Petrosyan",
                        "term_label": "Fall 2026",
                        "notes": "Need grading breakdown",
                    },
                )
                self.assertEqual(r_req1.status, 200, await r_req1.text())
                d_req1 = await r_req1.json()
                self.assertFalse(d_req1["merged"])
                req_id = d_req1["request"]["id"]
                self.created_request_ids.append(req_id)

                # 3. Guest submits identical request -> merges & increments upvote_count to 2!
                r_req2 = await client.post(
                    "/api/syllabuses/requests",
                    headers={"X-Guest-Voter-Id": f"guest_voter_{self._tag}_abc123"},
                    json={
                        "course_code": req_code.replace(" ", ""),
                        "instructor": "Mariam Petrosian",
                        "term_label": "fall2026",
                    },
                )
                self.assertEqual(r_req2.status, 200, await r_req2.text())
                d_req2 = await r_req2.json()
                self.assertTrue(d_req2["merged"])
                self.assertEqual(d_req2["request"]["id"], req_id)
                self.assertEqual(d_req2["request"]["upvote_count"], 2)

                # 4. Fulfilling with WRONG syllabus -> scan flags mismatch & explicit fulfill blocked (422)
                with patch("app.web.server.scan_syllabus_with_ai", new=mock_wrong):
                    fd_w = FormData()
                    fd_w.add_field("file", docx_wrong, filename="wrong.docx")
                    fd_w.add_field("request_id", str(req_id))
                    r_sw = await client.post("/api/syllabuses/scan", headers=self._auth_hdr(self.user2_id), data=fd_w)
                    self.assertEqual(r_sw.status, 200, await r_sw.text())
                    sw_data = await r_sw.json()
                    self.assertFalse(sw_data["request_match"]["matches"])
                    self.assertGreaterEqual(len(sw_data["request_match"]["mismatches"]), 1)

                    r_pub_w = await client.post(
                        "/api/syllabuses",
                        headers=self._auth_hdr(self.user2_id),
                        json={
                            "scan_token": sw_data["scan_token"],
                            "fulfill_request_id": req_id,
                            "course_code": req_code,  # Even if caller tries to spoof metadata, AI meta blocks it!
                            "course_name": "Spoofed",
                            "instructor": "Mariam Petrosyan",
                            "term_label": "Fall 2026",
                        },
                    )
                    self.assertEqual(r_pub_w.status, 422)

                # 5. Fulfilling with MATCHING syllabus -> verified, fulfills request, notifies user1!
                with patch("app.web.server.scan_syllabus_with_ai", new=mock_match):
                    fd_m = FormData()
                    fd_m.add_field("file", docx_match, filename="econ.docx")
                    fd_m.add_field("request_id", str(req_id))
                    r_sm = await client.post("/api/syllabuses/scan", headers=self._auth_hdr(self.user2_id), data=fd_m)
                    self.assertEqual(r_sm.status, 200, await r_sm.text())
                    sm_data = await r_sm.json()
                    self.assertTrue(sm_data["request_match"]["matches"], sm_data["request_match"])

                    r_pub_m = await client.post(
                        "/api/syllabuses",
                        headers=self._auth_hdr(self.user2_id),
                        json={
                            "scan_token": sm_data["scan_token"],
                            "fulfill_request_id": req_id,
                            "course_code": req_code,
                            "course_name": f"Econometrics {self._tag}",
                            "instructor": "Dr. M. Petrosian",
                            "term_label": "Fall 2026",
                            "summary": "Applied econometrics syllabus.",
                            "highlights": ["Midterm 40%, Final 60%"],
                        },
                    )
                    self.assertEqual(r_pub_m.status, 200, await r_pub_m.text())
                    pub_m = await r_pub_m.json()
                    syl_id = pub_m["syllabus"]["id"]
                    self.created_syllabus_ids.append(syl_id)
                    self.assertEqual(pub_m["fulfilled_requests_count"], 1)
                    self.assertIn(req_id, pub_m["fulfilled_request_ids"])

                # 6. Verify notification created for user1
                async with get_db_session() as session:
                    notif = (
                        await session.execute(
                            select(UserNotification).where(
                                UserNotification.recipient_id == self.user_id,
                                UserNotification.category == "syllabus_fulfilled",
                                UserNotification.target_id == str(syl_id),
                            )
                        )
                    ).scalar_one_or_none()
                    self.assertIsNotNone(notif)

                # 7. Requesting again now returns 409 already_in_library pointing to the uploaded syllabus!
                r_again = await client.post(
                    "/api/syllabuses/requests",
                    headers=self._auth_hdr(self.user_id),
                    json={
                        "course_code": req_code,
                        "instructor": "Mariam Petrosyan",
                        "term_label": "Fall 2026",
                    },
                )
                self.assertEqual(r_again.status, 409)
                d_again = await r_again.json()
                self.assertTrue(d_again["already_in_library"])
                self.assertEqual(d_again["existing_syllabus"]["id"], syl_id)

                # Cleanup uploaded syllabus file via API
                r_del_s = await client.delete(f"/api/syllabuses/{syl_id}", headers=self._auth_hdr(self.user2_id))
                self.assertEqual(r_del_s.status, 200)


if __name__ == "__main__":
    unittest.main()
