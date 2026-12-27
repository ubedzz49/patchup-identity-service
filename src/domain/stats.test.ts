import { describe, expect, it } from "vitest";
import { isFreeCase, outcomeColumn, ratingAverage, successRate } from "./stats.js";

describe("successRate", () => {
  it("is resolved over closed, rounded", () => {
    expect(successRate({ closed: 5, resolved: 3, partly: 1, unresolved: 1 })).toBe(60);
    expect(successRate({ closed: 3, resolved: 1, partly: 0, unresolved: 2 })).toBe(33);
  });
  it("is null before any case closes", () => {
    expect(successRate({ closed: 0, resolved: 0, partly: 0, unresolved: 0 })).toBeNull();
  });
});

describe("isFreeCase", () => {
  it("makes the first three cases free", () => {
    expect([0, 1, 2, 3, 4].map(isFreeCase)).toEqual([true, true, true, false, false]);
  });
});

describe("outcomeColumn", () => {
  it("maps outcomes to counters", () => {
    expect(outcomeColumn("resolved")).toBe("resolved");
    expect(outcomeColumn("partly")).toBe("partly");
    expect(outcomeColumn("party_no_show")).toBe("unresolved");
    expect(outcomeColumn("cancelled")).toBeNull();
  });
  it("never counts a family's conduct violation against the expert", () => {
    expect(outcomeColumn("violation")).toBeNull();
    // time ran out: never counts for or against the panel
    expect(outcomeColumn("expired")).toBeNull();
  });
});

describe("ratingAverage", () => {
  it("is one decimal, null before any rating", () => {
    expect(ratingAverage(0, 0)).toBeNull();
    expect(ratingAverage(14, 3)).toBe(4.7);
    expect(ratingAverage(10, 2)).toBe(5);
  });
});
