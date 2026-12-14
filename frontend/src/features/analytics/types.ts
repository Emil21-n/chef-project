export type AttributionTouch = {
  capturedAt: string;
  source: "direct" | "campaign" | "referral";
  landingPath: string;
  referrerOrigin: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  yclid: string | null;
};

export type AnalyticsSnapshot = {
  version: 1;
  capturedAt: string;
  clientId: string | null;
  clientIdStatus: "captured" | "unavailable";
  clientIdUnavailableReason: "counter_disabled" | "timeout" | "not_available" | null;
  firstTouch: AttributionTouch | null;
  lastNonDirectTouch: AttributionTouch | null;
  currentTouch: AttributionTouch | null;
  storageAvailable: boolean;
};
