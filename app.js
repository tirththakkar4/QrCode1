(function () {
  "use strict";

  var appEl = document.getElementById("app");
  var networkBannerEl = document.getElementById("network-banner");

  var adminAuthenticated = false;
  var adminCodes = [];
  var adminExamples = [];
  var adminLoading = false;
  var adminError = "";
  var editingCodeId = null;
  var confirmingDeleteId = null;
  var adminFeedback = null;
  var isCreatingCodes = false;
  var hasAnimatedHome = false;
  var hasAnimatedAdmin = false;

  /* ==========================================================================
     URL, Routing & API Helpers
     ========================================================================== */

  function syncNetworkBanner() {
    if (!networkBannerEl) {
      return;
    }
    networkBannerEl.hidden = navigator.onLine !== false;
  }

  function buildQrScanUrl(id, token) {
    var origin = window.location.origin;
    var url = origin + "/qr/" + encodeURIComponent(id);
    if (token) {
      url += "?token=" + encodeURIComponent(token);
    }
    return url;
  }

  function validateWebsiteUrl(rawValue) {
    var trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!trimmed || trimmed.length > 2048 || /[\s\x00-\x1F\x7F]/.test(trimmed)) {
      return { valid: false, message: "Please enter a valid website URL." };
    }
    var parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_err) {
      return { valid: false, message: "Please enter a valid website URL." };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { valid: false, message: "Please enter a valid website URL." };
    }
    if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") {
      return { valid: false, message: "Please enter a valid website URL." };
    }
    var host = parsed.hostname.toLowerCase();
    var isIpv6 = host.charAt(0) === "[" && host.charAt(host.length - 1) === "]";
    var isLocalhost = host === "localhost";
    var isDomainOrIpv4 =
      host.indexOf(".") !== -1 &&
      host.charAt(0) !== "." &&
      host.charAt(host.length - 1) !== "." &&
      host.indexOf("..") === -1;
    if (!isIpv6 && !isLocalhost && !isDomainOrIpv4) {
      return { valid: false, message: "Please enter a valid website URL." };
    }
    return { valid: true, url: parsed.toString() };
  }

  function formatDateTime(iso) {
    if (!iso) {
      return "—";
    }
    var d = new Date(iso);
    if (isNaN(d.getTime())) {
      return "—";
    }
    return d.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric"
    });
  }

  function parseRoute() {
    var pathname = window.location.pathname || "/";
    var searchParams = new URLSearchParams(window.location.search || "");

    var qrPathMatch = /^\/qr\/([^/]+)\/?$/.exec(pathname);
    if (qrPathMatch) {
      return {
        view: "scan",
        id: decodeURIComponent(qrPathMatch[1]),
        token: searchParams.get("token") || ""
      };
    }

    if (pathname === "/admin" || pathname === "/admin/") {
      return { view: "admin" };
    }

    // Hash fallback compatibility (#/admin, #/q/<id>)
    var rawHash = (window.location.hash || "").trim();
    if (rawHash === "#/admin" || rawHash === "#/admin/") {
      return { view: "admin" };
    }
    var hashParts = rawHash.split("?");
    var hashPath = hashParts[0];
    var hashParams = new URLSearchParams(hashParts[1] || "");
    var qrHashMatch = /^#\/q\/([^/]+)\/?$/.exec(hashPath);
    if (qrHashMatch) {
      return {
        view: "scan",
        id: decodeURIComponent(qrHashMatch[1]),
        token: hashParams.get("token") || searchParams.get("token") || ""
      };
    }

    if (pathname === "/" || pathname === "/index.html") {
      return { view: "home" };
    }

    return { view: "not-found", path: pathname };
  }

  function navigateTo(urlPath) {
    if (window.location.pathname + window.location.search + window.location.hash === urlPath) {
      handleRoute();
      return;
    }
    window.history.pushState({}, "", urlPath);
    handleRoute();
  }

  async function apiRequest(url, options) {
    if (navigator.onLine === false) {
      throw new Error("You are offline. Check your connection and try again.");
    }
    var opts = Object.assign(
      {
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin"
      },
      options || {}
    );
    var res;
    try {
      res = await window.fetch(url, opts);
    } catch (_netErr) {
      throw new Error("Could not reach the server. Check your connection and try again.");
    }

    var data = {};
    try {
      data = await res.json();
    } catch (_parseErr) {
      data = {};
    }

    if (!res.ok) {
      var err = new Error(data.error || "Request failed. Please try again.");
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /* ==========================================================================
     QR Rendering, Download & Clipboard
     ========================================================================== */

  function renderQrGraphic(targetEl, url, label, size) {
    var px = size || 176;
    targetEl.innerHTML = "";
    targetEl.setAttribute("aria-label", "QR code for " + label);

    if (typeof window.QRCode !== "function") {
      var fallback = document.createElement("p");
      fallback.className = "qr-fallback";
      fallback.textContent = "QR library could not load.";
      targetEl.appendChild(fallback);
      return;
    }

    new window.QRCode(targetEl, {
      text: url,
      width: px,
      height: px,
      colorDark: "#0F1B4D",
      colorLight: "#FFFFFF",
      correctLevel: window.QRCode.CorrectLevel.H
    });
  }

  function downloadQrPng(qrBoxEl, codeId) {
    var sourceCanvas = qrBoxEl.querySelector("canvas");
    var sourceImg = qrBoxEl.querySelector("img");
    var exportSize = 512;
    var padding = 48;
    var exportCanvas = document.createElement("canvas");
    exportCanvas.width = exportSize;
    exportCanvas.height = exportSize;

    var ctx = exportCanvas.getContext("2d");
    if (!ctx) {
      return;
    }

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, exportSize, exportSize);

    var drawSize = exportSize - padding * 2;
    ctx.imageSmoothingEnabled = false;

    if (sourceCanvas && sourceCanvas.width > 0) {
      ctx.drawImage(sourceCanvas, padding, padding, drawSize, drawSize);
    } else if (sourceImg && sourceImg.complete && sourceImg.naturalWidth > 0) {
      ctx.drawImage(sourceImg, padding, padding, drawSize, drawSize);
    } else {
      return;
    }

    var anchor = document.createElement("a");
    anchor.href = exportCanvas.toDataURL("image/png");
    anchor.download = "tirth-t-qr-" + codeId + ".png";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return;
    }
    var textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    var ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    if (!ok) {
      throw new Error("Copy failed");
    }
  }

  function buildErrorCard(title, message, onRetry, backHref, backLabel) {
    var card = document.createElement("div");
    card.className = "center-card state-card view-enter";
    card.setAttribute("role", "alert");

    var heading = document.createElement("h1");
    heading.className = "card-heading";
    heading.textContent = title;

    var msg = document.createElement("p");
    msg.className = "card-body-text";
    msg.textContent = message;

    card.appendChild(heading);
    card.appendChild(msg);

    if (typeof onRetry === "function") {
      var retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-primary btn-wide";
      retryBtn.textContent = "Try again";
      retryBtn.addEventListener("click", onRetry);
      card.appendChild(retryBtn);
    }

    if (backHref) {
      var backLink = document.createElement("a");
      backLink.className = "text-link";
      backLink.href = backHref;
      backLink.textContent = backLabel || "Back to Home";
      backLink.addEventListener("click", function (ev) {
        ev.preventDefault();
        navigateTo(backHref);
      });
      card.appendChild(backLink);
    }

    return card;
  }

  /* ==========================================================================
     PUBLIC HOME PAGE (/) — Hero + 5 Live Example QR Codes
     ========================================================================== */

  function buildPublicExampleCard(ex, index) {
    var isActive = ex.status === "active" && Boolean(ex.destinationUrl);
    var scanUrl = buildQrScanUrl(ex.id, ex.token);

    var card = document.createElement("article");
    card.className = "qr-card " + (isActive ? "is-active" : "is-inactive");
    card.style.setProperty("--stagger-index", String(index));

    var header = document.createElement("div");
    header.className = "qr-card-header";

    var idWrap = document.createElement("div");
    idWrap.className = "qr-card-title-group";

    var title = document.createElement("h3");
    title.className = "qr-card-number";
    title.textContent = ex.id;

    var meta = document.createElement("span");
    meta.className = "qr-card-date";
    meta.textContent = ex.scanCount + (ex.scanCount === 1 ? " redirect" : " redirects");

    idWrap.appendChild(title);
    idWrap.appendChild(meta);

    var badge = document.createElement("span");
    badge.className = "status-badge " + (isActive ? "status-active" : "status-inactive");
    badge.innerHTML =
      '<span class="status-dot" aria-hidden="true"></span><span>' +
      (isActive ? "Active" : "Inactive") +
      "</span>";

    header.appendChild(idWrap);
    header.appendChild(badge);
    card.appendChild(header);

    var plate = document.createElement("div");
    plate.className = "qr-plate";

    var qrBox = document.createElement("div");
    qrBox.className = "qr-canvas-box";
    qrBox.setAttribute("role", "img");
    renderQrGraphic(qrBox, scanUrl, ex.id, 176);
    plate.appendChild(qrBox);
    card.appendChild(plate);

    var linkDisplay = document.createElement("p");
    linkDisplay.className = "qr-connected-link " + (isActive ? "has-link" : "no-link");
    linkDisplay.textContent = isActive
      ? ex.destinationUrl
      : "This QR code has not been activated yet.";
    card.appendChild(linkDisplay);

    var actions = document.createElement("div");
    actions.className = "admin-card-actions";

    var openBtn = document.createElement("a");
    openBtn.className = "btn btn-secondary btn-sm";
    openBtn.href = scanUrl;
    openBtn.textContent = isActive ? "Test Redirect" : "Open QR Page";
    if (isActive) {
      openBtn.target = "_blank";
      openBtn.rel = "noopener noreferrer";
    } else {
      openBtn.addEventListener("click", function (ev) {
        ev.preventDefault();
        navigateTo("/qr/" + encodeURIComponent(ex.id) + "?token=" + encodeURIComponent(ex.token));
      });
    }

    var downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "btn btn-primary btn-sm";
    downloadBtn.textContent = "Download QR";
    downloadBtn.addEventListener("click", function () {
      downloadQrPng(qrBox, ex.id);
    });

    var copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-secondary btn-sm";
    copyBtn.textContent = "Copy QR Link";
    copyBtn.addEventListener("click", async function () {
      try {
        await copyTextToClipboard(scanUrl);
        copyBtn.textContent = "Copied!";
        window.setTimeout(function () {
          copyBtn.textContent = "Copy QR Link";
        }, 1600);
      } catch (_err) {
        copyBtn.textContent = "Copy failed";
        window.setTimeout(function () {
          copyBtn.textContent = "Copy QR Link";
        }, 1600);
      }
    });

    actions.appendChild(openBtn);
    actions.appendChild(downloadBtn);
    actions.appendChild(copyBtn);
    card.appendChild(actions);

    return card;
  }

  async function renderHomeView() {
    document.title = "Tirth T QR Hub";
    appEl.innerHTML = "";

    var animateClass = !hasAnimatedHome ? " animate-on-load" : "";
    hasAnimatedHome = true;

    var view = document.createElement("div");
    view.className = "home-view" + animateClass;

    var hero = document.createElement("header");
    hero.className = "hero";

    var eyebrow = document.createElement("p");
    eyebrow.className = "hero-eyebrow";
    eyebrow.textContent = window.location.host || "Dynamic QR System";

    var title = document.createElement("h1");
    title.className = "hero-title";
    title.innerHTML = 'Tirth T <span class="hero-accent">QR Hub</span>';

    var subtitle = document.createElement("p");
    subtitle.className = "hero-subtitle";
    subtitle.textContent =
      "Dynamic QR code activation and live redirection. Scan a code to connect your official website, and every future scan redirects straight to your link.";

    var heroActions = document.createElement("div");
    heroActions.className = "hero-actions";

    var adminBtn = document.createElement("a");
    adminBtn.className = "btn btn-primary";
    adminBtn.href = "/admin";
    adminBtn.textContent = "Admin Dashboard";
    adminBtn.addEventListener("click", function (ev) {
      ev.preventDefault();
      navigateTo("/admin");
    });

    heroActions.appendChild(adminBtn);
    hero.appendChild(eyebrow);
    hero.appendChild(title);
    hero.appendChild(subtitle);
    hero.appendChild(heroActions);
    view.appendChild(hero);

    var section = document.createElement("section");
    section.className = "public-examples-section";
    section.setAttribute("aria-label", "Public starter QR codes");

    var headerRow = document.createElement("div");
    headerRow.className = "section-header";

    var h2 = document.createElement("h2");
    h2.className = "section-heading";
    h2.textContent = "Starter QR Codes";

    var sub = document.createElement("p");
    sub.className = "section-subheading";
    sub.textContent =
      "Scan or open any inactive QR code below to connect your website URL. Once activated, scanning it redirects directly to your website.";

    headerRow.appendChild(h2);
    headerRow.appendChild(sub);
    section.appendChild(headerRow);

    var gridContainer = document.createElement("div");
    gridContainer.className = "qr-grid";
    gridContainer.innerHTML =
      '<div class="center-card state-card"><div class="spinner" aria-hidden="true"></div><p class="card-body-text">Loading QR codes…</p></div>';
    section.appendChild(gridContainer);

    view.appendChild(section);
    appEl.appendChild(view);

    try {
      var data = await apiRequest("/api/examples", { method: "GET" });
      if (parseRoute().view !== "home") {
        return;
      }
      gridContainer.innerHTML = "";
      var list = Array.isArray(data.examples) ? data.examples : [];
      for (var i = 0; i < list.length; i += 1) {
        gridContainer.appendChild(buildPublicExampleCard(list[i], i));
      }
    } catch (err) {
      if (parseRoute().view !== "home") {
        return;
      }
      gridContainer.innerHTML = "";
      gridContainer.appendChild(
        buildErrorCard("Could not load QR codes", err.message, function () {
          renderHomeView();
        })
      );
    }
  }

  /* ==========================================================================
     SCAN & ACTIVATION VIEW (/qr/:id)
     ========================================================================== */

  function renderScanLoading(id) {
    document.title = "Checking QR — Tirth T QR Hub";
    appEl.innerHTML = "";

    var wrap = document.createElement("section");
    wrap.className = "center-view";
    wrap.setAttribute("aria-busy", "true");

    var card = document.createElement("div");
    card.className = "center-card state-card";

    var spinner = document.createElement("div");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");

    var heading = document.createElement("h1");
    heading.className = "card-heading";
    heading.textContent = "Checking QR code…";

    var sub = document.createElement("p");
    sub.className = "card-body-text";
    sub.textContent = "Verifying status for QR " + id + ".";

    card.appendChild(spinner);
    card.appendChild(heading);
    card.appendChild(sub);
    wrap.appendChild(card);
    appEl.appendChild(wrap);
  }

  function renderActivationSuccess(id, destinationUrl) {
    document.title = "QR Activated — Tirth T QR Hub";
    appEl.innerHTML = "";

    var wrap = document.createElement("section");
    wrap.className = "center-view";

    var card = document.createElement("div");
    card.className = "center-card detail-active view-enter";

    var topRow = document.createElement("div");
    topRow.className = "card-top-row";

    var slotTag = document.createElement("span");
    slotTag.className = "slot-tag";
    slotTag.textContent = "QR " + id;

    var badge = document.createElement("span");
    badge.className = "status-badge status-active";
    badge.innerHTML = '<span class="status-dot" aria-hidden="true"></span><span>Active</span>';

    topRow.appendChild(slotTag);
    topRow.appendChild(badge);
    card.appendChild(topRow);

    var checkWrap = document.createElement("div");
    checkWrap.className = "success-check-wrap";
    checkWrap.setAttribute("aria-hidden", "true");
    checkWrap.innerHTML =
      '<svg class="success-checkmark" viewBox="0 0 52 52">' +
      '<circle class="checkmark-circle" cx="26" cy="26" r="24" fill="none" />' +
      '<path class="checkmark-path" fill="none" d="M14.5 27.2l7.2 7.2 15.8-15.8" />' +
      "</svg>";

    var heading = document.createElement("h1");
    heading.className = "card-heading";
    heading.textContent = "Your QR code has been successfully activated!";

    var note = document.createElement("p");
    note.className = "card-body-text";
    note.textContent =
      "Your QR code remains unchanged. Scanning it from any device will now redirect directly to:";

    var destBox = document.createElement("p");
    destBox.className = "destination-box";
    destBox.textContent = destinationUrl;

    var openBtn = document.createElement("a");
    openBtn.className = "btn btn-open-link";
    openBtn.href = destinationUrl;
    openBtn.rel = "noopener noreferrer";
    openBtn.textContent = "Open Website";

    var testRedirectBtn = document.createElement("a");
    testRedirectBtn.className = "btn btn-secondary btn-wide";
    testRedirectBtn.href = "/qr/" + encodeURIComponent(id);
    testRedirectBtn.textContent = "Test Dynamic Redirect";

    var homeLink = document.createElement("a");
    homeLink.className = "text-link";
    homeLink.href = "/";
    homeLink.textContent = "Back to Home";
    homeLink.addEventListener("click", function (ev) {
      ev.preventDefault();
      navigateTo("/");
    });

    card.appendChild(checkWrap);
    card.appendChild(heading);
    card.appendChild(note);
    card.appendChild(destBox);
    card.appendChild(openBtn);
    card.appendChild(testRedirectBtn);
    card.appendChild(homeLink);
    wrap.appendChild(card);
    appEl.appendChild(wrap);
  }

  function renderAlreadyConnected(id, destinationUrl) {
    document.title = "QR Active — Tirth T QR Hub";
    appEl.innerHTML = "";

    var wrap = document.createElement("section");
    wrap.className = "center-view";

    var card = document.createElement("div");
    card.className = "center-card detail-active view-enter";

    var topRow = document.createElement("div");
    topRow.className = "card-top-row";

    var slotTag = document.createElement("span");
    slotTag.className = "slot-tag";
    slotTag.textContent = "QR " + id;

    var badge = document.createElement("span");
    badge.className = "status-badge status-active";
    badge.innerHTML = '<span class="status-dot" aria-hidden="true"></span><span>Active</span>';

    topRow.appendChild(slotTag);
    topRow.appendChild(badge);
    card.appendChild(topRow);

    var heading = document.createElement("h1");
    heading.className = "card-heading";
    heading.textContent = "This QR code is already connected to a website.";

    var destBox = document.createElement("p");
    destBox.className = "destination-box";
    destBox.textContent = destinationUrl;

    var openBtn = document.createElement("a");
    openBtn.className = "btn btn-open-link";
    openBtn.href = destinationUrl;
    openBtn.rel = "noopener noreferrer";
    openBtn.textContent = "Open Website";

    card.appendChild(heading);
    card.appendChild(destBox);
    card.appendChild(openBtn);
    wrap.appendChild(card);
    appEl.appendChild(wrap);
  }

  function renderConnectYourQrForm(id, token) {
    document.title = "CONNECT YOUR QR — Tirth T QR Hub";
    appEl.innerHTML = "";

    var wrap = document.createElement("section");
    wrap.className = "center-view";

    var card = document.createElement("div");
    card.className = "center-card connect-card hello-entrance";

    var topRow = document.createElement("div");
    topRow.className = "card-top-row";

    var slotTag = document.createElement("span");
    slotTag.className = "slot-tag";
    slotTag.textContent = "QR " + id;

    var badge = document.createElement("span");
    badge.className = "status-badge status-inactive";
    badge.innerHTML = '<span class="status-dot" aria-hidden="true"></span><span>Inactive</span>';

    topRow.appendChild(slotTag);
    topRow.appendChild(badge);
    card.appendChild(topRow);

    var inactiveNotice = document.createElement("p");
    inactiveNotice.className = "status-caption";
    inactiveNotice.textContent = "This QR code has not been activated yet.";
    card.appendChild(inactiveNotice);

    var heading = document.createElement("h1");
    heading.className = "connect-heading";
    heading.textContent = "CONNECT YOUR QR";
    card.appendChild(heading);

    var subtitle = document.createElement("p");
    subtitle.className = "connect-subtitle";
    subtitle.textContent = "Connect your QR code to your website in just a few seconds.";
    card.appendChild(subtitle);

    var desc = document.createElement("p");
    desc.className = "card-body-text";
    desc.textContent = "Connect your QR code to your official website.";
    card.appendChild(desc);

    var form = document.createElement("form");
    form.className = "connect-form";
    form.noValidate = true;

    var label = document.createElement("label");
    label.className = "field-label";
    label.setAttribute("for", "website-url-input");
    label.textContent = "Official Website URL";

    var input = document.createElement("input");
    input.id = "website-url-input";
    input.className = "text-input text-input-lg";
    input.type = "url";
    input.inputMode = "url";
    input.autocomplete = "url";
    input.placeholder = "Paste your website URL here...";
    input.required = true;
    input.setAttribute("aria-describedby", "website-url-error");

    var fieldError = document.createElement("p");
    fieldError.id = "website-url-error";
    fieldError.className = "field-error";
    fieldError.setAttribute("role", "alert");
    fieldError.hidden = true;

    var submitErrorBox = document.createElement("div");
    submitErrorBox.className = "inline-error-panel";
    submitErrorBox.hidden = true;

    var submitErrorText = document.createElement("p");
    submitErrorText.className = "inline-error-text";
    submitErrorBox.appendChild(submitErrorText);

    var retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn-secondary btn-sm";
    retryBtn.textContent = "Try again";
    submitErrorBox.appendChild(retryBtn);

    var activateBtn = document.createElement("button");
    activateBtn.type = "submit";
    activateBtn.className = "btn btn-activate";
    activateBtn.textContent = "ACTIVATE QR";

    form.appendChild(label);
    form.appendChild(input);
    form.appendChild(fieldError);
    form.appendChild(submitErrorBox);
    form.appendChild(activateBtn);
    card.appendChild(form);
    wrap.appendChild(card);
    appEl.appendChild(wrap);

    var isSubmitting = false;

    input.addEventListener("input", function () {
      if (!fieldError.hidden) {
        fieldError.hidden = true;
        input.removeAttribute("aria-invalid");
      }
      if (!submitErrorBox.hidden) {
        submitErrorBox.hidden = true;
      }
    });

    async function submitActivation() {
      if (isSubmitting) {
        return;
      }
      var trimmed = input.value.trim();
      input.value = trimmed;

      var check = validateWebsiteUrl(trimmed);
      if (!check.valid) {
        fieldError.textContent = check.message;
        fieldError.hidden = false;
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
      }

      fieldError.hidden = true;
      input.removeAttribute("aria-invalid");
      submitErrorBox.hidden = true;

      isSubmitting = true;
      activateBtn.disabled = true;
      activateBtn.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span> Activating…';
      input.disabled = true;

      try {
        var result = await apiRequest("/api/qr/" + encodeURIComponent(id) + "/activate", {
          method: "POST",
          body: JSON.stringify({ url: check.url, token: token })
        });
        renderActivationSuccess(id, result.destinationUrl);
      } catch (err) {
        if (err.status === 409 && err.data && err.data.destinationUrl) {
          renderAlreadyConnected(id, err.data.destinationUrl);
          return;
        }
        isSubmitting = false;
        activateBtn.disabled = false;
        activateBtn.textContent = "ACTIVATE QR";
        input.disabled = false;
        submitErrorText.textContent = err.message || "Please enter a valid website URL.";
        submitErrorBox.hidden = false;
      }
    }

    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      submitActivation();
    });

    retryBtn.addEventListener("click", function () {
      submitActivation();
    });
  }

  async function loadScanView(id, token) {
    renderScanLoading(id);
    try {
      var query = token ? "?token=" + encodeURIComponent(token) : "";
      var data = await apiRequest("/api/qr/" + encodeURIComponent(id) + query, { method: "GET" });
      var currentRoute = parseRoute();
      if (currentRoute.view !== "scan" || currentRoute.id !== id) {
        return;
      }

      if (data.status === "active" && data.destinationUrl) {
        window.location.replace(data.destinationUrl);
        return;
      }

      if (!data.tokenValid) {
        appEl.innerHTML = "";
        var wrap = document.createElement("section");
        wrap.className = "center-view";
        wrap.appendChild(
          buildErrorCard(
            "Activation Token Required",
            "This QR code has not been activated yet. Please scan the official QR code to open the activation screen.",
            null,
            "/",
            "Back to Home"
          )
        );
        appEl.appendChild(wrap);
        return;
      }

      renderConnectYourQrForm(id, token);
    } catch (err) {
      var wrapErr = document.createElement("section");
      wrapErr.className = "center-view";
      appEl.innerHTML = "";
      wrapErr.appendChild(
        buildErrorCard(
          err.status === 404 ? "QR Code Unavailable" : "Unable to Load QR",
          err.message || "This QR code is no longer available.",
          err.status === 404
            ? null
            : function () {
                loadScanView(id, token);
              },
          "/",
          "Back to Home"
        )
      );
      appEl.appendChild(wrapErr);
    }
  }

  /* ==========================================================================
     ADMIN DASHBOARD (/admin)
     ========================================================================== */

  function renderAdminLogin() {
    document.title = "Admin Sign In — Tirth T QR Hub";
    appEl.innerHTML = "";

    var wrap = document.createElement("section");
    wrap.className = "center-view";

    var card = document.createElement("div");
    card.className = "center-card view-enter";

    var tag = document.createElement("span");
    tag.className = "pill-tag";
    tag.textContent = "Admin";

    var heading = document.createElement("h1");
    heading.className = "card-heading";
    heading.textContent = "Admin Sign In";

    var sub = document.createElement("p");
    sub.className = "card-body-text";
    sub.textContent = "Enter the admin password to generate, update, and manage QR codes.";

    var form = document.createElement("form");
    form.className = "admin-login-form";
    form.noValidate = true;

    var passLabel = document.createElement("label");
    passLabel.className = "field-label";
    passLabel.setAttribute("for", "admin-password-input");
    passLabel.textContent = "Admin password";

    var passInput = document.createElement("input");
    passInput.id = "admin-password-input";
    passInput.className = "text-input";
    passInput.type = "password";
    passInput.autocomplete = "current-password";
    passInput.placeholder = "Enter admin password";
    passInput.required = true;

    var errBox = document.createElement("div");
    errBox.className = "inline-error-panel";
    errBox.hidden = true;

    var errText = document.createElement("p");
    errText.className = "inline-error-text";
    errText.setAttribute("role", "alert");
    errBox.appendChild(errText);

    var submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn btn-primary btn-wide";
    submitBtn.textContent = "Open Admin Dashboard";

    form.appendChild(passLabel);
    form.appendChild(passInput);
    form.appendChild(errBox);
    form.appendChild(submitBtn);

    var backLink = document.createElement("a");
    backLink.className = "text-link";
    backLink.href = "/";
    backLink.textContent = "Back to Home";
    backLink.addEventListener("click", function (ev) {
      ev.preventDefault();
      navigateTo("/");
    });

    card.appendChild(tag);
    card.appendChild(heading);
    card.appendChild(sub);
    card.appendChild(form);
    card.appendChild(backLink);
    wrap.appendChild(card);
    appEl.appendChild(wrap);

    var signingIn = false;

    passInput.addEventListener("input", function () {
      if (!errBox.hidden) {
        errBox.hidden = true;
      }
    });

    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      if (signingIn) {
        return;
      }
      signingIn = true;
      submitBtn.disabled = true;
      submitBtn.textContent = "Signing in…";
      errBox.hidden = true;

      try {
        await apiRequest("/api/admin/login", {
          method: "POST",
          body: JSON.stringify({ password: passInput.value })
        });
        adminAuthenticated = true;
        await fetchAdminCodes();
      } catch (err) {
        signingIn = false;
        submitBtn.disabled = false;
        submitBtn.textContent = "Open Admin Dashboard";
        errText.textContent = err.message || "Wrong password. Please try again.";
        errBox.hidden = false;
        passInput.focus();
      }
    });
  }

  function buildAdminCodeCard(code, index) {
    var isActive = code.status === "active" && Boolean(code.destinationUrl);
    var scanUrl = buildQrScanUrl(code.id, code.token);

    var card = document.createElement("article");
    card.className = "qr-card " + (isActive ? "is-active" : "is-inactive");
    card.style.setProperty("--stagger-index", String(index));

    var header = document.createElement("div");
    header.className = "qr-card-header";

    var idWrap = document.createElement("div");
    idWrap.className = "qr-card-title-group";

    var title = document.createElement("h2");
    title.className = "qr-card-number";
    title.textContent = code.id;

    var meta = document.createElement("span");
    meta.className = "qr-card-date";
    meta.textContent =
      "Created " + formatDateTime(code.createdAt) + " · " + code.scanCount + " scans";

    idWrap.appendChild(title);
    idWrap.appendChild(meta);

    var badge = document.createElement("span");
    badge.className = "status-badge " + (isActive ? "status-active" : "status-inactive");
    badge.innerHTML =
      '<span class="status-dot" aria-hidden="true"></span><span>' +
      (isActive ? "Active" : "Inactive") +
      "</span>";

    header.appendChild(idWrap);
    header.appendChild(badge);
    card.appendChild(header);

    var plate = document.createElement("div");
    plate.className = "qr-plate";

    var qrBox = document.createElement("div");
    qrBox.className = "qr-canvas-box";
    qrBox.setAttribute("role", "img");
    renderQrGraphic(qrBox, scanUrl, code.id, 176);
    plate.appendChild(qrBox);
    card.appendChild(plate);

    var linkDisplay = document.createElement("p");
    linkDisplay.className = "qr-connected-link " + (isActive ? "has-link" : "no-link");
    linkDisplay.textContent = isActive
      ? code.destinationUrl
      : "This QR code has not been activated yet.";
    card.appendChild(linkDisplay);

    var detailsMeta = document.createElement("p");
    detailsMeta.className = "qr-meta-line";
    detailsMeta.textContent =
      "Token: " +
      code.token.slice(0, 8) +
      "… · Updated " +
      formatDateTime(code.updatedAt) +
      (code.activatedAt ? " · Activated " + formatDateTime(code.activatedAt) : "");
    card.appendChild(detailsMeta);

    var scanLinkRow = document.createElement("div");
    scanLinkRow.className = "qr-scan-row";

    var openScanLink = document.createElement("a");
    openScanLink.className = "text-link";
    openScanLink.href = scanUrl;
    openScanLink.target = "_blank";
    openScanLink.rel = "noopener noreferrer";
    openScanLink.textContent = isActive ? "Test Redirect" : "Open QR Page";
    scanLinkRow.appendChild(openScanLink);
    card.appendChild(scanLinkRow);

    if (editingCodeId === code.id) {
      var editForm = document.createElement("form");
      editForm.className = "inline-editor";
      editForm.noValidate = true;

      var editLabel = document.createElement("label");
      editLabel.className = "field-label";
      editLabel.setAttribute("for", "edit-url-" + code.id);
      editLabel.textContent = "Destination URL (http:// or https://)";

      var editInput = document.createElement("input");
      editInput.id = "edit-url-" + code.id;
      editInput.className = "text-input";
      editInput.type = "url";
      editInput.placeholder = "Paste your website URL here...";
      editInput.value = code.destinationUrl || "";

      var editErr = document.createElement("p");
      editErr.className = "field-error";
      editErr.setAttribute("role", "alert");
      editErr.hidden = true;

      var editBtns = document.createElement("div");
      editBtns.className = "inline-editor-actions";

      var saveBtn = document.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "btn btn-primary btn-sm";
      saveBtn.textContent = isActive ? "Update URL" : "Activate QR";

      var deactivateBtn = document.createElement("button");
      deactivateBtn.type = "button";
      deactivateBtn.className = "btn btn-secondary btn-sm";
      deactivateBtn.textContent = "Deactivate";
      deactivateBtn.disabled = !isActive;

      var cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-ghost btn-sm";
      cancelBtn.textContent = "Cancel";

      editBtns.appendChild(saveBtn);
      editBtns.appendChild(deactivateBtn);
      editBtns.appendChild(cancelBtn);
      editForm.appendChild(editLabel);
      editForm.appendChild(editInput);
      editForm.appendChild(editErr);
      editForm.appendChild(editBtns);
      card.appendChild(editForm);

      cancelBtn.addEventListener("click", function () {
        editingCodeId = null;
        renderAdminDashboard();
      });

      async function saveUpdate(payload, successMsg) {
        saveBtn.disabled = true;
        deactivateBtn.disabled = true;
        cancelBtn.disabled = true;
        saveBtn.textContent = "Saving…";
        try {
          var res = await apiRequest("/api/admin/codes/" + encodeURIComponent(code.id), {
            method: "PATCH",
            body: JSON.stringify(payload)
          });
          adminCodes = adminCodes.map(function (c) {
            return c.id === code.id ? res.code : c;
          });
          adminExamples = adminExamples.map(function (c) {
            return c.id === code.id ? res.code : c;
          });
          editingCodeId = null;
          adminFeedback = { type: "success", text: successMsg };
          renderAdminDashboard();
        } catch (err) {
          saveBtn.disabled = false;
          deactivateBtn.disabled = !isActive;
          cancelBtn.disabled = false;
          saveBtn.textContent = isActive ? "Update URL" : "Activate QR";
          editErr.textContent = err.message || "Please enter a valid website URL.";
          editErr.hidden = false;
        }
      }

      editForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var trimmed = editInput.value.trim();
        editInput.value = trimmed;
        var check = validateWebsiteUrl(trimmed);
        if (!check.valid) {
          editErr.textContent = check.message;
          editErr.hidden = false;
          return;
        }
        editErr.hidden = true;
        saveUpdate(
          { destinationUrl: check.url },
          "Updated destination URL for QR " + code.id + "."
        );
      });

      deactivateBtn.addEventListener("click", function () {
        saveUpdate({ action: "deactivate" }, "Deactivated QR " + code.id + ".");
      });
    }

    if (confirmingDeleteId === code.id) {
      var confirmBox = document.createElement("div");
      confirmBox.className = "confirm-delete-box";
      confirmBox.setAttribute("role", "alert");

      var confirmMsg = document.createElement("p");
      confirmMsg.className = "confirm-delete-text";
      confirmMsg.textContent = "Delete QR " + code.id + "? Printed scans will stop working.";

      var deleteErr = document.createElement("p");
      deleteErr.className = "field-error";
      deleteErr.hidden = true;

      var confirmBtns = document.createElement("div");
      confirmBtns.className = "inline-editor-actions";

      var confirmYes = document.createElement("button");
      confirmYes.type = "button";
      confirmYes.className = "btn btn-danger btn-sm";
      confirmYes.textContent = "Confirm Delete";

      var confirmNo = document.createElement("button");
      confirmNo.type = "button";
      confirmNo.className = "btn btn-secondary btn-sm";
      confirmNo.textContent = "Keep";

      confirmBtns.appendChild(confirmYes);
      confirmBtns.appendChild(confirmNo);
      confirmBox.appendChild(confirmMsg);
      confirmBox.appendChild(deleteErr);
      confirmBox.appendChild(confirmBtns);
      card.appendChild(confirmBox);

      confirmNo.addEventListener("click", function () {
        confirmingDeleteId = null;
        renderAdminDashboard();
      });

      confirmYes.addEventListener("click", async function () {
        confirmYes.disabled = true;
        confirmNo.disabled = true;
        confirmYes.textContent = "Deleting…";
        try {
          await apiRequest("/api/admin/codes/" + encodeURIComponent(code.id), {
            method: "DELETE"
          });
          adminCodes = adminCodes.filter(function (c) {
            return c.id !== code.id;
          });
          confirmingDeleteId = null;
          adminFeedback = { type: "success", text: "Deleted QR " + code.id + "." };
          renderAdminDashboard();
        } catch (err) {
          confirmYes.disabled = false;
          confirmNo.disabled = false;
          confirmYes.textContent = "Confirm Delete";
          deleteErr.textContent = err.message || "Could not delete QR code.";
          deleteErr.hidden = false;
        }
      });
    }

    var actions = document.createElement("div");
    actions.className = "admin-card-actions";

    var downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "btn btn-primary btn-sm";
    downloadBtn.textContent = "Download QR";
    downloadBtn.addEventListener("click", function () {
      downloadQrPng(qrBox, code.id);
    });

    var copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-secondary btn-sm";
    copyBtn.textContent = "Copy QR Link";
    copyBtn.addEventListener("click", async function () {
      try {
        await copyTextToClipboard(scanUrl);
        copyBtn.textContent = "Copied!";
        window.setTimeout(function () {
          copyBtn.textContent = "Copy QR Link";
        }, 1600);
      } catch (_err) {
        adminFeedback = { type: "error", text: "Could not copy automatically." };
        renderAdminDashboard();
      }
    });

    var editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-secondary btn-sm";
    editBtn.textContent = isActive ? "Edit URL" : "Activate / Edit";
    editBtn.addEventListener("click", function () {
      editingCodeId = editingCodeId === code.id ? null : code.id;
      confirmingDeleteId = null;
      renderAdminDashboard();
    });

    var removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn btn-ghost-danger btn-sm";
    removeBtn.textContent = "Delete";
    removeBtn.addEventListener("click", function () {
      confirmingDeleteId = confirmingDeleteId === code.id ? null : code.id;
      editingCodeId = null;
      renderAdminDashboard();
    });

    actions.appendChild(downloadBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(editBtn);
    if (!code.isPublicExample) {
      actions.appendChild(removeBtn);
    }
    card.appendChild(actions);

    return card;
  }

  function renderAdminDashboard() {
    document.title = "Admin Dashboard — Tirth T QR Hub";
    appEl.innerHTML = "";

    var animateClass = !hasAnimatedAdmin ? " animate-on-load" : "";
    hasAnimatedAdmin = true;

    var view = document.createElement("div");
    view.className = "admin-view" + animateClass;

    var header = document.createElement("header");
    header.className = "hero admin-hero";

    var topMeta = document.createElement("div");
    topMeta.className = "admin-hero-top";

    var rolePill = document.createElement("span");
    rolePill.className = "hero-eyebrow";
    rolePill.textContent = "Admin Dashboard · Database Connected";

    var headerBtns = document.createElement("div");
    headerBtns.className = "admin-header-btns";

    var publicBtn = document.createElement("a");
    publicBtn.className = "btn btn-secondary btn-sm";
    publicBtn.href = "/";
    publicBtn.textContent = "Public Page";
    publicBtn.addEventListener("click", function (ev) {
      ev.preventDefault();
      navigateTo("/");
    });

    var refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "btn btn-secondary btn-sm";
    refreshBtn.textContent = "Refresh";
    refreshBtn.addEventListener("click", function () {
      fetchAdminCodes();
    });

    var logoutBtn = document.createElement("button");
    logoutBtn.type = "button";
    logoutBtn.className = "btn btn-secondary btn-sm";
    logoutBtn.textContent = "Log out";
    logoutBtn.addEventListener("click", async function () {
      logoutBtn.disabled = true;
      await apiRequest("/api/admin/logout", { method: "POST" }).catch(function () {});
      adminAuthenticated = false;
      adminCodes = [];
      adminExamples = [];
      adminFeedback = null;
      editingCodeId = null;
      confirmingDeleteId = null;
      renderAdminLogin();
    });

    headerBtns.appendChild(publicBtn);
    headerBtns.appendChild(refreshBtn);
    headerBtns.appendChild(logoutBtn);

    topMeta.appendChild(rolePill);
    topMeta.appendChild(headerBtns);

    var title = document.createElement("h1");
    title.className = "hero-title";
    title.innerHTML = 'Tirth T <span class="hero-accent">Admin</span>';

    var activeTotal = adminCodes.filter(function (c) {
      return c.status === "active";
    }).length;
    var totalScans = adminCodes.reduce(function (sum, c) {
      return sum + (c.scanCount || 0);
    }, 0);

    var stats = document.createElement("p");
    stats.className = "hero-summary";
    stats.textContent =
      adminCodes.length +
      " QR codes · " +
      activeTotal +
      " active · " +
      totalScans +
      " total redirects";

    header.appendChild(topMeta);
    header.appendChild(title);
    header.appendChild(stats);
    view.appendChild(header);

    var toolbar = document.createElement("section");
    toolbar.className = "admin-toolbar";
    toolbar.setAttribute("aria-label", "Generate QR codes");

    var addOneBtn = document.createElement("button");
    addOneBtn.type = "button";
    addOneBtn.className = "btn btn-primary";
    addOneBtn.textContent = isCreatingCodes ? "Generating…" : "Generate QR Code";
    addOneBtn.disabled = isCreatingCodes;

    var batchForm = document.createElement("form");
    batchForm.className = "batch-form";

    var batchLabel = document.createElement("label");
    batchLabel.className = "sr-only";
    batchLabel.setAttribute("for", "batch-count-input");
    batchLabel.textContent = "Number of QR codes to generate (1 to 20)";

    var batchInput = document.createElement("input");
    batchInput.id = "batch-count-input";
    batchInput.className = "number-input";
    batchInput.type = "number";
    batchInput.min = "1";
    batchInput.max = "20";
    batchInput.value = "5";
    batchInput.disabled = isCreatingCodes;

    var batchBtn = document.createElement("button");
    batchBtn.type = "submit";
    batchBtn.className = "btn btn-secondary";
    batchBtn.textContent = isCreatingCodes ? "Generating…" : "Generate Multiple";
    batchBtn.disabled = isCreatingCodes;

    batchForm.appendChild(batchLabel);
    batchForm.appendChild(batchInput);
    batchForm.appendChild(batchBtn);

    toolbar.appendChild(addOneBtn);
    toolbar.appendChild(batchForm);
    view.appendChild(toolbar);

    if (adminFeedback) {
      var fb = document.createElement("div");
      fb.className =
        "feedback-banner " + (adminFeedback.type === "error" ? "is-error" : "is-success");
      fb.setAttribute("role", adminFeedback.type === "error" ? "alert" : "status");
      var fbText = document.createElement("span");
      fbText.textContent = adminFeedback.text;
      fb.appendChild(fbText);
      view.appendChild(fb);
    }

    async function handleGenerate(count, triggerBtn, busyText) {
      if (isCreatingCodes) {
        return;
      }
      isCreatingCodes = true;
      adminFeedback = null;
      triggerBtn.disabled = true;
      triggerBtn.textContent = busyText;
      try {
        var res = await apiRequest("/api/admin/codes", {
          method: "POST",
          body: JSON.stringify({ count: count })
        });
        isCreatingCodes = false;
        adminCodes = (res.codes || []).concat(adminCodes);
        adminFeedback = {
          type: "success",
          text: count === 1 ? "Generated 1 new QR code." : "Generated " + count + " new QR codes."
        };
        renderAdminDashboard();
      } catch (err) {
        isCreatingCodes = false;
        adminFeedback = { type: "error", text: err.message || "Could not create QR codes." };
        renderAdminDashboard();
      }
    }

    addOneBtn.addEventListener("click", function () {
      handleGenerate(1, addOneBtn, "Generating…");
    });

    batchForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var parsed = parseInt(batchInput.value, 10);
      if (isNaN(parsed) || parsed < 1 || parsed > 20) {
        adminFeedback = { type: "error", text: "Enter a number from 1 to 20." };
        renderAdminDashboard();
        return;
      }
      handleGenerate(parsed, batchBtn, "Generating…");
    });

    if (adminLoading) {
      var loadingBox = document.createElement("div");
      loadingBox.className = "center-card state-card";
      loadingBox.innerHTML =
        '<div class="spinner" aria-hidden="true"></div><p class="card-body-text">Loading QR codes…</p>';
      view.appendChild(loadingBox);
    } else if (adminError) {
      view.appendChild(
        buildErrorCard("Could not load QR codes", adminError, function () {
          fetchAdminCodes();
        })
      );
    } else {
      if (adminCodes.length === 0) {
        var emptyCard = document.createElement("div");
        emptyCard.className = "center-card state-card";

        var emptyHeading = document.createElement("h2");
        emptyHeading.className = "card-heading";
        emptyHeading.textContent = "No QR codes yet";

        var emptyDesc = document.createElement("p");
        emptyDesc.className = "card-body-text";
        emptyDesc.textContent = "Generate your first QR codes to download and share.";

        var firstFiveBtn = document.createElement("button");
        firstFiveBtn.type = "button";
        firstFiveBtn.className = "btn btn-primary btn-wide";
        firstFiveBtn.textContent = "Generate 5 QR Codes";
        firstFiveBtn.addEventListener("click", function () {
          handleGenerate(5, firstFiveBtn, "Generating 5 codes…");
        });

        emptyCard.appendChild(emptyHeading);
        emptyCard.appendChild(emptyDesc);
        emptyCard.appendChild(firstFiveBtn);
        view.appendChild(emptyCard);
      } else {
        var grid = document.createElement("section");
        grid.className = "qr-grid";
        grid.setAttribute("aria-label", "Admin QR codes");
        for (var i = 0; i < adminCodes.length; i += 1) {
          grid.appendChild(buildAdminCodeCard(adminCodes[i], i));
        }
        view.appendChild(grid);
      }

      if (adminExamples.length > 0) {
        var exSection = document.createElement("section");
        exSection.className = "public-examples-section";
        exSection.style.marginTop = "2rem";
        exSection.setAttribute("aria-label", "Starter Home QR codes");

        var exHeader = document.createElement("div");
        exHeader.className = "section-header";

        var exH2 = document.createElement("h2");
        exH2.className = "section-heading";
        exH2.textContent = "Starter Home QR Codes";

        var exSub = document.createElement("p");
        exSub.className = "section-subheading";
        exSub.textContent = "Manage destination URLs and activation status for the public starter QR codes.";

        exHeader.appendChild(exH2);
        exHeader.appendChild(exSub);
        exSection.appendChild(exHeader);

        var exGrid = document.createElement("div");
        exGrid.className = "qr-grid";
        for (var j = 0; j < adminExamples.length; j += 1) {
          exGrid.appendChild(buildAdminCodeCard(adminExamples[j], j));
        }
        exSection.appendChild(exGrid);
        view.appendChild(exSection);
      }
    }

    appEl.appendChild(view);
  }

  async function fetchAdminCodes() {
    adminLoading = true;
    adminError = "";
    renderAdminDashboard();
    try {
      var data = await apiRequest("/api/admin/codes", { method: "GET" });
      adminLoading = false;
      adminCodes = Array.isArray(data.codes) ? data.codes : [];
      adminExamples = Array.isArray(data.examples) ? data.examples : [];
      renderAdminDashboard();
    } catch (err) {
      adminLoading = false;
      if (err.status === 401) {
        adminAuthenticated = false;
        renderAdminLogin();
        return;
      }
      adminError = err.message || "Could not load QR codes.";
      renderAdminDashboard();
    }
  }

  async function loadAdminView() {
    if (adminAuthenticated) {
      await fetchAdminCodes();
      return;
    }
    document.title = "Admin — Tirth T QR Hub";
    appEl.innerHTML =
      '<section class="center-view"><div class="center-card state-card"><div class="spinner" aria-hidden="true"></div><p class="card-body-text">Checking admin session…</p></div></section>';

    try {
      var data = await apiRequest("/api/admin/session", { method: "GET" });
      adminAuthenticated = Boolean(data.authenticated);
      if (adminAuthenticated) {
        await fetchAdminCodes();
      } else {
        renderAdminLogin();
      }
    } catch (err) {
      appEl.innerHTML = "";
      var wrap = document.createElement("section");
      wrap.className = "center-view";
      wrap.appendChild(
        buildErrorCard("Connection Error", err.message, function () {
          loadAdminView();
        })
      );
      appEl.appendChild(wrap);
    }
  }

  /* ==========================================================================
     NOT FOUND & ROUTER
     ========================================================================== */

  function handleRoute() {
    var route = parseRoute();

    if (route.view === "home") {
      renderHomeView();
      return;
    }

    if (route.view === "scan") {
      loadScanView(route.id, route.token);
      return;
    }

    if (route.view === "admin") {
      loadAdminView();
      return;
    }

    document.title = "Page Not Found — Tirth T QR Hub";
    appEl.innerHTML = "";
    var wrap = document.createElement("section");
    wrap.className = "center-view";
    wrap.appendChild(
      buildErrorCard(
        "Page not found",
        "The requested page could not be found.",
        null,
        "/",
        "Back to Home"
      )
    );
    appEl.appendChild(wrap);
  }

  window.addEventListener("online", syncNetworkBanner);
  window.addEventListener("offline", syncNetworkBanner);
  window.addEventListener("popstate", handleRoute);
  window.addEventListener("hashchange", handleRoute);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      syncNetworkBanner();
      handleRoute();
    });
  } else {
    syncNetworkBanner();
    handleRoute();
  }
})();
