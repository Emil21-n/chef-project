"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";

import { CloseIcon } from "@/shared/ui/icons";

const SUTLAC_PROMO_LAST_SHOWN_KEY = "chef-choice:sutlac-promo:seen";
const SUTLAC_PROMO_INTERVAL_MS = 72 * 60 * 60 * 1000;

export function SutlacPromoBanner() {
  const [isVisible, setIsVisible] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const now = Date.now();

    try {
      const lastShownAt = Number(
        window.localStorage.getItem(SUTLAC_PROMO_LAST_SHOWN_KEY),
      );

      if (
        Number.isFinite(lastShownAt) &&
        lastShownAt > 0 &&
        lastShownAt <= now &&
        now - lastShownAt < SUTLAC_PROMO_INTERVAL_MS
      ) {
        return;
      }

      window.localStorage.setItem(SUTLAC_PROMO_LAST_SHOWN_KEY, String(now));
    } catch {
      // The banner still works when browser storage is unavailable.
    }

    setIsVisible(true);
  }, []);

  useEffect(() => {
    if (!isVisible) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsVisible(false);
    };

    window.addEventListener("keydown", closeOnEscape);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [isVisible]);

  if (!isVisible) return null;

  return (
    <section
      className="sutlacPromoLayer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sutlac-promo-title"
      aria-describedby="sutlac-promo-description"
    >
      <button
        className="sutlacPromoBackdrop"
        type="button"
        onClick={() => setIsVisible(false)}
        aria-label="Закрыть баннер"
      />

      <div className="sutlacPromoCard">
        <div className="sutlacPromoMedia">
          <Image
            src="/promo-sutlac.jpg"
            alt="Турецкий десерт сютлач"
            fill
            priority
            sizes="(max-width: 700px) calc(100vw - 24px), 430px"
          />
        </div>

        <div className="sutlacPromoContent">
          <button
            ref={closeButtonRef}
            className="sutlacPromoClose"
            type="button"
            onClick={() => setIsVisible(false)}
            aria-label="Закрыть баннер"
          >
            <CloseIcon />
          </button>

          <span>Подарок гостям сайта</span>
          <h2 id="sutlac-promo-title">Сютлач в подарок</h2>
          <p id="sutlac-promo-description">
            Приходите в ресторан и скажите, что вы пришли с сайта — мы подарим вам
            турецкий десерт сютлач.
          </p>
          <button
            className="sutlacPromoButton"
            type="button"
            onClick={() => setIsVisible(false)}
          >
            Понятно
          </button>
        </div>
      </div>
    </section>
  );
}
