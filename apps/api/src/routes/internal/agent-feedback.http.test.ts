import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "vitest"
import {
	AgentFeedbackListResponse,
	AgentFeedbackTriageApiGroup,
	AlertMemberDirectoryUnavailableError,
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	CurrentTenant,
	OrganizationProviderError,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { Array as Arr, Context, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { AgentFeedbackService } from "@maple/backend-observability/feedback/AgentFeedbackService"
import { TestEdgeCacheLive, useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { testEnv } from "@maple/backend-vcs/__tests__/harness"
import { HttpAgentFeedbackTriageLive } from "./agent-feedback.http"

class AgentFeedbackTriageOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(AgentFeedbackTriageApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const asOrg = Schema.decodeSync(OrgId)
const asUser = Schema.decodeSync(UserId)
const asRole = Schema.decodeSync(RoleName)
const asPage = Schema.decodeUnknownSync(AgentFeedbackListResponse)

const MAPLE_ORG = asOrg("org_maple_internal")
const CUSTOMER_ORG = asOrg("org_customer")
const ADMIN = asUser("user_admin")

const freshDb = useFreshTestDb()

/** The route over an embedded database, called as `role` of `orgId`, with both directories as `directories` says. */
const makeHarness = (
	caller: { readonly orgId?: OrgId; readonly role?: string } = {},
	directories: "up" | "down" | "hanging" | "unconfigured" = "up",
) => {
	const auditLog = makeMemoryAuditLog()
	const testDb = freshDb()
	const feedback = AgentFeedbackService.layer.pipe(
		Layer.provide(Layer.mergeAll(testDb.layer, testEnv({ MAPLE_INTERNAL_ORG_ID: MAPLE_ORG }))),
	)
	const role = asRole(caller.role ?? "org:admin")
	const answer = <E, A>(down: E, up: A): Effect.Effect<A, E> =>
		directories === "hanging"
			? Effect.never
			: directories === "down"
				? Effect.fail(down)
				: Effect.succeed(up)
	const services = Layer.mergeAll(
		feedback,
		TestEdgeCacheLive,
		Layer.succeed(AuditLogService, auditLog),
		Layer.mock(OrganizationService)({
			retrieve: (orgId) =>
				answer(new OrganizationProviderError({ message: "clerk down" }), {
					id: orgId,
					name: directories === "unconfigured" ? null : `Name of ${orgId}`,
					slug: null,
					imageUrl: null,
					createdAtMs: null,
				}),
		}),
		Layer.mock(OrgMembersService)({
			listMembers: () =>
				answer(
					new AlertMemberDirectoryUnavailableError({
						message: "clerk down",
						cause: new Error("down"),
					}),
					directories === "unconfigured"
						? []
						: [{ userId: ADMIN, email: "ada@maple.test", name: "Ada", imageUrl: null }],
				),
		}),
		Layer.succeed(
			CurrentTenant.SessionAuthorization,
			CurrentTenant.SessionAuthorization.of({
				bearer: (httpEffect) =>
					Effect.provideService(
						httpEffect,
						CurrentTenant.Context,
						new CurrentTenant.TenantSchema({
							orgId: caller.orgId ?? MAPLE_ORG,
							userId: ADMIN,
							roles: [role],
							permissions: Policy.grantsOf([role]),
							authMode: "clerk",
						}),
					),
			}),
		),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		HttpApiBuilder.layer(AgentFeedbackTriageOnlyApi).pipe(
			Layer.provide(HttpAgentFeedbackTriageLive),
			Layer.provide(ApiErrorBoundaryLive),
			Layer.provideMerge(services),
			Layer.provideMerge(HttpServer.layerServices),
		),
		{ disableLogger: true },
	)

	const send = async (method: string, path: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test/internal/agent-feedback${path}`, {
				method,
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				body: body === undefined ? null : JSON.stringify(body),
			}),
			Context.empty(),
		)
		return { status: response.status, body: await response.json() }
	}

	/** A report `CUSTOMER_ORG` sent; answers with its id. */
	const submit = (summary: string) =>
		Effect.runPromise(
			AgentFeedbackService.pipe(
				Effect.flatMap((service) =>
					service.submit(CUSTOMER_ORG, asUser("user_customer"), {
						kind: "bug",
						summary,
						reason: "Needed a count",
						agent: { type: "coding_agent" },
						source: "mcp",
					}),
				),
				Effect.map((row) => row.id),
				Effect.provide(feedback),
			),
		)

	return {
		send,
		submit,
		dispose,
		audited: () =>
			Effect.runPromise(auditLog.list(caller.orgId ?? MAPLE_ORG, { limit: 50, offset: 0 })).then(
				Arr.map((entry) => ({ action: entry.action, metadata: entry.metadata })),
			),
	}
}

describe("/internal/agent-feedback", () => {
	it.each([
		["an admin of another organization", { orgId: CUSTOMER_ORG }],
		["a Maple member below admin", { role: "org:engineer" }],
	])("refuses %s on both endpoints", async (_who, caller) => {
		const harness = makeHarness(caller)
		try {
			const id = await harness.submit("run_sql rejects a valid query")
			const listed = await harness.send("GET", "")
			expect(listed.status).toBe(403)
			expect(JSON.stringify(listed.body)).not.toContain("run_sql")
			expect((await harness.send("PATCH", `/${id}`, { status: "done" })).status).toBe(403)
			expect(await harness.audited()).toEqual([])
		} finally {
			await harness.dispose()
		}
	})

	it("pages through every organization's reports with the organization's name", async () => {
		const harness = makeHarness()
		try {
			const ids = [await harness.submit("first"), await harness.submit("second")]
			const first = asPage((await harness.send("GET", "?limit=1&status=open")).body)
			expect(first.reports[0]?.organization).toEqual({
				id: CUSTOMER_ORG,
				name: `Name of ${CUSTOMER_ORG}`,
			})
			const rest = asPage(
				(await harness.send("GET", `?limit=1&status=open&cursor=${first.nextCursor}`)).body,
			)
			expect(rest.nextCursor).toBeNull()
			expect(new Set(Arr.map([...first.reports, ...rest.reports], (report) => report.id))).toEqual(
				new Set(ids),
			)
			expect((await harness.send("GET", "?cursor=1:not-an-id")).status).toBe(400)
			const read = { action: "agent_feedback.read", metadata: { organizationId: null } }
			expect(await harness.audited()).toEqual([read, read])
		} finally {
			await harness.dispose()
		}
	})

	it("marks a report done with who did it, and audits only a change", async () => {
		const harness = makeHarness()
		try {
			const id = await harness.submit("run_sql rejects a valid query")
			const doneBy = async () => asPage((await harness.send("GET", "")).body).reports[0]?.done?.by
			await harness.send("PATCH", `/${id}`, { status: "done" })
			expect(await doneBy()).toEqual({ id: ADMIN, name: "Ada" })
			await harness.send("PATCH", `/${id}`, { status: "done" })
			await harness.send("PATCH", `/${id}`, { status: "open" })
			expect(await doneBy()).toBeUndefined()

			const metadata = { organizationId: CUSTOMER_ORG }
			const audited = Arr.filter(
				await harness.audited(),
				(entry) => entry.action !== "agent_feedback.read",
			)
			expect(audited).toHaveLength(2)
			expect(audited).toEqual(
				expect.arrayContaining([
					{ action: "agent_feedback.completed", metadata },
					{ action: "agent_feedback.reopened", metadata },
				]),
			)
		} finally {
			await harness.dispose()
		}
	})

	it.each(["down", "hanging", "unconfigured"] as const)(
		"still lists reports, with ids, while the directories are %s",
		async (directories) => {
			const harness = makeHarness({}, directories)
			try {
				const id = await harness.submit("run_sql rejects a valid query")
				await harness.send("PATCH", `/${id}`, { status: "done" })
				const response = await harness.send("GET", "")
				expect(response.status).toBe(200)
				expect(asPage(response.body).reports[0]).toMatchObject({
					organization: { id: CUSTOMER_ORG, name: null },
					done: { by: { id: ADMIN, name: null } },
				})
			} finally {
				await harness.dispose()
			}
		},
	)
})
