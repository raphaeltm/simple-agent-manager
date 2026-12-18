// Static, dependency-free script embedded only in owner-account maintenance
// pages (service/html.ts's `page()` and `dashboardPage()`), never in the hosted
// installer's self-only-CSP pages (session.ts's `installerShell`, e.g. /handoff). It:
//  - copies the text referenced by a button's `data-copy="<id>"` to the clipboard;
//  - disables a form's submit button until its required checkbox is ticked, also in
//    sections inserted later;
//  - on the dashboard (owner-page.ts): switches sections without a reload (remembering
//    the last one for the redirect after a form), loads each section's HTML from its
//    `data-src` with `X-SAM-Section: 1`, copies the overview's status into the header
//    chip and marks tabs whose section needs attention;
//  - refreshes the visible section on its `data-refresh` interval, never while the
//    browser tab is hidden, a control in it is focused or changed, or an open
//    <details> in it holds a form ("Stop this build", "Trust setting"). Form-less
//    disclosures ("Show all stages", "Show 12 older") keep their open state.
// Sections are server-rendered HTML with every account and GitHub value escaped;
// inserted markup cannot run script (the CSP pins this script's hash).
// `scripts/build-scene.mjs` extracts this exact backtick string to compute its CSP
// `script-src` hash, so keep it a single template literal with no backticks or
// placeholders inside.
export const maintenanceClientScript = `(function () {
  document.addEventListener("click", async function (event) {
    var button = event.target.closest("[data-copy]");
    if (!button) return;
    var target = document.getElementById(button.getAttribute("data-copy"));
    if (!target) return;
    var original = button.textContent;
    try {
      await navigator.clipboard.writeText(target.textContent || "");
      button.textContent = "Copied";
    } catch (error) {
      button.textContent = "Copy failed — select the credential above";
    }
    setTimeout(function () { button.textContent = original; }, 2000);
  });
  function gate(root) {
    root.querySelectorAll("form").forEach(function (form) {
      var box = form.querySelector("input[type=checkbox][required]");
      var submit = form.querySelector("button");
      if (box && submit) submit.disabled = !box.checked;
    });
  }
  document.addEventListener("change", function (event) {
    var form = event.target.closest && event.target.closest("form");
    if (form) gate(form.parentNode || document);
  });
  gate(document);
  var tabs = document.querySelectorAll("[data-tab]");
  if (!tabs.length) return;
  var key = "sam-service-tab";
  var panels = Object.create(null);
  document.querySelectorAll("[data-section]").forEach(function (panel) {
    panels[panel.getAttribute("data-section")] = panel;
  });
  var timer = null, current = null, dirty = Object.create(null);
  function wrapper(panel) { return panel.querySelector(".svc-section"); }
  function apply(name) {
    var panel = panels[name], section = panel && wrapper(panel);
    if (!section) return;
    var tab = document.querySelector('[data-tab="' + name + '"] .svc-dot');
    if (tab) tab.hidden = section.getAttribute("data-attention") !== "1";
    var status = section.getAttribute("data-status");
    var chip = document.querySelector("[data-svc-status]");
    if (status && chip && chip.textContent !== status) {
      chip.textContent = status;
      chip.className = "svc-chip svc-chip--" + (section.getAttribute("data-tone") || "neutral");
      chip.hidden = false;
    }
  }
  function plain(panel) {
    return [].filter.call(panel.querySelectorAll("details"), function (d) { return !d.querySelector("form"); });
  }
  function busy(panel) {
    if (dirty[panel.getAttribute("data-section")]) return true;
    if (panel.querySelector("details[open] form")) return true;
    var active = document.activeElement;
    return !!(active && panel.contains(active) && active.closest("form"));
  }
  function focusable(panel) {
    return [].slice.call(panel.querySelectorAll("summary, a[href], button, input, textarea, select"));
  }
  async function load(name, quiet) {
    var panel = panels[name];
    if (!panel) return;
    try {
      var response = await fetch(panel.getAttribute("data-src"), {
        headers: { "X-SAM-Section": "1" },
        credentials: "same-origin",
        cache: "no-store"
      });
      if (response.status === 401) { location.href = "/"; return; }
      if (!response.ok) throw new Error("status " + response.status);
      var html = await response.text();
      if (quiet && busy(panel)) return;
      var open = plain(panel).map(function (d) { return d.open; });
      var active = document.activeElement;
      var focused = panel.contains(active) ? focusable(panel).indexOf(active) : -1;
      var focusedText = focused >= 0 ? active.tagName + active.textContent : "";
      panel.innerHTML = html;
      plain(panel).forEach(function (d, i) { if (open[i]) d.open = true; });
      var again = focused >= 0 && focusable(panel)[focused];
      if (again && again.tagName + again.textContent === focusedText) again.focus({ preventScroll: true });
      else if (focused >= 0) { panel.tabIndex = -1; panel.focus({ preventScroll: true }); }
      panel.setAttribute("data-loaded", "1");
      dirty[name] = false;
      gate(panel);
      apply(name);
    } catch (error) {
      if (quiet && panel.getAttribute("data-loaded")) return;
      panel.innerHTML = '<section class="svc-pane sam-glass sam-glass-rim"><p class="svc-notice svc-notice--warn">This section did not load. <button type="button" class="svc-btn sam-raised" data-retry="' + name + '">Try again</button></p></section>';
    }
  }
  function schedule() {
    clearTimeout(timer);
    var section = current && wrapper(panels[current]);
    var seconds = section ? parseInt(section.getAttribute("data-refresh"), 10) : 0;
    if (!(seconds > 0)) return;
    timer = setTimeout(async function () {
      if (document.visibilityState === "visible") await load(current, true);
      schedule();
    }, seconds * 1000);
  }
  async function show(name, push) {
    if (!panels[name]) name = "overview";
    current = name;
    try { sessionStorage.setItem(key, name); } catch (error) {}
    tabs.forEach(function (tab) {
      if (tab.getAttribute("data-tab") === name) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    });
    Object.keys(panels).forEach(function (other) { panels[other].hidden = other !== name; });
    if (push) history.replaceState(null, "", "/?tab=" + name);
    if (!panels[name].getAttribute("data-loaded")) await load(name, false);
    else {
      apply(name);
      await load(name, true);
    }
    schedule();
  }
  tabs.forEach(function (tab) {
    tab.addEventListener("click", function (event) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      show(tab.getAttribute("data-tab"), true);
    });
  });
  document.addEventListener("click", function (event) {
    var retry = event.target.closest("[data-retry]");
    if (!retry) return;
    var name = retry.getAttribute("data-retry");
    load(name, false).then(function () { if (name === current) schedule(); });
  });
  ["input", "change"].forEach(function (type) {
    document.addEventListener(type, function (event) {
      var panel = event.target.closest && event.target.closest("[data-section]");
      if (panel) dirty[panel.getAttribute("data-section")] = true;
    });
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible" || !current) return;
    Object.keys(panels).forEach(function (name) { if (name !== current) load(name, true); });
    load(current, true).then(schedule);
  });
  var asked = new URLSearchParams(location.search).get("tab");
  var saved = null;
  try { saved = sessionStorage.getItem(key); } catch (error) {}
  var loaded = document.querySelector("[data-section][data-loaded]");
  var first = (loaded && loaded.getAttribute("data-section")) || asked || saved || "overview";
  show(first, !asked && !loaded && first !== "overview").then(function () {
    Object.keys(panels).forEach(function (name) {
      if (name !== first && !panels[name].getAttribute("data-loaded")) load(name, true);
    });
  });
})();`;
