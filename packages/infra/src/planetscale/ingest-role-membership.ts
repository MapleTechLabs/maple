// Grants the ingest gateway's login its group role on a hosted Postgres branch, at deploy time.
// The hosted roles API only lets a login inherit built-in roles, so membership in `maple_ingest`
// (created by a migration) is a GRANT run as a short-lived admin login, the way migrations run.
import { type SqlExecutor, withPgExecutor } from "@alchemy.run/sql/Migrations"
import { stripSslQueryParams } from "@alchemy.run/sql/PostgresDriver"
import * as planetscale from "@distilled.cloud/planetscale"
import { Credentials } from "@distilled.cloud/planetscale/Credentials"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

/** The membership grant failed: the deploy stops before the gateway switches logins. */
export class IngestRoleGrantError extends Schema.TaggedError<IngestRoleGrantError>()(
	"@maple/infra/IngestRoleGrantError",
	{ message: Schema.String, login: Schema.String, cause: Schema.Defect() },
) {}

/** Seconds the admin login lives if its delete is lost. */
const ADMIN_LOGIN_TTL_SECONDS = 600

export interface IngestRoleMembershipProps {
	/** The hosted database's name. */
	database: string
	/** The branch the login and the migrated group role live on. */
	branch: string
	/** The login's id; echoed so the gateway's env orders it after this grant. */
	loginId: string
	/** The login's Postgres role name. */
	login: string
	/** The login's connection URL; echoed so the gateway's secret is written only after the grant. */
	url: Redacted.Redacted
}

export interface IngestRoleMembershipAttributes {
	loginId: string
	login: string
	groupRole: string
	url: Redacted.Redacted
}

export type IngestRoleMembership = Resource<
	"Maple.IngestRoleMembership",
	IngestRoleMembershipProps,
	IngestRoleMembershipAttributes,
	never,
	MapleDbProviders
>

export const IngestRoleMembership = Resource<IngestRoleMembership>("Maple.IngestRoleMembership")

/**
 * Runs `use` on an admin connection. One dropped connection used to fail the whole ingest deploy,
 * so the connect is retried; `use` never is, nor a connect the server answered with an error.
 */
export const withAdminExecutor = <A, E, R>(
	config: Parameters<typeof withPgExecutor>[0],
	use: (executor: SqlExecutor) => Effect.Effect<A, E, R>,
	interval: Duration.Input = "2 seconds",
) =>
	withPgExecutor(config, use, {
		// `severity` is only on an error the server sent, such as a refused login.
		retryConnect: {
			while: (cause) => !Predicate.hasProperty(cause, "severity"),
			times: 3,
			interval,
		},
	})

/** A verified-TLS session as an admin login that is deleted when `use` ends. */
const withAdminSession = <A, E, R>(
	target: { organization: string; database: string; branch: string },
	use: (executor: SqlExecutor) => Effect.Effect<A, E, R>,
) =>
	Effect.acquireUseRelease(
		planetscale.createRole({
			organization: target.organization,
			database: target.database,
			branch: target.branch,
			ttl: ADMIN_LOGIN_TTL_SECONDS,
			inherited_roles: ["postgres"],
		}),
		(created) => {
			const password = encodeURIComponent(Redacted.value(created.password ?? Redacted.make("")))
			const url = `postgresql://${encodeURIComponent(created.username)}:${password}@${created.access_host_url}:5432/${created.database_name}`
			return withAdminExecutor(
				{ connectionString: stripSslQueryParams(url), ssl: { rejectUnauthorized: true } },
				use,
				// A login made a moment ago can have its first connections dropped.
				{ retryConnect: { while: () => true, times: 5, interval: "2 seconds" } },
			)
		},
		(created) =>
			planetscale
				.deleteRole({
					organization: target.organization,
					database: target.database,
					branch: target.branch,
					id: created.id,
					successor: "postgres",
				})
				.pipe(
					Effect.catchTag("NotFound", () => Effect.void),
					Effect.retry({
						schedule: Schedule.max([Schedule.exponential("500 millis"), Schedule.recurs(5)]),
					}),
					// The grant is done; the login's TTL bounds a lost delete.
					Effect.catch(() =>
						Effect.logWarning(
							`admin login ${created.id} was not deleted; it expires in ${ADMIN_LOGIN_TTL_SECONDS}s`,
						),
					),
				),
	)

export interface IngestRoleMembershipConfig {
	readonly groupRole: string
	readonly grantSql: (login: string) => string
}

export type AdminQueryRunner<E = never, R = never> = <A, E2>(
	target: { readonly database: string; readonly branch: string },
	use: (executor: SqlExecutor) => Effect.Effect<A, E2>,
) => Effect.Effect<A, E | E2, R>

type DefaultAdminSessionError = Effect.Error<ReturnType<typeof withAdminSession<void, never, never>>>
type DefaultAdminSessionServices = Credentials | Effect.Services<ReturnType<typeof planetscale.createRole>>

