/**
 * The discover pipeline: sources → dedupe → pre-filter → describe → rate → queue.
 * No browser involved. Safe to run as often as you like; everything is cached
 * and previously applied jobs keep their status.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { DISCOVER, PATHS, CACHE } from "./config.js";
import { JevClient } from "./jev/client.js";
import { describe } from "./jobs/describe.js";
import { capabilityFor } from "./accounts/capability.js";
import { preFilter } from "./jobs/hardFilters.js";
import { isWalled, learnedWalledHosts } from "./jobs/walled.js";
import { clearanceIsOutOfReach, clearanceOf } from "./jobs/clearance.js";
import { atsFromUrl, canonicalUrl, dedupe, hostIs, type Job } from "./jobs/normalize.js";
import { ensureBrowser } from "./browser/cdp.js";
import { fetchIndeed, indeedSearches } from "./sources/indeed.js";
import { entryFor, KEPT_ON_REDISCOVERY, loadQueue, mutateQueue, sortEntries, type QueueEntry, type QueueFile, type QueueStatus } from "./jobs/queue.js";
import { withStore } from "./util/store.js";

/** What the person asked their search to cover. Everything absent means nothing is narrowed. */
const wantsOf = (profile: Profile) => ({
  areas: profile.preferences.areas ?? [],
  roleWords: profile.preferences.roleWords ?? [],
  levels: profile.preferences.levels ?? [],
  clearanceOutOfReach: clearanceIsOutOfReach(clearanceOf(profile)),
});

/** Jobs whose earlier rating still stands: a run or a person already settled them. */
const NOT_RERATED: readonly QueueStatus[] = KEPT_ON_REDISCOVERY.filter((s) => s !== "needs_review" && s !== "in_progress");
/** Jobs kept in the queue when their posting is gone from every list: sent, unconfirmed, or waiting on the person or a run. */
const CARRIED_OVER: readonly QueueStatus[] = KEPT_ON_REDISCOVERY.filter((s) => s !== "skipped" && s !== "failed");
import { rateJob, type FitResult } from "./jobs/rate.js";
import { loadRows, saveRows, upsertEntries } from "./log/csv.js";
import { usStatus, type Profile } from "./profile/schema.js";
import type { Answer } from "./jev/types.js";
import { KeyedCache } from "./util/cache.js";
import { fetchAshbyBoard } from "./sources/ats/ashby.js";
import { fetchGreenhouseBoard } from "./sources/ats/greenhouse.js";
import { fetchLeverBoard } from "./sources/ats/lever.js";
import { boardsFromJobs, type Board } from "./sources/companies.js";
import { fetchReadmeSources } from "./sources/githubReadme.js";
import { fetchSimplify } from "./sources/simplify.js";
import { importSheet } from "./sources/sheetImport.js";
import { mapLimit, resolveUrl } from "./util/http.js";

export { EARLY_CAREER_TITLE, wantsLevelByTitle } from "./jobs/wanted.js";
import { wantsLevelByTitle as wantsLevel } from "./jobs/wanted.js";

export type DiscoverOptions = {
  boards?: boolean;
  limit?: number;
  log?: (line: string) => void;
  now?: Date;
  /** The candidate's graduation year: a board title that names it is early-career. */
  gradYear?: number;
  /** The levels the search is for, from the profile. Empty means every level. */
  levels?: readonly string[];
  /** Consider postings up to this many days old, for one search. The default is DISCOVER.maxAgeDays. */
  maxAgeDays?: number;
  /** Also read Indeed, in the tool's own Chrome. What to search for comes from the profile. */
  indeed?: boolean;
  /** The searches themselves, worked out from the profile by `discover`. */
  indeedSearches?: readonly { what: string; where: string }[];
};

export type DiscoverSummary = {
  collected: number;
  unique: number;
  preFiltered: number;
  rated: number;
  /** How many of those ratings came from the cache and cost nothing. */
  reused: number;
  queued: number;
  belowThreshold: number;
  skippedByJev: number;
  jevCostUsd: number;
  jevCalls: number;
};

