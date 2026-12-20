import { MigrationError } from "@alchemy.run/sql/Migrations"
import { expect, it } from "@effect/vitest"
import { AdoptPolicy } from "alchemy/AdoptPolicy"
import { AlchemyContextLive } from "alchemy/AlchemyContext"
import { provideFreshArtifactStore } from "alchemy/Artifacts"
import { AuthProviders } from "alchemy/Auth/AuthProvider"
import { CredentialsStoreLive } from "alchemy/Auth/Credentials"
import { ProfileStoreLive } from "alchemy/Auth/Profile"
import * as Deploy from "alchemy/Deploy"
import * as Interaction from "alchemy/Interaction"
import * as Provider from "alchemy/Provider"
import * as Stack from "alchemy/Stack"
import * as State from "alchemy/State"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import { Effect, Exit, Layer, Redacted, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import {
	IngestRoleGrantError,
	IngestRoleMembership,
	IngestRoleMembershipProviderWith,
	MapleDbProviders,
	type AdminQueryRunner,
} from "./ingest-role-membership.ts"

const testRuntime = (state: Layer.Layer<State.State>) =>
	Layer.mergeAll(
		state,
		Interaction.layerNonInteractive(),
		Layer.succeed(AuthProviders, {}),
		Layer.succeed(AdoptPolicy, false),
		AlchemyContextLive,
		CredentialsStoreLive,
		ProfileStoreLive,
		FetchHttpClient.layer,
	).pipe(Layer.provideMerge(PlatformServices))

const config = {
	groupRole: "maple_ingest",
	grantSql: (login: string) => `GRANT maple_ingest TO "${login}"`,
}

it.live(
	"repairs revoked membership on normal deploys with unchanged props and surfaces operational errors",
	() =>
		Effect.gen(function* () {
			let isMember = false
			let failChecks = false
			const grants: Array<string> = []
			let checks = 0

			const runAdminQuery: AdminQueryRunner = (_target, use) =>
				use({
					dialect: "postgres",
					batch: () => Effect.void,
					query: (sql) => {
						if (Str.startsWith("SELECT pg_has_role")(sql)) {
							checks += 1
							if (failChecks) {
								return Effect.fail(
									new MigrationError({ message: "planetscale api unavailable" }),
								)
							}
							return Effect.succeed([{ is_member: isMember }])
						}
						grants.push(sql)
						isMember = true
						return Effect.succeed([])
					},
				})

			const providers = Layer.effect(
				MapleDbProviders,
				Provider.collection([IngestRoleMembership]),
			).pipe(Layer.provide(IngestRoleMembershipProviderWith(config, runAdminQuery)))

			const state = State.inMemoryState()
			const runtime = testRuntime(state)

			const deployOnce = () =>
				Deploy.deploy({
					stage: "test",
					stack: Stack.make({ name: "ingest-membership-test", providers, state })(
						Effect.gen(function* () {
							const membership = yield* IngestRoleMembership("ingest-gateway-membership", {
								database: "maple",
								branch: "main",
								loginId: "role_1",
								login: "ingest_login_1",
								url: Redacted.make("postgresql://ingest_login_1:pw@host:5432/postgres"),
							})
							return { login: membership.login, groupRole: membership.groupRole }
						}),
					),
				}).pipe(provideFreshArtifactStore, Effect.provide(runtime), Effect.scoped)

			// 1. First deploy grants membership.
			const created = yield* deployOnce()
			expect(created).toEqual({ login: "ingest_login_1", groupRole: "maple_ingest" })
			expect(grants).toEqual(['GRANT maple_ingest TO "ingest_login_1"'])

			// 2. Second deploy with membership intact checks live state and does not re-grant.
			yield* deployOnce()
			expect(checks).toBe(1)
			expect(grants).toHaveLength(1)

			// 3. Out-of-band revocation is detected on a normal deploy with unchanged props and repaired.
			isMember = false
			yield* deployOnce()
			expect(checks).toBe(2)
			expect(grants).toHaveLength(2)
			expect(isMember).toBe(true)

			// 4. Operational failure during verification surfaces as IngestRoleGrantError (not silently swallowed).
			failChecks = true
			const failed = yield* Effect.exit(deployOnce())
			expect(Exit.isFailure(failed)).toBe(true)
			expect(String(failed)).toContain(IngestRoleGrantError.name)
		}),
)
