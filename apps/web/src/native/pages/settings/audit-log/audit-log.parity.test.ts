// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`audit-log.baseline.test.ts`).
// Load more and Refresh in flight follow a click, which a server render cannot reach: the story
// tests hold those.
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { SettingsSearch } from "../../../../route/search"
import type { AuditPage } from "../../../queries/settings-audit"
import {
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { AUDIT_ENTRIES, AUDIT_MEMBERS, linkedSearchOf } from "./fixture-audit"

const ADMIN = Policy.grantsOf(["org:admin"])
const FIRST = AUDIT_ENTRIES[0]?.id ?? ""
const LINKED = AUDIT_ENTRIES[1]!

const page = (data: AuditPage["data"], hasMore = false): AuditPage => ({
	data,
	nextCursor: hasMore ? "1" : null,
	since: null,
	until: data[0]?.occurred_at ?? null,
})

type Case = Readonly<{
	pages: Effect.Effect<ReadonlyArray<AuditPage>, ReturnType<typeof toLoadFailure>> | null
	search?: typeof SettingsSearch.Type
	seeds?: SettingsSeeds["auditLog"]
}>

const LOADED = Effect.succeed([page(AUDIT_ENTRIES)])

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { pages: null }],
	["failed", { pages: Effect.fail(toLoadFailure(new Error("The API is down"))) }],
	["empty", { pages: Effect.succeed([page([])]) }],
	["empty-filtered", { pages: Effect.succeed([page([])]), search: { outcome: "denied" } }],
	["loaded", { pages: LOADED }],
	["has-more", { pages: Effect.succeed([page(AUDIT_ENTRIES, true)]) }],
	["expanded", { pages: LOADED, seeds: { expanded: [FIRST] } }],
	[
		"filtered",
		{
			pages: LOADED,
			search: {
				outcome: "denied",
				actor_type: "user",
				actor: AUDIT_MEMBERS[0].value,
				range: "24h",
				resource_type: "api_key",
			},
		},
	],
	["access", { pages: LOADED, search: { kind: "access" } }],
	[
		"linked-entry",
		{
			pages: LOADED,
			search: linkedSearchOf(LINKED),
			seeds: { expanded: [LINKED.id], revealed: LINKED.id },
		},
	],
	["lookup-typed", { pages: LOADED, seeds: { lookup: "req_abc" } }],
	["lookup-unknown", { pages: LOADED, seeds: { lookup: "nonsense", isLookupUnknown: true } }],
	["date-open", { pages: LOADED, seeds: { isDateOpen: true } }],
]

describe("/settings Audit log parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, auditLog: state.seeds ?? {} }),
				settingsFixtureProps({ tab: "audit-log", ...state.search }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(ADMIN)),
					auditPages: state.pages,
					auditMembers: [...AUDIT_MEMBERS],
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
