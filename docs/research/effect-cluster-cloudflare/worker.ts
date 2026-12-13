// Local fixture. Both inputs and results are synthetic.
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as AlchemyCloudflareCluster from "@effect/platform-cloudflare/AlchemyCloudflareCluster"
import * as CloudflareCluster from "@effect/platform-cloudflare/CloudflareCluster"
import { DateTime, Effect, Layer, PrimaryKey, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { Rpc } from "effect/rpc"
import { Activity, DurableClock, Workflow } from "effect/workflow"

class Wake extends Schema.Class<Wake>("Wake")({ slot: Schema.String, due: Schema.DateTimeUtc }) {
	[PrimaryKey.symbol]() {
		return this.slot
	}
	[DeliverAt.symbol]() {
		return this.due
	}
}

const Site = Entity.make("SearchConsoleSite", [
	Rpc.make("Schedule", { payload: Wake }).annotate(ClusterSchema.Persisted, true),
	Rpc.make("Count", { success: Schema.Number }),
])

const sites = Site.toLayer(
	Effect.gen(function* () {
		const sql = yield* CloudflareCluster.DurableObjectSqlClient.orDie
		// Deliberately allow duplicate rows so a second execution is visible.
		yield* sql`CREATE TABLE IF NOT EXISTS wakes (slot TEXT NOT NULL)`
		return Site.of({
			Schedule: ({ payload }) =>
				sql`INSERT INTO wakes VALUES (${payload.slot})`.pipe(Effect.asVoid, Effect.orDie),
			Count: () =>
				sql<{ n: number }>`SELECT COUNT(*) AS n FROM wakes`.pipe(
					Effect.map((rows) => rows[0]!.n),
					Effect.orDie,
				),
		})
	}).pipe(Effect.orDie),
)

const Check = Workflow.make("PostMergeCheck", {
	payload: { review: Schema.String },
	idempotencyKey: ({ review }) => review,
	success: Schema.String,
})

const checks = Check.toLayer(() =>
	Effect.gen(function* () {
		// A repeated activity would produce a different snapshot.
		const snapshot = yield* Activity.make({
			name: "snapshot",
			success: Schema.String,
			execute: Effect.sync(() => crypto.randomUUID()),
		})
		yield* DurableClock.sleep({ name: "rollup", duration: "3 seconds", inMemoryThreshold: 0 })
		return snapshot
	}),
)

const handler = Effect.gen(function* () {
	const request = yield* HttpServerRequest.HttpServerRequest
	const url = new URL(request.url, "http://local")
	if (url.pathname === "/check") {
		return HttpServerResponse.text(yield* Check.execute({ review: "test-review" }, { discard: true }))
	}
	const client = (yield* Site.client)(url.pathname)
	if (request.method === "POST") {
		const due = DateTime.makeUnsafe(Number(url.searchParams.get("due")))
		yield* client.Schedule(new Wake({ slot: "first", due }), { discard: true })
		return HttpServerResponse.empty({ status: 202 })
	}
	return HttpServerResponse.text(String(yield* client.Count()))
}).pipe(Effect.orDie)

export default Cloudflare.Worker(
	"ClusterTest",
	{ main: import.meta.url, workersDev: false },
	Effect.gen(function* () {
		const cluster = yield* AlchemyCloudflareCluster.make({
			entities: [Site],
			layer: Layer.merge(sites, checks),
		})
		return { fetch: cluster.provide(handler) }
	}),
)
