"""Automated tests for hardened signed-in Academic Feedbacks anti-manipulation defenses."""

import asyncio
import secrets
import unittest
from unittest.mock import AsyncMock, patch

from aiohttp.test_utils import TestClient, TestServer
from sqlalchemy import delete, select

from app.database.models import AcademicFeedback, WebUser
from app.database.session import engine, get_db_session, init_db
from app.web.server import create_jwt_token, create_web_app


class TestFeedbackHardening(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        await engine.dispose()
        await init_db()
        self._tag = secrets.token_hex(4)
        self.user_ids = []
        self.target_key = f"Prof Brigading Test {self._tag}"
        self.target_key_2 = f"Prof Second Test {self._tag}"

        async with get_db_session() as session:
            users = []
            for idx in range(5):
                u = WebUser(
                    name=f"FB Tester {idx}",
                    email=f"fb_harden_{self._tag}_{idx}@edu.aua.am",
                    password_hash="hashed",
                )
                users.append(u)
            session.add_all(users)
            await session.flush()
            self.user_ids = [u.id for u in users]
            admin_row = (
                await session.execute(select(WebUser).where(WebUser.email == "gor_sargsyan@edu.aua.am"))
            ).scalar_one_or_none()
            self.admin_id = admin_row.id if admin_row else None
            self.admin_tv = getattr(admin_row, "token_version", 1) if admin_row else 1
            await session.commit()

    async def asyncTearDown(self) -> None:
        async with get_db_session() as session:
            await session.execute(
                delete(AcademicFeedback).where(AcademicFeedback.web_user_id.in_(self.user_ids))
            )
            await session.execute(delete(WebUser).where(WebUser.id.in_(self.user_ids)))
            await session.commit()
        await engine.dispose()

    def _auth_hdr(self, uid: int, tv: int = 1) -> dict:
        return {"Authorization": f"Bearer {create_jwt_token(uid, token_version=tv)}"}

    async def test_guest_blocked_quality_floor_upsert_duplicate_and_rate_limit(self) -> None:
        app = create_web_app()
        u0 = self.user_ids[0]
        hdr0 = self._auth_hdr(u0)

        with patch("app.services.jenzareviews_sync.push_anonymized_review_to_remote", new=AsyncMock(return_value=None)), \
             patch("app.services.jenzareviews_sync.update_anonymized_review_on_remote", new=AsyncMock(return_value=True)):
            async with TestClient(TestServer(app)) as client:
                # 1. Guest strictly blocked (401)
                r_guest = await client.post(
                    "/api/feedbacks",
                    json={
                        "target_type": "instructor",
                        "target_key": self.target_key,
                        "rating": 5,
                        "comment": "This should never work without signing in first.",
                    },
                )
                self.assertEqual(r_guest.status, 401)

                # 2. Short comment (<20 chars) rejected
                r_short = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={"target_type": "instructor", "target_key": self.target_key, "rating": 1, "comment": "Very bad prof!"},
                )
                self.assertEqual(r_short.status, 400)

                # 3. Repeated-char filler spam rejected
                r_spam = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={"target_type": "instructor", "target_key": self.target_key, "rating": 1, "comment": "aaaaaaaaaaaaaaaaaaaaaaaaa"},
                )
                self.assertEqual(r_spam.status, 400)

                # 4. Valid first review creates 1 row (rating=1)
                first_comment = "Clear lectures overall, though the midterm grading felt quite strict."
                r1 = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={
                        "target_type": "instructor",
                        "target_key": self.target_key,
                        "target_title": self.target_key,
                        "rating": 1,
                        "comment": first_comment,
                    },
                )
                self.assertEqual(r1.status, 200, await r1.text())
                d1 = await r1.json()
                self.assertFalse(d1["was_updated"])
                fb_id = d1["feedback"]["id"]

                # 5. Submitting again for SAME instructor (different casing!) UPDATES instead of duplicating
                r2 = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={
                        "target_type": "instructor",
                        "target_key": self.target_key.upper(),
                        "target_title": self.target_key,
                        "rating": 5,
                        "comment": "Actually after the final exam I realized the curve was super fair!",
                    },
                )
                self.assertEqual(r2.status, 200, await r2.text())
                d2 = await r2.json()
                self.assertTrue(d2["was_updated"])
                self.assertEqual(d2["feedback"]["id"], fb_id)
                self.assertEqual(d2["feedback"]["rating"], 5)

                # Confirm average rating has ONLY 1 review (avg=5.0), NOT 2!
                r_list = await (
                    await client.get(f"/api/feedbacks?type=instructor&target_key={self.target_key}")
                ).json()
                self.assertEqual(r_list["summary"]["total_reviews"], 1)
                self.assertEqual(r_list["summary"]["avg_rating"], 5.0)

                # 6. Copy-pasting the exact same comment onto a DIFFERENT instructor is rejected
                r_dup = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={
                        "target_type": "instructor",
                        "target_key": self.target_key_2,
                        "rating": 5,
                        "comment": "Actually after the final exam I realized the curve was super fair!",
                    },
                )
                self.assertEqual(r_dup.status, 400)

                # 7. Rate limit: 3rd hourly call succeeds, 4th call blocked with 429
                r3 = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={
                        "target_type": "instructor",
                        "target_key": self.target_key_2,
                        "rating": 4,
                        "comment": "Well structured assignments and helpful office hours throughout the term.",
                    },
                )
                self.assertEqual(r3.status, 200)
                r4 = await client.post(
                    "/api/feedbacks",
                    headers=hdr0,
                    json={
                        "target_type": "instructor",
                        "target_key": f"Prof Third {self._tag}",
                        "rating": 4,
                        "comment": "Trying to exceed the three per hour feedback quota right now.",
                    },
                )
                self.assertEqual(r4.status, 429)

    async def test_brigading_burst_holds_review_alerts_admin_and_admin_can_approve_or_delete(self) -> None:
        mock_bot = AsyncMock()
        app = create_web_app(bot=mock_bot)

        with patch("app.services.jenzareviews_sync.push_anonymized_review_to_remote", new=AsyncMock(return_value=None)):
            async with TestClient(TestServer(app)) as client:
                # 3 distinct users submit 1-star ratings within 2h -> approved
                for i in range(3):
                    r = await client.post(
                        "/api/feedbacks",
                        headers=self._auth_hdr(self.user_ids[i + 1]),
                        json={
                            "target_type": "instructor",
                            "target_key": self.target_key,
                            "target_title": self.target_key,
                            "rating": 1,
                            "comment": f"Detailed student review number {i} explaining grading concerns clearly.",
                        },
                    )
                    self.assertEqual(r.status, 200, await r.text())
                    self.assertFalse((await r.json())["held_for_review"])

                # 4th distinct user submits 1-star rating within 2h -> FLAGGED / HELD!
                r_burst = await client.post(
                    "/api/feedbacks",
                    headers=self._auth_hdr(self.user_ids[4]),
                    json={
                        "target_type": "instructor",
                        "target_key": self.target_key,
                        "target_title": self.target_key,
                        "rating": 1,
                        "comment": "Fourth extreme one-star review arriving in the exact same two hour burst.",
                    },
                )
                self.assertEqual(r_burst.status, 200, await r_burst.text())
                burst_data = await r_burst.json()
                self.assertTrue(burst_data["held_for_review"])
                flagged_id = burst_data["feedback"]["id"]
                self.assertEqual(burst_data["feedback"]["moderation_status"], "flagged")

                await asyncio.sleep(0.05)
                self.assertTrue(mock_bot.send_message.called)

                # Public viewer does NOT see the flagged review and summary count stays 3 (not 4)
                pub_list = await (
                    await client.get(f"/api/feedbacks?type=instructor&target_key={self.target_key}")
                ).json()
                self.assertEqual(pub_list["summary"]["total_reviews"], 3)
                self.assertNotIn(flagged_id, [f["id"] for f in pub_list["feedbacks"]])

                # Non-admin cannot approve or delete another user's review
                r_forb = await client.post(
                    f"/api/feedbacks/{flagged_id}/approve",
                    headers=self._auth_hdr(self.user_ids[1]),
                )
                self.assertEqual(r_forb.status, 403)

                # Admin sees flagged review, can approve it, and can delete any review
                if self.admin_id:
                    adm_hdr = self._auth_hdr(self.admin_id, tv=self.admin_tv)
                    r_app = await client.post(f"/api/feedbacks/{flagged_id}/approve", headers=adm_hdr)
                    self.assertEqual(r_app.status, 200)
                    pub_after = await (
                        await client.get(f"/api/feedbacks?type=instructor&target_key={self.target_key}")
                    ).json()
                    self.assertEqual(pub_after["summary"]["total_reviews"], 4)

                    r_adm_del = await client.delete(f"/api/feedbacks/{flagged_id}", headers=adm_hdr)
                    self.assertEqual(r_adm_del.status, 200)


