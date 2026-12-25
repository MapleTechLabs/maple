import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { parseAuditLogSearch } from "./audit-log-filters"
import type { SettingsSearch } from "../../../route/search"
import { Navigate } from "../../../app-requests"
import type { AuditPage } from "../../../queries/settings-audit"
import { AuditLogTab, ScrollToAuditEntry } from "./AuditLogTab"
import { AUDIT_ENTRIES, AUDIT_MEMBERS, AUDIT_NOW, linkedSearchOf } from "./fixture-audit"
import { AuditLogTabMessage as Msg, listOf, requestOf } from "./model"
import { auditActionLabel } from "@maple/domain/audit-actions"

const labelOf = (action: string) => auditActionLabel(action) ?? action
/** An entry whose action no other entry shares, so its row's toggle names it alone. */
const UNIQUE = Arr.findFirst(
	AUDIT_ENTRIES,
	(entry) =>
		Arr.filter(AUDIT_ENTRIES, (other) => labelOf(other.action) === labelOf(entry.action)).length === 1,
)

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

type Search = typeof SettingsSearch.Type

const props = (search: Search = {}) => ({
	orgId: "org_parity",
	search: { tab: "audit-log" as const, ...search },
	nowMs: AUDIT_NOW,
	timeZone: "UTC",
	isClerk: true,
})

const page = (data: AuditPage["data"], hasMore = false): AuditPage => ({
	data,
	nextCursor: hasMore ? "cursor_2" : null,
	since: null,
	until: data[0]?.occurred_at ?? null,
})

const loaded = (search: Search = {}, entries = AUDIT_ENTRIES) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AuditLogTab, props(search))
		s.loaded("members", [...AUDIT_MEMBERS])
		s.loaded("apiKeys", { _tag: "Rows", rows: [] })
		s.loaded("entries", [page(entries)])
		return s
	})

const scene = (search: Search = {}, entries = AUDIT_ENTRIES) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AuditLogTab, props(search))
		s.loaded("members", [...AUDIT_MEMBERS])
		s.loaded("apiKeys", { _tag: "Rows", rows: [] })
		s.loaded("entries", [page(entries)])
		return s
	})

/** The URL a navigation asks for, and that it replaces the entry. */
const navigatedTo = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => argsOf(s)

