/**
 * Writing a whole search's worth of entries into the record.
 *
 * The record is matched on three keys, and the old write scanned every row for every entry,
 * parsing a URL on each comparison. At seven thousand postings that was slow; at forty thousand,
 * which is what a search covering experienced roles collects, it was about a billion URL parses
 * and never finished. These tests pin both the behaviour and the fact that it stays linear.
 */
import { describe, expect, it } from "vitest";
import { upsertEntries, upsertEntry } from "../src/log/csv.js";
import { entryFor } from "../src/jobs/queue.js";
import { jobId, type Job } from "../src/jobs/normalize.js";

const job = (over: Partial<Job> = {}): Job => ({
  id: "j", source: "t", company: "Acme", title: "IT Support Technician", url: "https://job-boards.greenhouse.io/acme/jobs/1", ats: "greenhouse",
  locations: ["Arlington, VA"], postedAt: "2026-11-01", terms: [], sponsorship: "unknown", degrees: [], category: null, ...over,
});
const entry = (over: Partial<Job> = {}) => {
  const j = job(over);
  return entryFor({ ...j, id: jobId(j.url) }, null, null);
};

describe("writing many entries at once", () => {
  it("writes one row per posting, and updates rather than repeats", () => {
    const rows = upsertEntries([], [entry(), entry({ url: "https://job-boards.greenhouse.io/acme/jobs/2", title: "Help Desk Analyst" })]);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r["Role / Title"]).sort()).toEqual(["Help Desk Analyst", "IT Support Technician"]);

    // The same posting again, with a changed title, updates its row.
    const again = upsertEntries(rows, [entry({ title: "IT Support Specialist" })]);
    expect(again).toHaveLength(2);
    expect(again.find((r) => r["Job Link"].endsWith("/1"))?.["Role / Title"]).toBe("IT Support Specialist");
  });

  it("treats two links to one posting as one row, as the single write does", () => {
    // Greenhouse's embed page and the board page are the same posting.
    const board = entry({ url: "https://job-boards.greenhouse.io/acme/jobs/7" });
    const embed = entry({ url: "https://job-boards.greenhouse.io/embed/job_app?for=acme&token=7" });
    const batch = upsertEntries([], [board, embed]);
    const oneAtATime = upsertEntry(upsertEntry([], board), embed);
    expect(batch).toHaveLength(1);
    expect(oneAtATime).toHaveLength(1);
  });

  it("keeps what a person or a run put in a row", () => {
    const first = upsertEntry([], entry(), { Notes: "spoke to the recruiter" });
    const after = upsertEntries(first, [entry({ title: "IT Support Specialist" })]);
    expect(after[0]?.Notes).toBe("spoke to the recruiter");
  });

  it("stays linear, so a search that saw forty thousand postings finishes", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => entry({ url: `https://job-boards.greenhouse.io/acme/jobs/${i}`, title: `Role ${i}` }));
    const began = Date.now();
    const rows = upsertEntries([], many);
    const wrote = Date.now() - began;
    expect(rows).toHaveLength(20_000);

    // Writing them a second time updates every row and adds none.
    const again = Date.now();
    const rewritten = upsertEntries(rows, many);
    const updated = Date.now() - again;
    expect(rewritten).toHaveLength(20_000);

    // Generous, because a slow machine is not the thing under test: the old write took minutes
    // on a tenth of this and did not finish on this.
    expect(wrote).toBeLessThan(20_000);
    expect(updated).toBeLessThan(20_000);
  }, 120_000);
});
