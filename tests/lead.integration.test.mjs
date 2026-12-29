import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";

const SECRET = "test_webhook_secret_not_real_1234567890";
const WEBHOOK_URL = "https://sujatha7.app.n8n.cloud/webhook/life-insurance-lead";
const originalFetch = globalThis.fetch;

let server;
let port;
let origin;
let fetchCalls = [];
let upstream = null;

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function request(path, { method = "POST", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(payload ? { "Content-Length": String(payload.length) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function postJson(path, value, headers = {}) {
  return request(path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: typeof value === "string" ? value : JSON.stringify(value),
  });
}

before(async () => {
  process.env.WEBHOOK_SECRET = SECRET;
  process.env.SITE_URL = "https://www.sujathaprofessionalservices.com";
  const { default: handler } = await import(new URL("../api/lead.mjs", import.meta.url).href);
  server = http.createServer(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      console.error("server handler crash", error);
      res.statusCode = 500;
      res.end("crash");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  origin = `http://127.0.0.1:${port}`;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    fetchCalls.push({ url, init });
    if (url !== WEBHOOK_URL) throw new Error(`Unexpected fetch: ${url}`);
    if (typeof upstream === "function") return upstream(url, init);
    throw new Error("No upstream handler configured");
  };
});

after(async () => {
  globalThis.fetch = originalFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  fetchCalls = [];
  upstream = null;
  process.env.WEBHOOK_SECRET = SECRET;
});

test("rejects unsupported methods", async () => {
  const res = await request("/api/lead", { method: "GET" });
  assert.equal(res.status, 405);
  const body = JSON.parse(res.body.toString());
  assert.equal(body.ok, false);
  assert.equal(body.code, "method_not_allowed");
  assert.equal(fetchCalls.length, 0);
});

test("fails closed when WEBHOOK_SECRET is not configured", async () => {
  const previous = process.env.WEBHOOK_SECRET;
  delete process.env.WEBHOOK_SECRET;
  try {
    const res = await postJson("/api/lead", {
      name: "Asha Rao",
      phone: "9876543210",
      email: "asha@example.com",
      service: "Life Insurance",
      message: "Need guidance",
    });
    assert.equal(res.status, 503);
    const body = JSON.parse(res.body.toString());
    assert.equal(body.ok, false);
    assert.equal(body.code, "server_not_configured");
    assert.match(body.message, /not configured/i);
    assert.doesNotMatch(res.body.toString(), /WEBHOOK_SECRET/);
    assert.equal(fetchCalls.length, 0);
  } finally {
    process.env.WEBHOOK_SECRET = previous;
  }
});

test("rejects invalid website enquiries before forwarding", async () => {
  const res = await postJson("/api/lead", {
    name: "A",
    phone: "12345",
    email: "not-an-email",
    service: "Health Insurance",
    message: "",
  });
  assert.equal(res.status, 400);
  const body = JSON.parse(res.body.toString());
  assert.equal(body.ok, false);
  assert.equal(body.code, "validation_error");
  assert.ok(body.errors.some((entry) => entry.includes("full name")));
  assert.ok(body.errors.some((entry) => entry.includes("Indian mobile")));
  assert.ok(body.errors.some((entry) => entry.includes("valid email")));
  assert.equal(fetchCalls.length, 0);

  const tooLong = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "x".repeat(1801),
  });
  assert.equal(tooLong.status, 400);
  assert.equal(JSON.parse(tooLong.body.toString()).code, "validation_error");
  assert.equal(fetchCalls.length, 0);
});

test("forwards a valid enquiry with the server-side secret header", async () => {
  upstream = () =>
    jsonResponse({
      success: true,
      message: "Thank you! Your enquiry has been received. Our team will contact you shortly.",
      lead_type: "new",
      reference_id: "LI-20261226-123456",
    });

  const res = await postJson(
    "/api/lead",
    {
      name: "  Asha   Rao ",
      phone: "+91 98765 43210",
      email: "Asha@Example.COM",
      service: "Health Insurance",
      message: "Need health cover guidance",
      consent: true,
    },
    { "x-webhook-secret": "browser-supplied-secret-must-be-ignored" },
  );

  assert.equal(res.status, 200, res.body.toString());
  const body = JSON.parse(res.body.toString());
  assert.equal(body.ok, true);
  assert.equal(body.success, true);
  assert.equal(body.lead_type, "new");
  assert.equal(body.reference_id, "LI-20261226-123456");
  assert.match(String(res.headers["cache-control"]), /no-store/);
  assert.doesNotMatch(res.body.toString(), new RegExp(SECRET));
  assert.equal(fetchCalls.length, 1);

  const call = fetchCalls[0];
  assert.equal(call.url, WEBHOOK_URL);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["x-webhook-secret"], SECRET);
  assert.equal(call.init.headers["Content-Type"], "application/json");
  assert.doesNotMatch(String(call.init.body), new RegExp(SECRET));

  const payload = JSON.parse(call.init.body);
  assert.deepEqual(payload, {
    name: "Asha Rao",
    phone: "+919876543210",
    email: "asha@example.com",
    service_needed: "Other Insurance Enquiry",
    source: "Website Enquiry",
    notes: "Need health cover guidance\n\nService interested in: Health Insurance",
    consent: true,
  });
});

