import "server-only";
import { createHmac } from "node:crypto";
import { METRIKA_ID } from "@/lib/metrika";

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
function text(value: unknown, max = 160): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  // Campaign labels are attribution, never a channel for contact or credential data.
  if (!clean || clean.length > max || /@|(?:^|[^\d])(?:\+?7|8)[\s()-]*\d{3}[\s()-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?:$|[^\d])|(?:token|password|secret|api.?key)\s*[:=]/i.test(clean)) return null;
  return clean;
}
function date(value: unknown, now: Date): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= now.getTime() + 300_000 && parsed >= now.getTime() - 90 * 86400_000
    ? new Date(parsed).toISOString() : null;
}
function origin(value: unknown): string | null {
  try {
    const url = new URL(String(value));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}
function touch(value: unknown, now: Date) {
  const input = object(value);
  const capturedAt = date(input.capturedAt, now);
  if (!capturedAt) return null;
  let landingPath: string | null = null;
  try {
    const url = new URL(String(input.landingPath));
    if (origin(url.href)) landingPath = `${url.origin}${url.pathname}`.slice(0, 512);
  } catch { /* Missing attribution cannot reject an order. */ }
  const yclid = typeof input.yclid === "string" && /^\d{1,64}$/.test(input.yclid) ? input.yclid : null;
  return {
    capturedAt,
    source: ["direct", "campaign", "referral"].includes(String(input.source)) ? input.source : "direct",
    landingPath,
    referrerOrigin: origin(input.referrerOrigin),
    utmSource: text(input.utmSource), utmMedium: text(input.utmMedium),
    utmCampaign: text(input.utmCampaign), utmContent: text(input.utmContent), utmTerm: text(input.utmTerm), yclid
  };
}

export function sanitizeOrderAnalytics(value: unknown, now = new Date()) {
  const input = object(value);
  const clientId = input.clientIdStatus === "captured" && typeof input.clientId === "string" && /^[1-9]\d{5,24}$/.test(input.clientId)
    ? input.clientId : null;
  const crmConfigured = Boolean(clientId) && (process.env.CUSTOMER_KEY_SECRET?.length || 0) >= 32 &&
    process.env.METRIKA_CRM_ENABLED === "1" && Boolean(process.env.METRIKA_OAUTH_TOKEN) &&
    process.env.METRIKA_TIME_ZONE === "Europe/Moscow" &&
    process.env.METRIKA_COUNTER_ID === String(METRIKA_ID);
  return {
    version: 1,
    counterId: METRIKA_ID,
    capturedAt: date(input.capturedAt, now),
    receivedAt: now.toISOString(),
    clientId,
    clientIdStatus: clientId ? "captured" : "unavailable",
    clientIdUnavailableReason: clientId ? null :
      ["counter_disabled", "timeout", "not_available"].includes(String(input.clientIdUnavailableReason))
        ? input.clientIdUnavailableReason : "not_received",
    firstTouch: touch(input.firstTouch, now),
    lastNonDirectTouch: touch(input.lastNonDirectTouch, now),
    currentTouch: touch(input.currentTouch, now),
    storageAvailable: input.storageAvailable === true,
    // Channel is server-owned and immutable on retry. Enable only after account/goal validation.
    purchaseChannel: crmConfigured ? "crm" : "browser"
  };
}

// Persist only in pricingSnapshot.analytics, outside customer: the previous
// release compares the entire customer object when retrying a saved checkout.
export function customerGroupingKey(customer: { phone: string; email: string }) {
  const secret = process.env.CUSTOMER_KEY_SECRET;
  if (!secret || secret.length < 32) return { customerKey: null, keyBasis: "not_configured" };
  const phone = customer.phone.replace(/\D/g, "");
  const email = customer.email.trim().toLowerCase();
  if (!phone || !email) return { customerKey: null, keyBasis: "missing_contact_pair" };
  return {
    customerKey: `cg_${createHmac("sha256", secret).update(`${phone}\n${email}`).digest("hex")}`,
    keyBasis: "exact_contact_pair"
  };
}

export function paymentAnalyticsFlags(record: RecordValue) {
  const payment = object(record.payment);
  const analytics = object(object(record.pricingSnapshot).analytics);
  const paymentTest = payment.test === true;
  return {
    paymentTest,
    analyticsPurchaseChannel: paymentTest || analytics.purchaseChannel === "excluded" ? "excluded" :
      analytics.purchaseChannel === "crm" ? "crm" : "browser"
  };
}