class TestFeedbacksV2Features(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        await engine.dispose()
        await init_db()
        self._tag = secrets.token_hex(4)
        self.user_ids = []
        self.prof_name = f"Dr. Unified {self._tag}"
        self.course_a = f"TST {int(self._tag[:3], 16) % 800 + 100}"
        self.course_b = f"TST {int(self._tag[:3], 16) % 800 + 101}"

        async with get_db_session() as session:
            users = [
                WebUser(
                    name=f"V2 Tester {i}",
                    email=f"fb_v2_{self._tag}_{i}@edu.aua.am",
                    password_hash="hashed",
                )
                for i in range(3)
            ]
            session.add_all(users)
            await session.flush()
            self.user_ids = [u.id for u in users]
            await session.commit()

    async def asyncTearDown(self) -> None:
        from app.database.models import AcademicFeedbackVote

        async with get_db_session() as session:
            fb_ids = [
                row[0]
                for row in (
                    await session.execute(
                        select(AcademicFeedback.id).where(AcademicFeedback.web_user_id.in_(self.user_ids))
                    )
                ).all()
            ]
            if fb_ids:
                await session.execute(
                    delete(AcademicFeedbackVote).where(AcademicFeedbackVote.feedback_id.in_(fb_ids))
                )
            await session.execute(
                delete(AcademicFeedback).where(AcademicFeedback.web_user_id.in_(self.user_ids))
            )
            await session.execute(delete(WebUser).where(WebUser.id.in_(self.user_ids)))
            await session.commit()
        await engine.dispose()

    def _auth_hdr(self, uid: int) -> dict:
        return {"Authorization": f"Bearer {create_jwt_token(uid, token_version=1)}"}

    async def test_course_resolver_deterministic(self) -> None:
        from app.services.course_resolver import CourseCatalogIndex

        idx = CourseCatalogIndex()
        idx.add_course("ENGS115", "Introduction to Energy Sources", instructor="Artur Grigoryan")
        idx.add_course("EC101", "Freshman Seminar 1", instructor="Tatevik Melikyan")
        idx.add_course("PG102", "Introduction to Political Science", instructor="Suren Manukyan")
        idx.add_course("PG104", "Comparative Politics", instructor="Suren Manukyan")

        r1 = idx.resolve_raw_course("Introduction to Energy Sources", professor_name="Artur Grigoryan")
        self.assertEqual(len(r1), 1)
        self.assertEqual(r1[0]["code"], "ENGS 115")

        r2 = idx.resolve_raw_course("FS1")
        self.assertEqual(len(r2), 1)
        self.assertEqual(r2[0]["code"], "EC 101")

        r3 = idx.resolve_raw_course("PG102, PG104")
        self.assertEqual([x["code"] for x in r3], ["PG 102", "PG 104"])

        # Genuinely ambiguous string should NOT be forced to a wrong course
        r4 = idx.resolve_raw_course("Special Topics")
        self.assertEqual(r4, [])

    async def test_unified_visibility_multi_course_wta_and_voting(self) -> None:
        app = create_web_app()
        u0, u1, u2 = self.user_ids

        with patch("app.services.jenzareviews_sync.push_anonymized_review_to_remote", new=AsyncMock(return_value=None)), \
             patch("app.services.jenzareviews_sync.update_anonymized_review_on_remote", new=AsyncMock(return_value=True)):
            async with TestClient(TestServer(app)) as client:
                # 1. Instructor-only review (no course)
                r_inst_only = await client.post(
                    "/api/feedbacks",
                    headers=self._auth_hdr(u0),
                    json={
                        "target_type": "instructor",
                        "target_key": self.prof_name,
                        "target_title": self.prof_name,
                        "rating": 4,
                        "would_take_again": True,
                        "comment": "Very supportive professor during office hours and clear explanations.",
                    },
                )
                self.assertEqual(r_inst_only.status, 200, await r_inst_only.text())
                id_inst_only = (await r_inst_only.json())["feedback"]["id"]

                # 2. Same user reviews SAME professor for Course A (different slot -> allowed!)
                r_both = await client.post(
                    "/api/feedbacks",
                    headers=self._auth_hdr(u0),
                    json={
                        "target_type": "instructor",
                        "target_key": self.prof_name,
                        "target_title": self.prof_name,
                        "course_code": self.course_a,
                        "course_title": "Applied Energy Systems",
                        "rating": 5,
                        "would_take_again": True,
                        "comment": "Course A with this professor was super engaging and well paced.",
                    },
                )
                self.assertEqual(r_both.status, 200, await r_both.text())
                d_both = await r_both.json()
                self.assertFalse(d_both["was_updated"])
                id_both = d_both["feedback"]["id"]
                self.assertNotEqual(id_both, id_inst_only)
                self.assertEqual(d_both["feedback"]["course_code"], self.course_a)
                self.assertEqual(d_both["feedback"]["course_title"], "Applied Energy Systems")
                self.assertIs(d_both["feedback"]["would_take_again"], True)

                # 3. Course-only review (no instructor) for Course B
                r_course_only = await client.post(
                    "/api/feedbacks",
                    headers=self._auth_hdr(u1),
                    json={
                        "target_type": "course",
                        "target_key": self.course_b,
                        "target_title": f"{self.course_b} — Urban Studies",
                        "rating": 3,
                        "would_take_again": False,
                        "comment": "Interesting readings overall, though the final project rubric was vague.",
                    },
                )
                self.assertEqual(r_course_only.status, 200, await r_course_only.text())
                d_co = await r_course_only.json()
                id_course_only = d_co["feedback"]["id"]
                self.assertEqual(d_co["feedback"]["instructor_name"], "")
                self.assertIs(d_co["feedback"]["would_take_again"], False)

                # Check unified visibility:
                # Instructors tab for self.prof_name has BOTH id_inst_only and id_both (NOT id_course_only)
                inst_res = await (
                    await client.get(f"/api/feedbacks?type=instructor&target_key={self.prof_name}")
                ).json()
                inst_ids = [f["id"] for f in inst_res["feedbacks"]]
                self.assertIn(id_inst_only, inst_ids)
                self.assertIn(id_both, inst_ids)
                self.assertNotIn(id_course_only, inst_ids)
                self.assertEqual(inst_res["summary"]["total_reviews"], 2)
                self.assertEqual(inst_res["summary"]["would_take_again_pct"], 100)

                # Courses tab for Course A has id_both (same row, never duplicated!)
                ca_res = await (
                    await client.get(f"/api/feedbacks?type=course&target_key={self.course_a}")
                ).json()
                self.assertEqual([f["id"] for f in ca_res["feedbacks"]], [id_both])

                # Courses tab for Course B has id_course_only
                cb_res = await (
                    await client.get(f"/api/feedbacks?type=course&target_key={self.course_b}")
                ).json()
                self.assertEqual([f["id"] for f in cb_res["feedbacks"]], [id_course_only])
                self.assertEqual(cb_res["summary"]["would_take_again_pct"], 0)

                # 4. Voting: guest blocked 401
                r_v_guest = await client.post(f"/api/feedbacks/{id_both}/vote", json={"vote": 1})
                self.assertEqual(r_v_guest.status, 401)

                # Signed-in u1 & u2 agree (+1) on id_both -> score = 2
                v1 = await (
                    await client.post(
                        f"/api/feedbacks/{id_both}/vote",
                        headers=self._auth_hdr(u1),
                        json={"vote": 1},
                    )
                ).json()
                self.assertEqual(v1["vote_score"], 1)
                self.assertEqual(v1["user_vote"], 1)

                v2 = await (
                    await client.post(
                        f"/api/feedbacks/{id_both}/vote",
                        headers=self._auth_hdr(u2),
                        json={"vote": 1},
                    )
                ).json()
                self.assertEqual(v2["vote_score"], 2)

                # u1 disagrees (-1) on id_inst_only -> score = -1
                v3 = await (
                    await client.post(
                        f"/api/feedbacks/{id_inst_only}/vote",
                        headers=self._auth_hdr(u1),
                        json={"vote": -1},
                    )
                ).json()
                self.assertEqual(v3["vote_score"], -1)
                self.assertEqual(v3["user_vote"], -1)

                # Sort by most_agreed puts id_both (score +2) ahead of id_inst_only (score -1)
                sorted_res = await (
                    await client.get(
                        f"/api/feedbacks?type=instructor&target_key={self.prof_name}&sort=most_agreed",
                        headers=self._auth_hdr(u1),
                    )
                ).json()
                self.assertEqual([f["id"] for f in sorted_res["feedbacks"]], [id_both, id_inst_only])
                self.assertEqual(sorted_res["feedbacks"][0]["user_vote"], 1)
                self.assertEqual(sorted_res["feedbacks"][1]["user_vote"], -1)

                # Toggle off u1's +1 vote on id_both -> score drops to 1, user_vote becomes 0
                v_toggle = await (
                    await client.post(
                        f"/api/feedbacks/{id_both}/vote",
                        headers=self._auth_hdr(u1),
                        json={"vote": 1},
                    )
                ).json()
                self.assertEqual(v_toggle["vote_score"], 1)
                self.assertEqual(v_toggle["user_vote"], 0)


if __name__ == "__main__":
    unittest.main()
