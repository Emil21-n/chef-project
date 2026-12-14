"use client";

import { useEffect } from "react";

import { reachGoal } from "@/lib/metrika";
import { captureVisitAttribution } from "@/features/analytics/browser";

export function MetrikaTracker() {
  useEffect(() => {
    captureVisitAttribution();
    const handleClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;

      const link = event.target.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;

      const rawHref = link.getAttribute("href")?.trim().toLowerCase() || "";
      const href = link.href.toLowerCase();

      if (rawHref.startsWith("tel:")) {
        reachGoal("phone_click");
        return;
      }

      if (href.includes("wa.me/") || href.includes("whatsapp.com/")) {
        reachGoal("whatsapp_click");
        return;
      }

      const isYandex =
        href.includes("yandex.ru/") ||
        href.includes("yandex.com/");

      const isMap =
        href.includes("/maps") ||
        href.includes("/navi");

      if (isYandex && isMap) {
        reachGoal("map_click");
      }
    };

    document.addEventListener("click", handleClick, true);

    return () => {
      document.removeEventListener("click", handleClick, true);
    };
  }, []);

  return null;
}
