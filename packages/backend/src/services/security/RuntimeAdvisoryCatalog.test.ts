import { assert, describe, it } from "@effect/vitest"
import { EdgeCacheService } from "@maple/cache"
import { Array as Arr, Effect, Layer, Order, Record as Rec, Schema, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import * as VendorFake from "@maple/backend/testing/vendor-fake"
import { CacheBackendLive } from "@maple/backend/platform/CacheBackendLive"
import { RuntimeAdvisoryCatalog } from "./RuntimeAdvisoryCatalog"

// Trimmed from OSV's answer for Bitnami `node` 20.10.0.
const NODE_BODY = {
	vulns: [
		{
			id: "BIT-node-2023-46809",
			aliases: ["BIT-node-min-2023-46809", "CVE-2023-46809"],
			details:
				"Node.js versions which bundle an unpatched version of OpenSSL are susceptible to a Marvin Attack. A second sentence.",
			published: "2024-03-06T10:56:52.360Z",
			database_specific: { severity: "Medium", cpes: ["cpe:2.3:a:nodejs:node.js:*"] },
			affected: [
				{
					package: { name: "node", ecosystem: "Bitnami" },
					ranges: [
						{
							type: "SEMVER",
							events: [
								{ introduced: "0" },
								{ fixed: "18.19.1" },
								{ introduced: "19.0.0" },
								{ fixed: "20.11.1" },
							],
						},
					],
				},
			],
		},
		{
			id: "BIT-node-2024-27983",
			aliases: ["CVE-2024-27983"],
			summary: "HTTP/2 server crash from a race in nghttp2",
			published: "2024-04-04T00:00:00.000Z",
			database_specific: { severity: "Critical" },
			affected: [
				{ ranges: [{ type: "SEMVER", events: [{ introduced: "20.0.0" }, { fixed: "20.12.1" }] }] },
			],
		},
	],
}

// Trimmed from GitHub's answer for oven-sh/bun, plus a withdrawn advisory and a crate-only one.
const BUN_BODY = [
	{
		ghsa_id: "GHSA-663w-cv8g-jj2p",
		cve_id: "CVE-2026-111497",
		html_url: "https://github.com/oven-sh/bun/security/advisories/GHSA-663w-cv8g-jj2p",
		summary: "Bundled brotli decoder has an out-of-bounds write (CVE-2026-111497)",
		severity: "high",
		published_at: "2026-10-23T09:31:05Z",
		withdrawn_at: null,
		vulnerabilities: [
			{
				package: { ecosystem: "npm", name: "bun" },
				vulnerable_version_range: ">= 1.0.21, < 1.4.4",
				patched_versions: "1.4.4",
			},
		],
	},
	{
		ghsa_id: "GHSA-cf8x-9m69-3gg3",
		cve_id: null,
		html_url: "https://github.com/oven-sh/bun/security/advisories/GHSA-cf8x-9m69-3gg3",
		summary: "HTTP/3 QPACK amplification allows remote memory exhaustion and CPU stall",
		severity: "high",
		published_at: "2026-10-24T00:13:31Z",
		withdrawn_at: null,
		vulnerabilities: [
			{
				package: { ecosystem: "npm", name: "bun" },
				vulnerable_version_range: ">= 1.3.14, < 1.4.4",
				patched_versions: "1.4.4",
			},
		],
	},
	{
		ghsa_id: "GHSA-0000-builtin",
		cve_id: null,
		html_url: "https://github.com/oven-sh/bun/security/advisories/GHSA-0000-builtin",
		summary: "A built-in module, versioned with the runtime, with no patched version listed",
		severity: "low",
		published_at: "2026-02-01T00:00:00Z",
		withdrawn_at: null,
		vulnerabilities: [
			{ package: { name: "node:zlib" }, vulnerable_version_range: "< 1.3.0", patched_versions: "" },
		],
	},
	{
		ghsa_id: "GHSA-0000-withdrawn",
		cve_id: null,
		html_url: "https://github.com/oven-sh/bun/security/advisories/GHSA-0000-withdrawn",
		summary: "Withdrawn",
		severity: "critical",
		published_at: "2026-01-01T00:00:00Z",
		withdrawn_at: "2026-01-02T00:00:00Z",
		vulnerabilities: [{ package: null, vulnerable_version_range: "< 9.0.0", patched_versions: null }],
	},
	{
		ghsa_id: "GHSA-0000-crate",
		cve_id: null,
		html_url: "https://github.com/oven-sh/bun/security/advisories/GHSA-0000-crate",
		summary: "A library the runtime publishes, versioned on its own",
		severity: "moderate",
		published_at: "2026-01-01T00:00:00Z",
		withdrawn_at: null,
		vulnerabilities: [
			{ package: { name: "bun-types" }, vulnerable_version_range: "< 9.0.0", patched_versions: null },
		],
	},
]

/**
 * Answers OSV for Node.js and GitHub for Bun, fails everything else with a 503, and records each
 * OSV package and version and each GitHub repository asked for.
 */
const decodeOsvQuery = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			package: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
			version: Schema.optionalKey(Schema.String),
		}),
	),
)

