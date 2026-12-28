/* ==========================================================================
   AUA Hub — Course Syllabuses Library & Requests Module (syllabuses.js)
   Standalone module keeping app.js lean and modular.
   ========================================================================== */

(function () {
  const SYLLABUSES_PER_PAGE = 16;
  const GUEST_SYLLABUS_TOKENS_KEY = "auahub_guest_syllabus_tokens_v1";
  const GUEST_SYL_REQ_TOKENS_KEY = "auahub_guest_syl_req_tokens_v1";
  const GUEST_VOTER_ID_KEY = "auahub_guest_voter_id_v1";

  const sylState = {
    activeSubtab: "library", // "library" | "requests"
    page: 1,
    totalPages: 1,
    total: 0,
    subjectFilter: "",
    termFilter: "",
    sortBy: "newest",
    availableSubjects: [],
    availableTerms: [],
    items: [],
    searchTimer: null,
    selectedFile: null,
    scanToken: "",
    scanFileExt: ".pdf",
    editingId: null,
    activeDetailItem: null,
    highlightCardId: null,
    dropzoneBound: false,
    // Requests state
    reqPage: 1,
    reqTotalPages: 1,
    reqTotal: 0,
    reqOpenCount: 0,
    reqStatusFilter: "open",
    reqSortBy: "most_needed",
    reqItems: [],
    reqSearchTimer: null,
    highlightReqId: null,
    catalog: null,
    // Fulfilling a specific request during upload
    fulfillingRequest: null,
    pendingScanData: null,
  };

  function _getAppState() {
    return typeof state !== "undefined" ? state : (window.state || null);
  }

  function _isSignedIn() {
    const st = _getAppState();
    return Boolean(st && st.user);
  }

  function _getTurnstileToken(tab) {
    if (typeof getTurnstileTokenForTab === "function") {
      const t = getTurnstileTokenForTab(tab);
      if (t) return t;
    }
    const st = _getAppState();
    if (st && st.turnstileTokens && st.turnstileTokens[tab]) {
      return st.turnstileTokens[tab];
    }
    const hiddenInp = document.querySelector(`#turnstileSlot_${tab} input[name="cf-turnstile-response"]`);
    return (hiddenInp && hiddenInp.value) || "";
  }

  function _getMapFromStorage(key) {
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function _saveMapToken(key, id, token) {
    if (!id || !token) return;
    try {
      const map = _getMapFromStorage(key);
      map[String(id)] = String(token);
      localStorage.setItem(key, JSON.stringify(map));
    } catch (_) {}
  }

  function _removeMapToken(key, id) {
    try {
      const map = _getMapFromStorage(key);
      delete map[String(id)];
      localStorage.setItem(key, JSON.stringify(map));
    } catch (_) {}
  }

  function _getAllTokensCsv(key) {
    return Object.values(_getMapFromStorage(key))
      .filter((v) => typeof v === "string" && v.length >= 16)
      .slice(-40)
      .join(",");
  }

  function _getOrCreateGuestVoterId() {
    try {
      let vid = localStorage.getItem(GUEST_VOTER_ID_KEY);
      if (vid && vid.length >= 16) return vid;
      const arr = new Uint8Array(16);
      if (window.crypto && window.crypto.getRandomValues) {
        window.crypto.getRandomValues(arr);
      } else {
        for (let i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
      }
      vid = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(GUEST_VOTER_ID_KEY, vid);
      return vid;
    } catch (_) {
      return "";
    }
  }

  function _buildSyllabusHeaders(includeReqTokens = false) {
    const hdrs = {};
    const sylCsv = _getAllTokensCsv(GUEST_SYLLABUS_TOKENS_KEY);
    const reqCsv = includeReqTokens ? _getAllTokensCsv(GUEST_SYL_REQ_TOKENS_KEY) : "";
    const merged = [sylCsv, reqCsv].filter(Boolean).join(",");
    if (merged) hdrs["X-Guest-Syllabus-Tokens"] = merged;
    const vid = _getOrCreateGuestVoterId();
    if (vid) hdrs["X-Guest-Voter-Id"] = vid;
    return hdrs;
  }

  function _formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!n || n <= 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function _formatShortDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }

  function _updateSubtabBadges() {
    const libBadge = document.getElementById("sylLibraryTabCount");
    const reqBadge = document.getElementById("sylOpenRequestsBadge");
    if (libBadge) {
      libBadge.textContent = String(sylState.total || 0);
      libBadge.classList.toggle("hidden", !sylState.total);
    }
    if (reqBadge) {
      reqBadge.textContent = String(sylState.reqOpenCount || 0);
      reqBadge.classList.toggle("hidden", !sylState.reqOpenCount);
    }
  }

  function switchSyllabusesSubtab(tab) {
    const target = tab === "requests" ? "requests" : "library";
    sylState.activeSubtab = target;
    const libBtn = document.getElementById("sylSubtabLibrary");
    const reqBtn = document.getElementById("sylSubtabRequests");
    const libPanel = document.getElementById("syllabusesLibraryPanel");
    const reqPanel = document.getElementById("syllabusesRequestsPanel");

    if (libBtn) {
      libBtn.classList.toggle("active", target === "library");
      libBtn.setAttribute("aria-selected", target === "library" ? "true" : "false");
    }
    if (reqBtn) {
      reqBtn.classList.toggle("active", target === "requests");
      reqBtn.setAttribute("aria-selected", target === "requests" ? "true" : "false");
    }
    if (libPanel) libPanel.classList.toggle("hidden", target !== "library");
    if (reqPanel) reqPanel.classList.toggle("hidden", target !== "requests");

    if (target === "requests") {
      loadSyllabusRequests(sylState.reqPage || 1);
    } else {
      loadSyllabuses(sylState.page || 1);
    }
  }

  function _buildPreviewFilename(code, name, instructor, term, ext) {
    const clean = (s, maxLen) =>
      String(s || "")
        .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[\s._-]+|[\s._-]+$/g, "")
        .slice(0, maxLen);

    const cCode = clean(code, 24).toUpperCase();
    let cName = clean(name, 68);
    if (cCode && cName.toUpperCase().startsWith(cCode)) {
      cName = cName.slice(cCode.length).replace(/^[\s:\-–—]+/, "");
    }
    const cInst = clean(instructor, 42);
    const cTerm = clean(term, 24);
    const parts = [cCode, cName, cInst, cTerm].filter(Boolean);
    const stem = (parts.length ? parts.join(" - ") : "AUA_Syllabus").slice(0, 150);
    const safeExt = ext && ext.startsWith(".") ? ext.toLowerCase() : ".pdf";
    return `${stem}${safeExt}`;
  }

  function _bindDropzoneOnce() {
    if (sylState.dropzoneBound) return;
    const dz = document.getElementById("syllabusDropzone");
    if (!dz) return;
    sylState.dropzoneBound = true;

    ["dragenter", "dragover"].forEach((ev) => {
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dz.classList.add("drag-over");
      });
    });
    ["dragleave", "drop"].forEach((ev) => {
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dz.classList.remove("drag-over");
      });
    });
    dz.addEventListener("drop", (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) {
        _setSelectedFile(files[0]);
      }
    });

    // Close request autocomplete dropdowns on outside click
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".syl-ac-wrap")) {
        _closeAcDropdown("sylReqCourseDropdown");
        _closeAcDropdown("sylReqInstructorDropdown");
      }
    });
  }

  function _setSelectedFile(file) {
    const titleEl = document.getElementById("syllabusDropzoneTitle");
    const subEl = document.getElementById("syllabusDropzoneSub");
    const scanBtn = document.getElementById("syllabusScanBtn");
    const errBox = document.getElementById("syllabusScanErrorBox");
    const dupBox = document.getElementById("syllabusDuplicateNotice");
    const misBox = document.getElementById("syllabusMismatchNotice");

    if (errBox) {
      errBox.textContent = "";
      errBox.classList.add("hidden");
    }
    if (dupBox) {
      dupBox.innerHTML = "";
      dupBox.classList.add("hidden");
    }
    if (misBox) {
      misBox.innerHTML = "";
      misBox.classList.add("hidden");
    }
    sylState.pendingScanData = null;

    if (!file) {
      sylState.selectedFile = null;
      if (titleEl) titleEl.textContent = "Click to choose or drag & drop syllabus";
      if (subEl) subEl.textContent = "PDF or DOCX • Max 8 MB";
      if (scanBtn) scanBtn.disabled = true;
      return;
    }

    const nameLow = (file.name || "").toLowerCase();
    if (!nameLow.endsWith(".pdf") && !nameLow.endsWith(".docx")) {
      sylState.selectedFile = null;
      if (scanBtn) scanBtn.disabled = true;
      if (errBox) {
        errBox.textContent = "Only .pdf and .docx syllabus files are supported.";
        errBox.classList.remove("hidden");
      }
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      sylState.selectedFile = null;
      if (scanBtn) scanBtn.disabled = true;
      if (errBox) {
        errBox.textContent = "File exceeds the 8 MB limit.";
        errBox.classList.remove("hidden");
      }
      return;
    }

    sylState.selectedFile = file;
    sylState.scanFileExt = nameLow.endsWith(".docx") ? ".docx" : ".pdf";
    if (titleEl) titleEl.textContent = file.name;
    if (subEl) subEl.textContent = `${sylState.scanFileExt.slice(1).toUpperCase()} • ${_formatBytes(file.size)} — ready to scan`;
    if (scanBtn) scanBtn.disabled = false;
  }

  // =========================================================================
  // LIBRARY VIEW
  // =========================================================================
  function _renderSubjectFilterBar() {
    const bar = document.getElementById("syllabusSubjectFilterBar");
    if (!bar) return;
    const subjects = sylState.availableSubjects || [];
    if (!subjects.length) {
      bar.innerHTML = "";
      return;
    }
    const active = sylState.subjectFilter || "";
    const pills = [
      `<button type="button" class="sched-filter-chip${active === "" ? " active" : ""}" data-subject="" onclick="onSyllabusSubjectFilterChange(this.dataset.subject)">All Subjects</button>`,
      ...subjects.map(
        (subj) =>
          `<button type="button" class="sched-filter-chip${active === subj ? " active" : ""}" data-subject="${escapeHtml(subj)}" onclick="onSyllabusSubjectFilterChange(this.dataset.subject)">${escapeHtml(subj)}</button>`
      ),
    ];
    bar.innerHTML = pills.join("");
  }

  function _renderTermFilterSelect() {
    const sel = document.getElementById("syllabusTermFilterSelect");
    if (!sel) return;
    const current = sylState.termFilter || "";
    const terms = sylState.availableTerms || [];
    const options = [
      `<option value="">All Terms</option>`,
      ...terms.map(
        (t) =>
          `<option value="${escapeHtml(t)}" ${current.toLowerCase() === t.toLowerCase() ? "selected" : ""}>${escapeHtml(t)}</option>`
      ),
    ];
    sel.innerHTML = options.join("");
  }

  function _renderSyllabusesGrid() {
    const grid = document.getElementById("syllabusesGrid");
    const summaryEl = document.getElementById("syllabusesCountSummary");
    const pag = document.getElementById("syllabusesPagination");
    if (!grid) return;

    const items = sylState.items || [];
    const total = Number(sylState.total || 0);

    if (summaryEl) {
      if (total === 0) {
        summaryEl.textContent = "0 syllabuses";
      } else {
        const startIdx = (sylState.page - 1) * SYLLABUSES_PER_PAGE + 1;
        const endIdx = Math.min(total, startIdx + items.length - 1);
        summaryEl.textContent = `Showing ${startIdx}–${endIdx} of ${total} syllabus${total === 1 ? "" : "es"}`;
      }
    }

    if (items.length === 0) {
      const qVal = (document.getElementById("syllabusSearchInput")?.value || "").trim();
      const hasFilters = Boolean(qVal || sylState.subjectFilter || sylState.termFilter);
      grid.innerHTML = `
        <div class="glass-card" style="grid-column:1/-1; text-align:center; padding:38px 20px;">
          <h3 style="font-size:18px; font-weight:700;">No Syllabuses Found</h3>
          <p style="color:var(--text-secondary); font-size:13.5px; margin-top:6px;">
            ${
              hasFilters
                ? "Didn&rsquo;t find the syllabus you need? Request it so a fellow AUA student can upload it!"
                : 'Have a course syllabus PDF or DOCX? Click <b>"+ Upload Syllabus"</b> to share it with AUA students.'
            }
          </p>
          <div style="margin-top:14px; display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
            <button type="button" class="btn-illuminated btn-sm" data-prefill="${escapeHtml(qVal)}"
              onclick="openSyllabusRequestModal(this.dataset.prefill)">
              🙋 Request${qVal ? ` &ldquo;${escapeHtml(qVal)}&rdquo;` : " a"} Syllabus
            </button>
          </div>
        </div>
      `;
      if (pag) pag.innerHTML = "";
      return;
    }

    grid.innerHTML = items
      .map((s) => {
        const isHighlighted = sylState.highlightCardId === s.id;
        const termText = s.term_label ? escapeHtml(s.term_label) : "Date not listed";
        const instText = s.instructor ? escapeHtml(s.instructor) : "Instructor not listed";
        const typeCls = s.file_type_label === "DOCX" ? "syl-ext-docx" : "syl-ext-pdf";

        return `
          <article class="glass-card syllabus-card ${isHighlighted ? "syllabus-card-highlight" : ""}"
            id="syllabusCard_${s.id}"
            tabindex="0"
            role="button"
            aria-label="${escapeHtml(s.course_code)} ${escapeHtml(s.course_name)}"
            onclick="openSyllabusDetailModal(${s.id})"
            onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openSyllabusDetailModal(${s.id});}">
            <div class="syllabus-card-top">
              <span class="syllabus-code-badge">${escapeHtml(s.course_code)}</span>
              <div class="syllabus-card-top-right">
                <span class="syllabus-ext-pill ${typeCls}">${escapeHtml(s.file_type_label || "PDF")}</span>
                <span class="syllabus-card-chevron" aria-hidden="true">&rsaquo;</span>
              </div>
            </div>
            <h3 class="syllabus-card-title" title="${escapeHtml(s.course_name)}">${escapeHtml(s.course_name)}</h3>
            <div class="syllabus-card-footer-meta">
              <div class="syllabus-meta-line" title="${instText}">
                <span class="syllabus-meta-icon" aria-hidden="true">👤</span>
                <span class="syllabus-meta-val">${instText}</span>
              </div>
              <div class="syllabus-meta-line" title="${termText}">
                <span class="syllabus-meta-icon" aria-hidden="true">📅</span>
                <span class="syllabus-meta-val">${termText}</span>
              </div>
            </div>
          </article>
        `;
      })
      .join("");

    if (pag && typeof renderPagination === "function") {
      renderPagination(pag, sylState.page, sylState.totalPages, "loadSyllabuses");
    }

    if (sylState.highlightCardId) {
      const cardEl = document.getElementById(`syllabusCard_${sylState.highlightCardId}`);
      if (cardEl && typeof cardEl.scrollIntoView === "function") {
        setTimeout(() => {
          try {
            cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
          } catch (_) {}
        }, 120);
      }
      setTimeout(() => {
        sylState.highlightCardId = null;
        if (cardEl) cardEl.classList.remove("syllabus-card-highlight");
      }, 3500);
    }
  }

  async function loadSyllabuses(page = 1) {
    sylState.page = page;
    const q = (document.getElementById("syllabusSearchInput")?.value || "").trim();

    try {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (sylState.subjectFilter) params.set("subject", sylState.subjectFilter);
      if (sylState.termFilter) params.set("term", sylState.termFilter);
      if (sylState.sortBy) params.set("sort", sylState.sortBy);
      params.set("page", String(page));
      params.set("per_page", String(SYLLABUSES_PER_PAGE));

      const data = await apiFetch(`/api/syllabuses?${params.toString()}`, {
        headers: _buildSyllabusHeaders(false),
      });

      sylState.items = Array.isArray(data.syllabuses) ? data.syllabuses : [];
      sylState.total = Number(data.total || 0);
      sylState.page = Number(data.page || 1);
      sylState.totalPages = Number(data.total_pages || 1);
      if (typeof data.open_requests_count === "number") {
        sylState.reqOpenCount = data.open_requests_count;
      }
      if (Array.isArray(data.available_subjects)) {
        sylState.availableSubjects = data.available_subjects;
        _renderSubjectFilterBar();
      }
      if (Array.isArray(data.available_terms)) {
        sylState.availableTerms = data.available_terms;
        _renderTermFilterSelect();
      }
      _updateSubtabBadges();
      _renderSyllabusesGrid();
    } catch (err) {
      showToast(err.message || "Could not load syllabuses.", true);
    }
  }

  function initSyllabusesView() {
    _bindDropzoneOnce();
    if (sylState.activeSubtab === "requests") {
      loadSyllabusRequests(sylState.reqPage || 1);
    } else {
      loadSyllabuses(sylState.page || 1);
    }
  }

  function onSyllabusSearchInput(val) {
    const clearBtn = document.getElementById("syllabusSearchClearBtn");
    if (clearBtn) clearBtn.classList.toggle("hidden", !String(val || "").trim());
    if (sylState.searchTimer) clearTimeout(sylState.searchTimer);
    sylState.searchTimer = setTimeout(() => loadSyllabuses(1), 220);
  }

  function clearSyllabusSearch() {
    const inp = document.getElementById("syllabusSearchInput");
    if (inp) inp.value = "";
    const clearBtn = document.getElementById("syllabusSearchClearBtn");
    if (clearBtn) clearBtn.classList.add("hidden");
    loadSyllabuses(1);
  }

  function onSyllabusSubjectFilterChange(subject) {
    sylState.subjectFilter = subject || "";
    _renderSubjectFilterBar();
    loadSyllabuses(1);
  }

  function onSyllabusTermFilterChange(term) {
    sylState.termFilter = term || "";
    loadSyllabuses(1);
  }

  function onSyllabusSortChange(sortBy) {
    sylState.sortBy = sortBy || "newest";
    loadSyllabuses(1);
  }

  // =========================================================================
  // REQUESTS BOARD VIEW
  // =========================================================================
  function _renderRequestsGrid() {
    const grid = document.getElementById("syllabusRequestsGrid");
    const summaryEl = document.getElementById("sylReqCountSummary");
    const pag = document.getElementById("syllabusRequestsPagination");
    if (!grid) return;

    const items = sylState.reqItems || [];
    const total = Number(sylState.reqTotal || 0);
    if (summaryEl) {
      summaryEl.textContent = `${total} ${sylState.reqStatusFilter === "fulfilled" ? "fulfilled" : "open"} request${total === 1 ? "" : "s"}`;
    }

    if (items.length === 0) {
      const isFul = sylState.reqStatusFilter === "fulfilled";
      grid.innerHTML = `
        <div class="glass-card" style="grid-column:1/-1; text-align:center; padding:38px 20px;">
          <h3 style="font-size:18px; font-weight:700;">${isFul ? "No Fulfilled Requests Yet" : "No Open Syllabus Requests"}</h3>
          <p style="color:var(--text-secondary); font-size:13.5px; margin-top:6px;">
            ${isFul ? "Fulfilled student requests will appear here once uploaded." : "Need a syllabus that isn&rsquo;t in the library yet? Post a request so another AUA student can share it!"}
          </p>
          ${
            !isFul
              ? `<div style="margin-top:14px;"><button type="button" class="btn-illuminated btn-sm" onclick="openSyllabusRequestModal()">🙋 Request a Syllabus</button></div>`
              : ""
          }
        </div>
      `;
      if (pag) pag.innerHTML = "";
      return;
    }

    grid.innerHTML = items
      .map((r) => {
        const isFulfilled = r.status === "fulfilled";
        const isHighlighted = sylState.highlightReqId === r.id;
        const termText = r.term_label ? escapeHtml(r.term_label) : "Any Semester";
        const instText = r.instructor ? escapeHtml(r.instructor) : "Any Instructor";
        const titleText = r.course_name ? escapeHtml(r.course_name) : "Course Syllabus Request";
        const dateStr = _formatShortDate(isFulfilled ? r.fulfilled_at || r.created_at : r.created_at);

        const actionsHtml = isFulfilled
          ? `
            <div class="syl-req-card-actions">
              ${
                r.fulfilled_syllabus_id
                  ? `<button type="button" class="btn-illuminated btn-sm syl-req-fulfill-btn" onclick="openSyllabusDetailModal(${r.fulfilled_syllabus_id})">✓ View Syllabus &rarr;</button>`
                  : `<span class="syl-fulfilled-pill">✓ Fulfilled</span>`
              }
              ${
                r.can_delete
                  ? `<button type="button" class="btn-danger-glass btn-sm" onclick="deleteSyllabusRequestItem(${r.id})" title="Delete request">Del</button>`
                  : ""
              }
            </div>
          `
          : `
            <div class="syl-req-card-actions">
              <button type="button" class="btn-glass btn-sm syl-upvote-btn ${r.has_upvoted ? "upvoted" : ""}"
                onclick="toggleSyllabusRequestUpvote(${r.id})"
                title="${r.has_upvoted ? "Remove +1" : "I also need this syllabus"}">
                🔥 +1 <span>(${Number(r.upvote_count || 1)})</span>
              </button>
              <button type="button" class="btn-illuminated btn-sm syl-req-fulfill-btn"
                onclick="openFulfillRequestUpload(${r.id})">
                ⬆ Fulfill
              </button>
              ${
                r.can_delete
                  ? `<button type="button" class="btn-danger-glass btn-sm" onclick="deleteSyllabusRequestItem(${r.id})" title="Delete request">Del</button>`
                  : ""
              }
            </div>
          `;

        return `
          <article class="glass-card syllabus-card syl-req-card ${isHighlighted ? "syllabus-card-highlight" : ""}"
            id="sylReqCard_${r.id}">
            <div>
              <div class="syllabus-card-top">
                <span class="syllabus-code-badge">${escapeHtml(r.course_code)}</span>
                <span class="syl-req-term-pill ${r.term_label ? "" : "syl-any-pill"}">${termText}</span>
              </div>
              <h3 class="syllabus-card-title" style="margin-top:9px;" title="${titleText}">${titleText}</h3>
              <div class="syllabus-card-footer-meta" style="margin-top:9px;">
                <div class="syllabus-meta-line" title="${instText}">
                  <span class="syllabus-meta-icon" aria-hidden="true">👤</span>
                  <span class="syllabus-meta-val">${instText}</span>
                </div>
                ${
                  dateStr
                    ? `<div class="syllabus-meta-line"><span class="syllabus-meta-icon" aria-hidden="true">🕒</span><span class="syllabus-meta-val">${isFulfilled ? "Fulfilled " : ""}${escapeHtml(dateStr)}</span></div>`
                    : ""
                }
              </div>
              ${r.notes ? `<p class="syl-req-note">&ldquo;${escapeHtml(r.notes)}&rdquo;</p>` : ""}
            </div>
            ${actionsHtml}
          </article>
        `;
      })
      .join("");

    if (pag && typeof renderPagination === "function") {
      renderPagination(pag, sylState.reqPage, sylState.reqTotalPages, "loadSyllabusRequests");
    }

    if (sylState.highlightReqId) {
      const el = document.getElementById(`sylReqCard_${sylState.highlightReqId}`);
      if (el && typeof el.scrollIntoView === "function") {
        setTimeout(() => {
          try {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
          } catch (_) {}
        }, 120);
      }
      setTimeout(() => {
        sylState.highlightReqId = null;
        if (el) el.classList.remove("syllabus-card-highlight");
      }, 3500);
    }
  }

  async function loadSyllabusRequests(page = 1) {
    sylState.reqPage = page;
    const q = (document.getElementById("sylReqSearchInput")?.value || "").trim();

    try {
      const params = new URLSearchParams();
      params.set("status", sylState.reqStatusFilter || "open");
      params.set("sort", sylState.reqSortBy || "most_needed");
      if (q) params.set("q", q);
      params.set("page", String(page));
      params.set("per_page", String(SYLLABUSES_PER_PAGE));

      const data = await apiFetch(`/api/syllabuses/requests?${params.toString()}`, {
        headers: _buildSyllabusHeaders(true),
      });

      sylState.reqItems = Array.isArray(data.requests) ? data.requests : [];
      sylState.reqTotal = Number(data.total || 0);
      sylState.reqOpenCount = Number(data.open_count || 0);
      sylState.reqPage = Number(data.page || 1);
      sylState.reqTotalPages = Number(data.total_pages || 1);
      _updateSubtabBadges();
      _renderRequestsGrid();
    } catch (err) {
      showToast(err.message || "Could not load syllabus requests.", true);
    }
  }

  function onSylReqSearchInput(val) {
    const clearBtn = document.getElementById("sylReqSearchClearBtn");
    if (clearBtn) clearBtn.classList.toggle("hidden", !String(val || "").trim());
    if (sylState.reqSearchTimer) clearTimeout(sylState.reqSearchTimer);
    sylState.reqSearchTimer = setTimeout(() => loadSyllabusRequests(1), 220);
  }

  function clearSylReqSearch() {
    const inp = document.getElementById("sylReqSearchInput");
    if (inp) inp.value = "";
    const clearBtn = document.getElementById("sylReqSearchClearBtn");
    if (clearBtn) clearBtn.classList.add("hidden");
    loadSyllabusRequests(1);
  }

  function onSylReqStatusChange(status) {
    sylState.reqStatusFilter = status || "open";
    loadSyllabusRequests(1);
  }

  function onSylReqSortChange(sortBy) {
    sylState.reqSortBy = sortBy || "most_needed";
    loadSyllabusRequests(1);
  }

  async function toggleSyllabusRequestUpvote(reqId) {
    try {
      const data = await apiFetch(`/api/syllabuses/requests/${reqId}/upvote`, {
        method: "POST",
        headers: _buildSyllabusHeaders(true),
      });
      if (data.request) {
        const idx = sylState.reqItems.findIndex((r) => r.id === reqId);
        if (idx >= 0) sylState.reqItems[idx] = data.request;
        _renderRequestsGrid();
      }
    } catch (err) {
      showToast(err.message || "Could not update upvote.", true);
    }
  }

  async function deleteSyllabusRequestItem(reqId) {
    if (!confirm("Delete this syllabus request?")) return;
    const manageToken = _getMapFromStorage(GUEST_SYL_REQ_TOKENS_KEY)[String(reqId)] || "";
    try {
      await apiFetch(`/api/syllabuses/requests/${reqId}`, {
        method: "DELETE",
        headers: manageToken ? { "X-Manage-Token": manageToken } : {},
      });
      _removeMapToken(GUEST_SYL_REQ_TOKENS_KEY, reqId);
      showToast("Request removed.");
      await loadSyllabusRequests(sylState.reqPage || 1);
    } catch (err) {
      showToast(err.message || "Could not delete request.", true);
    }
  }

  // =========================================================================
  // REQUEST MODAL + AUTOCOMPLETE
  // =========================================================================
  async function _ensureRequestCatalogLoaded() {
    if (sylState.catalog) return sylState.catalog;
    try {
      const data = await apiFetch("/api/syllabuses/request-catalog");
      sylState.catalog = {
        courses: Array.isArray(data.courses) ? data.courses : [],
        instructors: Array.isArray(data.instructors) ? data.instructors : [],
        semesters: Array.isArray(data.semesters) ? data.semesters : [],
      };
    } catch (_) {
      sylState.catalog = { courses: [], instructors: [], semesters: ["Spring 2027", "Fall 2026", "Spring 2026"] };
    }
    _populateReqSemesterSelect();
    return sylState.catalog;
  }

  function _populateReqSemesterSelect() {
    const sel = document.getElementById("sylReqSemesterSelect");
    if (!sel) return;
    const sems = (sylState.catalog && sylState.catalog.semesters) || ["Spring 2027", "Fall 2026", "Spring 2026"];
    sel.innerHTML = [
      `<option value="">Any Semester (Recommended)</option>`,
      ...sems.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`),
      `<option value="__custom__">Other / Custom Semester...</option>`,
    ].join("");
  }

  function _closeAcDropdown(id) {
    const el = document.getElementById(id);
    if (el) {
      el.classList.remove("open");
      el.innerHTML = "";
    }
  }

  function onSylReqCourseInput(rawVal) {
    const dd = document.getElementById("sylReqCourseDropdown");
    if (!dd || !sylState.catalog) return;
    const q = String(rawVal || "").trim().toLowerCase();
    const qCompact = q.replace(/\s+/g, "");
    const list = sylState.catalog.courses || [];
    const matches = (
      q
        ? list.filter(
            (c) =>
              c.code.toLowerCase().includes(q) ||
              c.code.toLowerCase().replace(/\s+/g, "").includes(qCompact) ||
              (c.title || "").toLowerCase().includes(q)
          )
        : list
    ).slice(0, 12);

    if (!matches.length) {
      _closeAcDropdown("sylReqCourseDropdown");
      return;
    }
    dd.innerHTML = matches
      .map(
        (c) => `
      <div class="course-option" data-code="${escapeHtml(c.code)}" data-title="${escapeHtml(c.title || "")}"
        onclick="selectSylReqCourseOption(this.dataset.code, this.dataset.title)">
        <div class="course-option-title"><strong>${escapeHtml(c.code)}</strong> ${c.title ? `&mdash; ${escapeHtml(c.title)}` : ""}</div>
      </div>`
      )
      .join("");
    dd.classList.add("open");
  }

  function selectSylReqCourseOption(code, title) {
    const codeInp = document.getElementById("sylReqCourseCodeInput");
    const nameInp = document.getElementById("sylReqCourseNameInput");
    if (codeInp) codeInp.value = code || "";
    if (nameInp && title) nameInp.value = title;
    _closeAcDropdown("sylReqCourseDropdown");
  }

  function onSylReqInstructorInput(rawVal) {
    const dd = document.getElementById("sylReqInstructorDropdown");
    if (!dd || !sylState.catalog) return;
    const q = String(rawVal || "").trim().toLowerCase();
    const list = sylState.catalog.instructors || [];
    const matches = (q ? list.filter((name) => name.toLowerCase().includes(q)) : list).slice(0, 12);
    if (!matches.length) {
      _closeAcDropdown("sylReqInstructorDropdown");
      return;
    }
    dd.innerHTML = matches
      .map(
        (name) => `
      <div class="course-option" data-name="${escapeHtml(name)}"
        onclick="selectSylReqInstructorOption(this.dataset.name)">
        <div class="course-option-title">${escapeHtml(name)}</div>
      </div>`
      )
      .join("");
    dd.classList.add("open");
  }

  function selectSylReqInstructorOption(name) {
    const inp = document.getElementById("sylReqInstructorInput");
    if (inp) inp.value = name || "";
    _closeAcDropdown("sylReqInstructorDropdown");
  }

  function onSylReqSemesterSelectChange(val) {
    const customInp = document.getElementById("sylReqCustomSemesterInput");
    if (!customInp) return;
    const isCustom = val === "__custom__";
    customInp.classList.toggle("hidden", !isCustom);
    if (isCustom) customInp.focus();
  }

  async function openSyllabusRequestModal(prefillCode = "") {
    _bindDropzoneOnce();
    await _ensureRequestCatalogLoaded();

    const form = document.getElementById("syllabusRequestForm");
    if (form) form.reset();
    const alreadyBox = document.getElementById("sylReqAlreadyInLibraryBox");
    if (alreadyBox) {
      alreadyBox.innerHTML = "";
      alreadyBox.classList.add("hidden");
    }
    const customInp = document.getElementById("sylReqCustomSemesterInput");
    if (customInp) {
      customInp.value = "";
      customInp.classList.add("hidden");
    }
    if (prefillCode) {
      const codeInp = document.getElementById("sylReqCourseCodeInput");
      if (codeInp) codeInp.value = prefillCode;
    }

    const isSignedIn = _isSignedIn();
    const tsWrap = document.getElementById("sylReqGuestTurnstileWrap");
    if (tsWrap) tsWrap.classList.toggle("hidden", isSignedIn);

    const modal = document.getElementById("syllabusRequestModal");
    if (modal) {
      modal.classList.remove("hidden");
      modal.classList.add("open");
    }

    if (!isSignedIn && typeof renderTurnstileWidgetForTab === "function") {
      renderTurnstileWidgetForTab("sylreq");
    }
  }

  function closeSyllabusRequestModal() {
    _closeAcDropdown("sylReqCourseDropdown");
    _closeAcDropdown("sylReqInstructorDropdown");
    const modal = document.getElementById("syllabusRequestModal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.classList.add("hidden");
  }

  async function submitSyllabusRequestForm(e) {
    if (e) e.preventDefault();
    const submitBtn = document.getElementById("sylReqSubmitBtn");
    const alreadyBox = document.getElementById("sylReqAlreadyInLibraryBox");
    if (alreadyBox) {
      alreadyBox.innerHTML = "";
      alreadyBox.classList.add("hidden");
    }

    const course_code = (document.getElementById("sylReqCourseCodeInput")?.value || "").trim();
    const course_name = (document.getElementById("sylReqCourseNameInput")?.value || "").trim();
    const instructor = (document.getElementById("sylReqInstructorInput")?.value || "").trim();
    const semSel = (document.getElementById("sylReqSemesterSelect")?.value || "").trim();
    const term_label =
      semSel === "__custom__"
        ? (document.getElementById("sylReqCustomSemesterInput")?.value || "").trim()
        : semSel;
    const notes = (document.getElementById("sylReqNotesInput")?.value || "").trim();

    if (course_code.length < 2) {
      showToast("Please enter a valid course code (e.g. CS 211).", true);
      return;
    }

    const isSignedIn = _isSignedIn();
    const payload = { course_code, course_name, instructor, term_label, notes };
    if (!isSignedIn) {
      const tsToken = _getTurnstileToken("sylreq");
      const st = _getAppState();
      if (st && st.turnstileSiteKey && !tsToken) {
        showToast("Please complete the Cloudflare verification challenge first.", true);
        return;
      }
      if (tsToken) {
        payload.turnstile_token = tsToken;
        payload.cf_turnstile_response = tsToken;
      }
    }

    const prevText = submitBtn ? submitBtn.textContent : "🙋 Post Request";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Submitting...";
    }

    try {
      const resp = await fetch("/api/syllabuses/requests", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ..._buildSyllabusHeaders(true),
        },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));

      if (!isSignedIn && typeof resetTurnstileWidget === "function") {
        resetTurnstileWidget("sylreq");
      }

      if (resp.status === 409 && data.already_in_library && data.existing_syllabus) {
        const ex = data.existing_syllabus;
        const metaParts = [ex.instructor, ex.term_label].filter(Boolean).join(" • ");
        if (alreadyBox) {
          alreadyBox.innerHTML = `
            <div class="syllabus-dup-head">
              <span class="syllabus-dup-badge">Already in Library!</span>
              <span class="syllabus-dup-msg">Good news — a matching syllabus is already uploaded!</span>
            </div>
            <div class="syllabus-dup-existing">
              <div>
                <div class="syllabus-dup-title">
                  <span class="syllabus-code-badge">${escapeHtml(ex.course_code)}</span>
                  <strong>${escapeHtml(ex.course_name)}</strong>
                </div>
                ${metaParts ? `<div class="syllabus-dup-meta">${escapeHtml(metaParts)}</div>` : ""}
              </div>
              <button type="button" class="btn-illuminated btn-sm"
                onclick="closeSyllabusRequestModal(); switchSyllabusesSubtab('library'); jumpToExistingSyllabus(${ex.id});">
                View Syllabus &rarr;
              </button>
            </div>
          `;
          alreadyBox.classList.remove("hidden");
        }
        return;
      }

      if (!resp.ok || !data.ok) {
        throw new Error(data.error || "Could not submit syllabus request.");
      }

      if (data.manage_token && data.request && data.request.id) {
        _saveMapToken(GUEST_SYL_REQ_TOKENS_KEY, data.request.id, data.manage_token);
      }

      closeSyllabusRequestModal();
      showToast(
        data.merged
          ? "Someone already requested this — added your +1 upvote!"
          : "Syllabus request posted! Students can now upload it for you."
      );
      sylState.highlightReqId = data.request ? data.request.id : null;
      sylState.reqStatusFilter = "open";
      const statusSel = document.getElementById("sylReqStatusSelect");
      if (statusSel) statusSel.value = "open";
      switchSyllabusesSubtab("requests");
    } catch (err) {
      showToast(err.message || "Request failed.", true);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = prevText;
      }
    }
  }

  // =========================================================================
  // DETAIL MODAL
  // =========================================================================
  function _renderDetailModalContent(s) {
    const body = document.getElementById("syllabusDetailBody");
    if (!body || !s) return;
    sylState.activeDetailItem = s;

    const typeCls = s.file_type_label === "DOCX" ? "syl-ext-docx" : "syl-ext-pdf";
    const sizeText = _formatBytes(s.file_size_bytes);
    const uploadedDate = _formatShortDate(s.created_at);
    const highlights = Array.isArray(s.highlights) ? s.highlights : [];
    const highlightsHtml = highlights.length
      ? `
        <div class="syllabus-detail-section">
          <div class="syllabus-detail-sec-label">Key Things Students Should Consider</div>
          <ul class="syllabus-highlights-list">
            ${highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join("")}
          </ul>
        </div>
      `
      : "";

    const summaryHtml = s.summary
      ? `
        <div class="syllabus-detail-section">
          <div class="syllabus-detail-sec-label">Overview</div>
          <p class="syllabus-detail-summary">${escapeHtml(s.summary)}</p>
        </div>
      `
      : "";

    const previewBtnHtml = s.can_preview_pdf
      ? `
        <a href="${escapeHtml(s.preview_url)}" target="_blank" rel="noopener noreferrer"
          class="btn-glass syllabus-action-btn"
          onclick="if(window.trackWebEvent) trackWebEvent('preview_syllabus', '${s.id}')">
          👁 Preview PDF
        </a>
      `
      : "";

    const manageBtnsHtml =
      s.can_edit || s.can_delete
        ? `
          <div class="syllabus-detail-manage-row">
            ${
              s.can_edit
                ? `<button type="button" class="btn-glass btn-sm" onclick="startEditSyllabus(${s.id})">Edit Details</button>`
                : ""
            }
            ${
              s.can_delete
                ? `<button type="button" class="btn-danger-glass btn-sm" onclick="deleteSyllabusItem(${s.id})">Delete</button>`
                : ""
            }
          </div>
        `
        : "";

    body.innerHTML = `
      <div class="syllabus-detail-header">
        <div class="syllabus-detail-badges">
          <span class="syllabus-code-badge syllabus-code-badge-lg">${escapeHtml(s.course_code)}</span>
          <span class="syllabus-ext-pill ${typeCls}">${escapeHtml(s.file_type_label || "PDF")}</span>
          ${sizeText ? `<span class="syllabus-size-pill">${escapeHtml(sizeText)}</span>` : ""}
        </div>
        <h2 id="syllabusDetailTitle" class="syllabus-detail-title">${escapeHtml(s.course_name)}</h2>
        <div class="syllabus-detail-meta-grid">
          <div class="syllabus-detail-meta-chip">
            <span class="syllabus-meta-chip-label">Instructor</span>
            <span class="syllabus-meta-chip-val">${escapeHtml(s.instructor || "Not listed")}</span>
          </div>
          <div class="syllabus-detail-meta-chip">
            <span class="syllabus-meta-chip-label">Date / Term</span>
            <span class="syllabus-meta-chip-val">${escapeHtml(s.term_label || "Not listed")}</span>
          </div>
          <div class="syllabus-detail-meta-chip">
            <span class="syllabus-meta-chip-label">Downloads</span>
            <span id="syllabusDetailDlCount" class="syllabus-meta-chip-val">${Number(s.download_count || 0)}</span>
          </div>
          <div class="syllabus-detail-meta-chip">
            <span class="syllabus-meta-chip-label">Shared</span>
            <span class="syllabus-meta-chip-val">${escapeHtml(s.author_name || "Anonymous")}${uploadedDate ? ` &bull; ${escapeHtml(uploadedDate)}` : ""}</span>
          </div>
        </div>
      </div>

      ${summaryHtml}
      ${highlightsHtml}

      <div class="syllabus-filename-preview-box" style="margin-top: 14px;">
        <span class="syllabus-filename-label">Download filename:</span>
        <code class="syllabus-filename-code">${escapeHtml(s.download_filename || "")}</code>
      </div>

      <div class="syllabus-detail-actions syllabus-sticky-actions">
        <a href="${escapeHtml(s.download_url)}" class="btn-illuminated syllabus-download-btn"
          onclick="onSyllabusDownloadClick(${s.id})">
          ⬇ Download Syllabus
        </a>
        ${previewBtnHtml}
      </div>
      ${manageBtnsHtml}
    `;
  }

  async function openSyllabusDetailModal(syllabusId, preloadedItem = null) {
    const modal = document.getElementById("syllabusDetailModal");
    if (!modal) return;

    let item = preloadedItem || sylState.items.find((x) => x.id === syllabusId) || null;
    if (!item) {
      try {
        const data = await apiFetch(`/api/syllabuses/${syllabusId}`, {
          headers: _buildSyllabusHeaders(false),
        });
        item = data.syllabus || null;
      } catch (err) {
        showToast(err.message || "Could not load syllabus details.", true);
        return;
      }
    }
    if (!item) return;

    _renderDetailModalContent(item);
    modal.classList.remove("hidden");
    modal.classList.add("open");
  }

  function closeSyllabusDetailModal() {
    const modal = document.getElementById("syllabusDetailModal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.classList.add("hidden");
  }

  function onSyllabusDownloadClick(syllabusId) {
    if (typeof trackWebEvent === "function") {
      trackWebEvent("download_syllabus", String(syllabusId));
    }
    const item = sylState.items.find((x) => x.id === syllabusId);
    if (item) item.download_count = Number(item.download_count || 0) + 1;
    if (sylState.activeDetailItem && sylState.activeDetailItem.id === syllabusId) {
      sylState.activeDetailItem.download_count = Number(sylState.activeDetailItem.download_count || 0) + 1;
      const el = document.getElementById("syllabusDetailDlCount");
      if (el) el.textContent = String(sylState.activeDetailItem.download_count);
    }
  }

  // =========================================================================
  // UPLOAD / FULFILL / EDIT MODAL
  // =========================================================================
  function _renderFulfillBanner() {
    const banner = document.getElementById("syllabusFulfillBanner");
    if (!banner) return;
    const req = sylState.fulfillingRequest;
    if (!req) {
      banner.innerHTML = "";
      banner.classList.add("hidden");
      return;
    }
    const parts = [
      req.course_name || "",
      req.instructor ? `Instructor: ${req.instructor}` : "Any Instructor",
      req.term_label ? `Semester: ${req.term_label}` : "Any Semester",
    ].filter(Boolean);
    banner.innerHTML = `
      <div class="syl-fulfill-banner-top">
        <span class="syl-fulfill-pill">Fulfilling Request</span>
        <span class="syllabus-code-badge">${escapeHtml(req.course_code)}</span>
      </div>
      <div class="syl-fulfill-banner-sub">${escapeHtml(parts.join(" • "))}</div>
    `;
    banner.classList.remove("hidden");
  }

  function openFulfillRequestUpload(reqId) {
    const req = sylState.reqItems.find((r) => r.id === reqId);
    if (!req) return;
    openSyllabusUploadModal(req);
  }

  function openSyllabusUploadModal(fulfillReq = null) {
    _bindDropzoneOnce();
    sylState.editingId = null;
    sylState.scanToken = "";
    sylState.selectedFile = null;
    sylState.scanFileExt = ".pdf";
    sylState.fulfillingRequest = fulfillReq || null;
    sylState.pendingScanData = null;

    const fileInput = document.getElementById("syllabusFileInput");
    if (fileInput) fileInput.value = "";
    _setSelectedFile(null);
    _renderFulfillBanner();

    const titleEl = document.getElementById("syllabusUploadModalTitle");
    const subEl = document.getElementById("syllabusUploadModalSubtitle");
    const step1 = document.getElementById("syllabusStep1Wrap");
    const step2 = document.getElementById("syllabusStep2Form");
    const backBtn = document.getElementById("syllabusBackStepBtn");
    const pubBtn = document.getElementById("syllabusPublishBtn");
    const matchBanner = document.getElementById("syllabusMatchVerifiedBanner");

    if (titleEl) {
      titleEl.textContent = fulfillReq
        ? `Upload Requested Syllabus (${fulfillReq.course_code})`
        : "Upload Course Syllabus";
    }
    if (subEl) {
      subEl.textContent = fulfillReq
        ? "AI will automatically verify this PDF/DOCX matches the requested course before fulfilling."
        : "Drop a PDF or DOCX syllabus — AI extracts the course details & key takeaways in seconds.";
    }
    if (step1) step1.classList.remove("hidden");
    if (step2) step2.classList.add("hidden");
    if (matchBanner) {
      matchBanner.textContent = "";
      matchBanner.classList.add("hidden");
    }
    if (backBtn) {
      backBtn.textContent = "← Change File";
      backBtn.onclick = backToSyllabusStep1;
    }
    if (pubBtn) pubBtn.textContent = fulfillReq ? "✓ Fulfill & Publish" : "Publish Syllabus";

    const isSignedIn = _isSignedIn();
    const anonRow = document.getElementById("syllabusAnonCheckboxRow");
    const tsWrap = document.getElementById("syllabusGuestTurnstileWrap");
    if (anonRow) anonRow.classList.toggle("hidden", !isSignedIn);
    if (tsWrap) tsWrap.classList.toggle("hidden", isSignedIn);

    const modal = document.getElementById("syllabusUploadModal");
    if (modal) {
      modal.classList.remove("hidden");
      modal.classList.add("open");
    }

    if (!isSignedIn && typeof renderTurnstileWidgetForTab === "function") {
      renderTurnstileWidgetForTab("syllabuses");
    }
  }

  function closeSyllabusUploadModal() {
    const modal = document.getElementById("syllabusUploadModal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.classList.add("hidden");
  }

  function handleSyllabusFileSelected(inputEl) {
    const file = inputEl && inputEl.files && inputEl.files[0] ? inputEl.files[0] : null;
    _setSelectedFile(file);
  }

  function backToSyllabusStep1() {
    const step1 = document.getElementById("syllabusStep1Wrap");
    const step2 = document.getElementById("syllabusStep2Form");
    if (step2) step2.classList.add("hidden");
    if (step1) step1.classList.remove("hidden");
  }

  function updateSyllabusFilenamePreview() {
    const el = document.getElementById("syllabusFilenamePreview");
    if (!el) return;
    const code = document.getElementById("syllabusCodeInput")?.value || "";
    const name = document.getElementById("syllabusNameInput")?.value || "";
    const inst = document.getElementById("syllabusInstructorInput")?.value || "";
    const term = document.getElementById("syllabusTermInput")?.value || "";
    el.textContent = _buildPreviewFilename(code, name, inst, term, sylState.scanFileExt);
  }

  function _showDuplicateNotice(existing, message) {
    const box = document.getElementById("syllabusDuplicateNotice");
    if (!box || !existing) return;
    const metaParts = [existing.instructor, existing.term_label].filter(Boolean).join(" • ");
    box.innerHTML = `
      <div class="syllabus-dup-head">
        <span class="syllabus-dup-badge">Already Uploaded</span>
        <span class="syllabus-dup-msg">${escapeHtml(message || "This syllabus is already in the library!")}</span>
      </div>
      <div class="syllabus-dup-existing">
        <div>
          <div class="syllabus-dup-title">
            <span class="syllabus-code-badge">${escapeHtml(existing.course_code)}</span>
            <strong>${escapeHtml(existing.course_name)}</strong>
          </div>
          ${metaParts ? `<div class="syllabus-dup-meta">${escapeHtml(metaParts)}</div>` : ""}
        </div>
        <button type="button" class="btn-illuminated btn-sm" onclick="jumpToExistingSyllabus(${existing.id})">
          View Existing Syllabus &rarr;
        </button>
      </div>
    `;
    box.classList.remove("hidden");
  }

  function _populateStep2FromScanData(data, showVerifiedBanner = false) {
    sylState.scanToken = data.scan_token || "";
    sylState.scanFileExt = data.file_ext || sylState.scanFileExt || ".pdf";
    const ex = data.extracted || {};

    document.getElementById("syllabusCodeInput").value = ex.course_code || "";
    document.getElementById("syllabusNameInput").value = ex.course_name || "";
    document.getElementById("syllabusInstructorInput").value = ex.instructor || "";
    document.getElementById("syllabusTermInput").value = ex.term_label || "";
    document.getElementById("syllabusSummaryInput").value = ex.summary || "";
    document.getElementById("syllabusHighlightsInput").value = Array.isArray(ex.highlights)
      ? ex.highlights.join("\n")
      : "";
    const anonCb = document.getElementById("syllabusAnonymousCheckbox");
    if (anonCb) anonCb.checked = false;

    const matchBanner = document.getElementById("syllabusMatchVerifiedBanner");
    if (matchBanner) {
      if (showVerifiedBanner && sylState.fulfillingRequest) {
        matchBanner.textContent = `✓ Verified! This syllabus matches the request for ${sylState.fulfillingRequest.course_code}.`;
        matchBanner.classList.remove("hidden");
      } else {
        matchBanner.textContent = "";
        matchBanner.classList.add("hidden");
      }
    }

    const pubBtn = document.getElementById("syllabusPublishBtn");
    if (pubBtn) pubBtn.textContent = sylState.fulfillingRequest ? "✓ Fulfill & Publish" : "Publish Syllabus";

    const simBox = document.getElementById("syllabusSimilarNotice");
    if (simBox) {
      if (data.similar_syllabus) {
        const sim = data.similar_syllabus;
        simBox.innerHTML = `
          <div>
            <strong>Note:</strong> Another syllabus for <b>${escapeHtml(sim.course_code)}</b>
            ${sim.term_label ? `(${escapeHtml(sim.term_label)})` : ""} already exists.
            If yours is an updated/different version, feel free to publish!
            <button type="button" class="syllabus-inline-link-btn" onclick="jumpToExistingSyllabus(${sim.id})">View existing</button>
          </div>
        `;
        simBox.classList.remove("hidden");
      } else {
        simBox.innerHTML = "";
        simBox.classList.add("hidden");
      }
    }

    updateSyllabusFilenamePreview();
    document.getElementById("syllabusStep1Wrap").classList.add("hidden");
    document.getElementById("syllabusStep2Form").classList.remove("hidden");
  }

  function proceedPublishMismatchedToLibrary() {
    if (!sylState.pendingScanData) return;
    const data = sylState.pendingScanData;
    sylState.pendingScanData = null;
    sylState.fulfillingRequest = null;
    _renderFulfillBanner();
    const titleEl = document.getElementById("syllabusUploadModalTitle");
    if (titleEl) titleEl.textContent = "Publish to Main Library";
    _populateStep2FromScanData(data, false);
  }

  async function jumpToExistingSyllabus(syllabusId) {
    closeSyllabusUploadModal();
    sylState.highlightCardId = syllabusId;
    if (sylState.activeSubtab !== "library") {
      switchSyllabusesSubtab("library");
    }

    try {
      const data = await apiFetch(`/api/syllabuses/${syllabusId}`, {
        headers: _buildSyllabusHeaders(false),
      });
      const item = data.syllabus;
      if (item) {
        const searchInp = document.getElementById("syllabusSearchInput");
        if (searchInp) searchInp.value = item.course_code || "";
        const clearBtn = document.getElementById("syllabusSearchClearBtn");
        if (clearBtn) clearBtn.classList.toggle("hidden", !(item.course_code || "").trim());
        sylState.subjectFilter = "";
        sylState.termFilter = "";
        await loadSyllabuses(1);
        await openSyllabusDetailModal(syllabusId, item);
      }
    } catch (err) {
      showToast(err.message || "Could not locate syllabus.", true);
    }
  }

  async function scanSelectedSyllabusFile() {
    if (!sylState.selectedFile) {
      showToast("Please select a PDF or DOCX syllabus file first.", true);
      return;
    }

    const scanBtn = document.getElementById("syllabusScanBtn");
    const errBox = document.getElementById("syllabusScanErrorBox");
    const dupBox = document.getElementById("syllabusDuplicateNotice");
    const misBox = document.getElementById("syllabusMismatchNotice");
    if (errBox) {
      errBox.textContent = "";
      errBox.classList.add("hidden");
    }
    if (dupBox) {
      dupBox.innerHTML = "";
      dupBox.classList.add("hidden");
    }
    if (misBox) {
      misBox.innerHTML = "";
      misBox.classList.add("hidden");
    }

    const isSignedIn = _isSignedIn();
    const fd = new FormData();
    fd.append("file", sylState.selectedFile);
    if (sylState.fulfillingRequest && sylState.fulfillingRequest.id) {
      fd.append("request_id", String(sylState.fulfillingRequest.id));
    }
    if (!isSignedIn) {
      const tsToken = _getTurnstileToken("syllabuses");
      const st = _getAppState();
      if (st && st.turnstileSiteKey && !tsToken) {
        const slot = document.getElementById("turnstileSlot_syllabuses");
        if (slot && slot.childElementCount === 0 && typeof renderTurnstileWidgetForTab === "function") {
          renderTurnstileWidgetForTab("syllabuses");
        }
        if (errBox) {
          errBox.textContent = "Please complete the Cloudflare security check above, then tap Scan Syllabus.";
          errBox.classList.remove("hidden");
        }
        return;
      }
      if (tsToken) {
        fd.append("turnstile_token", tsToken);
        fd.append("cf_turnstile_response", tsToken);
      }
    }

    const prevText = scanBtn ? scanBtn.textContent : "✦ Scan Syllabus";
    if (scanBtn) {
      scanBtn.disabled = true;
      scanBtn.textContent = sylState.fulfillingRequest ? "Verifying match..." : "Scanning syllabus...";
    }

    try {
      const resp = await fetch("/api/syllabuses/scan", {
        method: "POST",
        body: fd,
        headers: _buildSyllabusHeaders(false),
        credentials: "same-origin",
      });
      const data = await resp.json().catch(() => ({}));

      if (!isSignedIn && typeof resetTurnstileWidget === "function") {
        resetTurnstileWidget("syllabuses");
      }

      if (resp.status === 409 && data.duplicate && data.existing_syllabus) {
        _showDuplicateNotice(data.existing_syllabus, data.error);
        return;
      }

      if (!resp.ok || !data.ok) {
        throw new Error(data.error || "Could not scan this syllabus file.");
      }

      // Check AI-extracted verification when fulfilling a specific request
      if (sylState.fulfillingRequest && data.request_match && !data.request_match.matches) {
        sylState.pendingScanData = data;
        const reasons = Array.isArray(data.request_match.mismatches) ? data.request_match.mismatches : [];
        if (misBox) {
          misBox.innerHTML = `
            <div class="syllabus-dup-head">
              <span class="syl-mismatch-badge">Request Mismatch</span>
              <span class="syllabus-dup-msg">This syllabus doesn&rsquo;t match the requested course details:</span>
            </div>
            <ul class="syl-mismatch-list">
              ${reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}
            </ul>
            <div class="syl-mismatch-actions">
              <button type="button" class="btn-glass btn-sm" onclick="document.getElementById('syllabusFileInput').click()">
                Choose Another File
              </button>
              <button type="button" class="btn-illuminated btn-sm" onclick="proceedPublishMismatchedToLibrary()">
                Publish to Main Library Anyway &rarr;
              </button>
            </div>
          `;
          misBox.classList.remove("hidden");
        }
        return;
      }

      _populateStep2FromScanData(data, Boolean(sylState.fulfillingRequest && data.request_match && data.request_match.matches));
    } catch (err) {
      if (errBox) {
        errBox.textContent = err.message || "Scan failed.";
        errBox.classList.remove("hidden");
      } else {
        showToast(err.message || "Scan failed.", true);
      }
    } finally {
      if (scanBtn) {
        scanBtn.disabled = !sylState.selectedFile;
        scanBtn.textContent = prevText;
      }
    }
  }

  function startEditSyllabus(syllabusId) {
    const item =
      (sylState.activeDetailItem && sylState.activeDetailItem.id === syllabusId
        ? sylState.activeDetailItem
        : sylState.items.find((x) => x.id === syllabusId)) || null;
    if (!item) return;

    closeSyllabusDetailModal();
    sylState.editingId = item.id;
    sylState.scanToken = "";
    sylState.scanFileExt = item.file_ext || ".pdf";
    sylState.fulfillingRequest = null;
    _renderFulfillBanner();

    const titleEl = document.getElementById("syllabusUploadModalTitle");
    const subEl = document.getElementById("syllabusUploadModalSubtitle");
    const step1 = document.getElementById("syllabusStep1Wrap");
    const step2 = document.getElementById("syllabusStep2Form");
    const backBtn = document.getElementById("syllabusBackStepBtn");
    const pubBtn = document.getElementById("syllabusPublishBtn");
    const simBox = document.getElementById("syllabusSimilarNotice");
    const matchBanner = document.getElementById("syllabusMatchVerifiedBanner");

    if (titleEl) titleEl.textContent = "Edit Syllabus Details";
    if (subEl) subEl.textContent = "Update the course code, course name, instructor, term, or key takeaways.";
    if (step1) step1.classList.add("hidden");
    if (step2) step2.classList.remove("hidden");
    if (simBox) {
      simBox.innerHTML = "";
      simBox.classList.add("hidden");
    }
    if (matchBanner) {
      matchBanner.textContent = "";
      matchBanner.classList.add("hidden");
    }
    if (backBtn) {
      backBtn.textContent = "Cancel";
      backBtn.onclick = closeSyllabusUploadModal;
    }
    if (pubBtn) pubBtn.textContent = "Save Changes";

    document.getElementById("syllabusCodeInput").value = item.course_code || "";
    document.getElementById("syllabusNameInput").value = item.course_name || "";
    document.getElementById("syllabusInstructorInput").value = item.instructor || "";
    document.getElementById("syllabusTermInput").value = item.term_label || "";
    document.getElementById("syllabusSummaryInput").value = item.summary || "";
    document.getElementById("syllabusHighlightsInput").value = Array.isArray(item.highlights)
      ? item.highlights.join("\n")
      : "";

    const hasGuestTok = Boolean(_getMapFromStorage(GUEST_SYLLABUS_TOKENS_KEY)[String(item.id)]);
    const isSignedInOwner = Boolean(_isSignedIn() && item.is_owner && !hasGuestTok);
    const anonRow = document.getElementById("syllabusAnonCheckboxRow");
    const anonCb = document.getElementById("syllabusAnonymousCheckbox");
    if (anonRow) anonRow.classList.toggle("hidden", !isSignedInOwner);
    if (anonCb) anonCb.checked = Boolean(item.is_anonymous);

    updateSyllabusFilenamePreview();

    const modal = document.getElementById("syllabusUploadModal");
    if (modal) {
      modal.classList.remove("hidden");
      modal.classList.add("open");
    }
  }

  async function submitSyllabusForm(e) {
    if (e) e.preventDefault();
    const pubBtn = document.getElementById("syllabusPublishBtn");
    const code = (document.getElementById("syllabusCodeInput")?.value || "").trim();
    const name = (document.getElementById("syllabusNameInput")?.value || "").trim();
    const instructor = (document.getElementById("syllabusInstructorInput")?.value || "").trim();
    const term = (document.getElementById("syllabusTermInput")?.value || "").trim();
    const summary = (document.getElementById("syllabusSummaryInput")?.value || "").trim();
    const highlightsRaw = document.getElementById("syllabusHighlightsInput")?.value || "";
    const highlights = highlightsRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const isAnon = Boolean(document.getElementById("syllabusAnonymousCheckbox")?.checked);

    if (code.length < 2) {
      showToast("Please enter a course code (e.g. CS 121).", true);
      return;
    }
    if (name.length < 2) {
      showToast("Please enter a course name.", true);
      return;
    }

    const prevText = pubBtn ? pubBtn.textContent : "Publish Syllabus";
    if (pubBtn) {
      pubBtn.disabled = true;
      pubBtn.textContent = sylState.editingId ? "Saving..." : "Publishing...";
    }

    try {
      if (sylState.editingId) {
        const manageToken = _getMapFromStorage(GUEST_SYLLABUS_TOKENS_KEY)[String(sylState.editingId)] || "";
        const body = {
          course_code: code,
          course_name: name,
          instructor,
          term_label: term,
          summary,
          highlights,
          is_anonymous: isAnon,
        };
        if (manageToken) body.manage_token = manageToken;
        const data = await apiFetch(`/api/syllabuses/${sylState.editingId}`, {
          method: "PUT",
          body: JSON.stringify(body),
          headers: manageToken ? { "X-Manage-Token": manageToken } : {},
        });
        closeSyllabusUploadModal();
        showToast("Syllabus updated!");
        await loadSyllabuses(sylState.page || 1);
        if (data.syllabus) openSyllabusDetailModal(data.syllabus.id, data.syllabus);
      } else {
        const body = {
          scan_token: sylState.scanToken,
          course_code: code,
          course_name: name,
          instructor,
          term_label: term,
          summary,
          highlights,
          is_anonymous: isAnon,
        };
        if (sylState.fulfillingRequest && sylState.fulfillingRequest.id) {
          body.fulfill_request_id = sylState.fulfillingRequest.id;
        }
        const resp = await fetch("/api/syllabuses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(body),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 409 && data.duplicate && data.existing_syllabus) {
          backToSyllabusStep1();
          _showDuplicateNotice(data.existing_syllabus, data.error);
          return;
        }
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || "Failed to publish syllabus.");
        }
        if (data.manage_token && data.syllabus && data.syllabus.id) {
          _saveMapToken(GUEST_SYLLABUS_TOKENS_KEY, data.syllabus.id, data.manage_token);
        }

        const fulfilledCount = Number(data.fulfilled_requests_count || 0);
        const wasFulfillTab = sylState.activeSubtab === "requests";
        sylState.fulfillingRequest = null;
        closeSyllabusUploadModal();

        showToast(
          fulfilledCount > 0
            ? `Published & fulfilled ${fulfilledCount} student request${fulfilledCount === 1 ? "" : "s"}! Thank you!`
            : "Syllabus published! Thank you for helping AUA students."
        );
        sylState.highlightCardId = data.syllabus ? data.syllabus.id : null;
        if (wasFulfillTab) {
          await loadSyllabusRequests(1);
        }
        await loadSyllabuses(1);
      }
    } catch (err) {
      showToast(err.message || "Could not save syllabus.", true);
    } finally {
      if (pubBtn) {
        pubBtn.disabled = false;
        pubBtn.textContent = prevText;
      }
    }
  }

  async function deleteSyllabusItem(syllabusId) {
    if (!confirm("Delete this syllabus from AUA Hub? This cannot be undone.")) return;
    const manageToken = _getMapFromStorage(GUEST_SYLLABUS_TOKENS_KEY)[String(syllabusId)] || "";
    try {
      await apiFetch(`/api/syllabuses/${syllabusId}`, {
        method: "DELETE",
        headers: manageToken ? { "X-Manage-Token": manageToken } : {},
      });
      _removeMapToken(GUEST_SYLLABUS_TOKENS_KEY, syllabusId);
      closeSyllabusDetailModal();
      showToast("Syllabus deleted.");
      await loadSyllabuses(sylState.page || 1);
    } catch (err) {
      showToast(err.message || "Could not delete syllabus.", true);
    }
  }

  // Expose handlers to inline HTML event attributes
  window.initSyllabusesView = initSyllabusesView;
  window.switchSyllabusesSubtab = switchSyllabusesSubtab;
  window.loadSyllabuses = loadSyllabuses;
  window.onSyllabusSearchInput = onSyllabusSearchInput;
  window.clearSyllabusSearch = clearSyllabusSearch;
  window.onSyllabusSubjectFilterChange = onSyllabusSubjectFilterChange;
  window.onSyllabusTermFilterChange = onSyllabusTermFilterChange;
  window.onSyllabusSortChange = onSyllabusSortChange;
  window.loadSyllabusRequests = loadSyllabusRequests;
  window.onSylReqSearchInput = onSylReqSearchInput;
  window.clearSylReqSearch = clearSylReqSearch;
  window.onSylReqStatusChange = onSylReqStatusChange;
  window.onSylReqSortChange = onSylReqSortChange;
  window.toggleSyllabusRequestUpvote = toggleSyllabusRequestUpvote;
  window.deleteSyllabusRequestItem = deleteSyllabusRequestItem;
  window.openSyllabusRequestModal = openSyllabusRequestModal;
  window.closeSyllabusRequestModal = closeSyllabusRequestModal;
  window.onSylReqCourseInput = onSylReqCourseInput;
  window.selectSylReqCourseOption = selectSylReqCourseOption;
  window.onSylReqInstructorInput = onSylReqInstructorInput;
  window.selectSylReqInstructorOption = selectSylReqInstructorOption;
  window.onSylReqSemesterSelectChange = onSylReqSemesterSelectChange;
  window.submitSyllabusRequestForm = submitSyllabusRequestForm;
  window.openFulfillRequestUpload = openFulfillRequestUpload;
  window.proceedPublishMismatchedToLibrary = proceedPublishMismatchedToLibrary;
  window.openSyllabusDetailModal = openSyllabusDetailModal;
  window.closeSyllabusDetailModal = closeSyllabusDetailModal;
  window.onSyllabusDownloadClick = onSyllabusDownloadClick;
  window.openSyllabusUploadModal = openSyllabusUploadModal;
  window.closeSyllabusUploadModal = closeSyllabusUploadModal;
  window.handleSyllabusFileSelected = handleSyllabusFileSelected;
  window.backToSyllabusStep1 = backToSyllabusStep1;
  window.updateSyllabusFilenamePreview = updateSyllabusFilenamePreview;
  window.scanSelectedSyllabusFile = scanSelectedSyllabusFile;
  window.jumpToExistingSyllabus = jumpToExistingSyllabus;
  window.startEditSyllabus = startEditSyllabus;
  window.submitSyllabusForm = submitSyllabusForm;
  window.deleteSyllabusItem = deleteSyllabusItem;
})();
