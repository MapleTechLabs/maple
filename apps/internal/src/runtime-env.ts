/**
 * What the Worker reads off its env at request and fire time: string values through Effect
 * `Config` over the env, bindings through a schema or guard. A missing value fails with its key.
 */
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { Config, Effect, Option, Predicate, Redacted, Schema } from "effect"
import type { AccessConfig } from "./access/index.ts"
import type { CollectorConfig } from "./collector/index.ts"
import {
	ACCESS_AUD_ENV,
	ACCESS_TEAM_DOMAIN_ENV,
	INTERNAL_D1_BINDING,
	INTERNAL_PG_BINDING,
} from "./resources/env.ts"
import { TINYBIRD_READ_JWT_ENV } from "./resources/tinybird-scopes.ts"

export class MissingEnv extends Schema.TaggedError<MissingEnv>()("@maple/internal/MissingEnv", {
	key: Schema.String,
}) {}

const fromEnv = <A, E>(env: Record<string, unknown>, effect: Effect.Effect<A, E>) =>
	effect.pipe(
		// The env of this request or fire is the boundary this config belongs to.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(workerEnvLayer(env)),
	)

const required = (key: string): Effect.Effect<string, MissingEnv> =>
	Config.NonEmptyString(key).pipe(Effect.mapError(() => new MissingEnv({ key })))

const isD1 = (value: unknown): value is D1Database =>
	Predicate.hasProperty(value, "prepare") &&
	Predicate.isFunction(value.prepare) &&
	Predicate.hasProperty(value, "batch") &&
	Predicate.isFunction(value.batch)

/** The read-only Hyperdrive config: its connection string, and where it points for the spans. */
const HyperdriveBinding = Schema.Struct({
	connectionString: Schema.NonEmptyString,
	host: Schema.String,
	port: Schema.Number,
	database: Schema.String,
})

/** How the collector reaches Postgres: the connection string and the client spans' target. */
export interface PgTarget {
	readonly connectionString: string
	readonly attributes: Record<string, string | number>
}

export const readD1 = (env: Record<string, unknown>): Effect.Effect<D1Database, MissingEnv> =>
	Effect.fromOption(Option.liftPredicate(env[INTERNAL_D1_BINDING], isD1)).pipe(
		Effect.mapError(() => new MissingEnv({ key: INTERNAL_D1_BINDING })),
	)

export const readPgTarget = (env: Record<string, unknown>): Effect.Effect<PgTarget, MissingEnv> =>
	Schema.decodeUnknownEffect(HyperdriveBinding)(env[INTERNAL_PG_BINDING]).pipe(
		Effect.mapBoth({
			onSuccess: (binding) => ({
				connectionString: binding.connectionString,
				attributes: {
					"db.namespace": binding.database,
					"server.address": binding.host,
					"server.port": binding.port,
				},
			}),
			onFailure: () => new MissingEnv({ key: INTERNAL_PG_BINDING }),
		}),
	)

export const readAccessConfig = (env: Record<string, unknown>): Effect.Effect<AccessConfig, MissingEnv> =>
	fromEnv(env, Effect.all({ teamDomain: required(ACCESS_TEAM_DOMAIN_ENV), aud: required(ACCESS_AUD_ENV) }))

export const isProduction = (env: Record<string, unknown>): Effect.Effect<boolean> =>
	fromEnv(
		env,
		Config.option(Config.String("MAPLE_ENVIRONMENT")).pipe(
			Effect.map((environment) => Option.contains(environment, "production")),
			Effect.orElseSucceed(() => false),
		),
	)

export interface CollectorEnv {
	readonly db: D1Database
	readonly pg: PgTarget
	readonly config: CollectorConfig
}

export const readCollectorEnv = (env: Record<string, unknown>): Effect.Effect<CollectorEnv, MissingEnv> =>
	Effect.gen(function* () {
		const db = yield* readD1(env)
		const pg = yield* readPgTarget(env)
		const config = yield* fromEnv(
			env,
			Effect.all({
				tinybirdHost: required("TINYBIRD_HOST"),
				tinybirdToken: Effect.map(required(TINYBIRD_READ_JWT_ENV), (token) => Redacted.make(token)),
				internalOrgId: required("MAPLE_INTERNAL_ORG_ID"),
			}),
		)
		return { db, pg, config }
	})
