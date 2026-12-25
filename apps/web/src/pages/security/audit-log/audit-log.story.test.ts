// The Foldkit Security audit log scene tests, on the Effect UI page: what is asked before the session
// answers, the refusal, the rows and their detail, the filters in the URL, Load more and the detection link.
import {
	type AuditTrailEntry,
	AuditTrailForbiddenError,
	AuditTrailPersistenceError,
	type AuditTrailListResponse,
} from "@maple/domain/http"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { auditEventsOf, noAuditEvents } from "../../../lab/security-audit-log-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityAuditLogSearch } from "../../../route/search"
import { auditEntryHref } from "../../../kit/audit-entry-link"
import { Navigate } from "../../../app-requests"
import { securityFixtureEnvelope } from "../fixtures"
import { AuditLogPageNoDeps } from "./AuditLogPage"
import { AuditLogMessage as Msg, RetryAuditLog, RetryAuditSources } from "./messages"

const NOW = Date.UTC(2026, 9, 31, 14, 32)
const PAGE = auditEventsOf(NOW)
const ADMIN = Policy.allPermissions
const ENGINEER = Policy.grantsOf(["org:engineer"])
const DENIED = Policy.denialFor("audit_log:read").message

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (search: SecurityAuditLogSearch = {}, requiresSession = true) => ({
	...securityFixtureEnvelope("org_story", requiresSession),
	search,
})
const urlOf = (search: SecurityAuditLogSearch) => hrefOf(AppRoute.SecurityAuditLog({ search }))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const table = HtmlLocator.role("table", { name: "Audit events" })
const inTable = (value: string) => Locator.inside(table, Locator.text(value))
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const link = (name: string | RegExp) => HtmlLocator.role("link", { name })

/** An admin's page with the clock and the first page answered. */
const scene = (page: AuditTrailListResponse = PAGE, search: SecurityAuditLogSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AuditLogPageNoDeps, props(search))
		s.loaded("grants", ADMIN)
		s.loaded("clock", NOW)
		s.loaded("events", [page])
		s.keepPending("sources")
		return s
	})

const story = (search: SecurityAuditLogSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AuditLogPageNoDeps, props(search))
		s.loaded("grants", ADMIN)
		s.loaded("clock", NOW)
		s.loaded("events", [PAGE])
		s.keepPending("sources")
		return s
	})

/** The row toggle of `event`, named as the view names it. */
const toggleOf = (event: AuditTrailEntry, verb: "Show" | "Hide" = "Show") =>
	button(
		`${verb} details: ${event.action}, ${formatTimestampInTimezone(event.occurredAt, { timeZone: "UTC", withYear: true })}`,
	)

const firstFrom = (provider: string) =>
	Option.getOrThrow(Arr.findFirst(PAGE.events, (event) => event.provider === provider))

