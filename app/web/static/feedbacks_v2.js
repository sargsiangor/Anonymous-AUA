/* ==========================================================================
   AUA Hub — Feedbacks V2 (Standardized Courses, Agree/Disagree Voting,
   Would Take Again, Unified Instructor + Course Cross-Tab Visibility)
   Note: `state` is a top-level lexical `const` in app.js — access `state` directly.
   ========================================================================== */

(function initFeedbacksV2State() {
  if (typeof state === "undefined") return;
  if (state.fbSecondaryTarget === undefined) state.fbSecondaryTarget = null;
  if (state.fbWouldTakeAgain === undefined) state.fbWouldTakeAgain = null;
  if (!state.fbSort) state.fbSort = "newest";
})();

const _fbVoteInFlight = new Set();

function _fbCompactCode(str) {
  return String(str || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function _fbUpdateSecondaryLabels() {
  const isInst = state.fbType === "instructor";
  const lbl = document.getElementById("fbSecondaryLabel");
  const inp = document.getElementById("fbSecondarySearch");
  const hint = document.getElementById("fbSecondaryHint");
  if (lbl) {
    lbl.innerHTML = isInst
      ? 'Course Taken <span class="fb-opt-tag">(Optional)</span>'
      : 'Instructor <span class="fb-opt-tag">(Optional)</span>';
  }
  if (inp) {
    inp.value = "";
    inp.placeholder = isInst
      ? "Search course code or title (e.g. ENGS 115, Calculus)..."
      : "Search instructor name (e.g. Arsen Chilingaryan)...";
  }
  if (hint) {
    hint.textContent = isInst
      ? "Adding a course shows your review under both Instructors & Courses."
      : "Selecting an instructor shows your review under both Courses & Instructors.";
  }
}

function setFeedbackWouldTakeAgain(val) {
  state.fbWouldTakeAgain = val === true ? true : val === false ? false : null;
  const activeKey = state.fbWouldTakeAgain === true ? "yes" : state.fbWouldTakeAgain === false ? "no" : "skip";
  document.querySelectorAll("#fbWtaPicker .fb-wta-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.wta === activeKey);
  });
}

function onFeedbackSortChange(val) {
  const allowed = ["newest", "most_agreed", "highest_rated", "lowest_rated"];
  state.fbSort = allowed.includes(val) ? val : "newest";
  loadAcademicFeedbacks();
}

function _getSecondaryFeedbackCatalog() {
  return state.fbType === "instructor" ? (state.fbCourses || []) : (state.fbInstructors || []);
}

function openFeedbackSecondaryDropdown() {
  const val = document.getElementById("fbSecondarySearch")?.value || "";
  filterFeedbackSecondaryDropdown(val);
}

function filterFeedbackSecondaryDropdown(query) {
  const dropdown = document.getElementById("fbSecondaryDropdown");
  if (!dropdown) return;

  const q = (query || "").trim().toLowerCase();
  const qCompact = _fbCompactCode(q);
  const catalog = _getSecondaryFeedbackCatalog();
  const isInst = state.fbType === "instructor";

  // Boost courses taught by selected instructor (or instructors teaching selected course)
  const primary = state.fbSelectedTarget;
  const primaryKeyLower = primary ? String(primary.key || "").toLowerCase() : "";
  const primaryCompact = primary ? _fbCompactCode(primary.key) : "";

  const matches = catalog
    .filter((item) => {
      if (!q) return true;
      const hay = `${item.key || ""} ${item.course_code || ""} ${item.course_title || ""} ${item.title || ""} ${item.subtitle || ""}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (qCompact.length >= 2 && _fbCompactCode(item.key).includes(qCompact)) return true;
      return false;
    })
    .map((item) => {
      let related = false;
      if (primary) {
        if (isInst) {
          related = String(item.subtitle || "").toLowerCase().includes(primaryKeyLower);
        } else {
          related = primaryCompact && _fbCompactCode(item.subtitle || "").includes(primaryCompact);
        }
      }
      return { item, related };
    })
    .sort((a, b) => {
      if (a.related !== b.related) return a.related ? -1 : 1;
      return (b.item.reviews_count || 0) - (a.item.reviews_count || 0);
    })
    .slice(0, 40);

  if (matches.length === 0) {
    dropdown.innerHTML = `<div style="padding:12px; color:var(--text-secondary); font-size:13px;">No matching ${isInst ? "courses" : "instructors"} found.</div>`;
  } else {
    dropdown.innerHTML = matches
      .map(({ item, related }) => {
        const badge = related
          ? `<span class="fb-related-tag">${isInst ? "Taught by prof" : "Teaches course"}</span>`
          : item.reviews_count > 0
            ? `<span style="color:var(--neon-blue-bright); font-size:11.5px;">&#9733; ${item.avg_rating} (${item.reviews_count})</span>`
            : "";
        const subText = isInst
          ? (item.subtitle ? `Instructors: ${escapeHtml(item.subtitle)}` : "")
          : (item.subtitle ? `Courses: ${escapeHtml(item.subtitle)}` : "AUA Faculty");
        const encodedKey = encodeURIComponent(item.key);
        return `
          <div class="course-option" data-sec-key="${escapeHtml(encodedKey)}" onclick="selectFeedbackSecondaryTarget(this.dataset.secKey)">
            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
              <div class="course-option-title">${escapeHtml(item.title)}</div>
              ${badge}
            </div>
            ${subText ? `<div class="course-option-meta">${subText}</div>` : ""}
          </div>
        `;
      })
      .join("");
  }
  dropdown.classList.add("open");
}

