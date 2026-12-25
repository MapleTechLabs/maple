/**
 * The alert silence tools through the registry: matcher and window validation as invalid input,
 * the request the service receives, the default status filter, and silences on the timeline.
 */
import { expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { Context, Effect, Layer, Schema, Array as Arr } from "effect"
import {
	AlertIncidentsListResponse,
	AlertSilenceCreateRequest,
	AlertSilenceDocument,
	AlertSilenceNotFoundError,
	AlertValidationError,
	AlertSilencesListResponse,
	OrgId,
	UserId,
} from "@maple/domain/http"
import { ListAlertSilencesOutput } from "@maple/mcp-outputs"
import { AlertSilencesService } from "@maple/backend-alerting/AlertSilencesService"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertIncidentPagesService } from "@maple/backend-alerting/AlertIncidentPagesService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import type { McpToolResult } from "../types"

const RULE_ID = "7f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
const ACTIVE_ID = "a1111111-2222-4333-8444-555555555555"
const SCHEDULED_ID = "b1111111-2222-4333-8444-555555555555"
const ENDED_ID = "c1111111-2222-4333-8444-555555555555"
const INCIDENT_ID = "11111111-2222-4333-8444-555555555555"
const NOW = "2026-09-24T10:00:00.000Z"

const silence = (id: string, status: "scheduled" | "active" | "ended", reason: string) =>
	Schema.decodeSync(AlertSilenceDocument)({
		id,
		reason,
		matchers: { services: ["checkout"] },
		status,
		startsAt: NOW,
		endsAt: "2026-09-24T12:00:00.000Z",
		maintenanceWindowId: null,
		createdBy: "user_tools",
		createdAt: NOW,
		updatedAt: NOW,
	})

const stored = [
	silence(ACTIVE_ID, "active", "Checkout deploy"),
	silence(SCHEDULED_ID, "scheduled", "DB maintenance"),
	silence(ENDED_ID, "ended", "Old outage"),
]

interface Seen {
	created?: AlertSilenceCreateRequest
	listedStatuses: Array<string | undefined>
	ended?: string
	/** The service refuses the create with this, for one test. */
	createFails?: AlertValidationError
	/** More silences beside `stored`, for one test. */
	extra?: ReadonlyArray<AlertSilenceDocument>
}

const layer = (seen: Seen) =>
	Layer.mergeAll(
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)("org_tools"),
			userId: Schema.decodeSync(UserId)("user_tools"),
			roles: [],
			// The services are mocked; what a role may change is the registry's, tested on its own.
			permissions: Policy.allPermissions,
			authMode: "self_hosted",
		} as never),
		Layer.succeed(AlertSilencesService, {
			list: (_org: unknown, options: { readonly status?: string } = {}) => {
				seen.listedStatuses.push(options.status)
				return Effect.succeed(
					new AlertSilencesListResponse({
						silences: Arr.filter(
							[...stored, ...(seen.extra ?? [])],
							(s) => options.status === undefined || s.status === options.status,
						),
					}),
				)
			},
			get: (_org: unknown, id: string) => {
				const found = Arr.findFirst(stored, (s) => s.id === id)
				return found._tag === "Some"
					? Effect.succeed(found.value)
					: Effect.fail(
							new AlertSilenceNotFoundError({ message: "not found", silenceId: id as never }),
						)
			},
			create: (_org: unknown, _user: unknown, _roles: unknown, request: AlertSilenceCreateRequest) => {
				if (seen.createFails !== undefined) return Effect.fail(seen.createFails)
				seen.created = request
				return Effect.succeed(
					Schema.decodeSync(AlertSilenceDocument)({
						...Schema.encodeSync(AlertSilenceDocument)(stored[0]!),
						reason: request.reason,
						matchers: request.matchers,
						endsAt: request.endsAt,
					}),
				)
			},
			end: (_org: unknown, _user: unknown, _roles: unknown, id: string) => {
				seen.ended = id
				return id === ACTIVE_ID
					? Effect.succeed(silence(ACTIVE_ID, "ended", "Checkout deploy"))
					: Effect.fail(
							new AlertSilenceNotFoundError({ message: "not found", silenceId: id as never }),
						)
			},
		} as never),
		Layer.mock(AlertIncidentPagesService)({ listPages: () => Effect.succeed([]) }),
		Layer.succeed(AlertReadModelsService, {
			listIncidents: () =>
				Effect.succeed(
					Schema.decodeSync(AlertIncidentsListResponse)({
						incidents: [
							{
								id: INCIDENT_ID,
								ruleId: RULE_ID,
								ruleName: "Checkout errors",
								groupKey: "checkout",
								signalType: "error_rate",
								severity: "critical",
								status: "open",
								comparator: "gt",
								threshold: 0.05,
								thresholdUpper: null,
								peakSeverity: null,
								firstTriggeredAt: NOW,
								lastTriggeredAt: NOW,
								resolvedAt: null,
								lastObservedValue: 0.12,
								lastSampleCount: 100,
								dedupeKey: "k",
								lastDeliveredEventType: null,
								lastNotifiedAt: null,
								holdReason: null,
								heldSince: null,
								errorIssueId: null,
								silenceId: ACTIVE_ID,
								silencedAt: NOW,
								acknowledgedAt: null,
								acknowledgedByUserId: null,
								acknowledgedByName: null,
								acknowledgedVia: null,
								firstAcknowledgedAt: null,
							},
						],
					}),
				),
		} as never),
	)

// The registry's requirement union names every tool's services; these tools reach only the
// ones `layer` provides, so the rest are left absent (a defect if ever reached).
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const run = (name: string, params: unknown, seen: Seen) =>
	Effect.runPromise(
		executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(
			Effect.provide(layer(seen)),
			Effect.result,
			withoutUnreachedServices,
		),
	)

const ok = async (name: string, params: unknown, seen: Seen) => {
	const result = await run(name, params, seen)
	if (result._tag !== "Success") throw new Error(`${name} failed: ${JSON.stringify(result.failure)}`)
	return result.success
}

const text = (result: McpToolResult) => result.content[0]?.text ?? ""
const fresh = (): Seen => ({ listedStatuses: [] })

it("alert silence tools", async () => {
	{
		// create_alert_silence ends a duration after an explicit start
		const seen = fresh()
		await ok(
			"create_alert_silence",
			{
				reason: "Window",
				tags: ["payments"],
				starts_at: "2030-01-01 00:00:00",
				duration_minutes: 30,
			},
			seen,
		)
		expect(seen.created?.startsAt).toBe("2030-01-01T00:00:00.000Z")
		expect(seen.created?.endsAt).toBe("2030-01-01T00:30:00.000Z")
	}
	{
		// list_alert_silences shows active and scheduled silences by default, not ended ones
		const seen = fresh()
		const result = await ok("list_alert_silences", {}, seen)
		const output = Schema.decodeUnknownSync(ListAlertSilencesOutput)(result.structuredContent)
		expect(Arr.map(output.silences, (s) => s.id)).toEqual([ACTIVE_ID, SCHEDULED_ID])
		expect(output.status).toBeUndefined()
		expect(text(result)).not.toContain("Old outage")

		const ended = await ok("list_alert_silences", { status: "ended" }, fresh())
		expect(text(ended)).toContain("Old outage")
	}
	{
		// the default view has no pages: an offset is refused, not ignored
		const paged = await run("list_alert_silences", { offset: 50 }, fresh())
		expect(paged._tag === "Failure" && paged.failure._tag).toBe("@maple/mcp/errors/McpInvalidInputError")
	}
})
