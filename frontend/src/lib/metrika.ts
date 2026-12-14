const configuredCounter = process.env.NEXT_PUBLIC_METRIKA_ID;
const parsedCounter = Number(configuredCounter ?? "110365878");
export const METRIKA_ID = Number.isSafeInteger(parsedCounter) && parsedCounter > 0
  ? parsedCounter
  : 0;

export type MetrikaGoal =
  | "whatsapp_click"
  | "phone_click"
  | "map_click"
  | "cart_open"
  | "add_to_cart"
  | "checkout_start"
  | "order_submit"
  | "order_success";

declare global {
  interface Window {
    ym?: {
      (counterId: number, method: "getClientID", callback: (clientId: string) => void): void;
      (
        counterId: number,
        method: "reachGoal",
        goal: string,
        params?: Record<string, unknown>,
        callback?: () => void,
      ): void;
    };
  }
}

export function reachGoal(
  goal: MetrikaGoal,
  params?: Record<string, unknown>,
): boolean {
  if (!METRIKA_ID || typeof window === "undefined") return false;
  if (typeof window.ym !== "function") return false;

  try {
    window.ym(METRIKA_ID, "reachGoal", goal, params);
    // This means queued, not acknowledged or visible in a Metrika report.
    return true;
  } catch {
    // Analytics must not interrupt checkout or mark an unsent goal as sent.
    return false;
  }
}

export type GoalDispatchResult = "acknowledged" | "already_recorded" | "queued" | "unavailable";
const dispatchedGoals = new Map<string, Promise<GoalDispatchResult>>();

function hasRecordedGoal(key: string) {
  for (const storageName of ["localStorage", "sessionStorage"] as const) {
    try {
      if (window[storageName].getItem(key) === "1") return true;
    } catch {
      // The in-memory map still prevents repeated queue calls on this page.
    }
  }
  return false;
}

/** The callback confirms the counter callback only; report processing requires a separate check. */
export function reachGoalOnce(
  goal: "order_submit" | "order_success",
  orderId: string,
  params: Record<string, unknown>,
  timeoutMs = 800,
): Promise<GoalDispatchResult> {
  if (!METRIKA_ID || typeof window === "undefined") return Promise.resolve("unavailable");

  const key = `chefs-choice:metrika:ack:${METRIKA_ID}:${goal}:${orderId}`;
  // Preserve old purchase markers to avoid resending historically attempted purchases.
  // Those legacy markers do not prove acknowledgement.
  const legacyKey = `chef-choice:metrika:order-success:${orderId}`;
  if (hasRecordedGoal(key) || (goal === "order_success" && hasRecordedGoal(legacyKey))) {
    return Promise.resolve("already_recorded");
  }
  const existing = dispatchedGoals.get(key);
  if (existing) return existing;

  const pending = new Promise<GoalDispatchResult>((resolve) => {
    let queued = false;
    let completed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: GoalDispatchResult) => {
      if (completed) return;
      completed = true;
      clearTimeout(deadline);
      if (retry) clearTimeout(retry);
      resolve(result);
    };
    const deadline = setTimeout(() => finish(queued ? "queued" : "unavailable"),
      Math.max(0, Math.min(timeoutMs, 1500)));
    const attempt = () => {
      if (completed) return;
      if (typeof window.ym !== "function") {
        retry = setTimeout(attempt, 50);
        return;
      }
      try {
        // Queue at most once, even if an ad blocker prevents the callback.
        queued = true;
        window.ym(METRIKA_ID, "reachGoal", goal, params, () => {
          for (const storageName of ["localStorage", "sessionStorage"] as const) {
            try { window[storageName].setItem(key, "1"); } catch { /* Optional storage. */ }
          }
          finish("acknowledged");
        });
      } catch {
        finish("unavailable");
      }
    };
    attempt();
  });
  dispatchedGoals.set(key, pending);
  return pending;
}