describe("Audit log tab", () => {
	it("the list reads the URL's filters, a rolling window as its length", async () => {
		expect.soft(requestOf(parseAuditLogSearch({ outcome: "denied" }))).toEqual({
			kind: "changes",
			outcome: "denied",
		})
		expect.soft(requestOf(parseAuditLogSearch({ range: "24h" }))).toEqual({
			kind: "changes",
			presetMs: 86_400_000,
		})
		expect.soft(requestOf(parseAuditLogSearch({ kind: "access" }))).toEqual({ kind: "access" })

		// a filter click replaces the URL's audit params, keeping the tab
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedActorType({ value: "api_key" })).expectExact(Navigate)
				expect(navigatedTo(s)).toEqual({
					url: "/settings/audit-log?actor_type=api_key",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
			}),
		)

		// the list opens on changes, and the kind switch writes access or all to the URL
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedKind({ value: "access" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({ url: "/settings/audit-log?kind=access" })
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ClickedKind({ value: "changes" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({ url: "/settings/audit-log" })
				s.resolve(Navigate, Component.noop)
			}),
		)

		// a pasted id becomes the filter it stands for; anything else says what the lookup takes
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedLookup({ value: "nonsense" }))
				s.send(Msg.SubmittedLookup()).expectNone()
				expect(s.model.isLookupUnknown).toBe(true)
				s.send(Msg.ChangedLookup({ value: "dashboard.updated" }))
				expect(s.model.isLookupUnknown).toBe(false)
				s.send(Msg.SubmittedLookup()).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({ url: "/settings/audit-log?action=dashboard.updated" })
				expect(s.model.lookup).toBe("")
				s.resolve(Navigate, Component.noop)
				// Reads and tool calls are not in the default list, so their actions open the full one.
				s.send(Msg.ChangedLookup({ value: "audit_log.read" }))
				s.send(Msg.SubmittedLookup()).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({
					url: "/settings/audit-log?kind=all&action=audit_log.read",
				})
				s.resolve(Navigate, Component.noop)
				s.send(Msg.PickedAction({ value: "ingest_key.private_read" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({
					url: "/settings/audit-log?kind=all&action=ingest_key.private_read",
				})
				s.resolve(Navigate, Component.noop)
				// A session replay is only ever viewed, so its type opens the full list too.
				s.send(Msg.PickedResourceType({ value: "session_replay" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({
					url: "/settings/audit-log?kind=all&resource_type=session_replay",
				})
				s.resolve(Navigate, Component.noop)
			}),
		)

		// removing the resource type drops the action that belongs to it
		await run(
			Effect.gen(function* () {
				const s = yield* loaded({ resource_type: "dashboard", action: "dashboard.updated" })
				s.send(Msg.RemovedFilter({ key: "resourceType" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({ url: "/settings/audit-log" })
				s.resolve(Navigate, Component.noop)
			}),
		)

		// an applied custom range lands in the URL as UTC instants
		await run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedDateOpen({ open: true }))
				s.send(
					Msg.AppliedCustomRange({
						startTime: "2026-11-01 00:00:00",
						endTime: "2026-11-02 12:30:00",
					}),
				).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({
					url: "/settings/audit-log?since=2026-11-01T00%3A00%3A00.000Z&until=2026-11-02T12%3A30%3A00.000Z",
				})
				expect(s.model.isDateOpen).toBe(false)
				s.resolve(Navigate, Component.noop)
			}),
		)
	})

	it("Filter beside the actor lists that actor's entries of any type; beside the action, its resource type too", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* loaded({ actor_type: "api_key" })
				s.send(Msg.ClickedPivot({ key: "actorId", value: "user_ada" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({ url: "/settings/audit-log?actor=user_ada" })
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ClickedPivot({ key: "action", value: "dashboard.updated" })).expectExact(Navigate)
				expect(navigatedTo(s)).toMatchObject({
					url: "/settings/audit-log?actor_type=api_key&resource_type=dashboard&action=dashboard.updated",
				})
				s.resolve(Navigate, Component.noop)
			}),
		)

		// Filter from a shared entry link leaves that link's one-minute window
		await run(
			Effect.gen(function* () {
				const linked = AUDIT_ENTRIES[1]!
				const s = yield* loaded(linkedSearchOf(linked))
				s.send(Msg.RevealedEntry({ id: linked.id })).expectExact(ScrollToAuditEntry)
				s.resolve(ScrollToAuditEntry, Component.noop)
				s.send(Msg.ClickedPivot({ key: "requestId", value: "req_1" })).expectExact(Navigate)
				// The link's kind stays; its window and its entry go.
				expect(navigatedTo(s)).toMatchObject({ url: "/settings/audit-log?kind=all&request=req_1" })
				s.resolve(Navigate, Component.noop)
			}),
		)

		// a shared entry link opens that entry and scrolls to it, once
		await run(
			Effect.gen(function* () {
				const linked = AUDIT_ENTRIES[1]!
				const s = yield* loaded(linkedSearchOf(linked))
				s.send(Msg.RevealedEntry({ id: linked.id })).expectExact(ScrollToAuditEntry)
				expect(argsOf(s)).toEqual({ id: linked.id })
				expect(s.model.expanded).toEqual([linked.id])
				expect(s.model.revealed).toBe(linked.id)
				s.resolve(ScrollToAuditEntry, Component.noop)
			}),
		)

		// Load more asks for the next page, and the list waits on it
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(AuditLogTab, props())
				s.loaded("members", [...AUDIT_MEMBERS])
				s.loaded("apiKeys", { _tag: "Rows", rows: [] })
				s.loaded("entries", [page(Arr.take(AUDIT_ENTRIES, 3), true)])
				s.send(Msg.ClickedLoadMore())
				s.loadedMore("entries", page(Arr.drop(AUDIT_ENTRIES, 3)))
				expect(listOf(s.queries.entries)?.entries).toHaveLength(AUDIT_ENTRIES.length)
				expect(listOf(s.queries.entries)?.hasMore).toBe(false)
			}),
		)

		// the Person filter names the selected member from the org's memberships
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ actor: AUDIT_MEMBERS[0].value })
					s.expect(HtmlLocator.role("combobox", { name: "Person" })).toHaveText(
						AUDIT_MEMBERS[0].label,
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("rows sit under a heading for each day, and an open entry offers Filter beside its actor", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene()
					s.expect(HtmlLocator.role("heading", { name: "Today", level: 3 })).toExist()
					const entry = Option.getOrThrow(UNIQUE)
					s.click(HtmlLocator.role("button", { name: `Show details: ${labelOf(entry.action)}` }))
					s.expect(
						HtmlLocator.role("button", { name: "Show every entry with this actor" }),
					).toExist()
					s.expect(Locator.text("Link to entry")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
