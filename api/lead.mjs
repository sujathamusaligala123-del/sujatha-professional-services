export const config = { api: { bodyParser: false } };

const WEBHOOK_URL = "https://sujatha7.app.n8n.cloud/webhook/life-insurance-lead";
const MAX_BODY_BYTES = 16 * 1024;
const UPSTREAM_TIMEOUT_MS = 10000;
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const CONTACT_FALLBACK = "Please call or WhatsApp +91 8977826933.";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

const SERVICE_MAP = new Map([
  ["Child Education Planning", "Child Education Planning"],
  ["Retirement Planning", "Retirement Planning"],
  ["Life Insurance", "Life Insurance"],
  ["Term Life Insurance", "Term Life Insurance"],
  ["Whole Life Insurance", "Whole Life Insurance"],
  ["Policy Renewal", "Policy Renewal"],
  ["Other Insurance Enquiry", "Other Insurance Enquiry"],
]);
const DEFAULT_SERVICE = "Other Insurance Enquiry";

class HttpError extends Error {
  constructor(status, code, message, internalDetail, extra = {}) {
    super(internalDetail || message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.publicMessage = message;
    this.extra = extra;
  }
}

const rateLimits = new Map();

export default async function handler(req, res) {
  try {
    assertSameOrigin(req);
    requireMethod(req, "POST");
    assertRateLimit(req, "lead", RATE_LIMIT, RATE_WINDOW_MS);
    const secret = getWebhookSecret();
    const body = await readJsonBody(req);
    const lead = buildLeadPayload(body);
    const result = await forwardToWebhook(secret, lead);
    return sendJson(res, result.status, result.payload);
  } catch (error) {
    return serveError(res, error);
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  for (const [key, value] of Object.entries(extraHeaders)) {
    res.setHeader(key, value);
  }
  res.end(JSON.stringify(payload));
}

function serveError(res, error) {
  const isHttp = error instanceof HttpError;
  const status = isHttp ? error.status : 500;
  const code = isHttp ? error.code : "internal_error";
  const message = isHttp
    ? error.publicMessage
    : `Something went wrong. Please try again. ${CONTACT_FALLBACK}`;
  console.error(`[lead] ${code}:`, error instanceof Error ? error.message : String(error));
  const payload = { ok: false, code, message };
  if (isHttp && error.extra && Object.keys(error.extra).length) {
    Object.assign(payload, error.extra);
  }
  sendJson(res, status, payload);
}

function requireMethod(req, method) {
  if (String(req.method || "").toUpperCase() !== method) {
    throw new HttpError(405, "method_not_allowed", "Method not allowed.");
  }
}

function assertSameOrigin(req) {
  const origin = String(req.headers.origin || "").trim().replace(/\/+$/, "");
  if (!origin) return;

  const allowed = new Set();
  const siteUrl = String(process.env.SITE_URL || "https://www.sujathaprofessionalservices.com")
    .trim()
    .replace(/\/+$/, "");
  if (siteUrl) allowed.add(siteUrl);
  const host = String(req.headers.host || "").trim();
  if (host) {
    allowed.add(`https://${host}`);
    allowed.add(`http://${host}`);
  }
  allowed.add("https://sujathaprofessionalservices.com");
  allowed.add("https://www.sujathaprofessionalservices.com");
  allowed.add("https://sujathaprofessional.com");
  allowed.add("https://www.sujathaprofessional.com");
  allowed.add("https://sujatha-professional-services.vercel.app");

  for (const entry of String(process.env.ALLOWED_ORIGINS || "").split(",")) {
    const value = entry.trim().replace(/\/+$/, "");
    if (value) allowed.add(value);
  }

  if (!allowed.has(origin)) {
    throw new HttpError(403, "origin_not_allowed", "This request is not allowed.");
  }
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || String(req.socket?.remoteAddress || "unknown");
}

function assertRateLimit(req, key, limit, windowMs) {
  const now = Date.now();
  const id = `${key}:${clientIp(req)}`;
  const current = rateLimits.get(id);
  if (!current || current.resetAt <= now) {
    rateLimits.set(id, { count: 1, resetAt: now + windowMs });
    if (rateLimits.size > 5000) {
      for (const [entryKey, entry] of rateLimits) {
        if (entry.resetAt <= now) rateLimits.delete(entryKey);
      }
    }
    return;
  }
  current.count += 1;
  if (current.count > limit) {
    throw new HttpError(429, "rate_limited", "Too many requests. Please wait a moment and try again.");
  }
}

async function readRawBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, "body_too_large", "Request is too large.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const raw = await readRawBody(req, MAX_BODY_BYTES);
  if (raw.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Invalid request body.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_json", "Invalid request body.");
  }
  return parsed;
}

function getWebhookSecret() {
  const secret = String(process.env.WEBHOOK_SECRET || "").trim();
  if (!secret || secret.length < 16) {
    throw new HttpError(
      503,
      "server_not_configured",
      `The enquiry service is not configured yet. ${CONTACT_FALLBACK}`,
      "Missing or invalid WEBHOOK_SECRET",
    );
  }
  return secret;
}

function normalizeIndianMobile(value) {
  const digits = String(value == null ? "" : value).replace(/\D/g, "");
  let local = digits;
  if (local.length === 12 && local.startsWith("91")) local = local.slice(2);
  else if (local.length === 11 && local.startsWith("0")) local = local.slice(1);
  return /^[6-9]\d{9}$/.test(local) ? local : "";
}

function cleanSingleLine(value, maxLength) {
  const cleaned = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length > maxLength) {
    return { value: cleaned, tooLong: true };
  }
  return { value: cleaned, tooLong: false };
}

