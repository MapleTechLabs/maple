import { floor } from "@maple/math"
import {
	Number as Num,
	Config,
	Context,
	Effect,
	Layer,
	Option,
	Redacted,
	Schema,
	String as Str,
} from "effect"

export interface ScraperEnvConfig {
	/** Base URL of the Maple API, e.g. `https://api.maple.dev`. */
	readonly MAPLE_API_URL: string
	/** Shared internal bearer for the `/api/internal/*` scraper endpoints. */
	readonly SD_INTERNAL_TOKEN: Redacted.Redacted
	/**
	 * Base URL of the Maple ingest gateway, e.g. `https://ingest.maple.dev`.
	 * Scraped metrics are sent here as OTLP/JSON with each org's public
	 * ingest key so they get billed and warehouse-routed per org.
	 */
	readonly MAPLE_INGEST_URL: string
	/** Max concurrent scrapes across all targets. */
	readonly SCRAPER_CONCURRENCY: number
	/** How often the target list is refreshed, in seconds. */
	readonly SCRAPER_RECONCILE_INTERVAL_SECONDS: number
	/**
	 * Max OTLP data points per POST to the ingest gateway. A scrape larger than
	 * this is split across several requests so none can trip the gateway's
	 * `INGEST_MAX_REQUEST_BODY_BYTES` (20 MB), which rejects an oversized body
	 * whole and loses the entire scrape.
	 */
	readonly SCRAPER_OTLP_MAX_DATA_POINTS: number
	/** Max concurrent uptime checks across all monitors, separate from the scrape permits. */
	readonly UPTIME_CONCURRENCY: number
	/** Max concurrent uptime checks of one org, so no org holds every permit above. */
	readonly UPTIME_ORG_CONCURRENCY: number
	/**
	 * Max uncompressed OTLP/JSON bytes per POST. A parent target's whole cycle goes
	 * out as one export, and attribute-heavy points can exceed the point budget's
	 * size assumption, so chunks are also capped by measured size.
	 */
	readonly SCRAPER_OTLP_MAX_BODY_BYTES: number
	/** Port for the `/health` endpoint. */
	readonly PORT: number
}

// Defaults target a standalone run (api on 3472, ingest on 3474, the
// docker-compose dev token) so the scraper boots without extra configuration.
// `bun dev` passes both URLs from its routes (root alchemy.run.ts) and
// production overrides all three (apps/scraper/alchemy.run.ts); a missing
// override degrades to visible per-reconcile warnings, never a crash loop.
//
// Numeric settings ARE validated at layer build, unlike the URLs: a missing
// URL fails loudly every reconcile, but SCRAPER_CONCURRENCY=0 builds a
// semaphore that never grants a permit — every target silently suspended
// while /health keeps answering 200 — and a fractional or non-positive
// interval/chunk size misbehaves just as quietly. Failing startup is the
// only visible place for those.
const positiveInt = (name: string, maximum: number) =>
	Config.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum })), name)

const envConfig = Config.all({
	MAPLE_API_URL: Config.String("MAPLE_API_URL").pipe(Config.withDefault("http://127.0.0.1:3472")),
	SD_INTERNAL_TOKEN: Config.Redacted("SD_INTERNAL_TOKEN").pipe(
		Config.withDefault(Redacted.make("maple-sd-dev-token")),
	),
	MAPLE_INGEST_URL: Config.String("MAPLE_INGEST_URL").pipe(Config.withDefault("http://127.0.0.1:3474")),
	SCRAPER_CONCURRENCY: positiveInt("SCRAPER_CONCURRENCY", 10_000).pipe(Config.withDefault(10)),
	SCRAPER_RECONCILE_INTERVAL_SECONDS: positiveInt(
		"SCRAPER_RECONCILE_INTERVAL_SECONDS",
		Num.multiply(Num.multiply(24, 60), 60),
	).pipe(Config.withDefault(60)),
	// 10k points is ~2 MB of OTLP/JSON at typical attribute density, but ~11 MB
	// for attribute-heavy exporters; the byte cap below bounds those.
	SCRAPER_OTLP_MAX_DATA_POINTS: positiveInt("SCRAPER_OTLP_MAX_DATA_POINTS", 10_000_000).pipe(
		Config.withDefault(10_000),
	),
	UPTIME_CONCURRENCY: positiveInt("UPTIME_CONCURRENCY", 10_000).pipe(Config.withDefault(20)),
	UPTIME_ORG_CONCURRENCY: Config.option(positiveInt("UPTIME_ORG_CONCURRENCY", 10_000)),
	// 4 MiB uncompressed: a 5x margin under the gateway's 20 MB limit even
	// before gzip, and few enough chunks for the largest discovery cycles.
	SCRAPER_OTLP_MAX_BODY_BYTES: positiveInt(
		"SCRAPER_OTLP_MAX_BODY_BYTES",
		Num.multiply(Num.multiply(16, 1024), 1024),
	).pipe(Config.withDefault(Num.multiply(Num.multiply(4, 1024), 1024))),
	PORT: positiveInt("PORT", 65_535).pipe(Config.withDefault(3475)),
})

export class ScraperEnv extends Context.Service<ScraperEnv, ScraperEnvConfig>()("@maple/scraper/Env", {
	make: Effect.map(envConfig, (env) => ({
		...env,
		// Unset, an org gets half the shared permits: it cannot hold them all, and a large org is
		// not slowed while the rest sit idle. Read from the shared setting, so lowering that follows.
		UPTIME_ORG_CONCURRENCY: Option.getOrElse(env.UPTIME_ORG_CONCURRENCY, () =>
			Num.ReducerMax.combine(1, floor(Num.divideUnsafe(env.UPTIME_CONCURRENCY, 2))),
		),
		MAPLE_API_URL: Str.replace(/\/$/, "")(env.MAPLE_API_URL),
		MAPLE_INGEST_URL: Str.replace(/\/$/, "")(env.MAPLE_INGEST_URL),
	})),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
