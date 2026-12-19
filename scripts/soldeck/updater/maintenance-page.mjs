// Self-contained HTML page served by the outer supervisor while Soldeck restarts during an update.
// Plain JavaScript with no imports so it can load without node_modules.
// Served under a strict Content-Security-Policy derived from SHA-256 hashes of the single <style>
// and single <script> blocks: no external URLs, no inline event handlers, no style="" attributes,
// and textContent only (never innerHTML).

export const MAINTENANCE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Soldeck is updating</title>
<style>
:root {
  color-scheme: light dark;
  --canvas: #fafafa;
  --card: #ffffff;
  --border: #dcdce0;
  --muted-bg: #f4f4f6;
  --text: #18181b;
  --muted: #64646f;
  --primary: #0e7490;
  --primary-soft: rgba(14, 116, 144, 0.1);
  --solar: #b66d11;
  --solar-soft: #fff5df;
  --solar-border: rgba(182, 109, 17, 0.28);
  --success: #18794e;
  --success-soft: rgba(24, 121, 78, 0.08);
  --success-border: rgba(24, 121, 78, 0.28);
  --warning: #98600d;
  --warning-soft: rgba(152, 96, 13, 0.09);
  --warning-border: rgba(152, 96, 13, 0.3);
  --danger: #c62828;
  --danger-soft: rgba(198, 40, 40, 0.07);
  --danger-border: rgba(198, 40, 40, 0.28);
}
@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #141417;
    --card: #1f1f24;
    --border: rgba(255, 255, 255, 0.16);
    --muted-bg: #27272d;
    --text: #fafafa;
    --muted: #a1a1aa;
    --primary: #5cc8e6;
    --primary-soft: rgba(92, 200, 230, 0.14);
    --solar: #f5b942;
    --solar-soft: rgba(245, 185, 66, 0.14);
    --solar-border: rgba(245, 185, 66, 0.3);
    --success: #34d399;
    --success-soft: rgba(52, 211, 153, 0.11);
    --success-border: rgba(52, 211, 153, 0.3);
    --warning: #f5b942;
    --warning-soft: rgba(245, 185, 66, 0.11);
    --warning-border: rgba(245, 185, 66, 0.32);
    --danger: #f87171;
    --danger-soft: rgba(248, 113, 113, 0.11);
    --danger-border: rgba(248, 113, 113, 0.3);
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px 16px;
  background: var(--canvas);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
