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

export type Outcome = "resolved" | "partly" | "unresolved" | "party_no_show" | "violation" | "cancelled";

// which counter an outcome moves; no-show and violation closes count as closed but not resolved
export function outcomeColumn(o: Outcome): "resolved" | "partly" | "unresolved" | null {
  if (o === "resolved") return "resolved";
  if (o === "partly") return "partly";
  if (o === "unresolved" || o === "party_no_show" || o === "violation") return "unresolved";
  return null;
}