export async function collectJobs(opts: DiscoverOptions = {}): Promise<Job[]> {
  const log = opts.log ?? (() => {});
  const jobs: Job[] = [];

  const [simplify, readmes] = await Promise.all([
    fetchSimplify().catch((e) => {
      log(`[sources] simplify failed: ${String(e)}`);
      return [] as Job[];
    }),
    fetchReadmeSources(),
  ]);
  log(`[sources] simplify ${simplify.length}, github lists ${readmes.length}`);
  jobs.push(...simplify, ...readmes);

  if (existsSync(PATHS.imports)) {
    for (const f of readdirSync(PATHS.imports).filter((f) => f.endsWith(".csv"))) {
      try {
        const imported = importSheet(path.join(PATHS.imports, f));
        log(`[sources] ${f}: ${imported.length} rows`);
        jobs.push(...imported);
      } catch (e) {
        log(`[sources] ${f} failed: ${String(e)}`);
      }
    }
  }

  if (opts.indeedSearches?.length) {
    log(`[sources] indeed: ${opts.indeedSearches.length} search(es) in the tool's own Chrome`);
    await ensureBrowser();
    const found = await fetchIndeed(opts.indeedSearches, { ...(opts.maxAgeDays !== undefined ? { maxAgeDays: opts.maxAgeDays } : {}), log });
    log(`[sources] indeed contributed ${found.length} postings`);
    jobs.push(...found);
  }

  if (opts.boards !== false) {
    const boards = boardsFromJobs(jobs);
    log(`[sources] polling ${boards.length} company boards`);
    const results = await mapLimit(boards, DISCOVER.fetchConcurrency, (b: Board) =>
      b.ats === "greenhouse" ? fetchGreenhouseBoard(b.slug, b.company)
      : b.ats === "lever" ? fetchLeverBoard(b.slug, b.company)
      : fetchAshbyBoard(b.slug, b.company),
    );
    let fromBoards = 0;
    results.forEach((r) => {
      if (!r.ok) return;
      const wanted = r.value.filter((j) => wantsLevel(j.title, opts.levels ?? [], opts.gradYear));
      fromBoards += wanted.length;
      jobs.push(...wanted);
    });
    log(`[sources] boards contributed ${fromBoards} early-career postings`);
  }
  return dedupe(await resolveRedirects(jobs, log));
}

/**
 * Follows the links that only redirect, and reads the board from where each one lands.
 *
 * A list that hands out shortened links hides which board every one of its postings is on. Until
 * the link is followed they all look like a board the tool has never met: a Workday that wants an
 * account per employer is rated and then tried like any other, three minutes at a time, and the
 * boards the tool fills well are not recognized as themselves. Following the link once, here, puts
 * every posting in front of the filters that already know what to do with it.
 *
 * The posting keeps its own link as its identity, so nothing already recorded against a job moves
 * the first time that job's link is followed. A link that cannot be followed is left as it was.
 */
export async function resolveRedirects(jobs: Job[], log: (s: string) => void = () => {}, follow: (url: string) => Promise<string> = resolveUrl): Promise<Job[]> {
  const redirector = (url: string) => {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return DISCOVER.redirectHosts.some((d) => hostIs(host, d));
    } catch {
      return false;
    }
  };
  const shortened = jobs.filter((j) => !j.destination && redirector(j.url));
  if (shortened.length === 0) return jobs;
  log(`[sources] following ${shortened.length} shortened links`);
  const followed = await mapLimit(shortened, DISCOVER.fetchConcurrency, (j: Job) => follow(j.url));
  const to = new Map<Job, string>();
  followed.forEach((r, i) => {
    const job = shortened[i] as Job;
    if (r.ok && r.value && r.value !== job.url && !redirector(r.value)) to.set(job, r.value);
  });
  const boards = new Map<string, number>();
  const out = jobs.map((job) => {
    const dest = to.get(job);
    if (!dest) return job;
    const ats = atsFromUrl(dest);
    boards.set(ats, (boards.get(ats) ?? 0) + 1);
    return { ...job, destination: canonicalUrl(dest), ats };
  });
  const named = [...boards].sort((a, b) => b[1] - a[1]).map(([ats, n]) => `${ats} ${n}`);
  log(`[sources] ${to.size} followed, which are: ${named.join(", ") || "none"}`);
  return out;
}

/** What a search decided about one posting. */
export type Decided = { job: Job; fit: FitResult | null; reason: string | null; failed?: string };

/**
 * The queue after a search: every posting the search saw, with what a run or a person decided
 * about it kept, plus every job the search did not see that was sent, is unconfirmed, or waits on
 * someone. A posting that left the lists must stay: dropped, it could come back later as a new job
 * and be applied to twice.
 */
/**
 * What a search found, laid over the queue as it is now. `since` is when the search began: a job
 * the search did not see, which another process added or changed after that (a link applied to, an
 * answer saved in the dashboard), is somebody's work in progress and is kept whatever its status.
 */
export function mergeDecided(current: QueueEntry[], decided: Decided[], since?: string): QueueEntry[] {
  const byId = new Map(current.map((e) => [e.job.id, e]));
  const entries = decided.map((d) => {
    const before = byId.get(d.job.id);
    // A job that was not read again this time keeps the posting text it had: the writer needs it on a retry.
    const job = !d.job.description && before?.job.description ? { ...d.job, description: before.job.description, ...(before.job.descriptionSource ? { descriptionSource: before.job.descriptionSource } : {}) } : d.job;
    const e = entryFor(job as Job, d.fit, d.reason, before);
    // A rating that failed marks a job nobody settled as failed; one a run or a person settled keeps its status.
    if (d.failed && !(before && KEPT_ON_REDISCOVERY.includes(before.status))) {
      e.status = "failed";
      e.statusReason = d.failed;
    }
    return e;
  });
  const seen = new Set(entries.map((e) => e.job.id));
  for (const e of current) if (!seen.has(e.job.id) && (CARRIED_OVER.includes(e.status) || (!!since && e.updatedAt > since))) entries.push(e);
  return sortEntries(entries);
}

