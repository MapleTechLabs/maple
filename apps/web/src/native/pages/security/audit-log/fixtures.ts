// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Security audit log on fixture data, for its tests and lab entries: no API. */
import {
	AuditTrailListResponse,
	AuditTrailPersistenceError,
	AuditTrailSourcesResponse,
} from "@maple/domain/http"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Option } from "effect"
import {
	auditEventsOf,
	auditSourcesOf,
	noAuditEvents,
	noAuditSources,
} from "../../../../lab/security-audit-log-fixture"
import type { SecurityAuditLogSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import { ListAuditSources, ListAuditTrail, ReadAuditTrailClock } from "../../../queries/security-audit-log"
import {
	type FixtureGrants,
	grantsLayer,
	SECURITY_NOW_MS,
	securityFixtureEnvelope,
	silentAppRequests,
} from "../fixtures"
import { seededAuditLogPage } from "./AuditLogPage"
import { RetryAuditLog } from "./messages"

export type AuditLogFixture = Readonly<{
	grants: FixtureGrants
	search: SecurityAuditLogSearch
	/** The first page's answer; `null` never answers (still loading). Later pages never answer. */
	events: Effect.Effect<AuditTrailListResponse, LoadFailure> | null
	sources: Effect.Effect<AuditTrailSourcesResponse, LoadFailure> | null
	/** Events whose detail is open. */
	expanded?: ReadonlyArray<string>
}>

const fixtureData = (fixture: AuditLogFixture) =>
	Layer.mergeAll(
		grantsLayer(fixture.grants),
		ReadAuditTrailClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		ListAuditTrail.toLayer((_args, cursor) =>
			Option.isSome(cursor) || fixture.events === null ? Effect.never : fixture.events,
		),
		ListAuditSources.toLayer(() => fixture.sources ?? Effect.never),
		RetryAuditLog.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped. */
export const auditLogFixtureLayer = (fixture: AuditLogFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

export const auditLogFixturePage = (fixture: AuditLogFixture) =>
	seededAuditLogPage({ expanded: fixture.expanded ?? [] })

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const auditLogIslandFixturePage = (fixture: AuditLogFixture) =>
	auditLogFixturePage(fixture).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

/** The props the fixture's page is drawn with. */
export const auditLogFixtureProps = <E extends NativePageEnvelope>(
	envelope: E,
	fixture: AuditLogFixture,
) => ({
	...envelope,
	search: fixture.search,
})

export const auditLogFixtureEnvelope = (fixture: AuditLogFixture) =>
	auditLogFixtureProps(securityFixtureEnvelope("org_lab"), fixture)

const now = SECURITY_NOW_MS
const firstOf = (page: AuditTrailListResponse) =>
	Option.match(Arr.head(page.events), { onNone: () => [], onSome: (event) => [event.id] })

const detailPage = auditEventsOf(now, false)

/** Each state the page draws, as the lab and the baselines name it. */
export const AUDIT_LOG_STATES: ReadonlyArray<readonly [string, AuditLogFixture]> = [
	[
		"audit-log",
		{
			grants: "admin",
			search: {},
			events: Effect.succeed(auditEventsOf(now)),
			sources: Effect.succeed(auditSourcesOf(now)),
		},
	],
	[
		"audit-log-detail",
		{
			grants: "admin",
			search: {},
			events: Effect.succeed(detailPage),
			sources: null,
			expanded: firstOf(detailPage),
		},
	],
	[
		"audit-log-empty",
		{
			grants: "admin",
			search: {},
			events: Effect.succeed(noAuditEvents),
			sources: Effect.succeed(noAuditSources),
		},
	],
	[
		"audit-log-filtered-empty",
		{
			grants: "admin",
			search: { category: "billing", outcome: "denied" },
			events: Effect.succeed(noAuditEvents),
			sources: null,
		},
	],
	["audit-log-member", { grants: "member", search: {}, events: null, sources: null }],
	[
		"audit-log-error",
		{
			grants: "admin",
			search: {},
			events: Effect.fail(
				toLoadFailure(
					new AuditTrailPersistenceError({ message: "The audit trail could not be read" }),
				),
			),
			sources: null,
		},
	],
	[
		"audit-log-filtered",
		{
			grants: "admin",
			search: { provider: "vercel", category: "credential" },
			events: Effect.succeed({
				events: Arr.filter(
					auditEventsOf(now).events,
					(event) => event.provider === "vercel" && event.category === "credential",
				),
				nextCursor: null,
			}),
			sources: null,
		},
	],
]
