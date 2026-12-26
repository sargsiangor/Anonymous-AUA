/* ==========================================================================
   AUA Hub — Course Syllabuses Library Module (syllabuses.js)
   Standalone module keeping app.js lean and modular.
   ========================================================================== */

(function () {
  const SYLLABUSES_PER_PAGE = 16;
  const GUEST_SYLLABUS_TOKENS_KEY = "auahub_guest_syllabus_tokens_v1";

  const sylState = {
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
  };

  function _getGuestSyllabusTokensMap() {
    try {
      const raw = localStorage.getItem(GUEST_SYLLABUS_TOKENS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function _saveGuestSyllabusToken(syllabusId, token) {
    if (!syllabusId || !token) return;
    try {
      const map = _getGuestSyllabusTokensMap();
      map[String(syllabusId)] = String(token);
      localStorage.setItem(GUEST_SYLLABUS_TOKENS_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function _getGuestSyllabusToken(syllabusId) {
    const map = _getGuestSyllabusTokensMap();
    return map[String(syllabusId)] || "";
  }

  function _removeGuestSyllabusToken(syllabusId) {
    try {
      const map = _getGuestSyllabusTokensMap();
      delete map[String(syllabusId)];
      localStorage.setItem(GUEST_SYLLABUS_TOKENS_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function _getAllGuestSyllabusTokensCsv() {
    const vals = Object.values(_getGuestSyllabusTokensMap()).filter(
      (v) => typeof v === "string" && v.length >= 16
    );
    return vals.slice(-40).join(",");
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
  }

  function _setSelectedFile(file) {
    const titleEl = document.getElementById("syllabusDropzoneTitle");
    const subEl = document.getElementById("syllabusDropzoneSub");
    const scanBtn = document.getElementById("syllabusScanBtn");
    const errBox = document.getElementById("syllabusScanErrorBox");
    const dupBox = document.getElementById("syllabusDuplicateNotice");

    if (errBox) {
      errBox.textContent = "";
      errBox.classList.add("hidden");
    }
    if (dupBox) {
      dupBox.innerHTML = "";
      dupBox.classList.add("hidden");
    }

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
      const hasFilters = Boolean(
        (document.getElementById("syllabusSearchInput")?.value || "").trim() ||
          sylState.subjectFilter ||
          sylState.termFilter
      );
      grid.innerHTML = `
        <div class="glass-card" style="grid-column:1/-1; text-align:center; padding:42px 20px;">
          <h3 style="font-size:18px; font-weight:700;">No Syllabuses Found</h3>
          <p style="color:var(--text-secondary); font-size:13.5px; margin-top:6px;">
            ${
              hasFilters
                ? "Try clearing your search or switching subject/term filters — or upload this course's syllabus!"
                : 'Have a course syllabus PDF or DOCX? Click <b>"+ Upload Syllabus"</b> to share it with AUA students.'
            }
          </p>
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
    const guestCsv = _getAllGuestSyllabusTokensCsv();
    const extraHeaders = guestCsv ? { "X-Guest-Syllabus-Tokens": guestCsv } : {};

    try {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (sylState.subjectFilter) params.set("subject", sylState.subjectFilter);
      if (sylState.termFilter) params.set("term", sylState.termFilter);
      if (sylState.sortBy) params.set("sort", sylState.sortBy);
      params.set("page", String(page));
      params.set("per_page", String(SYLLABUSES_PER_PAGE));

      const data = await apiFetch(`/api/syllabuses?${params.toString()}`, {
        headers: extraHeaders,
      });

      sylState.items = Array.isArray(data.syllabuses) ? data.syllabuses : [];
      sylState.total = Number(data.total || 0);
      sylState.page = Number(data.page || 1);
      sylState.totalPages = Number(data.total_pages || 1);
      if (Array.isArray(data.available_subjects)) {
        sylState.availableSubjects = data.available_subjects;
        _renderSubjectFilterBar();
      }
      if (Array.isArray(data.available_terms)) {
        sylState.availableTerms = data.available_terms;
        _renderTermFilterSelect();
      }
      _renderSyllabusesGrid();
    } catch (err) {
      showToast(err.message || "Could not load syllabuses.", true);
    }
  }

  function initSyllabusesView() {
    _bindDropzoneOnce();
    loadSyllabuses(sylState.page || 1);
  }

  function onSyllabusSearchInput(val) {
    const clearBtn = document.getElementById("syllabusSearchClearBtn");
    if (clearBtn) clearBtn.classList.toggle("hidden", !String(val || "").trim());
    if (sylState.searchTimer) clearTimeout(sylState.searchTimer);
    sylState.searchTimer = setTimeout(() => {
      loadSyllabuses(1);
    }, 220);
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
        const guestCsv = _getAllGuestSyllabusTokensCsv();
        const extraHeaders = guestCsv ? { "X-Guest-Syllabus-Tokens": guestCsv } : {};
        const data = await apiFetch(`/api/syllabuses/${syllabusId}`, { headers: extraHeaders });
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
    if (item) {
      item.download_count = Number(item.download_count || 0) + 1;
    }
    if (sylState.activeDetailItem && sylState.activeDetailItem.id === syllabusId) {
      sylState.activeDetailItem.download_count = Number(sylState.activeDetailItem.download_count || 0) + 1;
      const el = document.getElementById("syllabusDetailDlCount");
      if (el) el.textContent = String(sylState.activeDetailItem.download_count);
    }
  }

  function openSyllabusUploadModal() {
    _bindDropzoneOnce();
    sylState.editingId = null;
    sylState.scanToken = "";
    sylState.selectedFile = null;
    sylState.scanFileExt = ".pdf";

    const fileInput = document.getElementById("syllabusFileInput");
    if (fileInput) fileInput.value = "";
    _setSelectedFile(null);

    const titleEl = document.getElementById("syllabusUploadModalTitle");
    const subEl = document.getElementById("syllabusUploadModalSubtitle");
    const step1 = document.getElementById("syllabusStep1Wrap");
    const step2 = document.getElementById("syllabusStep2Form");
    const backBtn = document.getElementById("syllabusBackStepBtn");
    const pubBtn = document.getElementById("syllabusPublishBtn");

    if (titleEl) titleEl.textContent = "Upload Course Syllabus";
    if (subEl) subEl.textContent = "Drop a PDF or DOCX syllabus — AI extracts the course details & key takeaways in seconds.";
    if (step1) step1.classList.remove("hidden");
    if (step2) step2.classList.add("hidden");
    if (backBtn) {
      backBtn.textContent = "← Change File";
      backBtn.onclick = backToSyllabusStep1;
    }
    if (pubBtn) pubBtn.textContent = "Publish Syllabus";

    const isSignedIn = Boolean(window.state && window.state.user);
    const anonRow = document.getElementById("syllabusAnonCheckboxRow");
    const tsWrap = document.getElementById("syllabusGuestTurnstileWrap");
    if (anonRow) anonRow.classList.toggle("hidden", !isSignedIn);
    if (tsWrap) tsWrap.classList.toggle("hidden", isSignedIn);

    if (!isSignedIn && typeof renderTurnstileWidgetForTab === "function") {
      renderTurnstileWidgetForTab("syllabuses");
    }

    const modal = document.getElementById("syllabusUploadModal");
    if (modal) {
      modal.classList.remove("hidden");
      modal.classList.add("open");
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

  async function jumpToExistingSyllabus(syllabusId) {
    closeSyllabusUploadModal();
    sylState.highlightCardId = syllabusId;

    // Fetch exact item so modal opens cleanly even if filters currently hide it
    try {
      const guestCsv = _getAllGuestSyllabusTokensCsv();
      const extraHeaders = guestCsv ? { "X-Guest-Syllabus-Tokens": guestCsv } : {};
      const data = await apiFetch(`/api/syllabuses/${syllabusId}`, { headers: extraHeaders });
      const item = data.syllabus;
      if (item) {
        // Clear filters and search directly for its code so user also sees where it lives in the grid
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
    if (errBox) {
      errBox.textContent = "";
      errBox.classList.add("hidden");
    }
    if (dupBox) {
      dupBox.innerHTML = "";
      dupBox.classList.add("hidden");
    }

    const isSignedIn = Boolean(window.state && window.state.user);
    const fd = new FormData();
    fd.append("file", sylState.selectedFile);
    if (!isSignedIn) {
      const tsToken =
        (window.state && window.state.turnstileTokens && window.state.turnstileTokens.syllabuses) || "";
      if (tsToken) fd.append("turnstile_token", tsToken);
    }

    const prevText = scanBtn ? scanBtn.textContent : "✦ Scan Syllabus";
    if (scanBtn) {
      scanBtn.disabled = true;
      scanBtn.textContent = "Scanning syllabus...";
    }

    try {
      const guestCsv = _getAllGuestSyllabusTokensCsv();
      const headers = guestCsv ? { "X-Guest-Syllabus-Tokens": guestCsv } : {};
      const resp = await fetch("/api/syllabuses/scan", {
        method: "POST",
        body: fd,
        headers,
        credentials: "same-origin",
      });
      const data = await resp.json().catch(() => ({}));

      if (!isSignedIn && typeof resetTurnstileWidget === "function") {
        resetTurnstileWidget("syllabuses");
      }

      if (resp.status === 409 && data.duplicate && data.existing_syllabus) {
        _showDuplicateNotice(data.existing_syllabus, data.error);
        if (scanBtn) {
          scanBtn.disabled = false;
          scanBtn.textContent = prevText;
        }
        return;
      }

      if (!resp.ok || !data.ok) {
        throw new Error(data.error || "Could not scan this syllabus file.");
      }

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

    const titleEl = document.getElementById("syllabusUploadModalTitle");
    const subEl = document.getElementById("syllabusUploadModalSubtitle");
    const step1 = document.getElementById("syllabusStep1Wrap");
    const step2 = document.getElementById("syllabusStep2Form");
    const backBtn = document.getElementById("syllabusBackStepBtn");
    const pubBtn = document.getElementById("syllabusPublishBtn");
    const simBox = document.getElementById("syllabusSimilarNotice");

    if (titleEl) titleEl.textContent = "Edit Syllabus Details";
    if (subEl) subEl.textContent = "Update the course code, course name, instructor, term, or key takeaways.";
    if (step1) step1.classList.add("hidden");
    if (step2) step2.classList.remove("hidden");
    if (simBox) {
      simBox.innerHTML = "";
      simBox.classList.add("hidden");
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

    const isSignedInOwner = Boolean(window.state && window.state.user && item.is_owner && ! _getGuestSyllabusToken(item.id));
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
        const manageToken = _getGuestSyllabusToken(sylState.editingId);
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
        if (data.syllabus) {
          openSyllabusDetailModal(data.syllabus.id, data.syllabus);
        }
      } else {
        const resp = await fetch("/api/syllabuses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            scan_token: sylState.scanToken,
            course_code: code,
            course_name: name,
            instructor,
            term_label: term,
            summary,
            highlights,
            is_anonymous: isAnon,
          }),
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
          _saveGuestSyllabusToken(data.syllabus.id, data.manage_token);
        }
        closeSyllabusUploadModal();
        showToast("Syllabus published! Thank you for helping AUA students.");
        sylState.highlightCardId = data.syllabus ? data.syllabus.id : null;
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
    const manageToken = _getGuestSyllabusToken(syllabusId);
    try {
      await apiFetch(`/api/syllabuses/${syllabusId}`, {
        method: "DELETE",
        headers: manageToken ? { "X-Manage-Token": manageToken } : {},
      });
      _removeGuestSyllabusToken(syllabusId);
      closeSyllabusDetailModal();
      showToast("Syllabus deleted.");
      await loadSyllabuses(sylState.page || 1);
    } catch (err) {
      showToast(err.message || "Could not delete syllabus.", true);
    }
  }

  // Expose handlers to inline HTML event attributes
  window.initSyllabusesView = initSyllabusesView;
  window.loadSyllabuses = loadSyllabuses;
  window.onSyllabusSearchInput = onSyllabusSearchInput;
  window.clearSyllabusSearch = clearSyllabusSearch;
  window.onSyllabusSubjectFilterChange = onSyllabusSubjectFilterChange;
  window.onSyllabusTermFilterChange = onSyllabusTermFilterChange;
  window.onSyllabusSortChange = onSyllabusSortChange;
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
