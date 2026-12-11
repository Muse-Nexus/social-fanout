// Shared lander telemetry: one lp_view per page load plus an lp_cta_click for
// each signup CTA, tagged with the page's variant. Include after attribution.js:
//   <script src="/lander-telemetry.js" data-variant="agents-v1" defer></script>
// Event names and the variant format are allowlisted by POST /v1/events;
// SFTelemetry (attribution.js) attaches the path and captured attribution.
(function () {
  var script = document.currentScript;
  var variant = (script && script.getAttribute("data-variant")) || "unknown";

  function ready(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
    } else {
      fn();
    }
  }

  ready(function () {
    if (!window.SFTelemetry) return;
    window.SFTelemetry.beacon("lp_view", { variant: variant });
    var ctas = document.querySelectorAll(
      'a[href^="/start"], a[href*="socialfanout.com/start"], a[href^="/signup"], a[href*="socialfanout.com/signup"], a[href^="/login.html?mode=signup"]',
    );
    Array.prototype.forEach.call(ctas, function (link, index) {
      link.addEventListener("click", function () {
        var where = "cta_" + index;
        try {
          if (link.closest("header") || link.closest("nav")) {
            where = "nav";
          } else if (link.closest("footer")) {
            where = "footer";
          }
        } catch (error) {
          // keep positional fallback
        }
        window.SFTelemetry.beacon("lp_cta_click", {
          variant: variant,
          where: where,
        });
      });
    });
  });
})();
