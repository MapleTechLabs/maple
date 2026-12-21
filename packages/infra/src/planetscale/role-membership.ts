// Grants a service's login its group role on a hosted Postgres branch, at deploy time. The hosted
// roles API only lets a login inherit built-in roles, so membership in a role a migration creates
// (`maple_ingest`, `maple_pollers`) is a GRANT run as a short-lived admin login, the way migrations run.
import { type SqlExecutor, withPgExecutor } from "@alchemy.run/sql/Migrations"
import { stripSslQueryParams } from "@alchemy.run/sql/PostgresDriver"
import * as planetscale from "@distilled.cloud/planetscale"
import { Credentials } from "@distilled.cloud/planetscale/Credentials"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

/** The membership grant failed: the deploy stops before the service switches logins. */
export class DbRoleGrantError extends Schema.TaggedError<DbRoleGrantError>()(
	"@maple/infra/DbRoleGrantError",
	{ message: Schema.String, login: Schema.String, cause: Schema.Defect() },
) {}

/** Seconds the admin login lives if its delete is lost. */
const ADMIN_LOGIN_TTL_SECONDS = 600

export interface DbRoleMembershipProps {
	/** The hosted database's name. */
	database: string
	/** The branch the login and the migrated group role live on. */
	branch: string
	/** The migrated group role to grant. */
	groupRole: string
	/** The login's id; echoed so what uses the login orders after this grant. */
	loginId: string
	/** The login's Postgres role name. */
	login: string
	/** The login's connection URL; echoed so a secret made from it is written only after the grant. */
	url: Redacted.Redacted
}

export interface DbRoleMembershipAttributes {
	loginId: string
	login: string
	groupRole: string
	url: Redacted.Redacted
}

export type DbRoleMembership = Resource<
	"Maple.IngestRoleMembership",
	DbRoleMembershipProps,
	DbRoleMembershipAttributes,
	never,
	MapleDbProviders
>

/** The type id predates the pollers' role; deployed state is keyed by it. */
export const DbRoleMembership = Resource<DbRoleMembership>("Maple.IngestRoleMembership")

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
			return withPgExecutor(
				{ connectionString: stripSslQueryParams(url), ssl: { rejectUnauthorized: true } },
				use,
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

export interface DbRoleMembershipConfig {
	readonly grantSql: (groupRole: string, login: string) => string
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
	props: DbRoleMembershipProps,
	config: DbRoleMembershipConfig,
	runAdminQuery: AdminQueryRunner<E, R>,
) =>
	runAdminQuery({ database: props.database, branch: props.branch }, (executor) =>
		executor.query(config.grantSql(props.groupRole, props.login)),
	).pipe(
		Effect.mapBoth({
			onSuccess: () => ({
				loginId: props.loginId,
				login: props.login,
				groupRole: props.groupRole,
				url: props.url,
			}),
			onFailure: (cause) =>
				new DbRoleGrantError({
					message: `could not grant ${props.groupRole} to its login`,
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
export const ROLE_MEMBERSHIP_CHECK_SQL = `SELECT pg_has_role(rolname, $2::text, 'MEMBER') AS is_member FROM pg_roles
WHERE rolname::text IN ($1::text, split_part($1::text, '.', 1))
ORDER BY rolname::text = $1::text DESC LIMIT 1`

const checkMembership = <E, R>(
	olds: DbRoleMembershipProps,
	output: DbRoleMembershipAttributes,
	runAdminQuery: AdminQueryRunner<E, R>,
) =>
	runAdminQuery({ database: olds.database, branch: olds.branch }, (executor) =>
		executor.query(ROLE_MEMBERSHIP_CHECK_SQL, [output.login, output.groupRole]),
	).pipe(
		Effect.mapBoth({
			onSuccess: (rows) => rows[0]?.["is_member"] === true,
			onFailure: (cause) =>
				new DbRoleGrantError({
					message: `could not verify ${output.groupRole} membership for its login`,
					login: output.login,
					cause,
				}),
		}),
	)

/** Provider factory with an injectable admin query runner (used directly by tests). */
export const DbRoleMembershipProviderWith = <E, R>(
	config: DbRoleMembershipConfig,
	runAdminQuery: AdminQueryRunner<E, R>,
) =>
	Provider.succeed(DbRoleMembership, {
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
			// From the output: state written before `groupRole` was a prop has it only there.
			if (news.groupRole !== output.groupRole) return { action: "update" } as const
			// Alchemy does not call `read` on a converged resource during normal deploys, so
			// verify live membership here to repair out-of-band revocations. Operational errors
			// propagate as DbRoleGrantError instead of being misclassified as missing grants.
			const isMember = yield* checkMembership(olds, output, runAdminQuery)
			// `noop`, not `undefined`: alchemy would then compare the props itself and redeploy the
			// gateway over state that has no `groupRole` prop.
			return { action: isMember ? "noop" : "update" } as const
		}),
		read: Effect.fn(function* ({ olds, output }) {
			if (output === undefined || olds === undefined) return undefined
			const isMember = yield* checkMembership(olds, output, runAdminQuery)
			return isMember ? output : undefined
		}),
		reconcile: Effect.fn(function* ({ news }) {
			return yield* grant(news, config, runAdminQuery)
		}),
		// The login goes with its own role resource; nothing to revoke from a deleted login.
		delete: () => Effect.void,
	})

export const DbRoleMembershipProvider = (config: DbRoleMembershipConfig) =>
	DbRoleMembershipProviderWith(config, defaultAdminQueryRunner)

export class MapleDbProviders extends Provider.ProviderCollection<MapleDbProviders>()("MapleDb") {}

/** Needs the hosted database's credentials and HTTP client, which its own providers layer exports. */
export const mapleDbProviders = (config: DbRoleMembershipConfig) =>
	Layer.effect(MapleDbProviders, Provider.collection([DbRoleMembership])).pipe(
		Layer.provide(DbRoleMembershipProvider(config)),
	)
