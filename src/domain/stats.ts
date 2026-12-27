import { FREE_CASES } from "./catalog.js";

export interface CaseCounts {
  closed: number;
  resolved: number;
  partly: number;
  unresolved: number;
}

// success = resolved cases out of closed cases; partly resolved is shown but not counted as success
export function successRate(c: CaseCounts): number | null {
  if (c.closed <= 0) return null;
  return Math.round((c.resolved / c.closed) * 100);
}

// an expert's first three accepted cases are free to the user, early closes included
export function isFreeCase(casesTakenBefore: number): boolean {
  return casesTakenBefore < FREE_CASES;
}

export type Outcome = "resolved" | "partly" | "unresolved" | "party_no_show" | "violation" | "cancelled" | "expired";

// which counter an outcome moves. A no-show close counts as closed but not resolved. A
// violation close (the family broke the conduct terms) and a cancellation are left out, so a
// family's misconduct never lowers the expert's success rate
export function outcomeColumn(o: Outcome): "resolved" | "partly" | "unresolved" | null {
  if (o === "resolved") return "resolved";
  if (o === "partly") return "partly";
  if (o === "unresolved" || o === "party_no_show") return "unresolved";
  return null;
}

// average to one decimal, null until someone has rated
export function ratingAverage(sum: number, count: number): number | null {
  return count > 0 ? Math.round((sum / count) * 10) / 10 : null;
}