function cleanMessage(value) {
  return String(value == null ? "" : value)
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

function buildLeadPayload(body) {
  const errors = [];

  const nameResult = cleanSingleLine(body.name, 100);
  const name = nameResult.value;
  if (nameResult.tooLong || name.length < 2 || name.length > 100) {
    errors.push("Please enter your full name.");
  }

  const localPhone = normalizeIndianMobile(body.phone);
  if (!localPhone) {
    errors.push("Please enter a valid 10-digit Indian mobile number.");
  }

  const email = String(body.email == null ? "" : body.email).trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    errors.push("Please enter a valid email address.");
  }

  const serviceResult = cleanSingleLine(body.service, 100);
  const serviceRaw = serviceResult.value;
  if (serviceResult.tooLong) {
    errors.push("Please select a valid service.");
  }
  const serviceNeeded = SERVICE_MAP.get(serviceRaw) || DEFAULT_SERVICE;

  const message = cleanMessage(body.message);
  if (message.length > 1800) {
    errors.push("Please keep your message under 1,800 characters.");
  }

  const noteParts = [];
  if (message) noteParts.push(message);
  if (serviceRaw && serviceRaw !== serviceNeeded) {
    noteParts.push(`Service interested in: ${serviceRaw}`);
  }
  const notes = noteParts.join("\n\n");
  if (notes.length > 2000) {
    errors.push("Please keep your message under 1,800 characters.");
  }

  const consent = body.consent === true;
  if (!consent) {
    errors.push("Please provide your consent to be contacted about your enquiry.");
  }

  if (errors.length) {
    throw new HttpError(
      400,
      "validation_error",
      "Please correct the highlighted fields and try again.",
      `Validation failed: ${errors.length} field(s)`,
      { errors },
    );
  }

  return {
    name,
    phone: `+91${localPhone}`,
    email,
    service_needed: serviceNeeded,
    source: "Website Enquiry",
    notes,
    consent,
  };
}

function shortMessage(value, fallback) {
  const text = String(value == null ? "" : value).trim();
  return text && text.length <= 500 ? text : fallback;
}

async function forwardToWebhook(secret, lead) {
  let response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    response = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-webhook-secret": secret,
        "User-Agent": "SPS-Website-Lead-Integration/1.0",
      },
      body: JSON.stringify(lead),
      signal: controller.signal,
    });
  } catch (error) {
    const timedOut = error && error.name === "AbortError";
    throw new HttpError(
      503,
      "service_unavailable",
      `We could not send your enquiry right now. Please try again. ${CONTACT_FALLBACK}`,
      timedOut ? "n8n webhook request timed out" : `n8n webhook request failed: ${error?.message || error}`,
    );
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    const rawText = await response.text();
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = null;
  }

  const upstreamCode = String(data?.error_code || "").toUpperCase();

  if (response.ok && data && data.success === true) {
    return {
      status: 200,
      payload: {
        ok: true,
        success: true,
        message: shortMessage(
          data.message,
          "Thank you! Your enquiry has been received. Our team will contact you shortly.",
        ),
        lead_type: data.lead_type === "existing" ? "existing" : "new",
        reference_id: typeof data.reference_id === "string" ? data.reference_id.slice(0, 80) : null,
      },
    };
  }

  if (response.status === 400 || upstreamCode === "VALIDATION_ERROR") {
    const errors = Array.isArray(data?.errors)
      ? data.errors.filter((entry) => typeof entry === "string").slice(0, 10)
      : [];
    return {
      status: 400,
      payload: {
        ok: false,
        code: "validation_error",
        message: shortMessage(
          data?.message,
          "Please correct the highlighted fields and try again.",
        ),
        errors,
      },
    };
  }

  if (response.status === 409 || upstreamCode === "DUPLICATE_CONFLICT") {
    return {
      status: 409,
      payload: {
        ok: false,
        code: "duplicate_conflict",
        message: shortMessage(
          data?.message,
          `We could not automatically update your existing enquiry. ${CONTACT_FALLBACK}`,
        ),
      },
    };
  }

  if (response.status === 503 || upstreamCode === "CRM_UNAVAILABLE") {
    return {
      status: 503,
      payload: {
        ok: false,
        code: "crm_unavailable",
        message: shortMessage(
          data?.message,
          `We could not save your enquiry right now. Please try again in a few minutes. ${CONTACT_FALLBACK}`,
        ),
      },
    };
  }

  if (response.status === 401 || response.status === 403) {
    console.error(`[lead] webhook_unauthorized: n8n returned HTTP ${response.status}`);
    return {
      status: 502,
      payload: {
        ok: false,
        code: "service_unavailable",
        message: `The enquiry service is temporarily unavailable. ${CONTACT_FALLBACK}`,
      },
    };
  }

  console.error(
    `[lead] webhook_error: n8n returned HTTP ${response.status} (${upstreamCode || "no error code"})`,
  );
  return {
    status: 502,
    payload: {
      ok: false,
      code: "service_unavailable",
      message: `The enquiry service is temporarily unavailable. ${CONTACT_FALLBACK}`,
    },
  };
}
