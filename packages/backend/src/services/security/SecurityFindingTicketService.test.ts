import { afterEach, assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import {
	IntegrationsNotConnectedError,
	IntegrationsUpstreamError,
	RoleName,
	type SecurityFindingEntry,
	type TenantContext,
} from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Env } from "@maple/backend/platform/Env"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import {
	type LinearIssue,
	type LinearIssueDraft,
	LinearIssueService,
} from "@maple/backend/services/integrations/linear/LinearIssues"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTicketService } from "./SecurityFindingTicketService"
import { SecurityFindingTrackingStore } from "./SecurityFindingTrackingStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const DAY = 24 * 60 * 60 * 1000
const orgId = Schema.decodeSync(OrgId)("org_tickets")
const tenant: TenantContext = {
	orgId,
	userId: Schema.decodeSync(UserId)("user_1"),
	roles: [Schema.decodeSync(RoleName)("org:admin")],
	permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")]),
	authMode: "self_hosted",
}

const finding: SecurityFindingEntry = {
	source: "cloud",
	findingKey: "conn:us-east-1:guardduty:f-1",
	severity: "critical",
	title: "SSH brute force against i-0abc",
	resource: "i-0abc",
	services: [{ service: "checkout-api", environment: "production" }],
	status: "open",
	detail: "Close port 22 to the internet.",
	firstSeenAt: 0,
	lastSeenAt: 0,
	link: { _tag: "cloud", connectionId: "c", region: "us-east-1", source: "guardduty", findingId: "f-1" },
	owner: null,
	due: { at: 7 * DAY, source: "policy" },
	overdue: false,
	ticket: null,
}
const ref = { source: finding.source, findingKey: finding.findingKey }

interface Linear {
	readonly drafts: Ref.Ref<ReadonlyArray<LinearIssueDraft>>
	readonly reads: Ref.Ref<number>
	readonly state: Ref.Ref<string>
	readonly down: Ref.Ref<boolean>
}

const makeHarness = (options: { readonly notConnected?: boolean } = {}) =>
	Effect.gen(function* () {
		const linear: Linear = {
			drafts: yield* Ref.make<ReadonlyArray<LinearIssueDraft>>([]),
			reads: yield* Ref.make(0),
			state: yield* Ref.make("Todo"),
			down: yield* Ref.make(false),
		}
		const issueOf = (id: string, stateName: string): LinearIssue => ({
			id,
			identifier: "SEC-7",
			url: "https://linear.app/acme/issue/SEC-7",
			stateName,
			stateType: "unstarted",
		})
		const tracking = SecurityFindingTrackingStore.layer.pipe(
			Layer.provide(createTestDb(trackedDbs).layer),
		)
		const deps = Layer.mergeAll(
			tracking,
			Layer.mock(SecurityFindingsService)({
				requirePosture: () => Effect.void,
				list: () =>
					Effect.succeed({
						findings: [finding],
						total: 1,
						nextOffset: null,
						sources: [],
						window: { startTime: 0, endTime: 0 },
					}),
			}),
			Layer.mock(LinearIssueService)({
				createIssue: (_orgId, draft) =>
					options.notConnected === true
						? Effect.fail(new IntegrationsNotConnectedError({ message: "no grant" }))
						: Effect.as(
								Ref.update(linear.drafts, (all) => [...all, draft]),
								issueOf(draft.id, "Todo"),
							),
				fetchIssue: (_orgId, id) =>
					Effect.gen(function* () {
						if (yield* Ref.get(linear.down))
							return yield* new IntegrationsUpstreamError({ message: "Linear is down" })
						yield* Ref.update(linear.reads, (n) => n + 1)
						return issueOf(id, yield* Ref.get(linear.state))
					}),
			}),
			Layer.mock(LinearOAuthService)({
				getStatus: () =>
					Effect.succeed({
						connected: true,
						workspaceName: "Acme",
						connectedByUserId: tenant.userId,
						revoked: false,
						features: { openIssues: true, updateComments: true, reopenIssues: true },
					}),
				listTeams: () =>
					Effect.succeed([
						{ id: "team_1", key: "SEC", name: "Security" },
						{ id: "team_2", key: "ENG", name: "Engineering" },
					]),
			}),
			Layer.mock(Env)({ MAPLE_APP_BASE_URL: "https://app.maple.test" }),
		)
		const layer = Layer.merge(
			Layer.effect(SecurityFindingTicketService, SecurityFindingTicketService.make).pipe(
				Layer.provide(deps),
			),
			deps,
		)
		return { linear, layer }
	})
