import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../enquiry.js", import.meta.url), "utf8");

class FakeNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    this.disabled = false;
    this.hidden = false;
    this.value = "";
    this.checked = false;
    this.focused = false;
    this._text = "";
  }

  get textContent() {
    return this._text;
  }

  set textContent(value) {
    this._text = String(value);
  }

  addEventListener(type, listener) {
    (this.listeners[type] ||= []).push(listener);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name];
  }

  focus() {
    this.focused = true;
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function wait(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createHarness(fetchImpl, { includeConsent = true } = {}) {
  const fields = {
    name: new FakeNode("input"),
    phone: new FakeNode("input"),
    email: new FakeNode("input"),
    service: new FakeNode("select"),
    message: new FakeNode("textarea"),
    consent: new FakeNode("input"),
  };
  const form = new FakeNode("form");
  const status = new FakeNode("p");
  const button = new FakeNode("button");
  button.textContent = "Send Enquiry";
  let resetCount = 0;

  form.querySelector = (selector) => (selector.includes("button") ? button : null);
  form.reset = () => {
    resetCount += 1;
    for (const field of Object.values(fields)) {
      field.value = "";
      field.checked = false;
    }
  };

  const elements = {
    "enquiry-form": form,
    "enquiry-status": status,
    ...fields,
  };
  if (!includeConsent) delete elements.consent;

  const document = {
    getElementById(id) {
      return elements[id] || null;
    },
  };

  const calls = [];
  const fetchStub = (url, options) => {
    calls.push({ url, options });
    return fetchImpl(url, options);
  };

  new Function("document", "fetch", source)(document, fetchStub);
  return { form, fields, status, button, calls, getResetCount: () => resetCount };
}

function submit(harness) {
  const listeners = harness.form.listeners.submit || [];
  for (const listener of listeners) listener({ preventDefault() {} });
  return wait();
}

test("valid website enquiry posts existing fields to the server endpoint", async () => {
  const harness = createHarness(() =>
    Promise.resolve(
      jsonResponse({
        ok: true,
        success: true,
        message: "Thank you! Your enquiry has been received. Our team will contact you shortly.",
        lead_type: "new",
        reference_id: "LI-20261226-123456",
      }),
    ),
  );

  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "+91 98765 43210";
  harness.fields.email.value = "asha@example.com";
  harness.fields.service.value = "Health Insurance";
  harness.fields.message.value = "Need health cover guidance";
  harness.fields.consent.checked = true;

  await submit(harness);

  assert.equal(harness.calls.length, 1);
  const call = harness.calls[0];
  assert.equal(call.url, "/api/lead");
  assert.equal(call.options.method, "POST");
  assert.equal(call.options.headers["Content-Type"], "application/json");
  assert.equal(call.options.headers["x-webhook-secret"], undefined);
  assert.deepEqual(JSON.parse(call.options.body), {
    name: "Asha Rao",
    phone: "+91 98765 43210",
    email: "asha@example.com",
    service: "Health Insurance",
    message: "Need health cover guidance",
    consent: true,
  });
  assert.match(harness.status.textContent, /Thank you! Your enquiry has been received/);
  assert.equal(harness.status.className, "form-note form-status is-success");
  assert.equal(harness.status.hidden, false);
  assert.equal(harness.getResetCount(), 1);
  assert.equal(harness.button.disabled, false);
  assert.equal(harness.button.textContent, "Send Enquiry");
});

test("validation errors are displayed clearly without resetting the form", async () => {
  const harness = createHarness(() =>
    Promise.resolve(
      jsonResponse(
        {
          ok: false,
          code: "validation_error",
          message: "Please correct the highlighted fields and try again.",
          errors: ["Please enter a valid 10-digit Indian mobile number."],
        },
        400,
      ),
    ),
  );

  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "9876543210";
  harness.fields.email.value = "asha@example.com";
  harness.fields.service.value = "Life Insurance";
  harness.fields.message.value = "Need guidance";
  harness.fields.consent.checked = true;

  await submit(harness);

  assert.match(harness.status.textContent, /valid 10-digit Indian mobile number/);
  assert.equal(harness.status.className, "form-note form-status is-error");
  assert.equal(harness.getResetCount(), 0);
  assert.equal(harness.button.disabled, false);
});

test("unauthorized and CRM failure responses show a clear fallback message", async () => {
  const harness = createHarness(() =>
    Promise.resolve(
      jsonResponse(
        {
          ok: false,
          code: "crm_unavailable",
          message: "We could not save your enquiry right now. Please try again in a few minutes.",
        },
        503,
      ),
    ),
  );

  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "9876543210";
  harness.fields.email.value = "asha@example.com";
  harness.fields.service.value = "Life Insurance";
  harness.fields.message.value = "Need guidance";
  harness.fields.consent.checked = true;

  await submit(harness);
  assert.match(harness.status.textContent, /could not save your enquiry/i);
  assert.equal(harness.button.disabled, false);

  const unauthorized = createHarness(() => Promise.resolve(jsonResponse({}, 401)));
  unauthorized.fields.name.value = "Asha Rao";
  unauthorized.fields.phone.value = "9876543210";
  unauthorized.fields.email.value = "asha@example.com";
  unauthorized.fields.consent.checked = true;
  await submit(unauthorized);
  assert.match(unauthorized.status.textContent, /temporarily unavailable/i);
  assert.match(unauthorized.status.textContent, /8977826933/);
  assert.equal(unauthorized.button.disabled, false);
});

test("network failure shows a retry and contact fallback", async () => {
  const harness = createHarness(() => Promise.reject(new TypeError("network down")));

  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "9876543210";
  harness.fields.email.value = "asha@example.com";
  harness.fields.consent.checked = true;

  await submit(harness);
  assert.match(harness.status.textContent, /could not send your enquiry right now/i);
  assert.match(harness.status.textContent, /8977826933/);
  assert.equal(harness.status.className, "form-note form-status is-error");
  assert.equal(harness.button.disabled, false);
});

test("client-side checks stop invalid submissions before fetch", async () => {
  const harness = createHarness(() => Promise.reject(new Error("fetch should not be called")));
  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "12345";
  harness.fields.email.value = "asha@example.com";
  harness.fields.consent.checked = true;

  await submit(harness);
  assert.equal(harness.calls.length, 0);
  assert.match(harness.status.textContent, /valid 10-digit Indian mobile number/);
  assert.equal(harness.fields.phone.focused, true);
});

test("unchecked consent blocks submission and focuses the checkbox", async () => {
  const harness = createHarness(() => Promise.reject(new Error("fetch should not be called")));
  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "9876543210";
  harness.fields.email.value = "asha@example.com";
  harness.fields.consent.checked = false;

  await submit(harness);

  assert.equal(harness.calls.length, 0);
  assert.equal(harness.getResetCount(), 0);
  assert.match(harness.status.textContent, /consent/i);
  assert.equal(harness.status.className, "form-note form-status is-error");
  assert.equal(harness.fields.consent.focused, true);
});

test("missing consent checkbox is treated as unchecked", async () => {
  const harness = createHarness(
    () => Promise.reject(new Error("fetch should not be called")),
    { includeConsent: false },
  );
  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "9876543210";
  harness.fields.email.value = "asha@example.com";

  await submit(harness);

  assert.equal(harness.calls.length, 0);
  assert.equal(harness.getResetCount(), 0);
  assert.match(harness.status.textContent, /consent/i);
  assert.equal(harness.status.className, "form-note form-status is-error");
});

test("checked consent is sent as boolean true from the actual checkbox", async () => {
  const harness = createHarness(() =>
    Promise.resolve(
      jsonResponse({
        ok: true,
        success: true,
        message: "Thank you! Your enquiry has been received.",
        lead_type: "new",
        reference_id: "LI-20261226-888888",
      }),
    ),
  );
  harness.fields.name.value = "Asha Rao";
  harness.fields.phone.value = "9876543210";
  harness.fields.email.value = "asha@example.com";
  harness.fields.consent.checked = true;

  await submit(harness);

  assert.equal(harness.calls.length, 1);
  const body = JSON.parse(harness.calls[0].options.body);
  assert.equal(body.consent, true);
  assert.equal(harness.getResetCount(), 1);
  assert.equal(harness.fields.consent.checked, false);
});
