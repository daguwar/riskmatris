import { dom } from "./dom.js";
import { getLang, has, t } from "./i18n.js";
import { exportSummaryMatrixAsPng } from "./export-png.js";
import { renderAdminVotingControls, renderVotingControls } from "./render/voting.js";
import { state } from "./state.js";
import {
  copyTextToClipboard,
  getAdminToken,
  getClientId,
  normalizeSessionId,
  readRecentSessions,
  saveRecentSession,
  writeRecentSessions,
} from "./utils.js";
import {
  closeQrModal,
  handleSessionState,
  openQrModal,
  switchPresentSub,
  switchView,
  updateShareUrlAndQr,
} from "./views.js";
import { connectWebSocket, sendWsAction } from "./ws.js";

/** Reads a FastAPI error detail ("detail") from a failed response, with fallback. */
async function readErrorDetail(res, fallback) {
  try {
    const data = await res.json();
    if (data && typeof data.detail === "string" && data.detail) {
      // The server sends error codes – translate them; pass through anything else
      const key = `server.${data.detail}`;
      return has(key) ? t(key) : data.detail;
    }
  } catch (_) {}
  return `${fallback} (HTTP ${res.status})`;
}

// Turn the chip red when less than 6 h of server-side lifetime remains, so the
// admin remembers to export/snapshot the session before it is auto-deleted
const RECENT_WARNING_SECONDS = 6 * 3600;

function formatRemaining(expiresAt) {
  const s = Math.max(0, expiresAt - Date.now() / 1000);
  // Show "H h M min" (floor – no rounding, so 5 min left never reads as "1 h")
  // and minutes-only below one hour
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  if (hours >= 1) return t("join.recentLeftHM", { hours, minutes });
  return t("join.recentLeftMinutes", { minutes: Math.max(1, Math.ceil(s / 60)) });
}

export function renderRecentSessions() {
  try {
    const now = Date.now() / 1000;
    // Drop entries whose server-side expiry has passed; persist the cleanup so
    // dead links disappear instead of lingering until site data is cleared
    const all = readRecentSessions();
    const alive = all.filter((item) => !item.expires_at || item.expires_at > now);
    if (alive.length !== all.length) writeRecentSessions(alive);

    const box = document.getElementById("recentSessionsBox");
    const container = document.getElementById("recentSessionsList");
    if (!alive.length) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    container.innerHTML = "";
    alive.forEach((item) => {
      const safeSessionId = normalizeSessionId(item.session_id);
      if (!safeSessionId) return;
      const a = document.createElement("a");
      a.href = `/s/${encodeURIComponent(safeSessionId)}`;
      a.className = "recent-chip";
      const remaining = item.expires_at ? item.expires_at - now : null;
      if (remaining !== null && remaining < RECENT_WARNING_SECONDS) a.classList.add("recent-warning");
      const label = document.createElement("span");
      label.textContent = `${item.session_id} – ${item.title}${item.is_admin ? " (Admin)" : ""}`;
      a.appendChild(label);
      if (remaining !== null) {
        const exp = document.createElement("span");
        exp.className = "recent-expires";
        exp.textContent = formatRemaining(item.expires_at);
        a.appendChild(exp);
      }
      container.appendChild(a);
    });
  } catch (_) {}
}

/**
 * Validates stored recent sessions against the server: 404 (expired/deleted)
 * drops the entry, 200 refreshes title + expires_at. Runs once on load; the
 * periodic re-render afterwards is purely local (no extra requests).
 */
export async function probeRecentSessions() {
  const list = readRecentSessions();
  if (!list.length) return;
  const results = await Promise.allSettled(
    list.map(async (item) => {
      const res = await fetch(`/api/sessions/${item.session_id}`);
      if (res.status === 404) return null;
      if (!res.ok) return item; // e.g. rate-limited – keep, don't punish
      const data = await res.json();
      return {
        ...item,
        title: data.title || item.title,
        expires_at: typeof data.expires_at === "number" ? data.expires_at : (item.expires_at ?? null),
      };
    })
  );
  const kept = results.map((r) => (r.status === "fulfilled" ? r.value : null)).filter(Boolean);
  writeRecentSessions(kept);
  renderRecentSessions();
}

/** If the URL has ?handover=<token>, exchange it for the admin token (POST body,
 *  never logged) and strip it from the URL. Must run before enterSession(). */
