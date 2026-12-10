import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import * as VendorFake from "@maple/backend/testing/vendor-fake"
import { LinearIssueService, linearEntityId } from "./LinearIssues"

const orgId = Schema.decodeSync(OrgId)("org_linear")

const Operation = Schema.Struct({
	operationName: Schema.String,
	variables: Schema.Record(Schema.String, Schema.Unknown),
})
const decodeOperation = Schema.decodeUnknownSync(Schema.fromJsonString(Operation))
/** The `input.id` a create or link sends, when it sends one. */
const decodeInput = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			variables: Schema.Struct({
				input: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String) })),
			}),
		}),
	),
)

interface Sent {
	readonly name: string
	readonly variables: Record<string, unknown>
}

/** A Linear workspace with one store of issues; `createIsTaken` answers a create as taken. */
const workspace = (
	options: {
		readonly createIsTaken?: boolean
		readonly missingTeam?: boolean
		/** An issue id the grant cannot see: reads answer FORBIDDEN. */
		readonly hiddenId?: string
	} = {},
) => {
	const sent: Array<Sent> = []
	const issues = new Map<string, { id: string; identifier: string; url: string }>()
	const fake = VendorFake.make({
		routes: [
			{
				path: "/graphql",
				respond: (request) => {
					const operation = decodeOperation(request.body)
					sent.push({ name: operation.operationName, variables: operation.variables })
					const input = decodeInput(request.body).variables.input ?? {}
					switch (operation.operationName) {
						case "MapleIssueState": {
							if (operation.variables.id === options.hiddenId)
								return VendorFake.json({
									data: null,
									errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
								})
							const issue = issues.get(String(operation.variables.id))
							return issue === undefined
								? VendorFake.json({
										data: null,
										errors: [
											{
												message: "Entity not found",
												extensions: { code: "ENTITY_NOT_FOUND" },
											},
										],
									})
								: VendorFake.json({
										data: {
											issue: { ...issue, state: { name: "Todo", type: "unstarted" } },
										},
									})
						}
						case "MapleIssueCreate": {
							if (options.missingTeam === true)
								return VendorFake.json({
									data: null,
									errors: [
										{
											message: "Entity not found",
											extensions: { code: "ENTITY_NOT_FOUND" },
										},
									],
								})
							const id = input.id ?? "missing"
							const issue = {
								id,
								identifier: "SEC-1",
								url: "https://linear.app/acme/issue/SEC-1",
							}
							issues.set(id, issue)
							return options.createIsTaken === true
								? VendorFake.json({
										data: null,
										errors: [{ message: "Issue id already exists" }],
									})
								: VendorFake.json({
										data: {
											issueCreate: {
												success: true,
												issue: {
													...issue,
													state: { name: "Todo", type: "unstarted" },
												},
											},
										},
									})
						}
						default:
							return VendorFake.json({ data: { ok: { success: true } } })
					}
				},
			},
		],
	})
	// The fake `Fetch` sits in the test's context too: the client reads it on each request.
	const layer = Layer.effect(LinearIssueService, LinearIssueService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				Layer.mock(LinearOAuthService)({ withAccessToken: (_orgId, use) => use("lin-token") }),
				FetchHttpClient.layer,
			),
		),
		Layer.provideMerge(fake.layer),
	)
	return { sent, layer }
}

const draft = {
	id: linearEntityId("security-finding", "org_linear", "cloud", "f-1"),
	teamId: "team_1",
	title: "[Critical] SSH brute force",
	description: "body",
	priority: 1,
	dueDate: "2026-12-08",
	link: { url: "https://app.maple.test/security/findings?q=f-1", title: "Maple finding" },
}

describe("LinearIssueService.createIssue", () => {
	it.effect("files the draft at Maple's id with its priority and due date, and links back", () => {
		const linear = workspace()
		return Effect.gen(function* () {
			const service = yield* LinearIssueService
			const issue = yield* service.createIssue(orgId, draft)
			assert.deepStrictEqual(issue, {
				id: draft.id,
				identifier: "SEC-1",
				url: "https://linear.app/acme/issue/SEC-1",
				stateName: "Todo",
				stateType: "unstarted",
			})
			const create = Arr.findFirst(linear.sent, (op) => op.name === "MapleIssueCreate")
			assert.deepStrictEqual(create._tag === "Some" ? create.value.variables.input : null, {
				id: draft.id,
				teamId: "team_1",
				title: draft.title,
				description: "body",
				priority: 1,
				dueDate: "2026-12-08",
			})
			assert.isTrue(Arr.some(linear.sent, (op) => op.name === "MapleIssueLink"))
		}).pipe(Effect.provide(linear.layer))
	})

	it.effect("a retry finds the issue its first attempt filed and creates nothing", () => {
		const linear = workspace()
		return Effect.gen(function* () {
			const service = yield* LinearIssueService
			const first = yield* service.createIssue(orgId, draft)
			const again = yield* service.createIssue(orgId, draft)
			assert.strictEqual(again.id, first.id)
			assert.strictEqual(Arr.filter(linear.sent, (op) => op.name === "MapleIssueCreate").length, 1)
		}).pipe(Effect.provide(linear.layer))
	})

	it.effect("an id another attempt took first is read back, not filed again", () => {
		const linear = workspace({ createIsTaken: true })
		return Effect.gen(function* () {
			const service = yield* LinearIssueService
			const issue = yield* service.createIssue(orgId, draft)
			assert.strictEqual(issue.identifier, "SEC-1")
		}).pipe(Effect.provide(linear.layer))
	})

	it.effect("a team Linear cannot find is a not_found refusal", () => {
		const linear = workspace({ missingTeam: true })
		return Effect.gen(function* () {
			const service = yield* LinearIssueService
			const error = yield* service.createIssue(orgId, draft).pipe(Effect.flip)
			assert.deepStrictEqual(
				error._tag === "@maple/backend/integrations/LinearRequestRefusal" ? error.reason : error._tag,
				"not_found",
			)
		}).pipe(Effect.provide(linear.layer))
	})
})

describe("LinearIssueService.readIssue", () => {
	it.effect("tells an issue Maple cannot see from a deleted one", () => {
		const linear = workspace({ hiddenId: "hidden-id" })
		return Effect.gen(function* () {
			const service = yield* LinearIssueService
			yield* service.createIssue(orgId, draft)
			const found = yield* service.readIssue(orgId, draft.id)
			assert.strictEqual(found._tag === "found" ? found.issue.identifier : found._tag, "SEC-1")
			assert.deepStrictEqual(yield* service.readIssue(orgId, "gone-id"), { _tag: "gone" })
			assert.deepStrictEqual(yield* service.readIssue(orgId, "hidden-id"), { _tag: "hidden" })
			// The lenient read alerts and creates rely on still answers null for both.
			assert.isNull(yield* service.fetchIssue(orgId, "hidden-id"))
		}).pipe(Effect.provide(linear.layer))
	})
})
