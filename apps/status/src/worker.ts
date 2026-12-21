/**
 * The status Worker: serves customer status pages from edge storage alone (KV, R2, the colo
 * cache), so a page keeps its last known state while every other part of Maple is down. Custom
 * domains reach it through a Worker route per hostname (docs/status-page-custom-domains.md).
 * No service bindings or Hyperdrive: serving never calls Maple. Traces export to Maple's ingest after
 * the response, best effort, so an outage loses them without touching the page.
 */
import {
	MapleStack,
	mapleWorkerProps,
	optionalDomain,
	StatusSnapshotsBucket,
	StatusSnapshotsKv,
} from "@maple/infra/cloudflare"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { selfObservabilityEnv } from "@maple/infra/env"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { mapleWorkerBuild } from "@maple/infra/worker-build"
import { dischargeRuntimeContext } from "@maple/infra/worker-runtime"
import { WorkerTelemetry } from "@maple/infra/worker-telemetry"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Clock, Effect, Option } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { FetchHttpClient, HttpClient, HttpServerRequest, HttpServerResponse } from "effect/http"
import { handleRequest, sharedHostMatcher } from "./handler"
import { nativeStorage } from "./storage"

/** `__ALCHEMY_RUNTIME__` folds to `true` in the bundle, so the stack-side branch is tree-shaken. */
const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const env = yield* resolveWorkerEnv("status", selfObservabilityEnv(stack.stage, stack.region))
	return {
		main: import.meta.url,
		...mapleWorkerProps("status", stack),
		// The status domain serves `/s/<org key>/<slug>`; every other host but workers.dev is a custom domain.
		env: {
			...env,
			...Option.match(Option.fromUndefinedOr(stack.domains.status), {
				onNone: () => undefined,
				onSome: (status) => ({ MAPLE_STATUS_HOST: status }),
			}),
		},
		// Pages are served at `/s/<org key>/<slug>`; prd and previews on their status domain, dev stages on workers.dev.
		...optionalDomain(stack.domains.status),
		build: mapleWorkerBuild(),
		workersDev: true,
		// The link preview's fonts, as Data modules: this Worker has no static assets.
		rules: [{ globs: ["**/*.ttf"] }],
	}
})

export default class StatusWorker extends Cloudflare.Worker<StatusWorker>()(
	"status",
	props,
	Effect.gen(function* () {
		// Read-write only for the break-glass overlay; snapshots are the publisher's to write.
		const kv = yield* Cloudflare.KV.ReadWriteNamespace(StatusSnapshotsKv)
		const bucket = yield* Cloudflare.R2.ReadBucket(StatusSnapshotsBucket)
		const limiter = yield* Cloudflare.RateLimit("STATUS_BREAK_GLASS_RATE_LIMITER", {
			namespaceId: 2026102801,
			simple: { limit: 10, period: 60 },
		})
		// Password attempts on one page from every address together.
		const pageLimiter = yield* Cloudflare.RateLimit("STATUS_PAGE_ACCESS_RATE_LIMITER", {
			namespaceId: 2026111702,
			simple: { limit: 100, period: 60 },
		})
		// Fetches the page's logo for its link preview; nothing in Maple.
		const httpClient = yield* HttpClient.HttpClient
		// Lazy-loaded so Node importing the stack for plan/destroy never evaluates `.ttf` font assets.
		const ogImageModule = yield* cachedRecoverable(Effect.promise(() => import("./og-image")))

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				// oxlint-disable-next-line maple/no-effect-or-die -- converting the platform's own request back to a web Request cannot fail
				const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
				const [kvBinding, bucketBinding, limiterBinding, pageLimiterBinding] =
					yield* dischargeRuntimeContext(
						Effect.all([kv.raw, bucket.raw, limiter.raw, pageLimiter.raw]),
					)
				const storage = nativeStorage({
					kv: kvBinding,
					bucket: bucketBinding,
					limiter: limiterBinding,
					pageLimiter: pageLimiterBinding,
					cache: caches.open("status-snapshots"),
				})
				const nowMs = yield* Clock.currentTimeMillis
				const workerEnv = yield* Cloudflare.WorkerEnvironment
				const response = yield* handleRequest(web, {
					storage,
					nowMs,
					randomId: () => SecureRandom.uuidV4Unsafe(),
					ogImage: (key, card) =>
						Effect.flatMap(ogImageModule, ({ nativeOgImage }) =>
							nativeOgImage(caches.open("status-og"), httpClient)(key, card),
						),
					isSharedHost: sharedHostMatcher(
						typeof workerEnv.MAPLE_STATUS_HOST === "string" ? workerEnv.MAPLE_STATUS_HOST : null,
					),
				})
				yield* Effect.annotateCurrentSpan("http.response.status_code", response.status)
				return HttpServerResponse.fromWeb(response)
			}).pipe(Effect.withSpan("status.request")),
		}
	}).pipe(
		Effect.provide([
			Cloudflare.KV.ReadWriteNamespaceBinding,
			Cloudflare.R2.ReadBucketBinding,
			Cloudflare.Workers.RateLimitBinding,
			FetchHttpClient.layer,
			WorkerTelemetry({ serviceName: "status" }),
		]),
	),
) {}