describe("security audit log", () => {
	it("nothing is asked of the API until the session says who is looking", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(AuditLogPageNoDeps, props())
					assert.throws(() => s.loaded("events", [PAGE]))
					s.keepPending("grants")
					s.keepPending("clock")
				}),
			),
		).resolves.toBeUndefined()

		// a self-hosted install has one role, so the first page is asked for on entry
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(AuditLogPageNoDeps, props({}, false))
					s.loaded("events", [PAGE])
					s.keepPending("clock").keepPending("sources")
					assert.deepStrictEqual(s.queries.events._tag, "Success")
				}),
			),
		).resolves.toBeUndefined()

		// an engineer is told the log is for admins and nothing is asked of the API
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AuditLogPageNoDeps, props())
					s.loaded("grants", ENGINEER)
					assert.throws(() => s.loaded("events", [PAGE]))
					assert.throws(() => s.loaded("sources", { windowDays: 30, sources: [] }))
					s.expect(Locator.text(DENIED)).toExist()
					s.expect(table).toBeAbsent()
					s.keepPending("clock")
				}),
			),
		).resolves.toBeUndefined()

		// A session that could not be read is "unknown", not "member": an admin must not be locked out.
		// a session that could not be read asks the API, and the API's refusal is what locks the page
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AuditLogPageNoDeps, props())
					s.loaded("grants", null)
					s.loaded("clock", NOW)
					s.loaded("events", [PAGE])
					s.expect(table).toExist()
					s.keepPending("sources")
					const refused = yield* HtmlScene.make(AuditLogPageNoDeps, props())
					refused.loaded("grants", null)
					refused.loadFailed(
						"events",
						toLoadFailure(
							new AuditTrailForbiddenError({
								message: "Only org admins can read the audit log.",
							}),
						),
					)
					refused.expect(Locator.text(DENIED)).toExist()
					refused.expect(button("Try again")).toBeAbsent()
					refused.keepPending("clock").keepPending("sources")
				}),
			),
		).resolves.toBeUndefined()

		// lists who did what, marks a refusal with its reason and groups the events by day
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene()
					s.expect(inTable("Ada Lovelace")).toExist()
					s.expect(inTable("alert_rule.updated")).toExist()
					s.expect(inTable("Denied")).toExist()
					s.expect(inTable("The key lacks the dashboards:write scope.")).toExist()
					s.expect(inTable("Today")).toExist()
					s.expect(button("Load more")).toExist()
					// Each filter is named for what it filters, whatever value it shows.
					s.expect(HtmlLocator.role("combobox", { name: "Outcome" })).toExist()
					s.expect(HtmlLocator.role("combobox", { name: "Category" })).toExist()
					// The toggle's label replaces its content: it says when as well as what.
					s.expect(button(/Show details: alert_rule\.updated, .*2026/)).toExist()
					// Each event names the platform it came from.
					s.expect(inTable("Vercel")).toExist()
					s.expect(inTable("Google Cloud")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a log with no refusals shows no refusal mark; an unknown outcome or category shows as itself", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const calm = yield* scene({
						...PAGE,
						events: Arr.filter(PAGE.events, (event) => event.outcome === "success"),
					})
					calm.expect(inTable("Denied")).toBeAbsent()
					const first = firstFrom("maple")
					const odd = yield* scene({
						events: [{ ...first, category: "licensing", outcome: "throttled" }],
						nextCursor: null,
					})
					odd.expect(inTable("licensing")).toExist()
					odd.expect(inTable("throttled")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// opening an event shows what was recorded about it, and closing hides it
		await expect(
			run(
				Effect.gen(function* () {
					const event = firstFrom("maple")
					const s = yield* scene()
					s.click(toggleOf(event))
					s.expect(Locator.text("Payload")).toExist()
					s.expect(Locator.text(event.originIp ?? "")).toExist()
					// A Maple event's id opens the same entry in the Settings audit log.
					s.expect(link(event.providerEventId)).toHaveAttribute(
						"href",
						auditEntryHref(event.occurredAt, event.providerEventId),
					)
					s.click(toggleOf(event, "Hide"))
					s.expect(Locator.text("Payload")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// another platform's event id is text, and its detail names the account on it
		await expect(
			run(
				Effect.gen(function* () {
					const vercel = firstFrom("vercel")
					const s = yield* scene()
					s.click(toggleOf(vercel))
					s.expect(Locator.text(vercel.providerEventId)).toExist()
					s.expect(link(vercel.providerEventId)).toBeAbsent()
					s.click(toggleOf(firstFrom("gcp")))
					s.expect(Locator.text("acme-prod")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("security audit log filters and paging", () => {
	it("a filter change goes to the URL, and choosing All drops it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedFilter({ filter: "outcome", value: "denied" })).expectExact(Navigate)
					expect(argsOf(s)).toEqual({ url: urlOf({ outcome: "denied" }), isReplace: false })
					s.resolve(Navigate, Component.noop)
					const filtered = yield* story({ outcome: "denied", category: "credential" })
					filtered.send(Msg.ChangedFilter({ filter: "outcome", value: "" })).expectExact(Navigate)
					expect(argsOf(filtered)).toEqual({
						url: urlOf({ category: "credential" }),
						isReplace: false,
					})
					filtered.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// the platform filter goes to the URL like the others
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedFilter({ filter: "provider", value: "vercel" })).expectExact(Navigate)
					expect(argsOf(s)).toEqual({ url: urlOf({ provider: "vercel" }), isReplace: false })
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// the actor filter applies on Enter, trimmed, and not while typing
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedActorText({ value: "  ada@acme.test " })).expectNone()
					s.send(Msg.SubmittedActor()).expectExact(Navigate)
					expect(argsOf(s)).toEqual({ url: urlOf({ actor: "ada@acme.test" }), isReplace: false })
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// an actor typed but not applied survives a change of another filter
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedActorText({ value: "ada@acme.test" }))
					s.send(Msg.ChangedFilter({ filter: "outcome", value: "denied" })).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
					expect(s.model.actorDraft).toBe("ada@acme.test")
				}),
			),
		).resolves.toBeUndefined()

		// load more continues from the last event shown and appends what comes back
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ClickedLoadMore())
					const older = Arr.map(auditEventsOf(NOW - 3 * 24 * 3600 * 1000).events, (event) => ({
						...event,
						id: `f${Str.slice(1)(event.id)}`,
					}))
					s.loadedMore("events", { events: older, nextCursor: null })
					const events = s.queries.events
					assert.isTrue(events._tag === "Success")
					if (events._tag === "Success") {
						expect(events.value.items).toHaveLength(PAGE.events.length + older.length)
						expect(events.value.more._tag).toBe("End")
					}
				}),
			),
		).resolves.toBeUndefined()

		// an event repeated across a page boundary shows once
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ClickedLoadMore())
					s.loadedMore("events", { events: Arr.take(PAGE.events, 1), nextCursor: null })
					const events = s.queries.events
					if (events._tag === "Success") expect(events.value.items).toHaveLength(PAGE.events.length)
					else assert.fail("the list should have read")
				}),
			),
		).resolves.toBeUndefined()
	})

	const alertLink = link("Alert on these events")

	it("the filters on screen open the detection editor prefilled with them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene(PAGE, {
						provider: "vercel",
						category: "credential",
						outcome: "denied",
					})
					s.expect(alertLink).toHaveAttribute(
						"href",
						"/security/detections/new?provider=vercel&category=credential&outcome=denied",
					)
				}),
			),
		).resolves.toBeUndefined()

		// A detection cannot name a person: the actor is left out, and the control says it counts everyone.
		// an actor filter is not carried into a detection, and the control says so
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene(PAGE, { outcome: "denied", actor: "ada@acme.test" })
					s.expect(alertLink).toBeAbsent()
					s.expect(link("Alert on these events, from any actor")).toHaveAttribute(
						"href",
						"/security/detections/new?outcome=denied",
					)
				}),
			),
		).resolves.toBeUndefined()

		// with no filter a detection can hold, there is nothing to alert on from here
		await expect(
			run(
				Effect.gen(function* () {
					const any = link(/Alert on these events/u)
					const plain = yield* scene()
					plain.expect(any).toBeAbsent()
					const actor = yield* scene(PAGE, { actor: "ada@acme.test" })
					actor.expect(any).toBeAbsent()
					// A value the detection schema has no name for cannot be counted either.
					const unknown = yield* scene(PAGE, { provider: "okta" })
					unknown.expect(any).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// an empty log says what will show up; an empty filter result offers to clear the filters
		await expect(
			run(
				Effect.gen(function* () {
					const empty = yield* scene(noAuditEvents)
					empty.expect(Locator.text("No audit events yet")).toExist()
					const filtered = yield* scene(noAuditEvents, { outcome: "denied" })
					filtered.expect(Locator.text("No audit events yet")).toBeAbsent()
					filtered.expect(button("Clear filters")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a failed first page says so, and trying again reads the log again
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AuditLogPageNoDeps, props())
					s.loaded("grants", ADMIN)
					s.loaded("clock", NOW)
					s.loadFailed(
						"events",
						toLoadFailure(
							new AuditTrailPersistenceError({ message: "The audit trail could not be read" }),
						),
					)
					s.expect(Locator.text("Couldn't load the audit log")).toExist()
					s.keepPending("sources")
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(button("Try again")).expectExact(RetryAuditLog)
					s.resolve(RetryAuditLog, Component.noop)
					s.loaded("events", [PAGE])
					s.expect(table).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// failed sources have their own way to try again, beside the events that did load
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AuditLogPageNoDeps, props())
					s.loaded("grants", ADMIN)
					s.loaded("clock", NOW)
					s.loaded("events", [PAGE])
					s.loadFailed("sources", toLoadFailure("offline"))
					s.click(button("Try again")).expectExact(RetryAuditSources)
					s.resolve(RetryAuditSources, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