/**
 * Writes a search's findings. A search runs for minutes and holds no run lock, since it never
 * touches the browser, so an apply run, the dashboard or a second search may change the queue
 * meanwhile. Nothing the search read at its start is written back: the queue is read again here,
 * under the store lock, the findings are laid over what it holds now, and it is saved whole.
 */
export function writeDecided(decided: Decided[], now: Date, since: string, files: { queue?: string; rows?: string } = {}): QueueFile {
  return withStore(() => {
    const merged = mutateQueue((q) => {
      q.generatedAt = now.toISOString();
      q.entries = mergeDecided(q.entries, decided, since);
      return q;
    }, files.queue);
    // One pass over the rows for the whole search, not one per entry.
    saveRows(upsertEntries(loadRows(files.rows), merged.entries), files.rows);
    return merged;
  });
}

export async function discover(profile: Profile, jev: JevClient, opts: DiscoverOptions = {}): Promise<{ queue: QueueFile; summary: DiscoverSummary }> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? new Date();
  // The clock's own time, not the one a test may set: it is compared with the times other processes stamp on what they change.
  const began = new Date().toISOString();
  const previous = loadQueue();
  const prevById = new Map(previous.entries.map((e) => [e.job.id, e]));

  const gradYear = profile.education[0]?.gradYear;
  const all = await collectJobs({ ...opts, ...(gradYear !== undefined ? { gradYear } : {}), levels: profile.preferences.levels ?? [], ...(opts.indeed ? { indeedSearches: indeedSearches(profile) } : {}) });
  const learned = learnedWalledHosts();
  const us = usStatus(profile);
  const collected = all.length;
  log(`[discover] ${collected} unique postings`);

  // What this search decided about each posting. The queue entries are built from these at the end,
  // against the queue as it is then: a search takes minutes, and a run may record outcomes meanwhile.
  const decided: Decided[] = [];
  const kept: Job[] = [];
  // An account board counts when the person has an account there or allowed one, even if today's limit of new accounts is used up.
  const withAccount = (url: string) => (capabilityFor(url)?.verdict ?? "no") !== "no";
  for (const job of all) {
    const reason = preFilter(job, now, (url) => isWalled(url, learned), us, opts.maxAgeDays, withAccount, wantsOf(profile));
    if (reason) decided.push({ job, fit: null, reason });
    else kept.push(job);
  }
  log(`[discover] ${kept.length} pass the code filters, ${decided.length} do not`);

  // Jobs with a terminal status from an earlier run are not re-rated.
  const toRate = kept.filter((j) => {
    const prev = prevById.get(j.id);
    if (prev && NOT_RERATED.includes(prev.status) && prev.fit) {
      decided.push({ job: j, fit: prev.fit as FitResult, reason: null });
      return false;
    }
    return true;
  });
  const limited = typeof opts.limit === "number" ? toRate.slice(0, opts.limit) : toRate;
  log(`[discover] fetching ${limited.length} descriptions`);
  const described = await mapLimit(limited, DISCOVER.fetchConcurrency, (j) => describe(j));
  const ready = described.map((r, i) => (r.ok ? r.value : (limited[i] as Job)));

  log(`[discover] rating ${ready.length} with JEV`);
  let done = 0;
  const ratings = CACHE.ratings ? new KeyedCache<Record<string, Answer>>(PATHS.ratings) : undefined;
  const rated = await mapLimit(ready, DISCOVER.rateConcurrency, async (j) => {
    const fit = await rateJob(jev, j, profile, now, ratings);
    done++;
    if (done % 25 === 0) log(`[discover] rated ${done}/${ready.length} (spend $${jev.usage.costUsd.toFixed(4)})`);
    return fit;
  });
  ratings?.save();
  let ratedCount = 0;
  rated.forEach((r, i) => {
    const job = ready[i] as Job;
    if (r.ok) {
      ratedCount++;
      decided.push({ job, fit: r.value, reason: null });
    } else {
      decided.push({ job, fit: null, reason: null, failed: `rating failed: ${String(r.error).slice(0, 120)}` });
    }
  });

  const queue = writeDecided(decided, now, began);

  const summary: DiscoverSummary = {
    collected,
    unique: all.length,
    preFiltered: all.length - kept.length,
    rated: ratedCount,
    reused: ratings?.hits ?? 0,
    queued: queue.entries.filter((e) => e.status === "queued").length,
    belowThreshold: queue.entries.filter((e) => e.fit?.decision === "below_threshold").length,
    skippedByJev: queue.entries.filter((e) => e.fit?.decision === "skip").length,
    jevCostUsd: jev.usage.costUsd,
    jevCalls: jev.usage.calls,
  };
  return { queue, summary };
}