test("maps exact services and ignores spoofed source fields", async () => {
  upstream = () =>
    jsonResponse({
      success: true,
      message: "Thank you for reaching out again.",
      lead_type: "existing",
      reference_id: "LI-20261226-654321",
    });

  const res = await postJson("/api/lead", {
    name: "Ravi Kumar",
    phone: "09876543211",
    email: "ravi@example.com",
    service: "Child Education Planning",
    message: "",
    source: "Referral",
    service_needed: "Policy Renewal",
    consent: true,
  });

  assert.equal(res.status, 200, res.body.toString());
  const body = JSON.parse(res.body.toString());
  assert.equal(body.lead_type, "existing");
  assert.equal(fetchCalls.length, 1);
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.equal(payload.phone, "+919876543211");
  assert.equal(payload.service_needed, "Child Education Planning");
  assert.equal(payload.source, "Website Enquiry");
  assert.equal(payload.consent, true);
  assert.equal(payload.notes, "");
});

test("maps every supported service and preserves unknown-service fallback", async () => {
  upstream = () =>
    jsonResponse({
      success: true,
      message: "Thank you! Your enquiry has been received. Our team will contact you shortly.",
      lead_type: "new",
      reference_id: "LI-20261226-123456",
    });

  const cases = [
    ["Life Insurance", "Life Insurance", ""],
    ["Term Life Insurance", "Term Life Insurance", ""],
    ["Whole Life Insurance", "Whole Life Insurance", ""],
    ["Child Education Planning", "Child Education Planning", ""],
    ["Retirement Planning", "Retirement Planning", ""],
    ["Policy Renewal", "Policy Renewal", ""],
    ["Other Insurance Enquiry", "Other Insurance Enquiry", ""],
    ["Unknown Service", "Other Insurance Enquiry", "Service interested in: Unknown Service"],
  ];

  for (const [service, expectedService, expectedNotes] of cases) {
    fetchCalls = [];
    const res = await postJson("/api/lead", {
      name: "Asha Rao",
      phone: "9876543210",
      email: "asha@example.com",
      service,
      message: "",
      consent: true,
    });

    assert.equal(res.status, 200, `${service}: ${res.body.toString()}`);
    assert.equal(fetchCalls.length, 1, service);
    const payload = JSON.parse(fetchCalls[0].init.body);
    assert.equal(payload.service_needed, expectedService, service);
    assert.equal(payload.notes, expectedNotes, service);
  }
});

test("rejects unchecked, missing and non-boolean consent with HTTP 400", async () => {
  const base = {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
  };

  for (const body of [
    { ...base, consent: false },
    { ...base },
    { ...base, consent: "true" },
  ]) {
    fetchCalls = [];
    const res = await postJson("/api/lead", body);
    assert.equal(res.status, 400, res.body.toString());
    const parsed = JSON.parse(res.body.toString());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "validation_error");
    assert.ok(parsed.errors.some((entry) => entry.includes("consent")));
    assert.equal(fetchCalls.length, 0);
  }
});

test("forwards explicit checked consent evidence to n8n", async () => {
  upstream = () =>
    jsonResponse({
      success: true,
      message: "Thank you! Your enquiry has been received. Our team will contact you shortly.",
      lead_type: "new",
      reference_id: "LI-20261226-777777",
    });

  const res = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });

  assert.equal(res.status, 200, res.body.toString());
  assert.equal(fetchCalls.length, 1);
  const payload = JSON.parse(fetchCalls[0].init.body);
  assert.equal(payload.consent, true);
});

