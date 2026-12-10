import { afterEach, assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import {
	IntegrationsNotConnectedError,
	IntegrationsUpstreamError,
	RoleName,
	SecurityFindingTrackingPersistenceError,
	type SecurityFindingEntry,
	type TenantContext,
} from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Fiber, Layer, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { ProductId } from "@maple/domain/product"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import {
	type LinearIssue,
	type LinearIssueDraft,
	type LinearIssueRead,
	LinearIssueService,
} from "@maple/backend/services/integrations/linear/LinearIssues"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTicketService, TICKET_REFRESH_BUDGET } from "./SecurityFindingTicketService"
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
	/** What a read answers besides the issue: hidden from the grant, or never answering. */
	readonly answer: Ref.Ref<"issue" | "hidden" | "hang">
}

const makeHarness = (
	options: {
		readonly notConnected?: boolean
		readonly teamWriteFails?: boolean
		readonly orgProduct?: Layer.Layer<OrgProductService>
	} = {},
) =>
	Effect.gen(function* () {
		const linear: Linear = {
			drafts: yield* Ref.make<ReadonlyArray<LinearIssueDraft>>([]),
			reads: yield* Ref.make(0),
			state: yield* Ref.make("Todo"),
			down: yield* Ref.make(false),
			answer: yield* Ref.make<"issue" | "hidden" | "hang">("issue"),
		}
		const issueOf = (id: string, stateName: string): LinearIssue => ({
			id,
			identifier: "SEC-7",
			url: "https://linear.app/acme/issue/SEC-7",
			stateName,
			stateType: "unstarted",
		})
		const tracking = Layer.effect(
			SecurityFindingTrackingStore,
			Effect.map(SecurityFindingTrackingStore.make, (store) =>
				options.teamWriteFails === true
					? {
							...store,
							rememberLinearTeam: () =>
								Effect.fail(new SecurityFindingTrackingPersistenceError({ message: "down" })),
						}
					: store,
			),
		).pipe(Layer.provide(createTestDb(trackedDbs).layer))
		const deps = Layer.mergeAll(
			tracking,
			Layer.mock(SecurityFindingsService)({
				requirePosture: () => Effect.void,
				findingOf: () => Effect.succeed(finding),
			}),
			Layer.mock(LinearIssueService)({
				createIssue: (_orgId, draft) =>
					options.notConnected === true
						? Effect.fail(new IntegrationsNotConnectedError({ message: "no grant" }))
						: Effect.as(
								Ref.update(linear.drafts, (all) => [...all, draft]),
								issueOf(draft.id, "Todo"),
							),
				readIssue: (_orgId, id) =>
					Effect.gen(function* () {
						if (yield* Ref.get(linear.down))
							return yield* new IntegrationsUpstreamError({ message: "Linear is down" })
						const answer = yield* Ref.get(linear.answer)
						if (answer === "hang") return yield* Effect.never
						yield* Ref.update(linear.reads, (n) => n + 1)
						if (answer === "hidden") return { _tag: "hidden" } satisfies LinearIssueRead
						return {
							_tag: "found",
							issue: issueOf(id, yield* Ref.get(linear.state)),
						} satisfies LinearIssueRead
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
			options.orgProduct ?? OrgProductService.fixed(),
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

/** One list read: the rows with their tickets, refreshed against the stored tracking. */
const refresh = (rows: ReadonlyArray<SecurityFindingEntry>) =>
	Effect.gen(function* () {
		const tickets = yield* SecurityFindingTicketService
		const store = yield* SecurityFindingTrackingStore
		return yield* tickets.refreshTickets(tenant, rows, yield* store.listTracked(orgId))
	})

describe("SecurityFindingTicketService", () => {
	it.effect("files one issue from the finding, stores it, and remembers the team", () =>
		Effect.gen(function* () {
			const { linear, layer } = yield* harness
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				const { ticket, created } = yield* tickets.createLinearIssue(tenant, {
					...ref,
					teamId: "team_2",
				})
				assert.isTrue(created)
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
				assert.strictEqual(again.ticket.identifier, "SEC-7")
				assert.isFalse(again.created)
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

	it.effect("a product's org issue names the product and links to its app", () =>
		Effect.gen(function* () {
			const { linear, layer } = yield* makeHarness({
				orgProduct: OrgProductService.fixed({
					productId: Schema.decodeSync(ProductId)("acme"),
					name: "Acme",
					baseUrl: "https://app.acme.test",
					fromName: "Acme",
				}),
			})
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				const [draft] = yield* Ref.get(linear.drafts)
				const description = draft?.description ?? ""
				assert.include(description, "security finding from Acme.")
				assert.include(
					description,
					"[Open in Acme](https://app.acme.test/security/findings?source=cloud&status=all&q=conn%3Aus-east-1%3Aguardduty%3Af-1)",
				)
				assert.notInclude(description, "Maple")
				assert.strictEqual(draft?.link?.title, "Acme security finding")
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
					const { ticket } = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
					const row = { ...finding, ticket }

					yield* Ref.set(linear.state, "In Progress")
					const fresh = yield* refresh([row])
					assert.strictEqual(fresh[0]?.ticket?.state, "Todo")
					assert.strictEqual(yield* Ref.get(linear.reads), 0)

					yield* TestClock.adjust("11 minutes")
					const stale = yield* refresh([row])
					assert.strictEqual(stale[0]?.ticket?.state, "In Progress")
					assert.strictEqual(yield* Ref.get(linear.reads), 1)

					yield* TestClock.adjust("11 minutes")
					yield* Ref.set(linear.down, true)
					const outage = yield* refresh([row])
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

	it.effect("keeps the last state when Linear hides the issue, instead of calling it deleted", () =>
		Effect.gen(function* () {
			const { linear, layer } = yield* harness
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				const { ticket } = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				yield* Ref.set(linear.answer, "hidden")
				yield* TestClock.adjust("11 minutes")
				const read = yield* refresh([{ ...finding, ticket }])
				assert.strictEqual(read[0]?.ticket?.state, "Todo")
				const store = yield* SecurityFindingTrackingStore
				assert.strictEqual((yield* store.getTracked(orgId, ref))?.row.ticketState, "Todo")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("an unlinked finding files a new issue at a new id", () =>
		Effect.gen(function* () {
			const { linear, layer } = yield* harness
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				assert.isFalse(yield* tickets.unlinkTicket(tenant, ref))
				yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				assert.isTrue(yield* tickets.unlinkTicket(tenant, ref))
				const store = yield* SecurityFindingTrackingStore
				assert.isNull((yield* store.getTracked(orgId, ref))?.row.ticketExternalId)

				const refiled = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				assert.isTrue(refiled.created)
				const ids = Arr.map(yield* Ref.get(linear.drafts), (draft) => draft.id)
				assert.strictEqual(ids.length, 2)
				assert.notStrictEqual(ids[0], ids[1])
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("a failed team write still answers the stored issue as created, once", () =>
		Effect.gen(function* () {
			const { layer } = yield* makeHarness({ teamWriteFails: true })
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				const first = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				assert.isTrue(first.created)
				const retry = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				assert.isFalse(retry.created)
				assert.strictEqual(retry.ticket.identifier, first.ticket.identifier)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("a list read waits only the refresh budget and serves the cached state", () =>
		Effect.gen(function* () {
			const { linear, layer } = yield* harness
			yield* Effect.gen(function* () {
				const tickets = yield* SecurityFindingTicketService
				const { ticket } = yield* tickets.createLinearIssue(tenant, { ...ref, teamId: "team_1" })
				yield* Ref.set(linear.answer, "hang")
				yield* TestClock.adjust("11 minutes")
				const pending = yield* Effect.forkChild(refresh([{ ...finding, ticket }]))
				yield* TestClock.adjust(TICKET_REFRESH_BUDGET)
				const read = yield* Fiber.join(pending)
				assert.strictEqual(read[0]?.ticket?.state, "Todo")
			}).pipe(Effect.provide(layer))
		}),
	)
})
