/**
 * Security clearances.
 *
 * A posting that requires one is not a near miss for somebody who cannot hold one: no strength of
 * fit makes it applyable, and an application costs the person a form and the employer a read. So
 * this is a skip, decided before a posting is rated, and again from what JEV reads in the posting.
 *
 * What the candidate holds, and whether they could ever be sponsored for one, is a fact in their
 * profile and is never assumed here. A profile that says nothing about clearances narrows nothing,
 * which is the right answer for someone who has not told the tool.
 */
import type { Profile } from "../profile/schema.js";

/**
 * Words a posting uses when it wants a cleared candidate. Matched at word boundaries, so "Secret"
 * is a clearance and "Secretary" is not, and "SCI" does not match inside "science".
 */
export const CLEARANCE_TITLE =
  /\b(TS\/SCI|TS-SCI|SCI|TS\b|top secret|secret\b|clearance|cleared\b|poly(graph)?\b|CI poly|full scope|Q clearance|L clearance|public trust|SSBI|yankee white)\b/i;

/** What the profile says about clearances, with the answer for a profile that says nothing. */
export type Clearance = { holds: string | null; canObtain: boolean };
export const clearanceOf = (profile: Pick<Profile, "clearance">): Clearance =>
  profile.clearance ? { holds: profile.clearance.holds ?? null, canObtain: profile.clearance.canObtain } : { holds: null, canObtain: true };

/**
 * True when a posting that requires a clearance is out of reach: the candidate holds none and
 * could not be sponsored for one. Someone who holds one, or could be put through the process,
 * keeps those postings and decides for themselves.
 */
export const clearanceIsOutOfReach = (c: Clearance): boolean => c.holds === null && !c.canObtain;

/** The level the candidate holds, in the words a form expects, for a box that asks. */
export const clearanceLevel = (c: Clearance): string => c.holds ?? "None";

/** Whether a posting's title asks for a cleared candidate, which is all a title can tell. */
export const needsClearanceByTitle = (title: string): boolean => CLEARANCE_TITLE.test(title);