main {
  width: 100%;
  max-width: 520px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 18px;
  padding: 26px 24px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 18px;
}
.brand-mark {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: var(--solar-soft);
  border: 1px solid var(--solar-border);
  color: var(--solar);
  flex-shrink: 0;
}
.brand-sun {
  width: 12px;
  height: 12px;
  border-radius: 999px;
  background: currentColor;
}
.brand-name {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.04em;
}
.header-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
  letter-spacing: -0.03em;
  line-height: 1.25;
}
.versions {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  color: var(--muted);
  background: var(--muted-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 2px 8px;
}
.phase-box {
  margin-top: 16px;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--muted-bg);
}
.phase-box.tone-progress {
  background: var(--primary-soft);
  border-color: var(--primary);
}
.phase-box.tone-success {
  background: var(--success-soft);
  border-color: var(--success-border);
}
.phase-box.tone-warning {
  background: var(--warning-soft);
  border-color: var(--warning-border);
}
.phase-box.tone-danger {
  background: var(--danger-soft);
  border-color: var(--danger-border);
}
.dot {
  width: 9px;
  height: 9px;
  margin-top: 6px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--primary);
}
.tone-progress .dot { animation: pulse 1.6s ease-in-out infinite; }
.tone-success .dot { background: var(--success); }
.tone-warning .dot { background: var(--warning); }
.tone-danger .dot { background: var(--danger); }
@keyframes pulse { 50% { opacity: 0.3; } }
.phase-copy { min-width: 0; flex: 1; }
.phase-label {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}
.phase-message {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.steps {
  list-style: none;
  margin: 18px 0 0;
  padding: 0;
  display: grid;
  gap: 8px;
}
.step {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  color: var(--muted);
}
.step-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  border: 1.5px solid var(--border);
  flex-shrink: 0;
}
.step.done { color: var(--text); }
.step.done .step-dot {
  background: var(--success);
  border-color: var(--success);
}
.step.current {
  color: var(--text);
  font-weight: 600;
}
.step.current .step-dot {
  background: var(--primary);
  border-color: var(--primary);
  animation: pulse 1.6s ease-in-out infinite;
}
.waiting {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--muted-bg);
  font-size: 13px;
}
.waiting-title {
  margin: 0 0 6px;
  font-weight: 600;
  color: var(--text);
}
.waiting-list {
  margin: 0;
  padding-left: 18px;
  color: var(--muted);
}
.backup-note {
  margin: 14px 0 0;
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.backup-note code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  color: var(--text);
}
.repair {
  margin-top: 14px;
}
.repair-title {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 600;
}
.repair-code {
  margin: 0;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--muted-bg);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.footer {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  font-size: 12.5px;
  color: var(--muted);
}
.settings-link {
  color: var(--primary);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 3px;
}
@media (prefers-reduced-motion: reduce) {
  .tone-progress .dot, .step.current .step-dot { animation: none; }
}
</style>
</head>
<body>
<main>
  <div class="brand">
    <span class="brand-mark" aria-hidden="true"><span class="brand-sun"></span></span>
    <span class="brand-name">Soldeck</span>
  </div>
  <div class="header-row">
    <h1 id="heading">Soldeck is updating</h1>
    <span id="versions" class="versions" hidden></span>
  </div>
  <section id="phase-box" class="phase-box tone-progress" role="status" aria-live="polite">
    <span class="dot" aria-hidden="true"></span>
    <div class="phase-copy">
      <p id="phase-label" class="phase-label">Installing the new version</p>
      <p id="phase-message" class="phase-message">Soldeck is restarting. This page checks every moment and reloads when it is ready.</p>
    </div>
  </section>
  <ol id="steps" class="steps"></ol>
  <div id="waiting" class="waiting" hidden>
    <p class="waiting-title">Waiting for Google Cloud work to finish:</p>
    <ul id="waiting-list" class="waiting-list"></ul>
  </div>
  <p id="backup-note" class="backup-note" hidden>Database backup: <code id="backup-file"></code></p>
  <div id="repair" class="repair" hidden>
    <p class="repair-title">Commands to run in the Soldeck folder:</p>
    <pre id="repair-code" class="repair-code"></pre>
  </div>
  <div class="footer">
    <span id="footer-note">Your Google Cloud resources are not touched.</span>
    <a id="settings-link" class="settings-link" href="/settings#updates" hidden>Open Soldeck settings → Updates</a>
  </div>