export async function consumeHandoverToken(sid) {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("handover");
  if (!token) return;
  // Always strip the token from the URL (browser history, logs)
  params.delete("handover");
  const qs = params.toString();
  window.history.replaceState({}, "", window.location.pathname + (qs ? `?${qs}` : ""));
  try {
    const res = await fetch(`/api/sessions/${sid}/consume-handover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      alert(await readErrorDetail(res, t("events.errHandoverInvalid")));
      return;
    }
    const data = await res.json();
    localStorage.setItem(`riskmatris_admin_${sid}`, data.admin_token);
  } catch (err) {
    alert(t("events.errFetchAdminRole") + err.message);
  }
}

export async function enterSession(sessionId) {
  state.currentSessionId = sessionId.toUpperCase();
  const adminToken = getAdminToken(state.currentSessionId);
  const clientId = getClientId();

  try {
    const headers = { "Content-Type": "application/json" };
    if (adminToken) {
      headers["X-Admin-Token"] = adminToken;
    }
    const res = await fetch(
      `/api/sessions/${state.currentSessionId}?client_id=${encodeURIComponent(clientId)}`,
      { headers }
    );
    if (!res.ok) {
      if (res.status === 404) {
        alert(t("events.errSessionNotFound", { sid: state.currentSessionId }));
      } else {
        // e.g. 429 rate limited – show the server's message
        alert(await readErrorDetail(res, t("events.errJoinFallback")));
      }
      window.history.pushState({}, "", "/");
      return;
    }
    const initialData = await res.json();
    dom.landingView.classList.add("hidden");
    dom.sessionView.classList.remove("hidden");
    dom.sessionHeaderControls.classList.remove("hidden");
    dom.sessionTitleDisplay.classList.remove("hidden");

    saveRecentSession(state.currentSessionId, initialData.title, initialData.is_admin, initialData.expires_at);
    handleSessionState(initialData);
    updateShareUrlAndQr(initialData.lan_ip);
    connectWebSocket(handleSessionState);
  } catch (err) {
    alert(t("events.errJoinCatch") + err.message);
  }
}

export function bindLandingEvents() {
  const createForm = document.getElementById("createSessionForm");
  createForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("inputSessionTitle").value.trim() || t("default.title");
    const threshold = parseInt(document.getElementById("inputDefaultThreshold").value, 10) || 4;
    const matrixSize = parseInt(document.querySelector('input[name="matrixSize"]:checked')?.value || "4", 10);

    try {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, threshold, matrix_size: matrixSize }),
      });
      if (!res.ok) {
        // e.g. 429 rate limit – show the server's message ("Too many sessions…")
        throw new Error(await readErrorDetail(res, t("events.errCreateFallback")));
      }
      const data = await res.json();
      localStorage.setItem(`riskmatris_admin_${data.session_id}`, data.admin_token);
      saveRecentSession(data.session_id, data.title, true, data.expires_at);
      window.history.pushState({}, "", `/s/${data.session_id}`);
      enterSession(data.session_id);
    } catch (err) {
      alert(t("events.errCreateCatch") + err.message);
    }
  });

  const joinForm = document.getElementById("joinSessionForm");
  joinForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = document.getElementById("inputJoinCode").value.trim().toUpperCase();
    if (!code) return;
    window.history.pushState({}, "", `/s/${code}`);
    enterSession(code);
  });

  // Import a session snapshot (issue #15): creates a NEW session from the file
  dom.importSnapshotForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = dom.inputSnapshotFile.files && dom.inputSnapshotFile.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const includeVotes = dom.inputIncludeVotes.checked;
      const res = await fetch(`/api/sessions/import?include_votes=${includeVotes}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
      });
      if (!res.ok) throw new Error(await readErrorDetail(res, t("events.errImportFallback")));
      const data = await res.json();
      localStorage.setItem(`riskmatris_admin_${data.session_id}`, data.admin_token);
      saveRecentSession(data.session_id, data.title, true, data.expires_at);
      window.history.pushState({}, "", `/s/${data.session_id}`);
      enterSession(data.session_id);
    } catch (err) {
      alert(t("events.errImportCatch") + err.message);
    }
  });
}

/**
 * Info popups (details/summary "i" buttons): Enter/Space toggling is native,
 * but add Escape-to-close and close-on-outside-click for keyboard and pointer
 * users (WCAG 2.1.1 keyboard operability).
 */
export function bindInfoPopups() {
  const closeOpenPopups = (except) => {
    document.querySelectorAll("details.info-popup[open]").forEach((popup) => {
      if (popup !== except) popup.removeAttribute("open");
    });
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeOpenPopups(null);
  });
  document.addEventListener("click", (e) => {
    document.querySelectorAll("details.info-popup[open]").forEach((popup) => {
      if (!popup.contains(e.target)) popup.removeAttribute("open");
    });
  });
}