test("passes through n8n validation errors", async () => {
  upstream = () =>
    jsonResponse(
      {
        success: false,
        message: "Please correct the highlighted fields and try again.",
        lead_type: null,
        reference_id: null,
        error_code: "VALIDATION_ERROR",
        errors: ["Please enter a valid email address."],
      },
      400,
    );

  const res = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });
  assert.equal(res.status, 400);
  const body = JSON.parse(res.body.toString());
  assert.equal(body.ok, false);
  assert.equal(body.code, "validation_error");
  assert.deepEqual(body.errors, ["Please enter a valid email address."]);
});

test("handles unauthorized webhook responses without leaking details", async () => {
  upstream = () =>
    jsonResponse(
      {
        success: false,
        message: "Unauthorized request.",
        lead_type: null,
        reference_id: null,
        error_code: "UNAUTHORIZED",
      },
      401,
    );

  const res = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });
  assert.equal(res.status, 502);
  const body = JSON.parse(res.body.toString());
  assert.equal(body.ok, false);
  assert.equal(body.code, "service_unavailable");
  assert.match(body.message, /temporarily unavailable/i);
  assert.match(body.message, /8977826933/);
  assert.doesNotMatch(res.body.toString(), new RegExp(SECRET));
  assert.doesNotMatch(res.body.toString(), /Unauthorized request/);
});

test("handles CRM failure and duplicate conflict responses clearly", async () => {
  upstream = () =>
    jsonResponse(
      {
        success: false,
        message:
          "We could not save your enquiry right now. Please try again in a few minutes or call +91 89778 26933.",
        lead_type: null,
        reference_id: null,
        error_code: "CRM_UNAVAILABLE",
      },
      503,
    );

  const crmRes = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });
  assert.equal(crmRes.status, 503);
  const crmBody = JSON.parse(crmRes.body.toString());
  assert.equal(crmBody.code, "crm_unavailable");
  assert.match(crmBody.message, /could not save your enquiry/i);

  upstream = () =>
    jsonResponse(
      {
        success: false,
        message: "We could not automatically update your existing enquiry.",
        lead_type: "conflict",
        reference_id: null,
        error_code: "DUPLICATE_CONFLICT",
      },
      409,
    );

  const conflictRes = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = JSON.parse(conflictRes.body.toString());
  assert.equal(conflictBody.code, "duplicate_conflict");
  assert.match(conflictBody.message, /could not automatically update/i);
});

test("handles network failures and upstream server errors safely", async () => {
  upstream = () => {
    throw new TypeError("fetch failed");
  };

  const networkRes = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });
  assert.equal(networkRes.status, 503);
  const networkBody = JSON.parse(networkRes.body.toString());
  assert.equal(networkBody.code, "service_unavailable");
  assert.match(networkBody.message, /could not send your enquiry/i);

  upstream = () => jsonResponse({ unexpected: true }, 500);
  const serverRes = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    service: "Life Insurance",
    message: "Need guidance",
    consent: true,
  });
  assert.equal(serverRes.status, 502);
  assert.equal(JSON.parse(serverRes.body.toString()).code, "service_unavailable");
});

test("rejects cross-origin, malformed and oversized requests", async () => {
  const crossOrigin = await postJson(
    "/api/lead",
    { name: "Asha Rao", phone: "9876543210", email: "asha@example.com" },
    { Origin: "https://evil.example" },
  );
  assert.equal(crossOrigin.status, 403);
  assert.equal(JSON.parse(crossOrigin.body.toString()).code, "origin_not_allowed");
  assert.equal(fetchCalls.length, 0);

  const malformed = await postJson("/api/lead", "{not-json");
  assert.equal(malformed.status, 400);
  assert.equal(JSON.parse(malformed.body.toString()).code, "invalid_json");

  const oversized = await postJson("/api/lead", {
    name: "Asha Rao",
    phone: "9876543210",
    email: "asha@example.com",
    message: "x".repeat(17000),
  });
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.body.toString()).code, "body_too_large");
  assert.equal(fetchCalls.length, 0);
});
