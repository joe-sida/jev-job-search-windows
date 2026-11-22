/**
 * Security clearances. A posting that requires one is not a near miss for somebody who cannot
 * hold one, so it is a skip and not a low score. What the candidate holds is a fact in their
 * profile, and a profile that says nothing about clearances skips nothing.
 */
import { describe, expect, it } from "vitest";
import { clearanceIsOutOfReach, clearanceLevel, clearanceOf, needsClearanceByTitle } from "../src/jobs/clearance.js";
import { preFilter } from "../src/jobs/hardFilters.js";
import { FIT_QUESTIONS, scoreFromAnswers } from "../src/jobs/rate.js";
import type { Job } from "../src/jobs/normalize.js";
import type { Answer } from "../src/jev/types.js";

const now = new Date("2026-11-22T12:00:00Z");
const job = (over: Partial<Job> = {}): Job => ({
  id: "j", source: "t", company: "Acme", title: "IT Support Technician", url: "https://job-boards.greenhouse.io/acme/jobs/1", ats: "greenhouse",
  locations: ["Arlington, VA"], postedAt: "2026-11-20", terms: [], sponsorship: "unknown", degrees: [], category: null, ...over,
});

describe("reading the profile", () => {
  it("says nothing is out of reach when the profile says nothing", () => {
    const none = clearanceOf({});
    expect(none).toEqual({ holds: null, canObtain: true });
    expect(clearanceIsOutOfReach(none)).toBe(false);
  });

  it("knows the three cases a person can be in", () => {
    expect(clearanceIsOutOfReach({ holds: "Secret", canObtain: true })).toBe(false);
    expect(clearanceIsOutOfReach({ holds: null, canObtain: true })).toBe(false);
    expect(clearanceIsOutOfReach({ holds: null, canObtain: false })).toBe(true);
    // Holding one is what matters, whatever the eligibility flag says.
    expect(clearanceIsOutOfReach({ holds: "TS/SCI", canObtain: false })).toBe(false);
  });

  it("answers a form's clearance box from the profile", () => {
    expect(clearanceLevel(clearanceOf({ clearance: { holds: "TS/SCI", canObtain: true } }))).toBe("TS/SCI");
    expect(clearanceLevel(clearanceOf({ clearance: { holds: null, canObtain: false } }))).toBe("None");
    expect(clearanceLevel(clearanceOf({}))).toBe("None");
  });
});

describe("a title that asks for a cleared candidate", () => {
  it("is recognised in the wordings postings use", () => {
    for (const title of [
      "Systems Administrator (TS/SCI)",
      "Network Engineer - Top Secret Clearance Required",
      "Help Desk Analyst, Secret",
      "Workforce Analytics Senior Consultant with TS/SCI w/Poly",
      "Cleared Desktop Support Technician",
      "IT Specialist - Public Trust",
      "Data Analyst (Full Scope Polygraph)",
    ]) {
      expect(needsClearanceByTitle(title), title).toBe(true);
    }
  });

  it("is not seen where it is not", () => {
    for (const title of [
      "IT Support Technician",
      "Executive Secretary",
      "Data Science Intern",
      "Secretarial Assistant",
      "Client Support Engineer",
    ]) {
      expect(needsClearanceByTitle(title), title).toBe(false);
    }
  });
});

describe("the filter", () => {
  const us = { authorized: true, citizen: false };
  const skip = (title: string, outOfReach: boolean) =>
    preFilter(job({ title }), now, () => false, us, 60, () => false, { clearanceOutOfReach: outOfReach });

  it("skips a cleared posting for somebody who cannot hold one, before it is rated", () => {
    expect(skip("Systems Administrator (TS/SCI)", true)).toBe("needs a security clearance");
    expect(skip("IT Support Technician", true)).toBe(null);
  });

  it("keeps it for somebody who holds one or could be sponsored", () => {
    expect(skip("Systems Administrator (TS/SCI)", false)).toBe(null);
  });
});

describe("what JEV reads in the posting", () => {
  const us = { authorized: true, citizen: false };
  const answers = (over: Record<string, Partial<Answer>> = {}): Record<string, Answer> => {
    const base: Record<string, Answer> = {
      needs_clearance: { type: "noul", noul: 0.02 },
      level: { type: "choice", choice: "experienced", probabilities: { experienced: 1 }, confidence: 1 },
      is_unpaid: { type: "noul", noul: 0.02 },
      needs_advanced_degree: { type: "noul", noul: 0.02 },
      work_auth: { type: "choice", choice: "canada_ok", probabilities: { canada_ok: 1 }, confidence: 1 },
      term: { type: "choice", choice: "other", probabilities: { other: 1 }, confidence: 1 },
      graduation_excluded: { type: "noul", noul: 0.05 },
      returning_student_required: { type: "noul", noul: 0.05 },
      stack_match: { type: "score", score: 5, legend: {}, probabilities: {}, confidence: 0.9 },
      experience_match: { type: "score", score: 5, legend: {}, probabilities: {}, confidence: 0.9 },
      location_tier: { type: "choice", choice: "us", probabilities: {}, confidence: 1 },
      interview_practical: { type: "noul", noul: 0.9 },
      callback_likelihood: { type: "score", score: 5, legend: { "5": "Very likely" }, probabilities: {}, confidence: 0.9 },
      needs_account: { type: "noul", noul: 0.05 },
      requires_references: { type: "noul", noul: 0.05 },
    };
    for (const [k, v] of Object.entries(over)) base[k] = { ...(base[k] as Answer), ...v } as Answer;
    return base;
  };

  it("is asked about every posting", () => {
    expect(FIT_QUESTIONS).toHaveProperty("needs_clearance");
  });

  it("skips a posting that needs one, however good the fit is", () => {
    // Every score at its best, so nothing but the clearance can be setting it aside.
    const strong = scoreFromAnswers(job(), answers(), now, us, { clearanceOutOfReach: true });
    expect(strong.skipReason).toBe(null);
    const cleared = scoreFromAnswers(job(), answers({ needs_clearance: { noul: 0.95 } }), now, us, { clearanceOutOfReach: true });
    expect(cleared.skipReason).toBe("needs a security clearance");
  });

  it("leaves it alone for somebody who can hold one, and for a passing mention", () => {
    expect(scoreFromAnswers(job(), answers({ needs_clearance: { noul: 0.95 } }), now, us).skipReason).toBe(null);
    expect(scoreFromAnswers(job(), answers({ needs_clearance: { noul: 0.4 } }), now, us, { clearanceOutOfReach: true }).skipReason).toBe(null);
  });
});