const osv = (requests: Array<string>) =>
	VendorFake.make({
		routes: [
			{
				path: /^\/repos\/[^/]+\/[^/]+\/security-advisories$/,
				respond: (request) => {
					const repo = Arr.join(Str.split(request.path, "/").slice(2, 4), "/")
					requests.push(`github:${repo}`)
					return repo === "oven-sh/bun"
						? VendorFake.json(BUN_BODY)
						: // A short Retry-After the single-attempt read must not wait out and repeat.
							VendorFake.text("rate limited", 429, { "retry-after": "0" })
				},
			},
			{
				respond: (request) => {
					const body = decodeOsvQuery(request.body)
					requests.push(`${body.package?.name}@${body.version}`)
					return body.package?.name === "node"
						? VendorFake.json(NODE_BODY)
						: VendorFake.text("unavailable", 503)
				},
			},
		],
	})

const catalogWith = (requests: Array<string>) =>
	Layer.effect(RuntimeAdvisoryCatalog, RuntimeAdvisoryCatalog.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				FetchHttpClient.layer.pipe(Layer.provide(osv(requests).layer)),
				EdgeCacheService.layer.pipe(Layer.provide(CacheBackendLive)),
			),
		),
	)

describe("RuntimeAdvisoryCatalog", () => {
	it.effect("returns each version's advisories worst first and leaves out one whose read failed", () =>
		Effect.gen(function* () {
			{
				const requests: Array<string> = []
				yield* Effect.gen(function* () {
					const catalog = yield* RuntimeAdvisoryCatalog
					const advisories = yield* catalog.advisories([
						{ product: "nodejs", version: "20.10.0" },
						{ product: "python", version: "3.12.7" },
						{ product: "nodejs", version: "20.10.0" },
					])
					assert.deepStrictEqual(advisories.skipped, [])
					assert.deepStrictEqual(advisories.advisories, {
						"nodejs@20.10.0": [
							{
								id: "CVE-2024-27983",
								url: "https://osv.dev/vulnerability/BIT-node-2024-27983",
								summary: "HTTP/2 server crash from a race in nghttp2",
								severity: "critical",
								fixedIn: "20.12.1",
								published: "2024-04-04T00:00:00.000Z",
							},
							{
								id: "CVE-2023-46809",
								url: "https://osv.dev/vulnerability/BIT-node-2023-46809",
								summary:
									"Node.js versions which bundle an unpatched version of OpenSSL are susceptible to a Marvin Attack.",
								severity: "medium",
								fixedIn: "20.11.1",
								published: "2024-03-06T10:56:52.360Z",
							},
						],
					})
					assert.deepStrictEqual(Arr.sort(requests, Order.String), [
						"node@20.10.0",
						"python@3.12.7",
					])
				}).pipe(Effect.provide(catalogWith(requests)))
			}
			{
				// serves a repeat read from the cache
				const requests: Array<string> = []
				yield* Effect.gen(function* () {
					const catalog = yield* RuntimeAdvisoryCatalog
					yield* catalog.advisories([{ product: "nodejs", version: "20.10.0" }])
					const again = yield* catalog.advisories([{ product: "nodejs", version: "20.10.0" }])
					assert.strictEqual(again.advisories["nodejs@20.10.0"]?.length, 2)
					assert.deepStrictEqual(requests, ["node@20.10.0"])
				}).pipe(Effect.provide(catalogWith(requests)))
			}
			{
				// reads at most 24 uncached versions a request and serves cached ones past that
				const requests: Array<string> = []
				const targets = Array.from({ length: 26 }, (_, index) => ({
					product: "nodejs" as const,
					version: `20.${index}.0`,
				}))
				yield* Effect.gen(function* () {
					const catalog = yield* RuntimeAdvisoryCatalog
					const first = yield* catalog.advisories(targets)
					assert.strictEqual(Rec.keys(first.advisories).length, 24)
					assert.strictEqual(first.skipped.length, 2)
					assert.strictEqual(requests.length, 24)
					// The 24 now cached cost nothing, so the next request reads the two it skipped.
					const second = yield* catalog.advisories(targets)
					assert.strictEqual(Rec.keys(second.advisories).length, 26)
					assert.deepStrictEqual(second.skipped, [])
					assert.strictEqual(requests.length, 26)
				}).pipe(Effect.provide(catalogWith(requests)))
			}
			{
				// consults at most 96 versions a request and reports the rest as skipped
				const requests: Array<string> = []
				const targets = Array.from({ length: 100 }, (_, index) => ({
					product: "nodejs" as const,
					version: `20.${index}.0`,
				}))
				yield* Effect.gen(function* () {
					const catalog = yield* RuntimeAdvisoryCatalog
					const result = yield* catalog.advisories(targets)
					assert.strictEqual(requests.length, 24)
					assert.strictEqual(result.skipped.length, 76)
					assert.include(result.skipped, "nodejs@20.99.0")
				}).pipe(Effect.provide(catalogWith(requests)))
			}
		}),
	)

	it.effect("matches Bun versions against one read of its GitHub advisories", () => {
		const requests: Array<string> = []
		return Effect.gen(function* () {
			const catalog = yield* RuntimeAdvisoryCatalog
			const result = yield* catalog.advisories([
				{ product: "bun", version: "1.4.0" },
				{ product: "bun", version: "1.2.0" },
				{ product: "bun", version: "1.4.4" },
				// Deno's read is rate limited, so its version is left out after one request.
				{ product: "deno", version: "2.1.0" },
			])
			assert.lengthOf(
				Arr.filter(requests, (request) => request === "github:denoland/deno"),
				1,
			)
			assert.deepStrictEqual(result.advisories, {
				"bun@1.4.0": [
					{
						id: "GHSA-cf8x-9m69-3gg3",
						url: "https://github.com/oven-sh/bun/security/advisories/GHSA-cf8x-9m69-3gg3",
						summary: "HTTP/3 QPACK amplification allows remote memory exhaustion and CPU stall",
						severity: "high",
						fixedIn: "1.4.4",
						published: "2026-10-24T00:13:31Z",
					},
					{
						id: "CVE-2026-111497",
						url: "https://github.com/oven-sh/bun/security/advisories/GHSA-663w-cv8g-jj2p",
						summary: "Bundled brotli decoder has an out-of-bounds write (CVE-2026-111497)",
						severity: "high",
						fixedIn: "1.4.4",
						published: "2026-10-23T09:31:05Z",
					},
				],
				"bun@1.2.0": [
					{
						id: "CVE-2026-111497",
						url: "https://github.com/oven-sh/bun/security/advisories/GHSA-663w-cv8g-jj2p",
						summary: "Bundled brotli decoder has an out-of-bounds write (CVE-2026-111497)",
						severity: "high",
						fixedIn: "1.4.4",
						published: "2026-10-23T09:31:05Z",
					},
					// No patched version: the range's end stands in.
					{
						id: "GHSA-0000-builtin",
						url: "https://github.com/oven-sh/bun/security/advisories/GHSA-0000-builtin",
						summary:
							"A built-in module, versioned with the runtime, with no patched version listed",
						severity: "low",
						fixedIn: "1.3.0",
						published: "2026-02-01T00:00:00Z",
					},
				],
				"bun@1.4.4": [],
			})
			assert.deepStrictEqual(result.skipped, [])
			assert.deepStrictEqual(Arr.sort(requests, Order.String), [
				"github:denoland/deno",
				"github:oven-sh/bun",
			])
			// A later request reuses the cached list.
			yield* catalog.advisories([{ product: "bun", version: "1.3.0" }])
			assert.strictEqual(requests.length, 2)
		}).pipe(Effect.provide(catalogWith(requests)))
	})
})