function selectFeedbackSecondaryTarget(encodedKey) {
  const key = decodeURIComponent(encodedKey || "");
  const catalog = _getSecondaryFeedbackCatalog();
  const keyCompact = _fbCompactCode(key);
  const found = catalog.find(
    (x) =>
      String(x.key || "").toUpperCase() === key.toUpperCase() ||
      (state.fbType === "instructor" && _fbCompactCode(x.key) === keyCompact)
  );
  if (!found) return;

  state.fbSecondaryTarget = found;
  const dropdown = document.getElementById("fbSecondaryDropdown");
  if (dropdown) dropdown.classList.remove("open");
  const inp = document.getElementById("fbSecondarySearch");
  if (inp) inp.value = "";
  renderSelectedFeedbackSecondaryTarget();
}

function clearFeedbackSecondaryTarget() {
  state.fbSecondaryTarget = null;
  renderSelectedFeedbackSecondaryTarget();
}

function renderSelectedFeedbackSecondaryTarget() {
  const container = document.getElementById("fbSelectedSecondaryContainer");
  if (!container) return;
  const sec = state.fbSecondaryTarget;
  if (!sec) {
    container.innerHTML = "";
    return;
  }
  const isInst = state.fbType === "instructor";
  const topLine = isInst && sec.course_code ? sec.course_code : sec.title;
  const subLine = isInst && sec.course_title ? sec.course_title : sec.subtitle || "";
  container.innerHTML = `
    <div class="selected-course-chip fb-secondary-chip">
      <div>
        <div style="font-size:13px; font-weight:800; color:var(--text-white);">${escapeHtml(topLine)}</div>
        ${subLine ? `<div style="font-size:11.5px; color:var(--text-secondary); margin-top:1px;">${escapeHtml(subLine)}</div>` : ""}
      </div>
      <button type="button" class="btn-glass" style="padding:3px 9px; font-size:12px;" onclick="clearFeedbackSecondaryTarget()" title="Remove">&times;</button>
    </div>
  `;
}

// Override switchFeedbackSubtab to reset secondary picker & update labels cleanly
window.switchFeedbackSubtab = function switchFeedbackSubtabV2(type, skipLoad) {
  state.fbType = type === "course" ? "course" : "instructor";
  state.fbSelectedTarget = null;
  state.fbSecondaryTarget = null;
  state.fbFilterTarget = null;

  document.getElementById("fbTabInstructor")?.classList.toggle("active", state.fbType === "instructor");
  document.getElementById("fbTabCourse")?.classList.toggle("active", state.fbType === "course");

  const isInst = state.fbType === "instructor";
  const formTitle = document.getElementById("fbFormTitle");
  const formSub = document.getElementById("fbFormSub");
  const pickerLbl = document.getElementById("fbPickerLabel");
  const targetInp = document.getElementById("fbTargetSearch");
  const filterInp = document.getElementById("fbFilterSearch");

  if (formTitle) formTitle.textContent = isInst ? "Leave Instructor Feedback" : "Leave Course Feedback";
  if (formSub) {
    formSub.textContent = isInst
      ? "Select an AUA lecturer or professor and share your experience with fellow students."
      : "Select an AUA course and share your review on content, difficulty, and workload.";
  }
  if (pickerLbl) pickerLbl.textContent = isInst ? "Select Instructor / Lecturer" : "Select Course";
  if (targetInp) {
    targetInp.value = "";
    targetInp.placeholder = isInst
      ? "Search instructor name (e.g. Arsen Chilingaryan)..."
      : "Search course code or title (e.g. ENGS 115, Calculus)...";
  }
  if (filterInp) {
    filterInp.value = "";
    filterInp.placeholder = isInst
      ? "Search instructor, course code, or keywords..."
      : "Search course code, course name, or keywords...";
  }

  _fbUpdateSecondaryLabels();
  renderSelectedFeedbackFormTarget();
  renderSelectedFeedbackSecondaryTarget();
  if (!skipLoad) {
    loadAcademicFeedbacks();
  }
};