export function submitVoteIfComplete() {
  if (state.sessionState) {
    const activeRisk =
      state.sessionState.risks.find((r) => r.number === state.sessionState.active_risk_number) ||
      state.sessionState.risks[state.sessionState.risks.length - 1];
    renderVotingControls(activeRisk, Boolean(state.sessionState.my_vote));
  }
  if (state.selectedProb && state.selectedCons) {
    sendWsAction({
      action: "vote",
      probability: state.selectedProb,
      consequence: state.selectedCons,
    });
  }
}

export function submitAdminVoteIfComplete() {
  if (state.sessionState) {
    const activeRisk =
      state.sessionState.risks.find((r) => r.number === state.sessionState.active_risk_number) ||
      state.sessionState.risks[state.sessionState.risks.length - 1];
    renderAdminVotingControls(activeRisk, Boolean(state.sessionState.my_vote));
  }
  if (state.adminSelectedProb && state.adminSelectedCons) {
    sendWsAction({
      action: "vote",
      probability: state.adminSelectedProb,
      consequence: state.adminSelectedCons,
    });
  }
}

export function bindSessionEvents() {
  document.querySelectorAll("#viewSwitcher .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.getAttribute("data-view")));
  });
  document.querySelectorAll("#presentSubTabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchPresentSub(btn.getAttribute("data-subview")));
  });

  // Voting buttons are generated per matrix size (1..N) by renderVoteOptionButtons,
  // so bind via delegation on the group containers instead of per button
  dom.probOptionsGroup.addEventListener("click", (e) => {
    const btn = e.target.closest(".vote-option-btn");
    if (!btn) return;
    state.selectedProb = parseInt(btn.getAttribute("data-prob"), 10);
    submitVoteIfComplete();
  });

  dom.consOptionsGroup.addEventListener("click", (e) => {
    const btn = e.target.closest(".vote-option-btn");
    if (!btn) return;
    state.selectedCons = parseInt(btn.getAttribute("data-cons"), 10);
    submitVoteIfComplete();
  });

  // Admin: toggle own voting
  dom.btnToggleAdminVote.addEventListener("click", () => {
    state.adminWantsToVote = !state.adminWantsToVote;
    if (dom.adminVotePanel) {
      dom.adminVotePanel.classList.toggle("hidden", !state.adminWantsToVote);
    }
    if (state.adminWantsToVote && state.sessionState) {
      const activeRisk =
        state.sessionState.risks.find((r) => r.number === state.sessionState.active_risk_number) ||
        state.sessionState.risks[state.sessionState.risks.length - 1];
      if (dom.adminVotingCardRiskNum) {
        dom.adminVotingCardRiskNum.textContent = `Risk #${activeRisk.number}`;
      }
      renderAdminVotingControls(activeRisk, Boolean(state.sessionState.my_vote));
    }
  });

  // Admin's voting buttons (delegated like the participant ones above)
  if (dom.adminProbOptionsGroup) {
    dom.adminProbOptionsGroup.addEventListener("click", (e) => {
      const btn = e.target.closest(".vote-option-btn");
      if (!btn) return;
      state.adminSelectedProb = parseInt(btn.getAttribute("data-prob"), 10);
      submitAdminVoteIfComplete();
    });
  }

  if (dom.adminConsOptionsGroup) {
    dom.adminConsOptionsGroup.addEventListener("click", (e) => {
      const btn = e.target.closest(".vote-option-btn");
      if (!btn) return;
      state.adminSelectedCons = parseInt(btn.getAttribute("data-cons"), 10);
      submitAdminVoteIfComplete();
    });
  }

  // Admin: change session title (debounced; empty titles are rejected server-side)
  let titleDebounce = null;
  dom.adminTitleInput.addEventListener("input", () => {
    clearTimeout(titleDebounce);
    titleDebounce = setTimeout(() => {
      const title = dom.adminTitleInput.value.trim();
      if (title) {
        sendWsAction({ action: "set_title", title });
      }
    }, 400);
  });

  // Admin: change risk label
  let labelDebounce = null;
  dom.adminRiskLabelInput.addEventListener("input", () => {
    clearTimeout(labelDebounce);
    labelDebounce = setTimeout(() => {
      if (!state.sessionState) return;
      sendWsAction({
        action: "set_label",
        number: state.sessionState.active_risk_number,
        label: dom.adminRiskLabelInput.value,
      });
    }, 300);
  });

  // Admin: change threshold
  dom.adminThresholdInput.addEventListener("change", () => {
    const val = parseInt(dom.adminThresholdInput.value, 10) || 4;
    sendWsAction({ action: "set_threshold", threshold: val });
  });

  // Admin: reveal results now
  dom.btnRevealNow.addEventListener("click", () => {
    sendWsAction({ action: "reveal_now" });
  });

  // Admin: reset votes
  dom.btnResetVotes.addEventListener("click", () => {
    if (confirm(t("events.confirmReset"))) {
      sendWsAction({ action: "reset_votes" });
    }
  });

  // Admin: undo an accidental cell click – placement back to the vote-based
  // suggestion (votes are not touched)
  dom.btnResetPlacement.addEventListener("click", () => {
    sendWsAction({ action: "reset_placement" });
  });

  // Admin: lock the active risk without creating a new one. The button is only
  // visible on a previous risk (see views.js), e.g. after going back to redo
  // the vote; on the newest risk "Lock & next" is the single action.
  dom.btnLockRisk.addEventListener("click", () => {
    sendWsAction({ action: "lock_risk" });
  });

  // Admin: unlock a locked risk (issue #35)
  dom.btnUnlockRisk.addEventListener("click", () => {
    sendWsAction({ action: "unlock_risk" });
  });

  // Admin: delete a risk (issue #34) - requires confirmation
  dom.btnDeleteRisk.addEventListener("click", () => {
    if (confirm(t("events.confirmDelete"))) {
      if (state.sessionState) {
        sendWsAction({
          action: "delete_risk",
          number: state.sessionState.active_risk_number,
        });
      }
    }
  });

  // Admin: save & next risk
  dom.btnSaveAndNext.addEventListener("click", () => {
    sendWsAction({ action: "next_risk", auto_lock: true });
  });

  dom.btnNextRiskSidebar.addEventListener("click", () => {
    sendWsAction({ action: "next_risk", auto_lock: true });
    switchView("voteView");
  });

  // Copy share link
  const btnCopyShareUrl = document.getElementById("btnCopyShareUrl");
  btnCopyShareUrl.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(dom.shareUrlInput.value);
    const old = btnCopyShareUrl.textContent;
    if (ok) {
      btnCopyShareUrl.textContent = t("events.copied");
    } else {
      dom.shareUrlInput.focus();
      dom.shareUrlInput.select();
      btnCopyShareUrl.textContent = t("events.copyFail");
    }
    setTimeout(() => (btnCopyShareUrl.textContent = old), 1500);
  });

  // QR modal: manual open from top bar / share card / presentation view button
  // WCAG 2.1 AA: remember the opener so focus can be restored on close, and
  // move focus into the dialog when it opens.
  let lastFocusedBeforeModal = null;
  const openQrManually = () => {
    state.qrModalFromRemote = false;
    state.showingHandoverQr = false;
    dom.handoverUrlGroup.classList.add("hidden");
    lastFocusedBeforeModal = document.activeElement;
    openQrModal();
    document.getElementById("btnCloseQrModal").focus();
  };
  document.getElementById("btnExpandQr").addEventListener("click", openQrManually);
  // The QR preview is not rendered on the admin view anymore (shown on demand
  // via the modal) – guard in case the element is absent
  const qrPreview = document.getElementById("qrPreviewWrapper");
  if (qrPreview) {
    qrPreview.addEventListener("click", openQrManually);
    qrPreview.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openQrManually();
      }
    });
  }
  document.getElementById("topSessionCodeBox").addEventListener("click", openQrManually);
  document.getElementById("btnPresentQr").addEventListener("click", openQrManually);

  // Escape closes the modal (WCAG 2.1.1 keyboard operability)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dom.qrModal.classList.contains("hidden")) {
      closeQr();
    }
  });

  // WCAG 2.4.11 / 2.1.2: while the modal is open, keep Tab focus inside the
  // dialog (focus trap) so keyboard users never land on content covered by
  // the backdrop.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || dom.qrModal.classList.contains("hidden")) return;
    const focusables = dom.qrModal.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  // Closing the QR modal hides it locally; if it was opened by the remote
  // presentation-QR toggle (admin view), also tell the server so the modal
  // closes in every connected presentation window.
  const closeQr = () => {
    const wasRemote = state.qrModalFromRemote;
    state.qrModalFromRemote = false;
    state.showingHandoverQr = false;
    dom.handoverUrlGroup.classList.add("hidden");
    closeQrModal();
    // WCAG 2.4.3: return focus to the element that opened the dialog
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === "function") {
      lastFocusedBeforeModal.focus();
    }
    lastFocusedBeforeModal = null;
    if (wasRemote && state.sessionState && state.sessionState.qr_visible) {
      sendWsAction({ action: "set_qr_visible", visible: false });
    }
  };
  document.getElementById("btnCloseQrModal").addEventListener("click", closeQr);
  dom.qrModal.addEventListener("click", (e) => {
    if (e.target === dom.qrModal) closeQr();
  });

  // Presentation view: separate projector window (?view=present is
  // presentation-only – no vote/admin tabs, see views.js presentOnly)
  const openPresentWindow = () => {
    window.open(`${window.location.pathname}?view=present`, "_blank", "width=1280,height=860");
  };
  // The "own window" button lives only in the admin view (btnPresentWindowAdmin);
  // inside the presentation view itself it was removed – in a ?view=present
  // projector window it would just open yet another window
  document.getElementById("btnPresentWindowAdmin").addEventListener("click", openPresentWindow);

  document.getElementById("btnApplyCustomUrl").addEventListener("click", () => {
    state.customShareBaseUrl = dom.customBaseUrlInput.value.trim();
    updateShareUrlAndQr(state.sessionState ? state.sessionState.lan_ip : "");
  });

  // Admin: hand over admin rights to another device via a one-time QR code
  dom.btnHandoverAdmin.addEventListener("click", async () => {
    if (!state.currentSessionId) return;
    try {
      const res = await fetch(`/api/sessions/${state.currentSessionId}/admin-handover`, {
        method: "POST",
        headers: { "X-Admin-Token": getAdminToken(state.currentSessionId) },
      });
      if (!res.ok) throw new Error(await readErrorDetail(res, t("events.errHandoverCreate")));
      const data = await res.json();
      const handoverUrl = `${window.location.origin}/s/${state.currentSessionId}?handover=${encodeURIComponent(data.ticket)}`;
      const qrEndpoint = `/api/sessions/${state.currentSessionId}/qr.svg?url=${encodeURIComponent(handoverUrl)}`;
      state.showingHandoverQr = true;
      dom.modalQrContainer.innerHTML = `<img src="${qrEndpoint}" alt="${t("views.qrAltHandover")}" />`;
      dom.modalSessionCode.textContent = state.currentSessionId;
      dom.modalShareUrl.textContent = t("events.handoverQrNote", { minutes: Math.round(data.expires_in / 60) });
      dom.handoverUrlInput.value = handoverUrl;
      dom.handoverUrlGroup.classList.remove("hidden");
      openQrModal();
    } catch (err) {
      alert(err.message);
    }
  });

  // Copy the handover link (for computer-to-computer transfer)
  dom.btnCopyHandoverUrl.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(dom.handoverUrlInput.value);
    const old = dom.btnCopyHandoverUrl.textContent;
    dom.btnCopyHandoverUrl.textContent = ok ? t("events.copied") : t("events.copyFail");
    if (!ok) {
      dom.handoverUrlInput.focus();
      dom.handoverUrlInput.select();
    }
    setTimeout(() => (dom.btnCopyHandoverUrl.textContent = old), 1500);
  });

  // Admin: show/hide the QR modal in the session's presentation views
  dom.btnTogglePresentQr.addEventListener("click", () => {
    const visible = !(state.sessionState && state.sessionState.qr_visible);
    sendWsAction({ action: "set_qr_visible", visible });
  });

  // Export session snapshot (JSON, for later import). Sent with the admin
  // token so the file also contains the votes – the endpoint only includes
  // raw votes for authenticated admins (SEC-01), which also makes the
  // import checkbox "also import previous votes" meaningful.
  dom.btnExportSnapshot.addEventListener("click", async () => {
    if (!state.currentSessionId) return;
    try {
      const res = await fetch(`/api/sessions/${state.currentSessionId}/snapshot.json`, {
        headers: { "X-Admin-Token": getAdminToken(state.currentSessionId) },
      });
      if (!res.ok) throw new Error(await readErrorDetail(res, t("events.errSnapshotFallback")));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `riskmatris_${state.currentSessionId}_snapshot.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert(err.message);
    }
  });

  // Export CSV
  document.getElementById("btnExportCsv").addEventListener("click", () => {
    if (!state.currentSessionId) return;
    const url = new URL(`/api/sessions/${state.currentSessionId}/export.csv`, window.location.origin);
    url.searchParams.set("lang", getLang());
    window.location.href = url.toString();
  });

  // Export PNG
  document.getElementById("btnExportPng").addEventListener("click", () => {
    if (!state.sessionState) return;
    exportSummaryMatrixAsPng(state.sessionState);
  });
}