const defaultAdminQueryRunner: AdminQueryRunner<DefaultAdminSessionError, DefaultAdminSessionServices> = (
	target,
	use,
) =>
	Effect.gen(function* () {
		const { organization } = yield* yield* Credentials
		return yield* withAdminSession(
			{ organization, database: target.database, branch: target.branch },
			use,
		)
	})

const grant = <E, R>(
	props: IngestRoleMembershipProps,
	config: IngestRoleMembershipConfig,
	runAdminQuery: AdminQueryRunner<E, R>,
) =>
	runAdminQuery({ database: props.database, branch: props.branch }, (executor) =>
		executor.query(config.grantSql(props.login)),
	).pipe(
		Effect.mapBoth({
			onSuccess: () => ({
				loginId: props.loginId,
				login: props.login,
				groupRole: config.groupRole,
				url: props.url,
			}),
			onFailure: (cause) =>
				new IngestRoleGrantError({
					message: `could not grant ${config.groupRole} to the ingest login`,
					login: props.login,
					cause,
				}),
		}),
	)

/**
 * PlanetScale logins are `<role>.<suffix>`: resolve the role as the grant SQL does.
 * Cast both sides to `text` so Postgres deduces one parameter type for `$1` across
 * `pg_roles.rolname` (`name`) and `split_part` (`text`).
 */
export const INGEST_ROLE_MEMBERSHIP_CHECK_SQL = `SELECT pg_has_role(rolname, $2::text, 'MEMBER') AS is_member FROM pg_roles
WHERE rolname::text IN ($1::text, split_part($1::text, '.', 1))
ORDER BY rolname::text = $1::text DESC LIMIT 1`

const checkMembership = <E, R>(
	olds: IngestRoleMembershipProps,
	output: IngestRoleMembershipAttributes,
	config: IngestRoleMembershipConfig,
	runAdminQuery: AdminQueryRunner<E, R>,
) =>
	runAdminQuery({ database: olds.database, branch: olds.branch }, (executor) =>
		executor.query(INGEST_ROLE_MEMBERSHIP_CHECK_SQL, [output.login, config.groupRole]),
	).pipe(
		Effect.mapBoth({
			onSuccess: (rows) => rows[0]?.["is_member"] === true,
			onFailure: (cause) =>
				new IngestRoleGrantError({
					message: `could not verify ${config.groupRole} membership for the ingest login`,
					login: output.login,
					cause,
				}),
		}),
	)

/** Provider factory with an injectable admin query runner (used directly by tests). */
export const IngestRoleMembershipProviderWith = <E, R>(
	config: IngestRoleMembershipConfig,
	runAdminQuery: AdminQueryRunner<E, R>,
) =>
	Provider.succeed(IngestRoleMembership, {
		// Nothing to delete on nuke; the login goes with its own role resource.
		nuke: { skip: true },
		diff: Effect.fn(function* ({ news, olds, output }) {
			if (!isResolved(news)) return undefined
			const same =
				news.login === olds.login &&
				news.loginId === olds.loginId &&
				news.branch === olds.branch &&
				news.database === olds.database &&
				// State from before the URL was echoed has none; that is an update, not a crash.
				Redacted.isRedacted(olds.url) &&
				Redacted.value(news.url) === Redacted.value(olds.url)
			if (!same) return { action: "update" } as const
			if (output === undefined) return undefined
			// Alchemy does not call `read` on a converged resource during normal deploys, so
			// verify live membership here to repair out-of-band revocations. Operational errors
			// propagate as IngestRoleGrantError instead of being misclassified as missing grants.
			const isMember = yield* checkMembership(olds, output, config, runAdminQuery)
			return isMember ? undefined : ({ action: "update" } as const)
		}),
		read: Effect.fn(function* ({ olds, output }) {
			if (output === undefined || olds === undefined) return undefined
			const isMember = yield* checkMembership(olds, output, config, runAdminQuery)
			return isMember ? output : undefined
		}),
		reconcile: Effect.fn(function* ({ news }) {
			return yield* grant(news, config, runAdminQuery)
		}),
		// The login goes with its own role resource; nothing to revoke from a deleted login.
		delete: () => Effect.void,
	})

export const IngestRoleMembershipProvider = (config: IngestRoleMembershipConfig) =>
	IngestRoleMembershipProviderWith(config, defaultAdminQueryRunner)

export class MapleDbProviders extends Provider.ProviderCollection<MapleDbProviders>()("MapleDb") {}

/** Needs the hosted database's credentials and HTTP client, which its own providers layer exports. */
export const mapleDbProviders = (config: IngestRoleMembershipConfig) =>
	Layer.effect(MapleDbProviders, Provider.collection([IngestRoleMembership])).pipe(
		Layer.provide(IngestRoleMembershipProvider(config)),
	)
