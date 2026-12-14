import { METRIKA_ID } from "@/lib/metrika";
import type { AnalyticsSnapshot, AttributionTouch } from "./types";

const STORAGE_KEY = "chefs-choice.attribution.v1";
const TOUCH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CLIENT_ID_TIMEOUT_MS = 800;
type AttributionState = Pick<AnalyticsSnapshot,
  "firstTouch" | "lastNonDirectTouch" | "currentTouch" | "storageAvailable">;
let pageAttribution: AttributionState | null = null;

function campaignValue(value: unknown): string | null {
  const trimmed = typeof value === "string" ? value.trim().slice(0, 160) : "";
  if (!trimmed || /[\u0000-\u001f@]/.test(trimmed) ||
      /(?:password|passwd|secret|token|api[_-]?key|authorization)\s*=/i.test(trimmed)) return null;
  // Long numeric campaign/ad identifiers are not phone numbers.
  if (/^\d{12,30}$/.test(trimmed)) return trimmed;
  if (/(?:^|[^\d])(?:\+?[78][\s()\-]*)?\d{3}[\s()\-]*\d{3}[\s()\-]*\d{2}[\s()\-]*\d{2}(?!\d)/.test(trimmed)) return null;
  return trimmed;
}

function origin(value: string) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : null;
  } catch { return null; }
}

function readTouch(value: unknown): AttributionTouch | null {
  if (!value || typeof value !== "object") return null;
  const touch = value as Partial<AttributionTouch>;
  const capturedAt = Date.parse(touch.capturedAt || "");
  if (!Number.isFinite(capturedAt) || capturedAt > Date.now() ||
      Date.now() - capturedAt > TOUCH_TTL_MS || typeof touch.landingPath !== "string" ||
      !["direct", "campaign", "referral"].includes(touch.source || "")) return null;
  let landingPath: string;
  try {
    const url = new URL(touch.landingPath);
    if (!["https:", "http:"].includes(url.protocol)) return null;
    landingPath = `${url.origin}${url.pathname}`.slice(0, 1000);
  } catch { return null; }
  return {
    capturedAt: new Date(capturedAt).toISOString(),
    source: touch.source as AttributionTouch["source"],
    landingPath,
    referrerOrigin: typeof touch.referrerOrigin === "string" ? origin(touch.referrerOrigin) : null,
    utmSource: campaignValue(touch.utmSource || null),
    utmMedium: campaignValue(touch.utmMedium || null),
    utmCampaign: campaignValue(touch.utmCampaign || null),
    utmContent: campaignValue(touch.utmContent || null),
    utmTerm: campaignValue(touch.utmTerm || null),
    yclid: typeof touch.yclid === "string" && /^\d{1,64}$/.test(touch.yclid) ? touch.yclid : null,
  };
}

/** Site-observed attribution only; this is not Yandex's attribution result. */
export function captureVisitAttribution(): AttributionState {
  if (pageAttribution) return pageAttribution;
  if (typeof window === "undefined") return {
    firstTouch: null, lastNonDirectTouch: null, currentTouch: null, storageAvailable: false,
  };
  const url = new URL(window.location.href);
  const params = url.searchParams;
  const campaign = {
    utmSource: campaignValue(params.get("utm_source")),
    utmMedium: campaignValue(params.get("utm_medium")),
    utmCampaign: campaignValue(params.get("utm_campaign")),
    utmContent: campaignValue(params.get("utm_content")),
    utmTerm: campaignValue(params.get("utm_term")),
    yclid: /^\d{1,64}$/.test(params.get("yclid") || "") ? params.get("yclid") : null,
  };
  // A payment-provider return is continuation of checkout, not a new acquisition source.
  const referrer = url.pathname === "/payment" ? null : origin(document.referrer);
  const referrerOrigin = referrer !== url.origin ? referrer : null;
  const currentTouch: AttributionTouch = {
    capturedAt: new Date().toISOString(),
    source: Object.values(campaign).some(Boolean) ? "campaign" : referrerOrigin ? "referral" : "direct",
    landingPath: `${url.origin}${url.pathname}`.slice(0, 1000),
    referrerOrigin,
    ...campaign,
  };
  let firstTouch: AttributionTouch | null = null;
  let lastNonDirectTouch: AttributionTouch | null = null;
  let storageAvailable = true;
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "null");
    firstTouch = readTouch(saved?.firstTouch);
    lastNonDirectTouch = readTouch(saved?.lastNonDirectTouch);
  } catch { storageAvailable = false; }
  firstTouch ||= currentTouch;
  if (currentTouch.source !== "direct") lastNonDirectTouch = currentTouch;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, firstTouch, lastNonDirectTouch }));
  } catch { storageAvailable = false; }
  pageAttribution = { firstTouch, lastNonDirectTouch, currentTouch, storageAvailable };
  return pageAttribution;
}

function getClientId(): Promise<Pick<AnalyticsSnapshot,
  "clientId" | "clientIdStatus" | "clientIdUnavailableReason">> {
  const unavailable = (reason: AnalyticsSnapshot["clientIdUnavailableReason"]) => ({
    clientId: null, clientIdStatus: "unavailable" as const, clientIdUnavailableReason: reason,
  });
  if (!METRIKA_ID) return Promise.resolve(unavailable("counter_disabled"));
  if (typeof window === "undefined") return Promise.resolve(unavailable("not_available"));
  return new Promise((resolve) => {
    let completed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: Awaited<ReturnType<typeof getClientId>>) => {
      if (completed) return;
      completed = true;
      clearTimeout(deadline);
      if (retry) clearTimeout(retry);
      resolve(result);
    };
    const deadline = setTimeout(() => finish(unavailable("timeout")), CLIENT_ID_TIMEOUT_MS);
    const attempt = () => {
      if (completed) return;
      if (typeof window.ym !== "function") {
        retry = setTimeout(attempt, 50);
        return;
      }
      try {
        window.ym(METRIKA_ID, "getClientID", (value) => {
          const clientId = typeof value === "string" && /^\d{1,30}$/.test(value) ? value : null;
          finish(clientId ? {
            clientId, clientIdStatus: "captured", clientIdUnavailableReason: null,
          } : unavailable("not_available"));
        });
      } catch { finish(unavailable("not_available")); }
    };
    attempt();
  });
}

export async function captureCheckoutAnalytics(): Promise<AnalyticsSnapshot> {
  const attribution = captureVisitAttribution();
  const identity = await getClientId();
  return { version: 1, capturedAt: new Date().toISOString(), ...attribution, ...identity };
}