</main>
<script>
(() => {
  const POLL_MS = 1500;
  const RELOAD_DELAY_MS = 2000;
  const PHASE_LABELS = {
    "requested": "Starting the update",
    "preparing": "Getting the new version ready",
    "waiting_for_work": "Waiting for a change in Google Cloud to finish",
    "backing_up": "Backing up the database",
    "stopping": "Stopping Soldeck",
    "swapping": "Installing the new version",
    "installing": "Installing the new version",
    "starting_new": "Starting the new version",
    "committed": "Starting the new version",
    "verifying": "Starting the new version",
    "rolling_back": "Returning to the previous version",
    "done": "Update complete",
    "cancelled": "Update cancelled",
    "failed_before_stop": "Update did not start",
    "rolled_back": "Returned to the previous version",
    "failed_after_migration": "Update failed after upgrading the database",
    "needs_manual_repair": "Update needs manual repair"
  };
  const PHASE_STEPS = [
    { "id": "prepare", "label": "Getting the new version ready", "phases": ["requested", "preparing"] },
    { "id": "wait", "label": "Waiting for a change in Google Cloud to finish", "phases": ["waiting_for_work"] },
    { "id": "stop", "label": "Stopping Soldeck", "phases": ["stopping"] },
    { "id": "backup", "label": "Backing up the database", "phases": ["backing_up"] },
    { "id": "install", "label": "Installing the new version", "phases": ["swapping", "installing"] },
    { "id": "start", "label": "Starting the new version", "phases": ["starting_new", "committed", "verifying"] }
  ];
  const ACTIVE_PHASES = new Set([
    "requested", "preparing", "waiting_for_work", "stopping", "backing_up",
    "swapping", "installing", "starting_new", "committed", "verifying", "rolling_back"
  ]);
  const FINAL_PHASES = new Set([
    "done", "cancelled", "failed_before_stop", "rolled_back", "failed_after_migration", "needs_manual_repair"
  ]);

  const headingEl = document.getElementById("heading");
  const versionsEl = document.getElementById("versions");
  const phaseBoxEl = document.getElementById("phase-box");
  const phaseLabelEl = document.getElementById("phase-label");
  const phaseMessageEl = document.getElementById("phase-message");
  const stepsEl = document.getElementById("steps");
  const waitingEl = document.getElementById("waiting");
  const waitingListEl = document.getElementById("waiting-list");
  const backupNoteEl = document.getElementById("backup-note");
  const backupFileEl = document.getElementById("backup-file");
  const repairEl = document.getElementById("repair");
  const repairCodeEl = document.getElementById("repair-code");
  const footerNoteEl = document.getElementById("footer-note");
  const settingsLinkEl = document.getElementById("settings-link");

  let stopped = false;
  let reloadScheduled = false;
  let sawState = false;

  function renderSteps(phase) {
    const nodes = [];
    const currentIndex = PHASE_STEPS.findIndex(step => step.phases.includes(phase));
    for (let i = 0; i < PHASE_STEPS.length; i += 1) {
      const step = PHASE_STEPS[i];
      const li = document.createElement("li");
      let statusClass = "";
      if (phase === "done") {
        statusClass = " done";
      } else if (currentIndex !== -1) {
        if (i < currentIndex) statusClass = " done";
        else if (i === currentIndex) statusClass = " current";
      }
      li.className = "step" + statusClass;
      const dot = document.createElement("span");
      dot.className = "step-dot";
      dot.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.textContent = step.label;
      li.appendChild(dot);
      li.appendChild(text);
      nodes.push(li);
    }
    stepsEl.replaceChildren(...nodes);
  }

  function renderWaiting(items) {
    if (!Array.isArray(items) || items.length === 0) {
      waitingEl.hidden = true;
      waitingListEl.replaceChildren();
      return;
    }
    const nodes = items
      .filter(item => typeof item === "string" && item.trim())
      .map(item => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      });
    waitingListEl.replaceChildren(...nodes);
    waitingEl.hidden = nodes.length === 0;
  }

  function renderRepair(commands) {
    if (!Array.isArray(commands)) {
      repairEl.hidden = true;
      repairCodeEl.textContent = "";
      return;
    }
    const lines = commands.filter(cmd => typeof cmd === "string" && cmd.trim());
    if (lines.length === 0) {
      repairEl.hidden = true;
      repairCodeEl.textContent = "";
      return;
    }
    repairCodeEl.textContent = lines.join("\\n");
    repairEl.hidden = false;
  }

  function renderBackup(file) {
    if (typeof file === "string" && file.trim()) {
      backupFileEl.textContent = file.trim();
      backupNoteEl.hidden = false;
    } else {
      backupFileEl.textContent = "";
      backupNoteEl.hidden = true;
    }
  }

  function setTone(tone) {
    phaseBoxEl.className = "phase-box tone-" + tone;
  }

  function schedulePoll() {
    if (!stopped) window.setTimeout(poll, POLL_MS);
  }

  function applyStatus(data) {
    const state = data && typeof data === "object" && data.state && typeof data.state === "object" ? data.state : null;
    const phase = state && typeof state.phase === "string" ? state.phase : null;
    if (!state || !phase || (!ACTIVE_PHASES.has(phase) && !FINAL_PHASES.has(phase))) {
      stopped = true;
      window.location.reload();
      return;
    }
    sawState = true;
    const from = typeof state.from === "string" ? state.from : "";
    const to = typeof state.to === "string" ? state.to : "";
    if (from && to) {
      versionsEl.textContent = from + " → " + to;
      versionsEl.hidden = false;
    } else {
      versionsEl.hidden = true;
    }

    const message = typeof state.message === "string" ? state.message.trim() : "";

    if (phase === "done") {
      stopped = true;
      const version = to || (typeof data.current === "string" ? data.current : "");
      headingEl.textContent = version ? "Soldeck is back, on version " + version : "Soldeck is back";
      setTone("success");
      phaseLabelEl.textContent = PHASE_LABELS.done;
      phaseMessageEl.textContent = message || "Opening Soldeck settings → Updates…";
      stepsEl.hidden = false;
      renderSteps(phase);
      renderWaiting(null);
      renderBackup(null);
      renderRepair(null);
      footerNoteEl.textContent = "Reloading automatically in a moment.";
      settingsLinkEl.hidden = false;
      if (!reloadScheduled) {
        reloadScheduled = true;
        window.setTimeout(() => {
          if (window.location.pathname === "/settings") {
            if (window.location.hash !== "#updates") window.location.hash = "#updates";
            window.location.reload();
          } else {
            window.location.assign("/settings#updates");
          }
        }, RELOAD_DELAY_MS);
      }
      return;
    }

    if (FINAL_PHASES.has(phase)) {
      stopped = true;
      const isDanger = phase === "failed_after_migration" || phase === "needs_manual_repair";
      const isWarning = phase === "rolled_back" || phase === "failed_before_stop";
      setTone(isDanger ? "danger" : isWarning ? "warning" : "progress");
      if (phase === "rolled_back") {
        headingEl.textContent = from ? "Soldeck is back on " + from : "Update did not finish";
      } else if (phase === "cancelled") {
        headingEl.textContent = "Update cancelled";
      } else {
        headingEl.textContent = "Update did not finish";
      }
      phaseLabelEl.textContent = PHASE_LABELS[phase] || phase;
      phaseMessageEl.textContent = message || "Check Soldeck settings → Updates for details.";
      stepsEl.hidden = true;
      renderWaiting(null);
      renderBackup(state.backupFile);
      renderRepair(state.repair);
      footerNoteEl.textContent = "See .local/logs/update.log for the full update log.";
      settingsLinkEl.hidden = false;
      return;
    }

    // Active phase
    headingEl.textContent = phase === "rolling_back" ? "Returning to the previous version" : "Soldeck is updating";
    setTone(phase === "rolling_back" ? "warning" : "progress");
    phaseLabelEl.textContent = PHASE_LABELS[phase] || phase;
    phaseMessageEl.textContent = message || "Please wait while Soldeck finishes this step.";
    stepsEl.hidden = phase === "rolling_back";
    if (phase !== "rolling_back") renderSteps(phase);
    renderWaiting(phase === "waiting_for_work" ? state.waitingFor : null);
    renderBackup(null);
    renderRepair(null);
    footerNoteEl.textContent = "Your Google Cloud resources are not touched.";
    settingsLinkEl.hidden = true;
    schedulePoll();
  }

  async function poll() {
    if (stopped) return;
    try {
      const response = await fetch("/api/update/status", { cache: "no-store" });
      if (!response.ok) {
        if (!sawState) footerNoteEl.textContent = "Waiting for Soldeck to answer…";
        schedulePoll();
        return;
      }
      const data = await response.json();
      applyStatus(data);
    } catch {
      if (!sawState) footerNoteEl.textContent = "Waiting for Soldeck to answer…";
      schedulePoll();
    }
  }

  renderSteps("installing");
  void poll();
})();
</script>
</body>
</html>
`;
