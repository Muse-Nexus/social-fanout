(function socialFanoutStatus() {
  "use strict";

  const checkButton = document.getElementById("refresh-status");
  const summary = document.getElementById("status-summary");
  const overallStatus = document.getElementById("overall-status");
  const overallDetail = document.getElementById("overall-detail");
  const lastChecked = document.getElementById("last-checked");
  const timeoutMs = 8_000;

  const checks = {
    liveness: {
      endpoint: "/health",
      card: document.getElementById("liveness-card"),
      result: document.getElementById("liveness-result"),
      detail: document.getElementById("liveness-detail"),
      expectedStatus: "live",
    },
    readiness: {
      endpoint: "/health/ready",
      card: document.getElementById("readiness-card"),
      result: document.getElementById("readiness-result"),
      detail: document.getElementById("readiness-detail"),
      expectedStatus: "ready",
    },
  };

  function setCheckState(check, state, result, detail) {
    check.card.dataset.state = state;
    check.result.textContent = result;
    check.detail.textContent = detail;
  }

  async function requestCheck(check) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await window.fetch(check.endpoint, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const body = await response.json();
      const ok =
        response.ok &&
        body &&
        body.ok === true &&
        body.service === "social-publisher-api" &&
        body.status === check.expectedStatus;
      return { ok, status: response.status };
    } catch (error) {
      return {
        ok: false,
        status: null,
        timedOut: error instanceof DOMException && error.name === "AbortError",
      };
    } finally {
      window.clearTimeout(timer);
    }
  }

  function renderCheck(check, outcome) {
    if (outcome.ok) {
      setCheckState(
        check,
        "operational",
        "Operational right now",
        `Fresh check returned HTTP ${outcome.status}.`,
      );
      return;
    }
    if (outcome.status !== null) {
      setCheckState(
        check,
        "degraded",
        "Not ready",
        `Fresh check returned HTTP ${outcome.status}. Open the raw response for sanitized detail.`,
      );
      return;
    }
    setCheckState(
      check,
      "degraded",
      "Could not verify",
      outcome.timedOut
        ? "The browser check timed out after 8 seconds."
        : "The browser could not reach or read this endpoint.",
    );
  }

  function renderSummary(liveness, readiness) {
    if (liveness.ok && readiness.ok) {
      summary.dataset.state = "operational";
      overallStatus.textContent = "Hosted API operational right now";
      overallDetail.textContent =
        "Application liveness and configured runtime readiness both passed.";
      return;
    }
    summary.dataset.state = "degraded";
    if (liveness.ok) {
      overallStatus.textContent = "API responding; runtime readiness is degraded";
      overallDetail.textContent =
        "The application is live, but one or more configured dependency checks did not pass.";
      return;
    }
    overallStatus.textContent = "Unable to confirm hosted API health";
    overallDetail.textContent =
      "The liveness check failed or could not be reached from this browser.";
  }

  async function refreshStatus() {
    summary.dataset.state = "checking";
    overallStatus.textContent = "Checking the hosted API…";
    overallDetail.textContent = "Running fresh liveness and readiness requests.";
    checkButton.disabled = true;
    checkButton.textContent = "Checking…";
    for (const check of Object.values(checks)) {
      setCheckState(check, "checking", "Checking…", `Waiting for ${check.endpoint}.`);
    }

    const [liveness, readiness] = await Promise.all([
      requestCheck(checks.liveness),
      requestCheck(checks.readiness),
    ]);
    renderCheck(checks.liveness, liveness);
    renderCheck(checks.readiness, readiness);
    renderSummary(liveness, readiness);
    lastChecked.textContent = `Last checked from this browser: ${new Date().toLocaleString()}`;
    checkButton.disabled = false;
    checkButton.textContent = "Check again";
  }

  checkButton.addEventListener("click", refreshStatus);
  refreshStatus();
})();
