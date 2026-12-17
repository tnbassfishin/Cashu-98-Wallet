import { defineStore } from "pinia";
import { setGlobalRequestOptions } from "@cashu/cashu-ts";
import NDK, { NDKEvent, NDKFilter, NDKKind } from "@nostr-dev-kit/ndk";

setGlobalRequestOptions({ redirect: "error" });
import { useSettingsStore } from "./settings";
import { useNostrStore } from "./nostr";
import { useLocalStorage } from "@vueuse/core";
import Dexie from "dexie";
import {
  assertSafeHttpsUrl,
  filterSafeWssRelayUrls,
  safeHttpsImageUrl,
} from "src/js/url-validation";
import { createVerifiedNdk, verifyNdkEventSignature } from "src/js/nostr-utils";

export const MAX_REVIEW_URLS_PER_EVENT = 5;
export const MAX_REVIEW_COMMENT_CHARS = 4096;
export const MAX_MINT_INFO_CONTENT_CHARS = 16384;
export const MAX_INFO_D_TAG_LENGTH = 128;
export const MAX_STORED_MINT_INFOS = 5000;
export const MAX_STORED_MINT_REVIEWS = 10000;

function normalizePublicMintUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  try {
    return assertSafeHttpsUrl(rawUrl, { disallowPrivateHosts: true })
      .toString()
      .replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export type MintReview = {
  eventId: string;
  pubkey: string;
  created_at: number;
  rating: number | null;
  comment: string;
  raw: any;
};

export type MintRecommendation = {
  url: string;
  reviewsCount: number;
  averageRating: number | null;
  info?: any;
  error?: boolean;
  lastHttpInfoFetchAt?: number; // unix seconds
};

function parseRatingAndComment(content: string): {
  rating: number | null;
  comment: string;
} {
  const m = content.match(/\s*\[(\d)\s*\/\s*5\]\s*(.*)$/s);
  if (!m) return { rating: null, comment: content || "" };
  const rating = parseInt(m[1], 10);
  const comment = (m[2] || "").trim();
  if (isNaN(rating) || rating < 1 || rating > 5)
    return { rating: null, comment };
  return { rating, comment };
}

export const useMintRecommendationsStore = defineStore("mintRecommendations", {
  state: () => ({
    ndk: {} as NDK,
    connected: false,
    // Dexie DB handle
    dbInitialized: false,
    dbHydrated: false,
    db: null as MintReviewsDB | null,
    // Minimal in-memory caches for UI
    urlReviews: new Map() as Map<string, MintReview[]>,
    httpInfoByUrl: new Map() as Map<string, any>,
    infoTimers: new Map() as Map<string, any>,
    inflightInfo: new Set() as Set<string>,
    infoTimeoutMs: 10000,
    httpInfoFetchIntervalSeconds: 60 * 60, // 1 hour
    // Aggregated list by URL (persisted)
    recommendations: useLocalStorage<MintRecommendation[]>(
      "cashu.ndk.mintRecommendations",
      []
    ),
    subsActive: false,
  }),
  actions: {
    initDb: async function () {
      if (this.dbInitialized && this.db) return;
      this.db = new MintReviewsDB();
      await this.db.open();
      this.dbInitialized = true;
    },
    ensureDbInitialized: async function () {
      if (!this.dbInitialized || !this.db) await this.initDb();
    },
    init: function () {
      if (this.connected) return;
      const settings = useSettingsStore();
      const nostr = useNostrStore();
      if (!nostr.ndk || !(nostr.ndk as any).pool) nostr.initNdkReadOnly();
      this.ndk =
        nostr.ndk ||
        createVerifiedNdk({
          explicitRelayUrls: filterSafeWssRelayUrls(
            settings.defaultNostrRelays
          ),
        });
      this.ndk.connect();
      this.connected = true;
      this.ensureDbInitialized();
      this.hydrateFromDb();
    },
    // Load all reviews from DB into a lightweight cache for instant UI and build aggregates
    hydrateFromDb: async function () {
      try {
        if (this.dbHydrated) return;
        await this.ensureDbInitialized();
        const rows = await (this.db as MintReviewsDB).reviews.toArray();
        const map = new Map<string, MintReview[]>();
        for (const r of rows) {
          if (!r || !r.url || !r.eventId) continue;
          const list = map.get(r.url) || [];
          list.push({
            eventId: r.eventId,
            pubkey: r.pubkey,
            created_at: r.created_at,
            rating: r.rating,
            comment: r.comment,
            raw: r.raw,
          });
          map.set(r.url, list);
        }
        for (const [url, list] of map.entries()) {
          list.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
          this.urlReviews.set(url, list);
        }
        this.dbHydrated = true;
        await this.rebuildAggregates();
        // After hydration, opportunistically refetch stale HTTP info within interval
        //void this.refetchStaleHttpInfoForKnownMints();
      } catch {}
    },
    fetchMintInfos: async function () {
      this.init();
      await this.ensureDbInitialized();
      const filter: NDKFilter = { kinds: [38172 as NDKKind], limit: 5000 };
      const events = await this.ndk.fetchEvents(filter);
      for (const ev of events) await this.handleMintInfoEvent(ev);
      await this.rebuildAggregates();
    },
    fetchReviews: async function () {
      this.init();
      await this.ensureDbInitialized();
      const filter: NDKFilter = {
        kinds: [38000 as NDKKind],
        ["#k"]: ["38172"],
        limit: 5000,
      } as any;
      const events = await this.ndk.fetchEvents(filter);
      for (const ev of events) await this.handleReviewEvent(ev);
      await this.rebuildAggregates();
    },
    fetchReviewsForUrl: async function (url: string) {
      try {
        this.init();
        if (!url || typeof url !== "string" || !url.startsWith("http")) return;
        const filter: NDKFilter = {
          kinds: [38000 as NDKKind],
          ["#k"]: ["38172"],
          ["#u"]: [url],
          limit: 5000,
        } as any;
        const events = await this.ndk.fetchEvents(filter);
        for (const ev of events) await this.handleReviewEvent(ev);
        await this.rebuildAggregates();
      } catch {}
    },
    fetchMintInfoForUrl: async function (url: string) {
      try {
        this.init();
        if (!url || typeof url !== "string" || !url.startsWith("http")) return;
        const filter: NDKFilter = {
          kinds: [38172 as NDKKind],
          ["#u"]: [url],
          limit: 1000,
        } as any;
        const events = await this.ndk.fetchEvents(filter);
        for (const ev of events) await this.handleMintInfoEvent(ev);
        await this.rebuildAggregates();
      } catch {}
    },
    clearRecommendations: function () {
      this.recommendations.splice(0, this.recommendations.length);
    },
    clearDiscoveryCaches: async function () {
      try {
        await this.ensureDbInitialized();
        // Do NOT clear HTTP info; preserve last known info across reloads
      } catch {}
      this.inflightInfo.clear();
      this.infoTimers.forEach((t) => clearTimeout(t));
      this.infoTimers.clear();
      await this.rebuildAggregates();
    },
    setInfoTimeoutMs: function (ms: number) {
      this.infoTimeoutMs = ms;
    },
    discover: async function (): Promise<MintRecommendation[]> {
      await this.fetchMintInfos();
      await this.fetchReviews();
      return this.recommendations;
    },
    startSubscriptions: function () {
      if (this.subsActive) return;
      this.init();
      this.hydrateFromDb();
      const subInfos = this.ndk.subscribe(
        { kinds: [38172 as NDKKind] } as NDKFilter,
        { closeOnEose: false, groupable: false }
      );
      subInfos.on("event", async (ev: NDKEvent) => {
        await this.handleMintInfoEvent(ev);
        // Do not auto-fetch untrusted mint URLs on live Nostr events to avoid
        // zero-click IP deanonymization and client-side SSRF beacons.
        void this.rebuildAggregates();
      });
      const subReviews = this.ndk.subscribe(
        { kinds: [38000 as NDKKind] } as NDKFilter,
        { closeOnEose: false, groupable: false }
      );
      subReviews.on("event", async (ev: NDKEvent) => {
        await this.handleReviewEvent(ev);
        void this.rebuildAggregates();
      });
      this.subsActive = true;
    },
    requestMintHttpInfo: async function (
      url: string,
      timeoutMs?: number,
      options: { allowLocalHttp?: boolean; allowOnionHttp?: boolean } = {}
    ) {
      let safeUrl: string | null = null;
      if (options.allowLocalHttp || options.allowOnionHttp) {
        try {
          safeUrl = assertSafeHttpsUrl(url, {
            allowLocalHttp: Boolean(options.allowLocalHttp),
            allowOnionHttp: Boolean(options.allowOnionHttp),
          })
            .toString()
            .replace(/\/+$/, "");
        } catch {
          safeUrl = null;
        }
      } else {
        safeUrl = normalizePublicMintUrl(url);
      }
      if (!safeUrl) return;
      url = safeUrl;
      try {
        await this.ensureDbInitialized();
        const existing = await (this.db as MintReviewsDB).httpInfo.get(url);
        const nowSec = Math.floor(Date.now() / 1000);
        const interval = this.httpInfoFetchIntervalSeconds || 0;
        const isFresh =
          !!existing &&
          !!existing.info &&
          !!existing.fetchedAt &&
          nowSec - existing.fetchedAt < interval;
        if (isFresh) {
          await this.rebuildAggregates();
          return;
        }
        if (this.inflightInfo.has(url)) return;
        this.inflightInfo.add(url);
        const ms = timeoutMs ?? this.infoTimeoutMs;
        const tempMint = { url, keys: [], keysets: [] } as any;
        const mod = await import("src/stores/mints");
        console.log("Fetching HTTP info for mint", url);
        // Start timeout timer only when we actually fire the HTTP request
        if (!this.infoTimers.has(url)) {
          const id = setTimeout(async () => {
            try {
              const existing = await (this.db as MintReviewsDB).httpInfo.get(
                url
              );
              const row: HttpInfoRow = {
                url,
                info: existing?.info ?? null,
                fetchedAt: Math.floor(Date.now() / 1000) ?? 0,
                error: false,
              };
              await (this.db as MintReviewsDB).httpInfo.put(row);
              void this.rebuildAggregates();
            } catch {}
            this.infoTimers.delete(url);
          }, ms);
          this.infoTimers.set(url, id);
        }
        const rawInfo = await new (mod as any).MintClass(
          tempMint
        ).api.getInfo();
        const info = rawInfo
          ? { ...rawInfo, icon_url: safeHttpsImageUrl(rawInfo.icon_url) }
          : rawInfo;
        console.log("HTTP info for mint", url, info?.name);
        const row: HttpInfoRow = {
          url,
          info,
          fetchedAt: Math.floor(Date.now() / 1000),
          error: false,
        };
        // unset error in localstore too:
        await (this.db as MintReviewsDB).httpInfo.put(row);
        // Update in-memory cache only; do not persist info to localStorage
        this.httpInfoByUrl.set(url, info);
        // Rebuild aggregates to reflect fresh fetchedAt and clear error
        await this.rebuildAggregates();
        const t = this.infoTimers.get(url);
        if (t) clearTimeout(t);
        this.infoTimers.delete(url);
        // done
      } catch {
        console.log("Error fetching HTTP info for mint", url);
        // Immediately persist error state (do not wait for timer)
        try {
          const existing = await (this.db as MintReviewsDB).httpInfo.get(url);
          const nowSec = Math.floor(Date.now() / 1000);
          // Failure: keep existing info/fetchedAt if present, only set error
          const row: HttpInfoRow = {
            url,
            info: existing?.info ?? null,
            fetchedAt: existing?.fetchedAt ?? nowSec,
            error: true,
          };
          await (this.db as MintReviewsDB).httpInfo.put(row);
        } catch {}
        const t = this.infoTimers.get(url);
        if (t) clearTimeout(t);
        this.infoTimers.delete(url);
        await this.rebuildAggregates();
      } finally {
        this.inflightInfo.delete(url);
      }
    },
    scheduleHttpInfoFetches: async function (
      urls: string[],
      concurrency: number = 20,
      delayMs: number = 100,
      timeoutMs?: number
    ) {
      try {
        await this.ensureDbInitialized();
        const nowSec = Math.floor(Date.now() / 1000);
        const interval = this.httpInfoFetchIntervalSeconds || 0;
        const seen = new Set<string>();
        const toFetch: string[] = [];
        for (const rawUrl of urls) {
          const u = normalizePublicMintUrl(rawUrl);
          if (!u) continue;
          if (seen.has(u)) continue;
          seen.add(u);
          // Skip if a fetch is already in-flight for this URL
          if (this.inflightInfo.has(u)) continue;
          const existing = await (this.db as MintReviewsDB).httpInfo.get(u);
          const fresh =
            !!existing &&
            !!existing.fetchedAt &&
            nowSec - existing.fetchedAt < interval;
          if (!fresh) toFetch.push(u);
        }
        if (!toFetch.length) return;
        let idx = 0;
        const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));
        const worker = async () => {
          while (true) {
            const i = idx++;
            if (i >= toFetch.length) break;
            const u = toFetch[i];
            try {
              await this.requestMintHttpInfo(u, timeoutMs);
            } catch {}
            await delay(delayMs);
          }
        };
        const workers = Array.from(
          { length: Math.min(concurrency, toFetch.length) },
          () => worker()
        );
        await Promise.all(workers);
      } catch {}
    },
    refetchStaleHttpInfoForKnownMints: async function () {
      try {
        await this.ensureDbInitialized();
        const urls = this.recommendations.map((r) => r.url);
        await this.scheduleHttpInfoFetches(urls, 10, 100);
      } catch {}
    },
    // Expose getters for HTTP info from in-memory cache
    getHttpInfoForUrl: function (url: string): any | undefined {
      return this.httpInfoByUrl.get(url);
    },
    hasHttpInfo: function (url: string): boolean {
      return this.httpInfoByUrl.has(url);
    },
    handleMintInfoEvent: async function (ev: NDKEvent) {
      try {
        if (ev.kind !== 38172 || !verifyNdkEventSignature(ev)) return;
        const rawU = ev.tags.find(
          (t) => t[0] === "u" && (t[2] === "cashu" || t.length >= 2)
        )?.[1];
        const u = normalizePublicMintUrl(rawU);
        if (!u) return;
        let content: any = undefined;
        if (
          typeof ev.content === "string" &&
          ev.content.length > 0 &&
          ev.content.length <= MAX_MINT_INFO_CONTENT_CHARS
        ) {
          try {
            const parsed = JSON.parse(ev.content);
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed)
            ) {
              content = {
                ...parsed,
                icon_url: safeHttpsImageUrl(parsed.icon_url),
              };
            }
          } catch {}
        }
        const row: InfoRow = {
          url: u,
          pubkey: ev.pubkey,
          d: (ev.tagValue("d") || "").slice(0, MAX_INFO_D_TAG_LENGTH),
          content,
          created_at: ev.created_at || 0,
        };
        const existingInfos = await (this.db as MintReviewsDB).infos
          .where("url")
          .equals(u)
          .toArray();
        const duplicate = existingInfos.find(
          (item) => item.pubkey === row.pubkey && item.d === row.d
        ) as (InfoRow & { id?: number }) | undefined;
        if (duplicate?.id != null) {
          if ((row.created_at || 0) >= (duplicate.created_at || 0)) {
            await (this.db as MintReviewsDB).infos.update(duplicate.id, row);
          }
        } else {
          const totalInfos = await (this.db as MintReviewsDB).infos.count();
          if (totalInfos < MAX_STORED_MINT_INFOS) {
            await (this.db as MintReviewsDB).infos.add(row);
          }
        }
      } catch {}
    },
    upsertReviewForUrl: async function (url: string, review: MintReview) {
      if (!url || !url.startsWith("http")) return;
      const list = this.urlReviews.get(url) || [];
      if (list.some((r) => r.eventId === review.eventId)) return;
      const existingByAuthor = list.find((r) => r.pubkey === review.pubkey);
      // Reject stale review replays from relays that are older than the author's latest stored review
      if (
        existingByAuthor &&
        (existingByAuthor.created_at || 0) > (review.created_at || 0)
      ) {
        return;
      }
      const withoutSameAuthor = list.filter((r) => r.pubkey !== review.pubkey);
      withoutSameAuthor.push(review);
      withoutSameAuthor.sort(
        (a, b) => (a.created_at || 0) - (b.created_at || 0)
      );
      this.urlReviews.set(url, withoutSameAuthor);
      await this.persistReviewRow(url, review);
    },
    handleReviewEvent: async function (ev: NDKEvent) {
      try {
        if (ev.kind !== 38000 || !verifyNdkEventSignature(ev)) return;
        const kTag = ev.tags.find((t) => t[0] === "k");
        if (!kTag || kTag[1] !== "38172") return;
        const uTags = ev.tags.filter(
          (t) => t[0] === "u" && (t[2] === "cashu" || t.length >= 2)
        );
        if (!uTags.length) return;
        const boundedContent = (ev.content || "").slice(
          0,
          MAX_REVIEW_COMMENT_CHARS
        );
        const { rating, comment } = parseRatingAndComment(boundedContent);
        const review: MintReview = {
          eventId: ev.id,
          pubkey: ev.pubkey,
          created_at: ev.created_at || 0,
          rating,
          comment: comment.slice(0, MAX_REVIEW_COMMENT_CHARS),
          raw: {
            id: ev.id,
            pubkey: ev.pubkey,
            created_at: ev.created_at || 0,
            kind: ev.kind,
          },
        };
        const seenReviewUrls = new Set<string>();
        for (const u of uTags) {
          if (seenReviewUrls.size >= MAX_REVIEW_URLS_PER_EVENT) break;
          const url = normalizePublicMintUrl(u[1]);
          if (url && !seenReviewUrls.has(url)) {
            seenReviewUrls.add(url);
            await this.upsertReviewForUrl(url, review);
          }
        }
      } catch {}
    },
    rebuildAggregates: async function () {
      try {
        await this.ensureDbInitialized();
        const [reviews, infos, httpRows] = await Promise.all([
          (this.db as MintReviewsDB).reviews.toArray(),
          (this.db as MintReviewsDB).infos.toArray(),
          (this.db as MintReviewsDB).httpInfo.toArray(),
        ]);
        const urlSet = new Set<string>();
        reviews.forEach((r) => r.url && urlSet.add(r.url));
        infos.forEach((i) => i.url && urlSet.add(i.url));
        httpRows.forEach((h) => h.url && urlSet.add(h.url));

        // Group reviews by URL and deduplicate per author (keeping newest review)
        const groupedByAuthor = new Map<string, Map<string, ReviewRow>>();
        for (const r of reviews) {
          if (!r.url || !r.pubkey) continue;
          let byAuthor = groupedByAuthor.get(r.url);
          if (!byAuthor) {
            byAuthor = new Map<string, ReviewRow>();
            groupedByAuthor.set(r.url, byAuthor);
          }
          const prev = byAuthor.get(r.pubkey);
          if (!prev || (r.created_at || 0) >= (prev.created_at || 0)) {
            byAuthor.set(r.pubkey, r);
          }
        }

        const httpByUrl = new Map<string, HttpInfoRow>();
        // Refresh in-memory cache from Dexie and build quick lookups
        this.httpInfoByUrl.clear();
        for (const h of httpRows) {
          httpByUrl.set(h.url, h);
          if (h.info) this.httpInfoByUrl.set(h.url, h.info);
        }

        const recs: MintRecommendation[] = [];
        for (const url of urlSet) {
          const list = Array.from(groupedByAuthor.get(url)?.values() || []);
          const ratings = list
            .map((r) => r.rating)
            .filter((n): n is number => typeof n === "number");
          const avg = ratings.length
            ? ratings.reduce((a, b) => a + b, 0) / ratings.length
            : null;
          const http = httpByUrl.get(url);
          // Do not persist full HTTP info payloads in localStorage (kept in memory & Dexie)
          recs.push({
            url,
            reviewsCount: list.length,
            averageRating: avg,
            error: !!http?.error || false,
            lastHttpInfoFetchAt: http?.fetchedAt ?? undefined,
          });
        }
        recs.sort(
          (a, b) =>
            b.reviewsCount - a.reviewsCount ||
            (b.averageRating || 0) - (a.averageRating || 0)
        );
        // Cap persisted recommendations in localStorage to protect wallet storage quota
        this.recommendations = recs.slice(0, 200);
      } catch {}
    },
    persistReviewRow: async function (url: string, review: MintReview) {
      try {
        await this.ensureDbInitialized();
        const existingForUrl = await (this.db as MintReviewsDB).reviews
          .where("url")
          .equals(url)
          .toArray();
        const sameAuthorRows = existingForUrl.filter(
          (r) => r.pubkey === review.pubkey
        );
        if (
          sameAuthorRows.some(
            (r) => (r.created_at || 0) > (review.created_at || 0)
          )
        ) {
          return;
        }
        const oldIds = sameAuthorRows
          .filter((r) => r.eventId !== review.eventId)
          .map((r) => r.eventId);
        if (oldIds.length === 0 && sameAuthorRows.length === 0) {
          const totalReviews = await (this.db as MintReviewsDB).reviews.count();
          if (totalReviews >= MAX_STORED_MINT_REVIEWS) {
            return;
          }
        }
        if (oldIds.length) {
          await (this.db as MintReviewsDB).reviews.bulkDelete(oldIds);
        }
        const row: ReviewRow = {
          eventId: review.eventId,
          url,
          pubkey: review.pubkey,
          created_at: review.created_at,
          rating: review.rating,
          comment: review.comment,
          raw: review.raw,
        };
        await (this.db as MintReviewsDB).reviews.put(row);
      } catch {}
    },
    getReviewsForUrl: async function (url: string): Promise<MintReview[]> {
      try {
        await this.ensureDbInitialized();
        if (!url) return [];
        const rows = await (this.db as MintReviewsDB).reviews
          .where("url")
          .equals(url)
          .sortBy("created_at");
        const list = rows.map(
          (r) =>
            ({
              eventId: r.eventId,
              pubkey: r.pubkey,
              created_at: r.created_at,
              rating: r.rating,
              comment: r.comment,
              raw: r.raw,
            } as MintReview)
        );
        list.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
        this.urlReviews.set(url, list);
        await this.rebuildAggregates();
        return list;
      } catch {
        return [];
      }
    },
    getAverageForUrl: function (url: string): number | null {
      const rec = this.recommendations.find((r) => r.url === url);
      return rec ? rec.averageRating : null;
    },
    getCountForUrl: function (url: string): number {
      const rec = this.recommendations.find((r) => r.url === url);
      return rec ? rec.reviewsCount : 0;
    },
    clearAllDatabases: async function () {
      try {
        await this.ensureDbInitialized();
        await Promise.all([
          (this.db as MintReviewsDB).reviews.clear(),
          (this.db as MintReviewsDB).infos.clear(),
          (this.db as MintReviewsDB).httpInfo.clear(),
        ]);
      } catch {}
      this.urlReviews.clear();
      this.dbHydrated = false;
      await this.rebuildAggregates();
    },
  },
});

// Dexie DB
class MintReviewsDB extends Dexie {
  reviews!: Dexie.Table<ReviewRow, string>;
  infos!: Dexie.Table<InfoRow, number>;
  httpInfo!: Dexie.Table<HttpInfoRow, string>;
  constructor() {
    super("mintReviews");
    this.version(1).stores({
      reviews: "eventId, url, created_at",
    });
    this.version(2).stores({
      infos: "++id, url, created_at",
      httpInfo: "url",
    });
  }
}

type ReviewRow = {
  eventId: string;
  url: string;
  pubkey: string;
  created_at: number;
  rating: number | null;
  comment: string;
  raw: any;
};

type InfoRow = {
  url: string;
  pubkey: string;
  d: string;
  content?: any;
  created_at: number;
};

type HttpInfoRow = {
  url: string;
  info: any | null;
  fetchedAt: number; // unix seconds
  error?: boolean;
};
