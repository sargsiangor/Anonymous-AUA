(() => {
  "use strict";

  const VALID_TABS = ["overview", "hub", "academic", "bot", "ai", "safety"];
  let dashboardPayload = null;
  let activeTab = "overview";
  let anonWindow = "24h";
  let autoTimer = null;
  const charts = {};

  const EVENT_LABELS = {
    click_ai_assistant: "AI Assistant",
    click_gpa_tracker: "GPA & GenEd Trackers",
    click_scheduler: "Course Scheduler",
    click_have_need: "Have-Need Swaps",
    view_feedbacks: "Feedbacks",
    click_syllabuses: "Course Syllabuses",
    download_syllabus: "Syllabus Downloads",
    preview_syllabus: "Syllabus PDF Previews",
    click_anonymous: "Anonymous Wall & Inbox",
    click_free_rooms: "Free Rooms",
    click_groups: "TG Groups",
    join_group: "TG Group Joins",
    click_chat: "Campus Chat",
    click_partner_findaua: "Partner: FindAUA",
    click_partner_jenzareviews: "Partner: JenzaReviews",
    click_partner_auautils: "Partner: AUA Utils",
  };

  const MODE_LABELS = {
    romance: "❤️ Romance",
    friendship: "🤝 Friendship",
    killing_time: "⏳ Killing Time",
    venting: "💭 Venting",
    preferences: "⚙️ Custom / Prefs",
    random: "🎲 Random",
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtInt(n) {
    const num = Number(n ?? 0);
    return Number.isFinite(num) ? Math.round(num).toLocaleString("en-US") : "0";
  }

  function fmtNum(n, digits = 1) {
    const num = Number(n ?? 0);
    if (!Number.isFinite(num)) return "0";
    return num.toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function fmtDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec ?? 0)));
    if (s < 60) return `${s}s`;
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    if (mins < 60) return `${mins}m ${rem}s`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
  }

  function prettyEventName(raw) {
    const key = String(raw || "");
    if (EVENT_LABELS[key]) return EVENT_LABELS[key];
    return key
      .replace(/^(click_|view_|search_)/, "")
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function kpiCardHtml({ accent = "accent-ice", title, badge = "", badgeCls = "pill-muted", value, unit = "", meta = [] }) {
    const metaHtml = meta.length
      ? `<div class="kpi-meta-row">${meta
          .map(([k, v]) => `<span>${escapeHtml(k)}: <strong>${escapeHtml(v)}</strong></span>`)
          .join("")}</div>`
      : "";
    return `
      <article class="kpi-card ${accent}">
        <div class="kpi-top">
          <span class="kpi-title">${escapeHtml(title)}</span>
          ${badge ? `<span class="pill ${badgeCls}">${escapeHtml(badge)}</span>` : ""}
        </div>
        <div class="kpi-figure-row">
          <div class="kpi-value">${escapeHtml(value)}</div>
          ${unit ? `<div class="kpi-unit">${escapeHtml(unit)}</div>` : ""}
        </div>
        ${metaHtml}
      </article>
    `;
  }

  function initChartDefaults() {
    if (typeof Chart === "undefined") return;
    Chart.defaults.color = "#94a3b8";
    Chart.defaults.borderColor = "rgba(148, 163, 184, 0.1)";
    Chart.defaults.font.family = "'Inter', -apple-system, BlinkMacSystemFont, sans-serif";
    Chart.defaults.plugins.legend.labels.usePointStyle = true;
    Chart.defaults.plugins.legend.labels.boxWidth = 8;
    Chart.defaults.plugins.legend.labels.color = "#cbd5e1";
    Chart.defaults.plugins.tooltip.backgroundColor = "rgba(6, 9, 17, 0.95)";
    Chart.defaults.plugins.tooltip.borderColor = "rgba(56, 189, 248, 0.35)";
    Chart.defaults.plugins.tooltip.borderWidth = 1;
    Chart.defaults.plugins.tooltip.padding = 10;
    Chart.defaults.plugins.tooltip.cornerRadius = 10;
  }

  function renderChart(canvasId, config) {
    if (typeof Chart === "undefined") return;
    const canvas = $(canvasId);
    if (!canvas) return;
    if (charts[canvasId]) {
      charts[canvasId].destroy();
    }
    charts[canvasId] = new Chart(canvas.getContext("2d"), config);
  }

  // =========================================================================
  // TAB 1: OVERVIEW
  // =========================================================================
  function renderOverviewTab(data) {
    const live = data.live || {};
    const adv = data.anonymous_chat_advanced || {};
    const w24 = adv.window_24h || {};
    const w30 = adv.window_30d || {};
    const ai = data.ai_assistant || {};
    const bot = data.bot_overview || {};
    const bf = data.bot_features || {};
    const gc = bf.group_chats || {};
    const web = data.website || {};
    const users = web.users || {};
    const mods = web.modules || {};
    const syl = mods.syllabuses || {};
    const sched = mods.scheduler || {};
    const trk = mods.trackers || {};
    const hn = mods.have_need || {};
    const fb = mods.feedbacks || {};
    const ap = mods.anonymous_posts || {};
    const tg = mods.telegram_groups || {};
    const cc = mods.campus_chat || {};
    const an = web.analytics || {};

    // Action Needed Bar (only shown if items need admin review)
    const actions = [];
    if ((fb.pending_moderation || 0) > 0) {
      actions.push({ label: "Feedback holds", count: fb.pending_moderation, tab: "safety" });
    }
    if ((bot.pending_reports || 0) > 0) {
      actions.push({ label: "Bot reports", count: bot.pending_reports, tab: "safety" });
    }
    if ((bot.pending_suggestions || 0) > 0) {
      actions.push({ label: "Student suggestions", count: bot.pending_suggestions, tab: "safety" });
    }
    if ((ap.drop_queue_pending || 0) > 0) {
      actions.push({ label: "Drop queue pending", count: ap.drop_queue_pending, tab: "bot" });
    }

    const actionBar = $("actionNeededBar");
    if (actions.length > 0) {
      actionBar.innerHTML =
        `<span class="action-strip-label">Needs Attention</span>` +
        actions
          .map(
            (a) =>
              `<button type="button" class="action-chip" data-goto-tab="${a.tab}"><span>${escapeHtml(a.label)}</span><strong>${fmtInt(a.count)}</strong></button>`
          )
          .join("");
      actionBar.classList.remove("hidden");
    } else {
      actionBar.classList.add("hidden");
    }

    const totalAlerts = (fb.pending_moderation || 0) + (bot.pending_reports || 0) + (bot.pending_suggestions || 0);
    const alertDot = $("safetyAlertDot");
    if (alertDot) {
      alertDot.textContent = fmtInt(totalAlerts);
      alertDot.classList.toggle("hidden", totalAlerts <= 0);
    }

    // 6 Clean Executive Cards
    const cards = [
      {
        accent: "accent-emerald",
        title: "Live Right Now",
        badge: `${fmtInt(live.web_ws_clients)} WS online`,
        badgeCls: "pill-emerald",
        value: fmtInt(live.active_sessions_now),
        unit: "active 1-on-1 chats",
        meta: [
          ["Searching", fmtInt(bot.searching_users)],
          ["Active group rooms", fmtInt(gc.active)],
          ["24h peak chats", fmtInt(w24.concurrent_peak)],
        ],
      },
      {
        accent: "accent-ice",
        title: "Total Reach",
        badge: `+${fmtInt(users.new_7d)} web / 7d`,
        badgeCls: "pill-ice",
        value: fmtInt(bot.total_users),
        unit: `bot · ${fmtInt(users.total)} web`,
        meta: [
          ["Bot verified", fmtInt(bot.total_verified)],
          ["Web new 24h", `+${fmtInt(users.new_24h)}`],
          ["Synced accounts", fmtInt(users.synced_with_bot)],
        ],
      },
      {
        accent: "accent-violet",
        title: "Academic Tools",
        badge: `${fmtInt(syl.total_downloads)} syllabus DLs`,
        badgeCls: "pill-muted",
        value: fmtInt(syl.total),
        unit: "syllabuses",
        meta: [
          ["Scheduler users", fmtInt(sched.users_with_schedule)],
          ["GPA courses", fmtInt(trk.gpa_courses_total)],
          ["GenEd plans", fmtInt(trk.gened_users)],
        ],
      },
      {
        accent: "accent-amber",
        title: "Swaps & Reviews",
        badge: `${fmtNum(fb.avg_rating, 2)}★ avg`,
        badgeCls: "pill-amber",
        value: fmtInt(hn.active),
        unit: "active swaps/drops",
        meta: [
          ["Local reviews", fmtInt(fb.local_submitted)],
          ["JenzaReviews", fmtInt(fb.jenzareviews_synced)],
          ["TG Groups", fmtInt(tg.total)],
        ],
      },
      {
        accent: "accent-ice",
        title: "Anonymous Activity",
        badge: `${fmtInt(ap.from_web_drop)} via Drop`,
        badgeCls: "pill-ice",
        value: fmtInt(w24.initiated),
        unit: "chats today",
        meta: [
          ["30d chats", fmtInt(w30.initiated)],
          ["Anon posts", fmtInt(ap.visible)],
          ["Comments", fmtInt(ap.total_comments)],
        ],
      },
      {
        accent: "accent-violet",
        title: "AI Assistant",
        badge: `${fmtNum(ai.gemini_success_rate, 0)}% Gemini`,
        badgeCls: "pill-muted",
        value: fmtInt(ai.total_prompts),
        unit: "prompts",
        meta: [
          ["Last 24h", fmtInt(ai.prompts_24h)],
          ["Sessions", fmtInt(ai.unique_sessions_total)],
          ["Median speed", `${fmtNum(ai.median_latency_ms, 0)} ms`],
        ],
      },
    ];

    $("overviewKpiGrid").innerHTML = cards.map(kpiCardHtml).join("");

    // Chart 1: 30-Day Platform Pulse (Web Events + Anon Chats + Campus Chat)
    const webDaily = an.daily_series_30d || [];
    const botDaily = adv.daily_series_30d || [];
    const botByDate = {};
    botDaily.forEach((d) => {
      botByDate[d.date] = d.chats_initiated || 0;
    });

    renderChart("chartOverviewPulse", {
      type: "line",
      data: {
        labels: webDaily.map((d) => d.label),
        datasets: [
          {
            label: "Web Interactions",
            data: webDaily.map((d) => d.web_events),
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.12)",
            borderWidth: 2,
            fill: true,
            tension: 0.3,
            pointRadius: 1.5,
            yAxisID: "y",
          },
          {
            label: "Anon Chats Started",
            data: webDaily.map((d) => botByDate[d.date] || 0),
            borderColor: "#a78bfa",
            borderWidth: 2,
            tension: 0.3,
            pointRadius: 1.5,
            yAxisID: "y1",
          },
          {
            label: "Campus Chat Msgs",
            data: webDaily.map((d) => d.campus_chat_messages),
            borderColor: "#34d399",
            borderWidth: 2,
            tension: 0.3,
            pointRadius: 1.5,
            yAxisID: "y1",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { ticks: { maxTicksLimit: 9 } },
          y: { beginAtZero: true, position: "left" },
          y1: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false } },
        },
      },
    });

    // Chart 2: Feature Footprint
    renderChart("chartOverviewModules", {
      type: "bar",
      data: {
        labels: [
          "AI Prompts",
          "Campus Chat",
          "Local Reviews",
          "GPA Courses",
          "Have-Need",
          "Anon Posts",
          "Syllabuses",
          "Schedulers",
          "GenEd Plans",
          "TG Groups",
        ],
        datasets: [
          {
            label: "Records",
            data: [
              ai.total_prompts || 0,
              cc.total_messages || 0,
              fb.local_submitted || 0,
              trk.gpa_courses_total || 0,
              hn.total || 0,
              ap.visible || 0,
              syl.total || 0,
              sched.users_with_schedule || 0,
              trk.gened_users || 0,
              tg.total || 0,
            ],
            backgroundColor: [
              "rgba(167, 139, 250, 0.72)",
              "rgba(52, 211, 153, 0.72)",
              "rgba(251, 191, 36, 0.72)",
              "rgba(56, 189, 248, 0.72)",
              "rgba(244, 114, 182, 0.72)",
              "rgba(129, 140, 248, 0.72)",
              "rgba(45, 212, 191, 0.72)",
              "rgba(96, 165, 250, 0.72)",
              "rgba(250, 204, 21, 0.72)",
              "rgba(148, 163, 184, 0.65)",
            ],
            borderRadius: 6,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true } },
      },
    });
  }

  // =========================================================================
  // TAB 2: AUA HUB & ACADEMICS
  // =========================================================================
  function renderHubTab(data) {
    const web = data.website || {};
    const mods = web.modules || {};
    const syl = mods.syllabuses || {};
    const sched = mods.scheduler || {};
    const trk = mods.trackers || {};
    const hn = mods.have_need || {};
    const fb = mods.feedbacks || {};
    const tg = mods.telegram_groups || {};
    const cc = mods.campus_chat || {};
    const an = web.analytics || {};

    const cards = [
      {
        accent: "accent-emerald",
        title: "Course Syllabuses",
        badge: `${fmtInt(syl.unique_subjects)} subjects`,
        badgeCls: "pill-emerald",
        value: fmtInt(syl.total),
        unit: `${fmtInt(syl.pdf_count)} PDF · ${fmtInt(syl.docx_count)} DOCX`,
        meta: [
          ["Downloads", fmtInt(syl.total_downloads)],
          ["Last 30d", `+${fmtInt(syl.new_30d)}`],
          ["Guest / Signed", `${fmtInt(syl.guest_uploads)} / ${fmtInt(syl.signed_in_uploads)}`],
        ],
      },
      {
        accent: "accent-ice",
        title: "Course Scheduler",
        badge: sched.active_semester || "Sonis Sync",
        badgeCls: "pill-ice",
        value: fmtInt(sched.users_with_schedule),
        unit: "students saved",
        meta: [
          ["Saved plans", fmtInt(sched.total_plans)],
          ["Courses synced", fmtInt(sched.sonis_courses)],
          ["With seat data", fmtInt(sched.sonis_with_seats)],
        ],
      },
      {
        accent: "accent-violet",
        title: "GPA & GenEd Trackers",
        badge: `${fmtInt(trk.gpa_cached_syllabuses)} AI parsed`,
        badgeCls: "pill-muted",
        value: fmtInt(trk.gpa_courses_total),
        unit: "tracked courses",
        meta: [
          ["GPA users", fmtInt(trk.gpa_unique_users)],
          ["GenEd users", fmtInt(trk.gened_users)],
          ["GenEd catalog", fmtInt(trk.gened_catalog_courses)],
        ],
      },
      {
        accent: "accent-amber",
        title: "Have-Need & Giveaways",
        badge: `${fmtInt(hn.reciprocal_swap_pairs)} pairs`,
        badgeCls: "pill-amber",
        value: fmtInt(hn.active),
        unit: `active (${fmtInt(hn.total)} total)`,
        meta: [
          ["Swaps / Giveaways", `${fmtInt(hn.swaps_active)} / ${fmtInt(hn.giveaways_active)}`],
          ["Web / Guest / TG", `${fmtInt(hn.source_web)} / ${fmtInt(hn.source_guest)} / ${fmtInt(hn.source_telegram)}`],
        ],
      },
      {
        accent: fb.pending_moderation > 0 ? "accent-rose" : "accent-emerald",
        title: "Academic Feedbacks",
        badge: fb.pending_moderation > 0 ? `${fmtInt(fb.pending_moderation)} pending` : `${fmtNum(fb.avg_rating, 2)}★ avg`,
        badgeCls: fb.pending_moderation > 0 ? "pill-rose" : "pill-emerald",
        value: fmtInt(fb.local_submitted),
        unit: "AUA Hub reviews",
        meta: [
          ["JenzaReviews", fmtInt(fb.jenzareviews_synced)],
          ["Local 30d", `+${fmtInt(fb.local_30d)}`],
          ["Professors", fmtInt(fb.professors_indexed)],
        ],
      },
      {
        accent: "accent-ice",
        title: "TG Groups & Campus Chat",
        badge: `${fmtInt(tg.total)} TG groups`,
        badgeCls: "pill-ice",
        value: fmtInt(cc.total_messages),
        unit: "chat messages",
        meta: [
          ["Chat 24h", fmtInt(cc.messages_24h)],
          ["Reactions", fmtInt(cc.total_reactions)],
          ["Guest groups", fmtInt(tg.guest_posted)],
        ],
      },
    ];

    $("hubModulesGrid").innerHTML = cards.map(kpiCardHtml).join("");

    // Syllabuses by Subject chart
    const bySubj = syl.by_subject || [];
    $("sylChartSub").textContent = bySubj.length
      ? `${fmtInt(syl.total)} syllabuses across ${fmtInt(syl.unique_subjects)} subjects · ${fmtInt(syl.total_downloads)} total downloads`
      : "No syllabuses uploaded yet";
    renderChart("chartSylSubjects", {
      type: "bar",
      data: {
        labels: bySubj.length ? bySubj.map((x) => x.subject) : ["No uploads yet"],
        datasets: [
          {
            label: "Syllabuses",
            data: bySubj.length ? bySubj.map((x) => x.count) : [0],
            backgroundColor: "rgba(52, 211, 153, 0.7)",
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // Feedback Rating Distribution
    const syncInfo = fb.sync_status || {};
    const lastSyncStr = syncInfo.last_sync_at ? String(syncInfo.last_sync_at).slice(0, 16).replace("T", " ") : "active";
    $("jenzaSyncSub").textContent = `${fmtInt(fb.total)} total (${fmtInt(fb.local_submitted)} local + ${fmtInt(fb.jenzareviews_synced)} Jenza) · Sync: ${lastSyncStr}`;
    const ratings = fb.rating_distribution || [];
    renderChart("chartRatingDist", {
      type: "bar",
      data: {
        labels: ratings.map((r) => `${r.stars} ★`),
        datasets: [
          {
            label: "Reviews",
            data: ratings.map((r) => r.count),
            backgroundColor: [
              "rgba(248, 113, 113, 0.72)",
              "rgba(251, 146, 60, 0.72)",
              "rgba(251, 191, 36, 0.72)",
              "rgba(56, 189, 248, 0.72)",
              "rgba(52, 211, 153, 0.78)",
            ],
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true } },
      },
    });

    // Top Downloaded Syllabuses
    const topSyl = syl.top_downloaded || [];
    $("topSyllabusesTable").querySelector("tbody").innerHTML = topSyl.length
      ? topSyl
          .map(
            (s) => `
          <tr>
            <td><strong>${escapeHtml(s.code)}</strong><span class="table-sub">${escapeHtml(s.name)}</span></td>
            <td>${escapeHtml([s.instructor, s.term].filter(Boolean).join(" · ") || "—")}</td>
            <td class="num">${fmtInt(s.downloads)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="3">No syllabuses uploaded yet.</td></tr>`;

    // Most Used Features (clean labels, top 10)
    const topEvents = (an.top_events || []).slice(0, 10);
    $("topEventsTable").querySelector("tbody").innerHTML = topEvents.length
      ? topEvents
          .map(
            (ev) => `
          <tr>
            <td>${escapeHtml(prettyEventName(ev.event))}</td>
            <td class="num">${fmtInt(ev.count)}</td>
            <td class="num">${fmtInt(ev.count_24h)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="3">No tracked web events yet.</td></tr>`;

    // Expandable Searches
    const topSearches = (an.top_searches || []).slice(0, 10);
    $("topSearchesTable").querySelector("tbody").innerHTML = topSearches.length
      ? topSearches
          .map(
            (s) => `
          <tr>
            <td>${escapeHtml(prettyEventName(s.category))}</td>
            <td>${escapeHtml(s.query)}</td>
            <td class="num">${fmtInt(s.count)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="3">No search queries recorded yet.</td></tr>`;
  }

  // =========================================================================
  // TAB 2B: SCHEDULER & TRACKERS (Course Scheduler, GPA & GenEd Trackers)
  // =========================================================================
  function renderAcademicTab(data) {
    const mods = (data.website && data.website.modules) || {};
    const sched = mods.scheduler || {};
    const trk = mods.trackers || {};
    const byArea = trk.gened_by_area || {};
    const byStatus = trk.gened_by_status || {};

    const aiRatio =
      (trk.gpa_courses_total || 0) > 0
        ? Math.round(((trk.gpa_ai_parsed_courses || 0) * 100) / trk.gpa_courses_total)
        : 0;
    const gradedRatio =
      (trk.gpa_assignments_total || 0) > 0
        ? Math.round(((trk.gpa_assignments_graded || 0) * 100) / trk.gpa_assignments_total)
        : 0;

    const cards = [
      {
        accent: "accent-ice",
        title: "Scheduler Adoption",
        badge: `${fmtInt(sched.visits_total)} visits (${fmtInt(sched.visits_24h)} 24h)`,
        badgeCls: "pill-ice",
        value: fmtInt(sched.active_builders),
        unit: `active builders (${fmtInt(sched.users_with_schedule)} saved)`,
        meta: [
          ["Non-empty plans", fmtInt(sched.total_plans)],
          ["Avg courses/plan", fmtNum(sched.avg_courses_per_plan, 1)],
          ["Multi-plan users", fmtInt(sched.multi_plan_users)],
        ],
      },
      {
        accent: "accent-violet",
        title: "Course Picks & Custom Blocks",
        badge: `${fmtInt(sched.users_with_custom_blocks)} custom users`,
        badgeCls: "pill-muted",
        value: fmtInt(sched.total_course_picks),
        unit: "course slots planned",
        meta: [
          ["Personal blocks", fmtInt(sched.custom_blocks_total)],
          ["Catalog total", fmtInt(sched.sonis_courses)],
        ],
      },
      {
        accent: "accent-amber",
        title: `Live Sonis Seats (${sched.active_semester || "Current"})`,
        badge: `${fmtNum(sched.avg_fill_rate_pct, 1)}% avg fill`,
        badgeCls: "pill-amber",
        value: fmtInt(sched.full_sections),
        unit: `full / ${fmtInt(sched.open_sections)} open`,
        meta: [
          ["Active sections", fmtInt(sched.active_sem_sections)],
          ["Total waitlisted", fmtInt(sched.total_waitlisted)],
        ],
      },
      {
        accent: "accent-emerald",
        title: "GPA Tracker Usage",
        badge: `${aiRatio}% AI-scanned`,
        badgeCls: "pill-emerald",
        value: fmtInt(trk.gpa_courses_total),
        unit: `courses (${fmtInt(trk.gpa_unique_users)} users)`,
        meta: [
          ["Avg courses/user", fmtNum(trk.gpa_avg_courses_per_user, 1)],
          ["Avg target grade", trk.gpa_avg_target_percent ? `${fmtNum(trk.gpa_avg_target_percent, 1)}%` : "—"],
          ["Added 30d", `+${fmtInt(trk.gpa_courses_30d)}`],
        ],
      },
      {
        accent: "accent-ice",
        title: "Assignments & Syllabus Cache",
        badge: `${gradedRatio}% scored`,
        badgeCls: "pill-ice",
        value: fmtInt(trk.gpa_assignments_total),
        unit: "graded items tracked",
        meta: [
          ["Scores entered", fmtInt(trk.gpa_assignments_graded)],
          ["AI / Manual", `${fmtInt(trk.gpa_ai_parsed_courses)} / ${fmtInt(trk.gpa_manual_courses)}`],
          ["Cached syllabuses", fmtInt(trk.gpa_cached_syllabuses)],
        ],
      },
      {
        accent: "accent-violet",
        title: "GenEd Tracker Progress",
        badge: `${fmtInt(trk.visits_total)} tracker visits`,
        badgeCls: "pill-muted",
        value: fmtInt(trk.gened_users),
        unit: `students (${fmtInt(trk.gened_breadth_total)} courses)`,
        meta: [
          ["Majors set", fmtInt(trk.gened_users_with_major)],
          ["Foundations active", fmtInt(trk.gened_foundations_users)],
          ["GenEd catalog", fmtInt(trk.gened_catalog_courses)],
        ],
      },
    ];

    $("academicKpiGrid").innerHTML = cards.map(kpiCardHtml).join("");

    // 1. Most Scheduled Courses Table
    const topSched = sched.top_scheduled_courses || [];
    $("schedTopCoursesSub").textContent = topSched.length
      ? `Top sections across ${fmtInt(sched.active_builders)} active schedules (${sched.active_semester || "Sonis"})`
      : "No courses added to schedules yet";
    $("topScheduledCoursesTable").querySelector("tbody").innerHTML = topSched.length
      ? topSched
          .map((c) => {
            const seatStr =
              c.seats_total != null && c.seats_taken != null
                ? `${c.seats_taken}/${c.seats_total}${c.seats_waiting > 0 ? ` (+${c.seats_waiting}w)` : ""}`
                : "—";
            return `
              <tr>
                <td><strong>${escapeHtml(c.code)}</strong><span class="table-sub">${escapeHtml(c.title)}${c.instructor ? ` · ${escapeHtml(c.instructor)}` : ""}</span></td>
                <td class="num">${escapeHtml(seatStr)}</td>
                <td class="num">${fmtInt(c.picks)}</td>
              </tr>`;
          })
          .join("")
      : `<tr><td colspan="3">No scheduled courses saved yet.</td></tr>`;

    // 2. GenEd Breadth Areas & Completion Status Chart
    $("genedAreasSub").textContent = `${fmtInt(trk.gened_breadth_total)} total breadth courses logged (${fmtInt(byStatus.completed)} completed, ${fmtInt(byStatus.in_progress)} in progress, ${fmtInt(byStatus.planned)} planned)`;
    renderChart("chartGenedBreakdown", {
      type: "bar",
      data: {
        labels: ["AH Area", "SS Area", "QS Area", "Completed", "In Progress", "Planned"],
        datasets: [
          {
            label: "Courses",
            data: [
              byArea.AH || 0,
              byArea.SS || 0,
              byArea.QS || 0,
              byStatus.completed || 0,
              byStatus.in_progress || 0,
              byStatus.planned || 0,
            ],
            backgroundColor: [
              "rgba(244, 114, 182, 0.72)",
              "rgba(56, 189, 248, 0.72)",
              "rgba(167, 139, 250, 0.72)",
              "rgba(52, 211, 153, 0.75)",
              "rgba(251, 191, 36, 0.72)",
              "rgba(148, 163, 184, 0.62)",
            ],
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // 3. GenEd Majors Chart
    const majors = trk.top_majors || [];
    renderChart("chartGenedMajors", {
      type: "bar",
      data: {
        labels: majors.length ? majors.map((m) => m.major) : ["No majors selected yet"],
        datasets: [
          {
            label: "Students",
            data: majors.length ? majors.map((m) => m.count) : [0],
            backgroundColor: "rgba(56, 189, 248, 0.72)",
            borderRadius: 6,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // 4. Most Tracked GenEd Courses Table
    const topGened = trk.gened_top_courses || [];
    $("topGenedCoursesTable").querySelector("tbody").innerHTML = topGened.length
      ? topGened
          .map(
            (g) => `
          <tr>
            <td><strong>${escapeHtml(g.code)}</strong><span class="table-sub">${escapeHtml(g.title)}</span></td>
            <td><span class="pill pill-ice">${escapeHtml(g.area)}</span></td>
            <td class="num">${fmtInt(g.count)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="3">No GenEd courses tracked yet.</td></tr>`;
  }

  // =========================================================================
  // TAB 3: ANONYMOUS BOT
  // =========================================================================
  function renderBotTab(data) {
    const adv = data.anonymous_chat_advanced || {};
    const w24 = adv.window_24h || {};
    const w30 = adv.window_30d || {};
    const wAll = adv.window_all_time || {};
    const peaks = adv.peak_hours || {};
    const bot = data.bot_overview || {};
    const bf = data.bot_features || {};
    const gc = bf.group_chats || {};
    const vm = bf.vibe_and_modes || {};
    const ap = (data.website && data.website.modules && data.website.modules.anonymous_posts) || {};

    const wCur = anonWindow === "24h" ? w24 : w30;
    const wLbl = anonWindow === "24h" ? "24h" : "30d";

    const cards = [
      {
        accent: "accent-ice",
        title: `1-on-1 Chats (${wLbl})`,
        badge: `${fmtNum(wCur.engagement_rate, 0)}% engaged`,
        badgeCls: "pill-ice",
        value: fmtInt(wCur.initiated),
        unit: `of ${fmtInt(wAll.initiated)} all-time`,
        meta: [
          ["Median length", fmtDuration(wCur.engaged_duration_median_sec)],
          ["Msgs relayed", fmtInt(wCur.messages_total)],
        ],
      },
      {
        accent: "accent-amber",
        title: `Concurrency (${wLbl})`,
        badge: `Peak ${peaks.most_active_init_window || "—"}`,
        badgeCls: "pill-amber",
        value: fmtNum(wCur.concurrent_mean, 1),
        unit: `mean · ${fmtNum(wCur.concurrent_median, 1)} med`,
        meta: [
          ["Peak concurrent", fmtInt(wCur.concurrent_peak)],
          ["All-time peak", fmtInt(wAll.concurrent_peak)],
        ],
      },
      {
        accent: "accent-violet",
        title: "Anonymous Group Chats",
        badge: `${fmtInt(gc.active)} live rooms`,
        badgeCls: "pill-muted",
        value: fmtInt(gc.active_members),
        unit: "active members",
        meta: [
          ["Total rooms", fmtInt(gc.total)],
          ["Msgs (24h)", `${fmtInt(gc.total_messages)} (${fmtInt(gc.messages_24h)})`],
          ["Polls", fmtInt(gc.polls_total)],
        ],
      },
      {
        accent: "accent-emerald",
        title: "Vibe & Matchmaking",
        badge: `${fmtInt(bot.searching_users)} searching now`,
        badgeCls: "pill-emerald",
        value: fmtInt(vm.mbti_completed),
        unit: "MBTI vibes",
        meta: [
          ["Interests set", fmtInt(vm.interests_completed)],
          ["Romance queue", fmtInt((vm.searching_by_mode || {}).romance || 0)],
        ],
      },
      {
        accent: "accent-ice",
        title: "Anon Wall & Web/Tor Drop",
        badge: ap.drop_queue_pending > 0 ? `${fmtInt(ap.drop_queue_pending)} queued` : "Live",
        badgeCls: ap.drop_queue_pending > 0 ? "pill-amber" : "pill-emerald",
        value: fmtInt(ap.visible),
        unit: "published posts",
        meta: [
          ["Telegram / Drop", `${fmtInt(ap.from_telegram)} / ${fmtInt(ap.from_web_drop)}`],
          ["Comments / Reacts", `${fmtInt(ap.total_comments)} / ${fmtInt(ap.total_reactions)}`],
        ],
      },
      {
        accent: "accent-muted",
        title: "Secret Inbox & Invites",
        badge: `${fmtNum(bot.inbox_reply_rate, 0)}% replied`,
        badgeCls: "pill-muted",
        value: fmtInt(bot.total_inbox_messages),
        unit: "inbox msgs",
        meta: [
          ["Active links", fmtInt(bot.active_inboxes_count)],
          ["Invites used", `${fmtInt(bot.used_chat_invites)} / ${fmtInt(bot.total_chat_invites)}`],
        ],
      },
    ];

    $("botFeatureGrid").innerHTML = cards.map(kpiCardHtml).join("");

    // Trend Chart (switches cleanly between 24h & 30d)
    if (anonWindow === "24h") {
      const curve = adv.concurrency_24h_curve || [];
      $("concTrendTitle").textContent = "24h Active Concurrency (AMT)";
      $("concTrendSub").textContent = `Mean ${fmtNum(w24.concurrent_mean, 1)} · Median ${fmtNum(w24.concurrent_median, 1)} · Peak ${fmtInt(w24.concurrent_peak)}`;
      renderChart("chartAnonConcOrDaily", {
        type: "line",
        data: {
          labels: curve.map((p) => p.label),
          datasets: [
            {
              label: "Active Sessions",
              data: curve.map((p) => p.active_sessions),
              borderColor: "#38bdf8",
              backgroundColor: "rgba(56, 189, 248, 0.16)",
              borderWidth: 2,
              pointRadius: 0,
              fill: true,
              tension: 0.28,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          scales: { x: { ticks: { maxTicksLimit: 10 } }, y: { beginAtZero: true } },
        },
      });
    } else {
      const daily = adv.daily_series_30d || [];
      $("concTrendTitle").textContent = "30-Day Chats Started & Daily Peak";
      $("concTrendSub").textContent = `Daily avg ${fmtNum(w30.chats_initiated_daily_mean, 1)} chats/day · Peak concurrent ${fmtInt(w30.concurrent_peak)}`;
      renderChart("chartAnonConcOrDaily", {
        type: "bar",
        data: {
          labels: daily.map((d) => d.label),
          datasets: [
            {
              type: "bar",
              label: "Chats Started",
              data: daily.map((d) => d.chats_initiated),
              backgroundColor: "rgba(56, 189, 248, 0.55)",
              borderRadius: 4,
              yAxisID: "y",
            },
            {
              type: "line",
              label: "Peak Concurrent",
              data: daily.map((d) => d.concurrent_peak),
              borderColor: "#fbbf24",
              borderWidth: 2,
              pointRadius: 2,
              tension: 0.25,
              yAxisID: "y1",
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          scales: {
            x: { ticks: { maxTicksLimit: 9 } },
            y: { beginAtZero: true, position: "left" },
            y1: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false } },
          },
        },
      });
    }

    // Peak Hours Profile
    const profile = adv.hourly_profile || [];
    $("peakHoursBadges").innerHTML = `
      <span class="pill pill-ice">Peak: ${escapeHtml(peaks.most_active_init_window || "—")}</span>
    `;
    renderChart("chartHourlyProfile", {
      type: "bar",
      data: {
        labels: profile.map((h) => h.label),
        datasets: [
          {
            type: "bar",
            label: "Chats (30d)",
            data: profile.map((h) => h.initiated_30d),
            backgroundColor: "rgba(56, 189, 248, 0.52)",
            borderRadius: 4,
            yAxisID: "y",
          },
          {
            type: "line",
            label: "Avg Concurrent",
            data: profile.map((h) => h.avg_concurrent_30d),
            borderColor: "#34d399",
            borderWidth: 2,
            pointRadius: 2,
            tension: 0.3,
            yAxisID: "y1",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { ticks: { maxTicksLimit: 12 } },
          y: { beginAtZero: true, position: "left" },
          y1: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false } },
        },
      },
    });

    // Group Chat Categories
    const cats = gc.by_category || [];
    $("groupCatSub").textContent = `${fmtInt(gc.total)} total rooms (${fmtInt(gc.active)} active) · ${fmtInt(gc.poll_votes_total)} poll votes`;
    renderChart("chartGroupCategories", {
      type: "bar",
      data: {
        labels: cats.length ? cats.map((c) => c.label) : ["No group rooms yet"],
        datasets: [
          {
            label: "Rooms",
            data: cats.length ? cats.map((c) => c.count) : [0],
            backgroundColor: "rgba(167, 139, 250, 0.72)",
            borderRadius: 6,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // Matchmaking Modes
    const modeEntries = Object.entries(vm.users_by_mode || {}).sort((a, b) => b[1] - a[1]);
    $("modesSub").textContent = `${fmtInt(vm.mbti_completed)} MBTI profiles · ${fmtInt(vm.interests_completed)} with interests`;
    renderChart("chartSearchModes", {
      type: "bar",
      data: {
        labels: modeEntries.length ? modeEntries.map(([k]) => MODE_LABELS[k] || k) : ["No mode data"],
        datasets: [
          {
            label: "Users",
            data: modeEntries.length ? modeEntries.map(([, v]) => v) : [0],
            backgroundColor: [
              "rgba(244, 114, 182, 0.72)",
              "rgba(52, 211, 153, 0.72)",
              "rgba(251, 191, 36, 0.72)",
              "rgba(56, 189, 248, 0.72)",
              "rgba(167, 139, 250, 0.72)",
            ],
            borderRadius: 6,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // Deep-dive comparison table & heatmap (inside collapsible <details>)
    const compRows = [
      ["Concurrency Mean / Median", `${fmtNum(w24.concurrent_mean, 2)} / ${fmtNum(w24.concurrent_median, 1)}`, `${fmtNum(w30.concurrent_mean, 2)} / ${fmtNum(w30.concurrent_median, 1)}`, `${fmtNum(wAll.concurrent_mean, 2)} / ${fmtNum(wAll.concurrent_median, 1)}`],
      ["Peak Concurrent Chats", fmtInt(w24.concurrent_peak), fmtInt(w30.concurrent_peak), fmtInt(wAll.concurrent_peak)],
      ["Chats Initiated", fmtInt(w24.initiated), fmtInt(w30.initiated), fmtInt(wAll.initiated)],
      ["Engaged Rate (>0 msgs)", `${fmtNum(w24.engagement_rate, 1)}%`, `${fmtNum(w30.engagement_rate, 1)}%`, `${fmtNum(wAll.engagement_rate, 1)}%`],
      ["Messages / Chat (Mean / Med)", `${fmtNum(w24.messages_mean, 1)} / ${fmtNum(w24.messages_median, 0)}`, `${fmtNum(w30.messages_mean, 1)} / ${fmtNum(w30.messages_median, 0)}`, `${fmtNum(wAll.messages_mean, 1)} / ${fmtNum(wAll.messages_median, 0)}`],
      ["Median Engaged Duration", fmtDuration(w24.engaged_duration_median_sec), fmtDuration(w30.engaged_duration_median_sec), fmtDuration(wAll.engaged_duration_median_sec)],
    ];
    $("anonComparisonTable").querySelector("tbody").innerHTML = compRows
      .map(
        (r) => `
      <tr>
        <td>${escapeHtml(r[0])}</td>
        <td class="num">${escapeHtml(r[1])}</td>
        <td class="num">${escapeHtml(r[2])}</td>
        <td class="num">${escapeHtml(r[3])}</td>
      </tr>`
      )
      .join("");

    renderHeatmap(adv);
  }

  function renderHeatmap(adv) {
    const hm = adv.heatmap_7x24 || {};
    const days = hm.days || [];
    const hours = hm.hours || [];
    const matrix = hm.matrix || [];

    let maxVal = 0;
    for (const row of matrix) {
      for (const v of row) {
        if (v > maxVal) maxVal = v;
      }
    }

    let html = `<div class="hm-grid"><div></div>`;
    for (const h of hours) {
      html += `<div class="hm-hour-hdr">${escapeHtml(h)}</div>`;
    }
    days.forEach((day, dIdx) => {
      html += `<div class="hm-day-label">${escapeHtml(day)}</div>`;
      const row = matrix[dIdx] || [];
      hours.forEach((h, hIdx) => {
        const val = Number(row[hIdx] ?? 0);
        const ratio = maxVal > 0 ? val / maxVal : 0;
        let bg = "rgba(15, 23, 42, 0.72)";
        let color = "#64748b";
        if (val > 0) {
          if (ratio >= 0.8) {
            bg = "rgba(52, 211, 153, 0.75)";
            color = "#03150e";
          } else if (ratio >= 0.45) {
            bg = "rgba(56, 189, 248, 0.68)";
            color = "#f8fafc";
          } else {
            bg = `rgba(2, 132, 199, ${(0.18 + ratio * 0.42).toFixed(2)})`;
            color = "#e0f2fe";
          }
        }
        html += `<div class="hm-cell" style="background:${bg};color:${color}" title="${escapeHtml(`${day} ${h}:00 AMT · ${val} chats`)}">${val > 0 ? val : ""}</div>`;
      });
    });
    html += `</div>`;
    $("heatmapContainer").innerHTML = html;
  }

  // =========================================================================
  // TAB 4: AI ASSISTANT
  // =========================================================================
  function renderAiTab(data) {
    const ai = data.ai_assistant || {};

    const cards = [
      {
        accent: "accent-violet",
        title: "Total Prompts",
        badge: `${fmtInt(ai.prompts_24h)} today`,
        badgeCls: "pill-ice",
        value: fmtInt(ai.total_prompts),
        unit: `${fmtInt(ai.prompts_30d)} in 30d`,
      },
      {
        accent: "accent-ice",
        title: "Chat Sessions",
        badge: `${fmtNum(ai.mean_prompts_per_session, 1)} avg turns`,
        badgeCls: "pill-muted",
        value: fmtInt(ai.unique_sessions_total),
        unit: `${fmtInt(ai.unique_signed_in_users)} users`,
      },
      {
        accent: "accent-emerald",
        title: "Gemini Reliability",
        badge: `${fmtInt(ai.fallback_count)} fallback`,
        badgeCls: "pill-emerald",
        value: `${fmtNum(ai.gemini_success_rate, 1)}%`,
        unit: "success",
      },
      {
        accent: "accent-amber",
        title: "Median Latency",
        badge: `${fmtNum(ai.mean_sources_per_prompt, 1)} sources`,
        badgeCls: "pill-amber",
        value: `${fmtNum(ai.median_latency_ms, 0)} ms`,
        unit: `mean ${fmtNum(ai.mean_latency_ms, 0)} ms`,
      },
    ];
    $("aiKpiStrip").innerHTML = cards.map(kpiCardHtml).join("");

    const daily = ai.daily_series_30d || [];
    renderChart("chartAiDaily30d", {
      type: "bar",
      data: {
        labels: daily.map((d) => d.label),
        datasets: [
          {
            type: "bar",
            label: "Prompts",
            data: daily.map((d) => d.prompts),
            backgroundColor: "rgba(167, 139, 250, 0.6)",
            borderRadius: 4,
          },
          {
            type: "line",
            label: "Sessions",
            data: daily.map((d) => d.sessions),
            borderColor: "#38bdf8",
            borderWidth: 2,
            pointRadius: 2,
            tension: 0.3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        scales: { x: { ticks: { maxTicksLimit: 9 } }, y: { beginAtZero: true } },
      },
    });

    const tools = ai.tool_breakdown || [];
    renderChart("chartAiTools", {
      type: "bar",
      data: {
        labels: tools.map((t) => t.label),
        datasets: [
          {
            label: "Calls",
            data: tools.map((t) => t.count),
            backgroundColor: [
              "rgba(56, 189, 248, 0.7)",
              "rgba(52, 211, 153, 0.7)",
              "rgba(167, 139, 250, 0.7)",
              "rgba(251, 191, 36, 0.7)",
              "rgba(244, 114, 182, 0.7)",
              "rgba(96, 165, 250, 0.7)",
            ],
            borderRadius: 6,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true } },
      },
    });

    // Optional deep-dive charts
    const depth = ai.prompt_depth_distribution || [];
    renderChart("chartAiDepth", {
      type: "bar",
      data: {
        labels: depth.map((d) => d.label),
        datasets: [
          {
            label: "Prompts at Turn #",
            data: depth.map((d) => d.count),
            backgroundColor: "rgba(56, 189, 248, 0.65)",
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true } },
      },
    });

    const hourly = ai.hourly_30d || [];
    renderChart("chartAiHourly", {
      type: "line",
      data: {
        labels: hourly.map((h) => h.label),
        datasets: [
          {
            label: "Prompts (30d)",
            data: hourly.map((h) => h.prompts_30d),
            borderColor: "#a78bfa",
            backgroundColor: "rgba(167, 139, 250, 0.14)",
            borderWidth: 2,
            fill: true,
            tension: 0.3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: { x: { ticks: { maxTicksLimit: 12 } }, y: { beginAtZero: true } },
      },
    });
  }

  // =========================================================================
  // TAB 5: SAFETY & USERS
  // =========================================================================
  function renderSafetyTab(data) {
    const bot = data.bot_overview || {};
    const web = data.website || {};
    const users = web.users || {};
    const mods = web.modules || {};
    const fb = mods.feedbacks || {};
    const ap = mods.anonymous_posts || {};

    const pendingTotal = (fb.pending_moderation || 0) + (bot.pending_reports || 0) + (bot.pending_suggestions || 0);
    const totalVotes = (bot.likes_count || 0) + (bot.dislikes_count || 0);
    const likePct = totalVotes > 0 ? ((bot.likes_count || 0) * 100) / totalVotes : 0;

    const cards = [
      {
        accent: pendingTotal > 0 ? "accent-rose" : "accent-emerald",
        title: "Moderation Queue",
        badge: pendingTotal > 0 ? "Action needed" : "All clear",
        badgeCls: pendingTotal > 0 ? "pill-rose" : "pill-emerald",
        value: fmtInt(pendingTotal),
        unit: "pending items",
        meta: [
          ["Feedback holds", fmtInt(fb.pending_moderation)],
          ["Bot reports", fmtInt(bot.pending_reports)],
          ["Suggestions", fmtInt(bot.pending_suggestions)],
        ],
      },
      {
        accent: "accent-emerald",
        title: "Verification Health",
        badge: `${fmtInt(users.students)} @edu web`,
        badgeCls: "pill-emerald",
        value: fmtInt(bot.total_verified),
        unit: "verified bot users",
        meta: [
          ["Students / Alumni", `${fmtInt(bot.verified_students)} / ${fmtInt(bot.verified_alumni)}`],
          ["Unverified", fmtInt(bot.unverified_count)],
        ],
      },
      {
        accent: "accent-rose",
        title: "Blocks & Hidden Posts",
        badge: `${fmtInt(bot.banned_count)} banned`,
        badgeCls: "pill-rose",
        value: fmtInt(bot.blocked_bot_users),
        unit: "bot blocked",
        meta: [
          ["Hidden posts", fmtInt(ap.hidden)],
          ["Post reports", fmtInt(ap.community_reports)],
        ],
      },
      {
        accent: "accent-ice",
        title: "Partner Karma",
        badge: `${fmtNum(likePct, 0)}% positive`,
        badgeCls: "pill-ice",
        value: fmtInt(bot.likes_count),
        unit: `likes · ${fmtInt(bot.dislikes_count)} dislikes`,
        meta: [
          ["Spam flags", fmtInt(bot.spam_count)],
          ["Not-AUA flags", fmtInt(bot.not_aua_count)],
        ],
      },
    ];
    $("safetyKpiGrid").innerHTML = cards.map(kpiCardHtml).join("");

    renderChart("chartBotVerification", {
      type: "bar",
      data: {
        labels: [
          "Verified Students",
          "Verified Alumni",
          "Gender Verified",
          "Unverified",
          "Male",
          "Female",
          "Bot Blocked",
        ],
        datasets: [
          {
            label: "Users",
            data: [
              bot.verified_students || 0,
              bot.verified_alumni || 0,
              bot.gender_verified || 0,
              bot.unverified_count || 0,
              bot.male_count || 0,
              bot.female_count || 0,
              bot.blocked_bot_users || 0,
            ],
            backgroundColor: [
              "rgba(52, 211, 153, 0.72)",
              "rgba(56, 189, 248, 0.72)",
              "rgba(125, 211, 252, 0.72)",
              "rgba(251, 191, 36, 0.68)",
              "rgba(96, 165, 250, 0.7)",
              "rgba(244, 114, 182, 0.7)",
              "rgba(248, 113, 113, 0.72)",
            ],
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true } },
      },
    });

    const topTargets = fb.top_targets || [];
    $("topTargetsTable").querySelector("tbody").innerHTML = topTargets.length
      ? topTargets
          .map(
            (t) => `
          <tr>
            <td>${escapeHtml(t.name)}</td>
            <td class="num">${fmtInt(t.count)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="2">No reviews yet.</td></tr>`;
  }

  // =========================================================================
  // TAB ROUTING & DATA LIFECYCLE
  // =========================================================================
  function switchTab(tabName, updateHash = true) {
    if (!VALID_TABS.includes(tabName)) tabName = "overview";
    activeTab = tabName;

    document.querySelectorAll(".stata-tab").forEach((btn) => {
      const isAct = btn.dataset.tab === tabName;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", isAct ? "true" : "false");
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === `tab-${tabName}`);
    });

    if (updateHash && window.location.hash !== `#${tabName}`) {
      history.replaceState(null, "", `#${tabName}`);
    }

    if (dashboardPayload) {
      renderActiveTab(dashboardPayload);
    }
  }

  function renderActiveTab(data) {
    if (activeTab === "overview") renderOverviewTab(data);
    else if (activeTab === "hub") renderHubTab(data);
    else if (activeTab === "academic") renderAcademicTab(data);
    else if (activeTab === "bot") renderBotTab(data);
    else if (activeTab === "ai") renderAiTab(data);
    else if (activeTab === "safety") renderSafetyTab(data);
  }

  function renderHeaderAndActive(data) {
    dashboardPayload = data;
    $("lastUpdatedAmt").textContent = data.generated_at_amt || data.generated_at || "—";
    $("tzPill").textContent = data.timezone || "Asia/Yerevan";
    $("loadingBanner").classList.add("hidden");
    $("errorBanner").classList.add("hidden");

    // Always keep safety tab badge updated even when viewing another tab
    const fb = (data.website && data.website.modules && data.website.modules.feedbacks) || {};
    const bot = data.bot_overview || {};
    const totalAlerts = (fb.pending_moderation || 0) + (bot.pending_reports || 0) + (bot.pending_suggestions || 0);
    const alertDot = $("safetyAlertDot");
    if (alertDot) {
      alertDot.textContent = fmtInt(totalAlerts);
      alertDot.classList.toggle("hidden", totalAlerts <= 0);
    }

    renderActiveTab(data);
  }

  async function fetchStata() {
    try {
      const headers = {};
      const token = localStorage.getItem("aua_hub_token");
      if (token) headers.Authorization = "Bearer " + token;

      const res = await fetch("/api/admin/stata", {
        headers,
        credentials: "same-origin",
      });
      if (res.status === 401 || res.status === 403) {
        window.location.reload();
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderHeaderAndActive(data);
    } catch (err) {
      $("loadingBanner").classList.add("hidden");
      const errEl = $("errorBanner");
      errEl.textContent = `Could not load analytics: ${err.message || err}`;
      errEl.classList.remove("hidden");
    }
  }

  function setupEvents() {
    $("stataTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".stata-tab");
      if (btn && btn.dataset.tab) switchTab(btn.dataset.tab);
    });

    $("actionNeededBar").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-goto-tab]");
      if (btn && btn.dataset.gotoTab) switchTab(btn.dataset.gotoTab);
    });

    $("anonWindowSwitch").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn || !btn.dataset.window) return;
      anonWindow = btn.dataset.window;
      $("anonWindowSwitch").querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      if (dashboardPayload && activeTab === "bot") {
        renderBotTab(dashboardPayload);
      }
    });

    // Resize charts inside <details> when user opens them
    ["aiDeepDetails", "anonDeepDetails"].forEach((id) => {
      const el = $(id);
      if (el) {
        el.addEventListener("toggle", () => {
          if (el.open && dashboardPayload) {
            renderActiveTab(dashboardPayload);
          }
        });
      }
    });

    $("refreshBtn").addEventListener("click", fetchStata);

    $("exportJsonBtn").addEventListener("click", () => {
      if (!dashboardPayload) return;
      const blob = new Blob([JSON.stringify(dashboardPayload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `aua_hub_stata_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });

    $("logoutBtn").addEventListener("click", async () => {
      try {
        localStorage.removeItem("aua_hub_token");
        await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
      } catch (_) {}
      window.location.href = "/stata";
    });

    const toggle = $("autoRefreshToggle");
    const syncTimer = () => {
      if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
      }
      if (toggle.checked) {
        autoTimer = setInterval(fetchStata, 30000);
      }
    };
    toggle.addEventListener("change", syncTimer);
    syncTimer();

    window.addEventListener("hashchange", () => {
      const h = (window.location.hash || "").replace(/^#/, "").trim();
      if (VALID_TABS.includes(h) && h !== activeTab) switchTab(h, false);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    initChartDefaults();
    setupEvents();
    const initialHash = (window.location.hash || "").replace(/^#/, "").trim();
    if (VALID_TABS.includes(initialHash)) {
      switchTab(initialHash, false);
    }
    fetchStata();
  });
})();