const harness = makeHarness()

describe("SecurityFindingTicketService", () => {
	it.effect("files one issue from the finding, stores it, and remembers the team", () =>
		Effect.gen(function* () {
			const { linear, layer } = yield* harness
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				const ticket = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_2" })
				assert.deepStrictEqual(ticket, {
					provider: "linear",
					identifier: "SEC-7",
					url: "https://linear.app/acme/issue/SEC-7",
					state: "Todo",
				})
				const [draft] = yield* Ref.get(linear.drafts)
				assert.strictEqual(draft?.title, "[Critical] SSH brute force against i-0abc")
				assert.strictEqual(draft?.priority, 1)
				assert.strictEqual(draft?.dueDate, "1970-01-08")
				assert.include(draft?.description ?? "", "Close port 22 to the internet.")
				assert.include(
					draft?.description ?? "",
					"https://app.maple.test/security/findings?source=cloud&status=all&q=conn%3Aus-east-1%3Aguardduty%3Af-1",
				)
				// A second click, or a retry, returns the issue on file and files nothing.
				const again = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				assert.strictEqual(again.identifier, "SEC-7")
				assert.strictEqual((yield* Ref.get(linear.drafts)).length, 1)

				const status = yield* tickets.linear(tenant)
				assert.strictEqual(status.defaultTeamId, "team_2")
				assert.deepStrictEqual(
					Arr.map(status.teams, (team) => team.key),
					["SEC", "ENG"],
				)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("the same finding always maps to the same issue id", () =>
		Effect.gen(function* () {
			const first = yield* harness
			const second = yield* harness
			const idOf = (h: typeof first) =>
				Effect.gen(function* () {
					const tickets = yield* SecurityFindingTicketService
					yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
					return (yield* Ref.get(h.linear.drafts))[0]?.id
				}).pipe(Effect.provide(h.layer))
			assert.strictEqual(yield* idOf(first), yield* idOf(second))
		}),
	)

	it.effect(
		"reads an issue's state again only after the cache runs out, and keeps it on a Linear outage",
		() =>
			Effect.gen(function* () {
				const { linear, layer } = yield* harness
				yield* Effect.gen(function* () {
					const tickets = yield* SecurityFindingTicketService
					const ticket = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
					const row = { ...finding, ticket }

					yield* Ref.set(linear.state, "In Progress")
					const fresh = yield* tickets.refreshTickets(tenant, [row])
					assert.strictEqual(fresh[0]?.ticket?.state, "Todo")
					assert.strictEqual(yield* Ref.get(linear.reads), 0)

					yield* TestClock.adjust("11 minutes")
					const stale = yield* tickets.refreshTickets(tenant, [row])
					assert.strictEqual(stale[0]?.ticket?.state, "In Progress")
					assert.strictEqual(yield* Ref.get(linear.reads), 1)

					yield* TestClock.adjust("11 minutes")
					yield* Ref.set(linear.down, true)
					const outage = yield* tickets.refreshTickets(tenant, [row])
					assert.strictEqual(outage[0]?.ticket?.state, "Todo")
				}).pipe(Effect.provide(layer))
			}),
	)

	it.effect("Linear not connected is its own error and stores no ticket", () =>
		Effect.gen(function* () {
			const { layer } = yield* makeHarness({ notConnected: true })
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				const error = yield* tickets
					.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
					.pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/SecurityFindingLinearNotConnectedError")
				const store = yield* SecurityFindingTrackingStore
				assert.isUndefined(yield* store.getTracked(orgId, ref))
			}).pipe(Effect.provide(layer))
		}),
	)
})
