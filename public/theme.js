(function tactileTheme() {
  "use strict";

  const STORAGE_KEY = "sf_theme_preference";
  const THEMES = ["light", "auto", "dark"];
  const root = document.documentElement;
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  function savedPreference() {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      return THEMES.includes(saved) ? saved : "auto";
    } catch {
      return "auto";
    }
  }

  function resolvedTheme(preference) {
    if (preference === "auto") {
      return systemDark.matches ? "dark" : "light";
    }
    return preference;
  }

  function updateThemeColor(theme) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", theme === "dark" ? "#18201f" : "#f3eee3");
    }
  }

  function updateButtons(preference) {
    document.querySelectorAll("[data-sf-theme]").forEach((button) => {
      button.setAttribute(
        "aria-pressed",
        String(button.getAttribute("data-sf-theme") === preference),
      );
    });
  }

  function applyTheme(preference, persist) {
    const safePreference = THEMES.includes(preference) ? preference : "auto";
    const resolved = resolvedTheme(safePreference);
    root.dataset.theme = resolved;
    root.dataset.themePreference = safePreference;
    root.style.colorScheme = resolved;
    updateThemeColor(resolved);
    updateButtons(safePreference);

    if (persist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, safePreference);
      } catch {
        // The preference still applies for this page when storage is unavailable.
      }
    }
  }

  const initialPreference = savedPreference();
  applyTheme(initialPreference, false);

  systemDark.addEventListener("change", () => {
    if (root.dataset.themePreference === "auto") {
      applyTheme("auto", false);
    }
  });

  function themeButton(theme, symbol, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sf-theme-option";
    button.dataset.sfTheme = theme;
    button.setAttribute("aria-label", `${label} theme`);
    button.setAttribute("title", `${label} theme`);
    button.textContent = symbol;
    button.addEventListener("click", () => applyTheme(theme, true));
    return button;
  }

  function mountThemeSwitch() {
    if (document.querySelector(".sf-theme-switch")) return;

    const switcher = document.createElement("div");
    switcher.className = "sf-theme-switch";
    switcher.setAttribute("role", "group");
    switcher.setAttribute("aria-label", "Color theme");
    switcher.append(
      themeButton("light", "☀", "Light"),
      themeButton("auto", "A", "Auto"),
      themeButton("dark", "◐", "Dark"),
    );

    const dashboardHealth = document.querySelector(".topbar .health");
    const navLinks = document.querySelector("nav .nav-links");
    const nav = document.querySelector("nav");
    const host = dashboardHealth || navLinks || nav || document.body;

    if (host === document.body) {
      switcher.classList.add("sf-theme-switch--floating");
      host.append(switcher);
    } else if (dashboardHealth && dashboardHealth.firstChild) {
      dashboardHealth.insertBefore(switcher, dashboardHealth.firstChild);
    } else if (navLinks) {
      navLinks.insertBefore(switcher, navLinks.firstChild);
    } else {
      host.append(switcher);
    }

    updateButtons(root.dataset.themePreference || initialPreference);
  }

  function mountAtmosphere() {
    if (document.querySelector(".sf-atmosphere")) return;

    const atmosphere = document.createElement("div");
    atmosphere.className = "sf-atmosphere";
    atmosphere.setAttribute("aria-hidden", "true");

    const quietSurface =
      window.location.pathname.startsWith("/dashboard") ||
      document.body.classList.contains("auth-page");
    const seedCount = quietSurface ? 7 : 16;

    for (let index = 0; index < seedCount; index += 1) {
      const seed = document.createElement("i");
      const sequence = index + 1;
      seed.style.setProperty("--seed-x", `${(sequence * 37) % 101}%`);
      seed.style.setProperty("--seed-y", `${(sequence * 61) % 103}%`);
      seed.style.setProperty("--seed-size", `${2 + (sequence % 4)}px`);
      seed.style.setProperty("--seed-opacity", `${0.08 + (sequence % 5) * 0.025}`);
      seed.style.setProperty("--seed-speed", `${14 + (sequence % 7) * 3}s`);
      seed.style.setProperty("--seed-delay", `${-sequence * 1.7}s`);
      seed.style.setProperty("--seed-angle", `${(sequence * 29) % 180}deg`);
      atmosphere.append(seed);
    }

    document.body.append(atmosphere);
  }

  function mountPointerLight() {
    if (reducedMotion.matches || !window.matchMedia("(pointer: fine)").matches) {
      return;
    }

    let frame = 0;
    window.addEventListener(
      "pointermove",
      (event) => {
        if (frame) return;
        frame = window.requestAnimationFrame(() => {
          const x = Math.round((event.clientX / window.innerWidth) * 100);
          const y = Math.round((event.clientY / window.innerHeight) * 100);
          document.body.style.setProperty("--sf-light-x", `${x}vw`);
          document.body.style.setProperty("--sf-light-y", `${y}vh`);
          frame = 0;
        });
      },
      { passive: true },
    );
  }

  function initialize() {
    mountThemeSwitch();
    mountAtmosphere();
    mountPointerLight();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
  } else {
    initialize();
  }

  window.socialFanoutTheme = {
    getPreference: () => root.dataset.themePreference || "auto",
    setPreference: (preference) => applyTheme(preference, true),
  };
})();
