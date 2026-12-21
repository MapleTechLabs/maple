/**
 * The schema-apply Workflow, in alchemy's form: yielded from the api Worker's
 * init, which binds it as `ClickHouseSchemaApplyWorkflow`, registers the
 * physical workflow and exports the class from the generated entry. It applies
 * Maple's ClickHouse schema to a customer's BYO cluster, chunking heavy
 * backfills across durable steps so they never hit the Worker request budget.
 */
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import { layerMapleDbConnection } from "@maple/backend-platform/pg-connection-source"
import { MapleDb } from "@maple/infra/cloudflare"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { eventTelemetry } from "@maple/infra/worker-telemetry"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import {
	runClickHouseSchemaApply,
	type SchemaApplyWorkflowPayload,
} from "./ClickHouseSchemaApplyWorkflow.run"

// Deliberately not `maple-api`: background work sharing the request-facing
// service's name skewed its percentiles (p99 32s, 2026-09-04).
const schemaApplyTelemetry = eventTelemetry({ serviceName: "maple-schema-apply" })

export default class ClickHouseSchemaApplyWorkflow extends Cloudflare.Workflow<ClickHouseSchemaApplyWorkflow>()(
	"ClickHouseSchemaApplyWorkflow",
	Effect.gen(function* () {
		// Init: the application database, bound to the host Worker under `MAPLE_DB`
		// (a run reads it off its env through `layerMapleDbConnection`).
		yield* MapleDb
		return Effect.fn("ClickHouseSchemaApplyWorkflow.run")(function* (
			payload: SchemaApplyWorkflowPayload,
		) {
			const env = yield* Cloudflare.WorkerEnvironment
			const envLayer = workerEnvLayer(env)
			return yield* withPgConnectionScope(runClickHouseSchemaApply(payload)).pipe(
				// `Database` over one Postgres connection for the run, released with it,
				// and the run's own telemetry, flushed when alchemy closes the run's scope.
				// `workerEnvLayer` resolves the run's `Config` reads against the env.
				// The Workflow class IS the entry point these layers belong to.
				// oxlint-disable-next-line effecttsgo/strict-effect-provide
				Effect.provide(
					Layer.mergeAll(
						DatabasePgLive,
						EdgeCacheServiceLive,
						schemaApplyTelemetry.pipe(Layer.provide(envLayer)),
						envLayer,
						FetchHttpClient.layer,
					).pipe(Layer.provideMerge(layerMapleDbConnection(env))),
				),
			)
		})
	}),
) {}