// Cross-tab jump helpers (clicking a course badge on an instructor review or instructor badge on a course review)
function jumpToFeedbackCourse(encodedCode) {
  const code = decodeURIComponent(encodedCode || "").trim();
  if (!code) return;
  const comp = _fbCompactCode(code);
  const found = (state.fbCourses || []).find(
    (c) => String(c.key || "").toUpperCase() === code.toUpperCase() || _fbCompactCode(c.key) === comp
  ) || { key: code, title: code, subtitle: "" };

  window.switchFeedbackSubtab("course", true);
  state.fbFilterTarget = found;
  const filterInp = document.getElementById("fbFilterSearch");
  if (filterInp) filterInp.value = found.title;
  loadAcademicFeedbacks();
  document.getElementById("fbTargetOverviewArea")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function jumpToFeedbackInstructor(encodedName) {
  const name = decodeURIComponent(encodedName || "").trim();
  if (!name) return;
  const found = (state.fbInstructors || []).find(
    (inst) => String(inst.key || "").toUpperCase() === name.toUpperCase()
  ) || { key: name, title: name, subtitle: "" };

  window.switchFeedbackSubtab("instructor", true);
  state.fbFilterTarget = found;
  const filterInp = document.getElementById("fbFilterSearch");
  if (filterInp) filterInp.value = found.title;
  loadAcademicFeedbacks();
  document.getElementById("fbTargetOverviewArea")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// Enhance primary target dropdown so searching "CS121" also matches "CS 121"
window.filterFeedbackTargetDropdown = function filterFeedbackTargetDropdownV2(query) {
  const dropdown = document.getElementById("fbTargetDropdown");
  if (!dropdown) return;

  const q = (query || "").trim().toLowerCase();
  const qCompact = _fbCompactCode(q);
  const catalog = getActiveFeedbackCatalog();
  const matches = catalog
    .filter((item) => {
      if (!q) return true;
      const hay = `${item.key || ""} ${item.course_code || ""} ${item.course_title || ""} ${item.title || ""} ${item.subtitle || ""}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (qCompact.length >= 2 && _fbCompactCode(item.key).includes(qCompact)) return true;
      return false;
    })
    .sort((a, b) => (b.reviews_count || 0) - (a.reviews_count || 0))
    .slice(0, 45);

  if (matches.length === 0) {
    dropdown.innerHTML = `<div style="padding:12px; color:var(--text-secondary); font-size:13px;">No matching ${state.fbType}s found.</div>`;
  } else {
    dropdown.innerHTML = matches
      .map((item) => {
        const ratingInfo =
          item.reviews_count > 0
            ? `<span style="color:var(--neon-blue-bright); font-size:12px;">&#9733; ${item.avg_rating} (${item.reviews_count})</span>`
            : `<span style="color:var(--text-secondary); font-size:11.5px;">No reviews yet</span>`;
        const subLabel =
          state.fbType === "instructor"
            ? `Courses: ${escapeHtml(item.subtitle || "AUA")}`
            : `Instructors: ${escapeHtml(item.subtitle || "TBA")}`;
        const encodedKey = encodeURIComponent(item.key);
        return `
          <div class="course-option" data-fb-key="${escapeHtml(encodedKey)}" onclick="selectFeedbackFormTarget(this.dataset.fbKey)">
            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
              <div class="course-option-title">${escapeHtml(item.title)}</div>
              ${ratingInfo}
            </div>
            <div class="course-option-meta">${subLabel}</div>
          </div>
        `;
      })
      .join("");
  }
  dropdown.classList.add("open");
};

// Enhance filter dropdown so searching "CS121" also matches "CS 121" and prioritizes reviewed items
window.renderFeedbackFilterDropdown = function renderFeedbackFilterDropdownV2(query) {
  const dropdown = document.getElementById("fbFilterDropdown");
  if (!dropdown) return;
  const q = (query || "").trim().toLowerCase();
  const qCompact = _fbCompactCode(q);
  if (!q) {
    dropdown.classList.remove("open");
    return;
  }
  const catalog = getActiveFeedbackCatalog();
  const matches = catalog
    .filter((item) => {
      const hay = `${item.key || ""} ${item.course_code || ""} ${item.course_title || ""} ${item.title || ""} ${item.subtitle || ""}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (qCompact.length >= 2 && _fbCompactCode(item.key).includes(qCompact)) return true;
      return false;
    })
    .sort((a, b) => (b.reviews_count || 0) - (a.reviews_count || 0))
    .slice(0, 18);

  if (matches.length === 0) {
    dropdown.classList.remove("open");
    return;
  }

  dropdown.innerHTML = matches
    .map((item) => {
      const encodedKey = encodeURIComponent(item.key);
      return `
        <div class="course-option" data-flt-key="${escapeHtml(encodedKey)}" onclick="selectFeedbackFilterTarget(this.dataset.fltKey)">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <div class="course-option-title">${escapeHtml(item.title)}</div>
            <span style="font-size:12px; color:var(--neon-blue-bright);">
              ${item.reviews_count > 0 ? `&#9733; ${item.avg_rating} (${item.reviews_count})` : "View feedbacks"}
            </span>
          </div>
          <div class="course-option-meta">${escapeHtml(item.subtitle || "")}</div>
        </div>
      `;
    })
    .join("");
  dropdown.classList.add("open");
};

// Override loadAcademicFeedbacks to include `sort` parameter
window.loadAcademicFeedbacks = async function loadAcademicFeedbacksV2() {
  const rawQuery = (document.getElementById("fbFilterSearch")?.value || "").trim();
  const params = new URLSearchParams();
  params.set("type", state.fbType);
  params.set("sort", state.fbSort || "newest");

  if (state.fbFilterTarget) {
    params.set("target_key", state.fbFilterTarget.key);
  } else if (rawQuery) {
    params.set("q", rawQuery);
  }

  const clearBtn = document.getElementById("fbClearFilterBtn");
  if (clearBtn) {
    clearBtn.style.display = state.fbFilterTarget || rawQuery ? "inline-flex" : "none";
  }

  try {
    const data = await apiFetch(`/api/feedbacks?${params.toString()}`);
    state.fbItems = data.feedbacks || [];
    state.fbSummary = data.summary || {
      total_reviews: 0,
      avg_rating: 0,
      would_take_again_yes: 0,
      would_take_again_total: 0,
      would_take_again_pct: null,
    };
    renderFeedbacksList();
  } catch (err) {
    showToast(err.message, true);
  }
};

function _renderCourseStackHtml(fb, asPrimary) {
  const linked = Array.isArray(fb.linked_courses) && fb.linked_courses.length > 0
    ? fb.linked_courses
    : fb.course_code
      ? [{ code: fb.course_code, title: fb.course_title || "" }]
      : [];

  if (linked.length > 0) {
    return `
      <div class="fb-course-list ${asPrimary ? "is-primary" : ""}">
        ${linked
          .map((c) => {
            const code = String(c.code || "").trim();
            const title = String(c.title || "").trim();
            const showTitle = title && title.toLowerCase() !== code.toLowerCase();
            const enc = encodeURIComponent(code);
            return `
              <button
                type="button"
                class="fb-course-stack-btn ${asPrimary ? "is-primary" : ""}"
                data-course-code="${escapeHtml(enc)}"
                onclick="jumpToFeedbackCourse(this.dataset.courseCode)"
                title="View all feedbacks for ${escapeHtml(code)}${showTitle ? " — " + escapeHtml(title) : ""}"
              >
                <span class="fb-course-code-badge">${escapeHtml(code)}</span>
                ${showTitle ? `<span class="fb-course-title-sub">${escapeHtml(title)}</span>` : ""}
              </button>
            `;
          })
          .join("")}
      </div>
    `;
  }

  // Fallback for unresolved / genuinely ambiguous JenzaReviews course text (e.g. "Special Topics")
  const rawCourse = String(fb.course_name || "").trim();
  if (rawCourse) {
    return `
      <div class="fb-raw-course-pill" title="Student-entered course label">
        <span class="fb-raw-course-label">Course:</span> ${escapeHtml(rawCourse)}
      </div>
    `;
  }

  if (asPrimary) {
    const enc = encodeURIComponent(fb.target_key || "");
    return `
      <button type="button" class="feedback-target-pill" data-course-code="${escapeHtml(enc)}" onclick="jumpToFeedbackCourse(this.dataset.courseCode)">
        <span>${escapeHtml(fb.target_title || fb.target_key)}</span>
      </button>
    `;
  }
  return "";
}

function _renderWtaPillHtml(wta) {
  if (wta === true) {
    return `<span class="fb-wta-pill fb-wta-yes" title="Would take again: Yes">&#10003; Would take again</span>`;
  }
  if (wta === false) {
    return `<span class="fb-wta-pill fb-wta-no" title="Would take again: No">&#10005; Wouldn't take again</span>`;
  }
  return "";
}

function _fbFormatVoteTotal(total) {
  const n = Number(total || 0);
  if (n <= 0) return "";
  return `${n} ${n === 1 ? "vote" : "votes"}`;
}

function _renderVoteBoxHtml(fb) {
  const up = Number(fb.upvotes || 0);
  const down = Number(fb.downvotes || 0);
  const total = Number(fb.total_votes !== undefined ? fb.total_votes : up + down);
  const score = Number(fb.vote_score || 0);
  const uv = Number(fb.user_vote || 0);
  const scoreClass = score > 0 ? "pos" : score < 0 ? "neg" : "";
  const breakdownTitle = `${up} agree • ${down} disagree (${total} total)`;
  const totalText = _fbFormatVoteTotal(total);
  return `
    <div class="fb-vote-group" data-fb-id="${fb.id}">
      <div class="fb-vote-box">
        <button
          type="button"
          class="fb-vote-btn fb-vote-up ${uv === 1 ? "active" : ""}"
          onclick="toggleFeedbackVote(${fb.id}, 1)"
          title="Agree with this review"
          aria-label="Agree with review"
        >&#9650;</button>
        <span class="fb-vote-score ${scoreClass}" title="${escapeHtml(breakdownTitle)}">${score}</span>
        <button
          type="button"
          class="fb-vote-btn fb-vote-down ${uv === -1 ? "active" : ""}"
          onclick="toggleFeedbackVote(${fb.id}, -1)"
          title="Disagree with this review"
          aria-label="Disagree with review"
        >&#9660;</button>
      </div>
      <span class="fb-vote-total ${total > 0 ? "" : "hidden"}" title="${escapeHtml(breakdownTitle)}">${totalText}</span>
    </div>
  `;
}

window.toggleFeedbackVote = async function toggleFeedbackVote(fbId, vote) {
  if (!state.user) {
    showToast("Please sign in with your @edu.aua.am account to agree or disagree with reviews.", true);
    openAuthModal("login");
    return;
  }
  if (_fbVoteInFlight.has(fbId)) return;
  _fbVoteInFlight.add(fbId);

  try {
    const res = await apiFetch(`/api/feedbacks/${fbId}/vote`, {
      method: "POST",
      body: JSON.stringify({ vote }),
    });
    const total = Number(res?.total_votes !== undefined ? res.total_votes : Number(res?.upvotes || 0) + Number(res?.downvotes || 0));
    const item = (state.fbItems || []).find((x) => Number(x.id) === Number(fbId));
    if (item && res) {
      item.upvotes = res.upvotes;
      item.downvotes = res.downvotes;
      item.total_votes = total;
      item.vote_score = res.vote_score;
      item.user_vote = res.user_vote;
    }
    const group = document.querySelector(`.fb-vote-group[data-fb-id="${fbId}"]`);
    if (group && res) {
      const breakdownTitle = `${res.upvotes} agree • ${res.downvotes} disagree (${total} total)`;
      const scoreEl = group.querySelector(".fb-vote-score");
      const upBtn = group.querySelector(".fb-vote-up");
      const downBtn = group.querySelector(".fb-vote-down");
      const totalEl = group.querySelector(".fb-vote-total");
      if (scoreEl) {
        scoreEl.textContent = String(res.vote_score);
        scoreEl.classList.toggle("pos", res.vote_score > 0);
        scoreEl.classList.toggle("neg", res.vote_score < 0);
        scoreEl.title = breakdownTitle;
      }
      if (upBtn) upBtn.classList.toggle("active", res.user_vote === 1);
      if (downBtn) downBtn.classList.toggle("active", res.user_vote === -1);
      if (totalEl) {
        totalEl.textContent = _fbFormatVoteTotal(total);
        totalEl.classList.toggle("hidden", total <= 0);
        totalEl.title = breakdownTitle;
      }
    }
  } catch (err) {
    showToast(err.message, true);
  } finally {
    _fbVoteInFlight.delete(fbId);
  }
};

// Override renderFeedbacksList with JenzaReviews-parity + standardized course stack + voting UI
window.renderFeedbacksList = function renderFeedbacksListV2() {
  const overviewEl = document.getElementById("fbTargetOverviewArea");
  const listEl = document.getElementById("feedbacksList");
  if (!listEl || !overviewEl) return;

  if (state.fbFilterTarget) {
    const t = state.fbFilterTarget;
    const sum = state.fbSummary || {};
    const avgStr = sum.total_reviews > 0 ? `${sum.avg_rating} / 5.0` : "No ratings yet";
    const encodedKey = encodeURIComponent(t.key);
    const wtaBadge =
      sum.would_take_again_total > 0 && sum.would_take_again_pct !== null && sum.would_take_again_pct !== undefined
        ? `<div class="fb-overview-wta-pill" title="Based on ${sum.would_take_again_total} responses">
             &#10003; ${sum.would_take_again_pct}% would take again
           </div>`
        : "";

    overviewEl.innerHTML = `
      <div class="target-overview-banner">
        <div>
          <div style="font-size:11.5px; font-weight:700; color:var(--neon-blue-bright); text-transform:uppercase; letter-spacing:0.06em;">
            ${state.fbType === "instructor" ? "Instructor Profile" : "Course Overview"}
          </div>
          <h3 style="font-size:20px; font-weight:800; color:var(--text-white); margin-top:2px;">
            ${escapeHtml(t.title)}
          </h3>
          ${
            t.subtitle
              ? `<div style="font-size:13px; color:var(--text-secondary); margin-top:3px;">
                   ${state.fbType === "instructor" ? "Courses Taught: " : "Instructors: "}${escapeHtml(t.subtitle)}
                 </div>`
              : ""
          }
        </div>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <div class="rating-badge" style="font-size:14px; padding:7px 14px;">
            &#9733; ${escapeHtml(avgStr)} (${sum.total_reviews || 0} ${sum.total_reviews === 1 ? "review" : "reviews"})
          </div>
          ${wtaBadge}
          <button type="button" class="btn-illuminated" style="padding:8px 14px; font-size:12.5px;"
            data-fb-key="${escapeHtml(encodedKey)}"
            onclick="selectFeedbackFormTarget(this.dataset.fbKey)">
            Review This ${state.fbType === "instructor" ? "Instructor" : "Course"}
          </button>
        </div>
      </div>
    `;
  } else {
    overviewEl.innerHTML = "";
  }

  if (!state.fbItems || state.fbItems.length === 0) {
    listEl.innerHTML = `
      <div class="glass-card" style="text-align:center; padding:42px 20px;">
        <h3 style="font-size:18px; font-weight:700;">No Feedbacks Found Yet</h3>
        <p style="color:var(--text-secondary); font-size:13.5px; margin-top:6px;">
          Be the first to select ${state.fbType === "instructor" ? "an instructor" : "a course"} on the left and share your feedback!
        </p>
      </div>
    `;
    return;
  }

  const isCourseView = state.fbType === "course";

  listEl.innerHTML = state.fbItems
    .map((fb) => {
      const isFlagged = fb.moderation_status === "flagged";
      const flaggedPill = isFlagged
        ? `<span class="hn-meta-pill" style="background:rgba(245,158,11,0.16); border:1px solid rgba(251,191,36,0.45); color:#FDE68A;">&#9888; Held for Review</span>`
        : "";
      const adminApproveBtn =
        isFlagged && state.user?.is_admin
          ? `<button type="button" class="btn-glass" style="padding:5px 10px; font-size:12px; color:#6EE7B7; border-color:rgba(52,211,153,0.45);" onclick="approveAcademicFeedback(${fb.id})">Approve</button>`
          : "";
      const ownerEditBtn = fb.is_owner
        ? `<button type="button" class="btn-glass" style="padding:5px 10px; font-size:12px;" onclick="startEditAcademicFeedback(${fb.id})">Edit</button>`
        : "";
      const ownerDeleteBtn =
        fb.is_owner || fb.can_delete
          ? `<button type="button" class="btn-danger-glass" onclick="deleteAcademicFeedback(${fb.id})" title="${fb.is_owner ? "Remove your feedback" : "Admin remove feedback"}">Remove</button>`
          : "";

      const instName = String(fb.instructor_name || (fb.target_type === "instructor" ? fb.target_title : "") || "").trim();
      const encInst = encodeURIComponent(instName);

      let leftHeaderHtml = "";
      if (isCourseView) {
        const courseBlock = _renderCourseStackHtml(fb, true);
        const instChip = instName
          ? `<button type="button" class="fb-inst-subchip" data-inst-name="${escapeHtml(encInst)}" onclick="jumpToFeedbackInstructor(this.dataset.instName)" title="View all reviews for ${escapeHtml(instName)}">
               <span>&#128100; ${escapeHtml(instName)}</span>
             </button>`
          : "";
        leftHeaderHtml = `<div class="fb-card-identity">${courseBlock}${instChip}</div>`;
      } else {
        const instPill = instName
          ? `<button type="button" class="feedback-target-pill" data-inst-name="${escapeHtml(encInst)}" onclick="jumpToFeedbackInstructor(this.dataset.instName)" title="View all feedbacks for ${escapeHtml(instName)}">
               <span>${escapeHtml(instName)}</span>
             </button>`
          : "";
        const courseBlock = _renderCourseStackHtml(fb, false);
        leftHeaderHtml = `<div class="fb-card-identity">${instPill}${courseBlock}</div>`;
      }

      const wtaPill = _renderWtaPillHtml(fb.would_take_again);
      const voteBoxHtml = _renderVoteBoxHtml(fb);

      const authorFooterHtml =
        !fb.is_anonymous && fb.author_id
          ? (() => {
              const authorObj = {
                id: fb.author_id,
                name: fb.author_name || "AUA Student",
                avatar_url: fb.author_avatar || "",
                bio: fb.author_bio || "",
                inbox_link: fb.author_inbox_link || "",
              };
              return `
                <div style="display:inline-flex; align-items:center; gap:7px;">
                  ${renderAvatarCircleHtml(authorObj, "user-avatar-xs", true)}
                  <span>By ${renderClickableUserNameHtml(authorObj, "fb-author-name")}</span>
                </div>
              `;
            })()
          : `
            <div style="display:inline-flex; align-items:center; gap:7px;">
              <span class="user-avatar-circle user-avatar-xs"><span class="user-avatar-fallback" style="font-size:10px;">&#127917;</span></span>
              <span>By <b style="color:var(--text-ice);">${escapeHtml(fb.author_name)}</b></span>
            </div>
          `;

      return `
        <div class="glass-card fb-card-v2">
          <div class="fb-card-header-v2">
            ${leftHeaderHtml}

            <div class="fb-card-metrics-v2">
              ${flaggedPill}
              <span class="rating-badge">
                ${renderStarsHtml(fb.rating)}
                <span style="margin-left:4px;">${fb.rating}/5</span>
              </span>
              ${wtaPill}
              ${adminApproveBtn}
              ${ownerEditBtn}
              ${ownerDeleteBtn}
            </div>
          </div>

          <div class="fb-card-comment-v2">${escapeHtml(fb.comment)}</div>

          <div class="fb-card-footer-v2">
            <div class="fb-footer-left-v2">
              ${voteBoxHtml}
              ${authorFooterHtml}
            </div>
            <span class="fb-card-date-v2">${formatDateTime(fb.created_at)}${fb.is_edited ? " (edited)" : ""}</span>
          </div>
        </div>
      `;
    })
    .join("");
};

// Override startEditAcademicFeedback to populate primary, secondary, rating, would_take_again, comment
window.startEditAcademicFeedback = function startEditAcademicFeedbackV2(fbId) {
  const fb = (state.fbItems || []).find((x) => Number(x.id) === Number(fbId));
  if (!fb) return;

  // Switch form to the review's native target_type so updating hits the exact unique slot
  const nativeType = fb.target_type === "course" ? "course" : "instructor";
  if (state.fbType !== nativeType) {
    window.switchFeedbackSubtab(nativeType, true);
  }

  if (typeof openMobileFormPanel === "function") {
    openMobileFormPanel("fbFormPanel", "fbMobileFormToggleBtn", "Hide Feedback Form");
  }

  if (nativeType === "instructor") {
    const instKey = fb.instructor_name || fb.target_key;
    const foundInst = (state.fbInstructors || []).find(
      (x) => String(x.key || "").toUpperCase() === String(instKey || "").toUpperCase()
    );
    state.fbSelectedTarget = foundInst || {
      key: instKey,
      title: fb.target_title || instKey,
      subtitle: fb.target_subtitle || "",
    };
    if (fb.course_code) {
      const foundCourse = (state.fbCourses || []).find(
        (c) => _fbCompactCode(c.key) === _fbCompactCode(fb.course_code)
      );
      state.fbSecondaryTarget = foundCourse || {
        key: fb.course_code,
        course_code: fb.course_code,
        course_title: fb.course_title || "",
        title: fb.course_title ? `${fb.course_code} — ${fb.course_title}` : fb.course_code,
        subtitle: "",
      };
    } else {
      state.fbSecondaryTarget = null;
    }
  } else {
    const cCode = fb.course_code || fb.target_key;
    const foundCourse = (state.fbCourses || []).find(
      (c) => _fbCompactCode(c.key) === _fbCompactCode(cCode)
    );
    state.fbSelectedTarget = foundCourse || {
      key: cCode,
      course_code: cCode,
      course_title: fb.course_title || "",
      title: fb.target_title || cCode,
      subtitle: fb.target_subtitle || "",
    };
    if (fb.instructor_name) {
      const foundInst = (state.fbInstructors || []).find(
        (x) => String(x.key || "").toUpperCase() === String(fb.instructor_name || "").toUpperCase()
      );
      state.fbSecondaryTarget = foundInst || {
        key: fb.instructor_name,
        title: fb.instructor_name,
        subtitle: "",
      };
    } else {
      state.fbSecondaryTarget = null;
    }
  }

  renderSelectedFeedbackFormTarget();
  renderSelectedFeedbackSecondaryTarget();
  setFeedbackRating(fb.rating || 5);
  setFeedbackWouldTakeAgain(
    fb.would_take_again === true ? true : fb.would_take_again === false ? false : null
  );

  const commentEl = document.getElementById("fbCommentInput");
  if (commentEl) commentEl.value = fb.comment || "";
  const anonEl = document.getElementById("fbAnonymousCheck");
  if (anonEl) anonEl.checked = Boolean(fb.is_anonymous);
  document.getElementById("fbFormPanel")?.scrollIntoView({ behavior: "smooth", block: "start" });
};

// Override submitAcademicFeedback to send optional secondary course/instructor + would_take_again
window.submitAcademicFeedback = async function submitAcademicFeedbackV2(e) {
  e.preventDefault();
  if (!state.user) {
    showToast("Please sign in with your @edu.aua.am account to leave feedback.", true);
    openAuthModal("login");
    return;
  }

  if (!state.fbSelectedTarget) {
    showToast(
      `Please select ${state.fbType === "instructor" ? "an instructor" : "a course"} from the search box first.`,
      true
    );
    return;
  }

  const comment = (document.getElementById("fbCommentInput")?.value || "").trim();
  if (comment.length < 20) {
    showToast("Please write at least 20 characters in your feedback.", true);
    document.getElementById("fbCommentInput")?.focus();
    return;
  }
  const is_anonymous = Boolean(document.getElementById("fbAnonymousCheck")?.checked);

  const payload = {
    target_type: state.fbType,
    target_key: state.fbSelectedTarget.key,
    target_title: state.fbSelectedTarget.title,
    target_subtitle: state.fbSelectedTarget.subtitle || "",
    rating: state.fbRating,
    comment,
    is_anonymous,
    would_take_again: state.fbWouldTakeAgain,
  };

  if (state.fbType === "instructor") {
    payload.instructor_name = state.fbSelectedTarget.key;
    if (state.fbSecondaryTarget) {
      payload.course_code = state.fbSecondaryTarget.course_code || state.fbSecondaryTarget.key;
      payload.course_title = state.fbSecondaryTarget.course_title || "";
      payload.course_name = state.fbSecondaryTarget.title || payload.course_code;
    }
  } else {
    payload.course_code = state.fbSelectedTarget.course_code || state.fbSelectedTarget.key;
    payload.course_title = state.fbSelectedTarget.course_title || "";
    if (state.fbSecondaryTarget) {
      payload.instructor_name = state.fbSecondaryTarget.key;
    }
  }

  try {
    const res = await apiFetch("/api/feedbacks", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    const commentEl = document.getElementById("fbCommentInput");
    if (commentEl) commentEl.value = "";
    state.fbSecondaryTarget = null;
    renderSelectedFeedbackSecondaryTarget();
    setFeedbackWouldTakeAgain(null);
    closeMobileFormPanel("fbFormPanel", "fbMobileFormToggleBtn", "+ Leave a Feedback");

    if (res && res.held_for_review) {
      showToast("Feedback submitted and held briefly for review due to unusual activity.");
    } else if (res && res.was_updated) {
      showToast("Your existing feedback for this selection has been updated!");
    } else {
      showToast("Feedback published! Thank you for helping fellow AUA students.");
    }
    await loadFeedbacksCatalog();
    await loadAcademicFeedbacks();
  } catch (err) {
    showToast(err.message, true);
  }
};

// Close secondary dropdown on outside click
document.addEventListener("click", (evt) => {
  const wrap = document.getElementById("fbSecondaryPickerWrap");
  const dd = document.getElementById("fbSecondaryDropdown");
  if (dd && wrap && !wrap.contains(evt.target)) {
    dd.classList.remove("open");
  }
});
