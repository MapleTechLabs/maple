/**
 * The `MAPLE_DB` Hyperdrive binding per the profile's database mode: `managed` binds from the Worker
 * init; `ref` (US prd's dashboard-managed configs), `declared` (EU prd) and `preview` (PR Neon
 * branches) bind from props via `mapleDbEnv`.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { resolveMapleProfile } from "../profile.ts"
import { resolveAs } from "../secret-guard.ts"
import * as Secrets from "../secrets.ts"
import { type MapleDbResources, stageDeployment } from "./stack.ts"
import { type MapleDbConsumer, type MapleStage, resolveHyperdriveRefId, resolveWorkerName } from "./stage.ts"
import { MAPLE_DB_BINDING } from "./worker-runtime.ts"
import { Option, String as Str } from "effect"

/** What the dev stages' managed Hyperdrive config reads from the deploy's environment. */
export const managedDbSecrets = Secrets.MaplePgUrl.requiredValue

/** `MAPLE_PG_URL` is not a URL. Carries no raw value: the URL holds the password. */
export class MaplePgUrlError extends Schema.TaggedError<MaplePgUrlError>()("@maple/infra/MaplePgUrlError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

/**
 * Dev stages' managed Hyperdrive, origin from `MAPLE_PG_URL`. The root yields it first so that
 * read happens outside a Worker init (where alchemy would bind it as a secret). Plan-time only.
 */
export const ManagedMapleDb = Cloudflare.Hyperdrive.Connection(
	MAPLE_DB_BINDING,
	Effect.gen(function* () {
		const { stage, region } = yield* stageDeployment
		// oxlint-disable-next-line maple/no-effect-or-die -- A dev stage without its database URL cannot be planned: a defect, not a branch.
		const rawPgUrl = yield* Effect.orDie(resolveAs("managed-db", managedDbSecrets))
		const pgUrl = yield* Effect.try({
			try: () => new URL(Redacted.value(rawPgUrl)),
			catch: (cause) => new MaplePgUrlError({ message: "MAPLE_PG_URL is not a valid URL", cause }),
			// oxlint-disable-next-line maple/no-effect-or-die -- an unparsable MAPLE_PG_URL is a misconfigured deploy
		}).pipe(Effect.orDie)
		const props: Cloudflare.Hyperdrive.Props = {
			name: resolveWorkerName("db", stage, region),
			origin: {
				scheme: "postgres",
				host: pgUrl.hostname,
				port: Number(pgUrl.port || "5432"),
				// Connect-time db, not the PlanetScale resource name.
				database: Str.replace(/^\//, "")(pgUrl.pathname) || "postgres",
				user: decodeURIComponent(pgUrl.username),
				password: Redacted.make(decodeURIComponent(pgUrl.password)),
			},
			// Read-after-write everywhere (alert state CAS, dashboard versioning).
			caching: { disabled: true },
			// The origin local workers actually dial. From `MAPLE_PG_URL` too: a hardcoded
			// database here silently split a stack across two databases.
			dev: {
				scheme: "postgres",
				host: pgUrl.hostname,
				port: Number(pgUrl.port || "5432"),
				database: Str.replace(/^\//, "")(pgUrl.pathname) || "postgres",
				user: decodeURIComponent(pgUrl.username),
				password: Redacted.make(decodeURIComponent(pgUrl.password)),
				// Docker Postgres has no TLS; alchemy's default `prefer` stalls until timeout.
				sslmode: "disable",
			},
		}
		return props
	}),
)

/**
 * A Worker's `MAPLE_DB` binding. `MAPLE_DB_BRANCH` orders the upload after the migrations: a
 * config looked up by id gives alchemy no edge to the migrated branch.
 */
export const mapleDbEnv = (db: MapleDbResources | undefined, consumer: MapleDbConsumer) =>
	db?.hyperdrives && {
		MAPLE_DB_BRANCH: db.branch,
		[MAPLE_DB_BINDING]: db.hyperdrives[consumer],
	}

/**
 * US prd's dashboard-managed Hyperdrive configs, looked up by id (`"ref"` mode), or `undefined` on
 * stages that have none. Bound through `mapleDbEnv`: a lookup binds under its id, not `MAPLE_DB`,
 * so it is never `Connect`ed. Read-only, so destroy and nuke never touch the dashboard configs.
 */
export const refMapleDbHyperdrives = (
	stage: MapleStage,
): Record<MapleDbConsumer, Cloudflare.Hyperdrive.Connection> | undefined => {
	const lookup = (consumer: MapleDbConsumer) =>
		Option.map(Option.fromUndefinedOr(resolveHyperdriveRefId(stage, consumer)), (hyperdriveId) =>
			Cloudflare.Hyperdrive.Connection.lookup({ hyperdriveId }),
		)
	return Option.getOrUndefined(
		Option.all({
			api: lookup("api"),
			ai: lookup("ai"),
			"chat-bot": lookup("chat-bot"),
			alerting: lookup("alerting"),
			pollers: lookup("pollers"),
			"security-audit": lookup("security-audit"),
		}),
	)
}

/**
 * Bind `MAPLE_DB` from a Worker init (or a Workflow's outer phase; bindings are keyed by name).
 * Plan-time only. Needs `Cloudflare.Hyperdrive.ConnectBinding` on the init.
 */
export const MapleDb = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return
	const deployment = yield* stageDeployment
	switch (resolveMapleProfile(deployment).database) {
		case "managed": {
			yield* Cloudflare.Hyperdrive.Connect(ManagedMapleDb)
			return
		}
		// Bound from the Worker's props (`mapleDbEnv`).
		case "ref":
		case "declared":
		case "preview":
			return
	}
})
