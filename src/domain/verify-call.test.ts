import { describe, expect, it } from "vitest";
import { attemptsLeft, autoResult, joinWindowOpen, overdue, resultAllowed, validateCallTime } from "./verify-call.js";

const at = new Date("2027-01-10T10:00:00Z");
const min = (n: number) => new Date(at.getTime() + n * 60_000);

describe("verification call", () => {
  it("only schedules in the next 14 days", () => {
    expect(validateCallTime(min(-5), at)).toMatch(/future/);
    expect(validateCallTime(min(15 * 24 * 60), at)).toMatch(/14 days/);
    expect(validateCallTime(min(30), at)).toBeNull();
  });

  it("opens the join button 10 minutes early and closes it 30 minutes after", () => {
    expect(joinWindowOpen(at, min(-11))).toBe(false);
    expect(joinWindowOpen(at, min(-10))).toBe(true);
    expect(joinWindowOpen(at, min(30))).toBe(true);
    expect(joinWindowOpen(at, min(31))).toBe(false);
  });

  it("never blames the expert when the admin didn't join", () => {
    expect(autoResult({ scheduledAt: at, adminJoinedAt: null, expertJoinedAt: null }, min(31))).toBe("admin_no_show");
    expect(autoResult({ scheduledAt: at, adminJoinedAt: null, expertJoinedAt: min(1) }, min(31))).toBe("admin_no_show");
    expect(autoResult({ scheduledAt: at, adminJoinedAt: min(0), expertJoinedAt: null }, min(31))).toBe("expert_no_show");
    expect(autoResult({ scheduledAt: at, adminJoinedAt: min(0), expertJoinedAt: min(1) }, min(31))).toBe("held");
    expect(autoResult({ scheduledAt: at, adminJoinedAt: null, expertJoinedAt: null }, min(29))).toBeNull();
  });

  it("lets the admin cancel any time but mark a no-show only after the start, and only if the expert never joined", () => {
    const call = { scheduledAt: at, adminJoinedAt: null, expertJoinedAt: null };
    expect(resultAllowed("admin_no_show", call, min(-60))).toBeNull();
    expect(resultAllowed("expert_no_show", call, min(-1))).toMatch(/started/);
    expect(resultAllowed("expert_no_show", call, min(6))).toBeNull();
    expect(resultAllowed("expert_no_show", { ...call, expertJoinedAt: min(2) }, min(6))).toMatch(/joined/);
  });

  it("allows five misses, and flags profiles waiting over 24 hours", () => {
    expect(attemptsLeft(0)).toBe(5);
    expect(attemptsLeft(4)).toBe(1);
    expect(attemptsLeft(7)).toBe(0);
    expect(overdue(min(-25 * 60), at)).toBe(true);
    expect(overdue(min(-23 * 60), at)).toBe(false);
    expect(overdue(null, at)).toBe(false);
  });
});
