// a new expert is approved only after a short call with our team. Ubed's rules (12-27):
// - the admin schedules a 5-minute call, ideally within 24h of the profile being submitted
// - up to 5 attempts: each time the expert doesn't join counts one; the 5th miss denies the profile
// - when the admin doesn't join, the call is cancelled and does NOT count; the admin reschedules

export const CALL_MINUTES = 5;
export const MAX_EXPERT_NO_SHOWS = 5;
export const TARGET_HOURS = 24;
const MIN = 60_000;
export const JOIN_EARLY_MIN = 10;
// a call nobody resolved is settled automatically this long after its start
export const AUTO_RESOLVE_MIN = 30;

export type CallResult = "held" | "expert_no_show" | "admin_no_show";

export interface CallTimes {
  scheduledAt: Date;
  adminJoinedAt: Date | null;
  expertJoinedAt: Date | null;
}

export function validateCallTime(at: Date, now: Date): string | null {
  if (Number.isNaN(at.getTime())) return "Pick a valid time";
  if (at.getTime() < now.getTime() - MIN) return "Pick a time in the future";
  if (at.getTime() > now.getTime() + 14 * 24 * 60 * MIN) return "Pick a time within the next 14 days";
  return null;
}

export function joinWindowOpen(scheduledAt: Date, now: Date): boolean {
  const t = now.getTime() - scheduledAt.getTime();
  return t >= -JOIN_EARLY_MIN * MIN && t <= AUTO_RESOLVE_MIN * MIN;
}

// what the admin may record, and when. "admin_no_show" doubles as "cancel": allowed any time
export function resultAllowed(result: CallResult, call: CallTimes, now: Date): string | null {
  if (result === "admin_no_show") return null;
  if (now < call.scheduledAt) return "The call hasn't started yet";
  if (result === "expert_no_show" && call.expertJoinedAt) return "The expert joined this call";
  return null;
}

// settles a call nobody resolved: missing admin never counts against the expert
export function autoResult(call: CallTimes, now: Date): CallResult | null {
  if (now.getTime() < call.scheduledAt.getTime() + AUTO_RESOLVE_MIN * MIN) return null;
  if (!call.adminJoinedAt) return "admin_no_show";
  if (!call.expertJoinedAt) return "expert_no_show";
  return "held";
}

export function attemptsLeft(noShows: number): number {
  return Math.max(0, MAX_EXPERT_NO_SHOWS - noShows);
}

// hours since the profile was submitted, for the admin's 24h target
export function overdue(submittedAt: Date | null, now: Date): boolean {
  return !!submittedAt && now.getTime() - submittedAt.getTime() > TARGET_HOURS * 60 * MIN;
}
