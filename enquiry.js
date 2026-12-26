(function () {
  "use strict";

  var form = document.getElementById("enquiry-form");
  if (!form) return;

  var statusEl = document.getElementById("enquiry-status");
  var button = form.querySelector('button[type="submit"]');
  var defaultButtonText = button ? button.textContent : "Send Enquiry";
  var ENDPOINT = "/api/lead";
  var FALLBACK =
    "We could not send your enquiry right now. Please try again or call / WhatsApp +91 8977826933.";

  function field(id) {
    return document.getElementById(id);
  }

  function value(id) {
    var el = field(id);
    return el && typeof el.value === "string" ? el.value.trim() : "";
  }

  function checked(id) {
    var el = field(id);
    return Boolean(el && el.checked === true);
  }

  function setStatus(kind, message) {
    if (!statusEl) return;
    statusEl.textContent = message || "";
    statusEl.className = "form-note form-status" + (kind ? " is-" + kind : "");
    statusEl.hidden = !message;
  }

  function setBusy(busy) {
    if (!button) return;
    button.disabled = Boolean(busy);
    button.setAttribute("aria-busy", busy ? "true" : "false");
    button.textContent = busy ? "Sending..." : defaultButtonText;
  }

  function focusField(id) {
    var el = field(id);
    if (el && typeof el.focus === "function") el.focus();
  }

  function validate(payload) {
    if (!payload.name || payload.name.length < 2) {
      return { field: "name", message: "Please enter your full name." };
    }

    var digits = payload.phone.replace(/\D/g, "");
    if (digits.length === 12 && digits.indexOf("91") === 0) digits = digits.slice(2);
    else if (digits.length === 11 && digits.charAt(0) === "0") digits = digits.slice(1);
    if (!/^[6-9]\d{9}$/.test(digits)) {
      return { field: "phone", message: "Please enter a valid 10-digit Indian mobile number." };
    }

    if (!payload.email || !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(payload.email)) {
      return { field: "email", message: "Please enter a valid email address." };
    }

    if (payload.message && payload.message.length > 1800) {
      return { field: "message", message: "Please keep your message under 1,800 characters." };
    }

    if (payload.consent !== true) {
      return {
        field: "consent",
        message: "Please tick the consent box so we can contact you about your enquiry.",
      };
    }

    return null;
  }

  function readPayload() {
    return {
      name: value("name"),
      phone: value("phone"),
      email: value("email"),
      service: value("service"),
      message: value("message"),
      consent: checked("consent"),
    };
  }

  function showErrorResponse(data, status) {
    if (status === 401) {
      setStatus(
        "error",
        "The enquiry service is temporarily unavailable. Please call / WhatsApp +91 8977826933.",
      );
      return;
    }

    var errors = [];
    if (data && Array.isArray(data.errors)) {
      errors = data.errors.filter(function (entry) {
        return typeof entry === "string" && entry.trim();
      });
    }
    if (errors.length) {
      setStatus("error", errors.join(" "));
      return;
    }

    if (data && typeof data.message === "string" && data.message.trim()) {
      setStatus("error", data.message.trim());
      return;
    }

    setStatus("error", FALLBACK);
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (button && button.disabled) return;

    setStatus("", "");
    var payload = readPayload();
    var problem = validate(payload);
    if (problem) {
      setStatus("error", problem.message);
      focusField(problem.field);
      return;
    }

    setBusy(true);
    fetch(ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            return { response: response, data: data };
          });
      })
      .then(function (result) {
        var data = result.data || {};
        if (result.response.ok && data.ok === true) {
          setStatus(
            "success",
            data.message || "Thank you! Your enquiry has been received. Our team will contact you shortly.",
          );
          if (typeof form.reset === "function") form.reset();
          return;
        }
        showErrorResponse(data, result.response.status);
      })
      .catch(function () {
        setStatus("error", FALLBACK);
      })
      .then(function () {
        setBusy(false);
      });
  });
})();
