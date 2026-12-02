// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`data-sources.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { draftOf, emptyDraft } from "../../../../page/settings/data-sources/draft"
import type { SettingsSearch } from "../../../../route/search"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import type { SettingsPageModel } from "../page/SettingsPage"
import * as fx from "./fixture-data-sources"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

type Case = Readonly<{
	answers: SettingsAnswers
	seeds?: SettingsSeeds["dataSources"]
	screen?: SettingsPageModel["dataSourcesScreen"]
	search?: typeof SettingsSearch.Type
	grants?: ReadonlyArray<Policy.Permission>
}>

const LIST: SettingsAnswers = { dataSources: Effect.succeed([fx.shopSource(), fx.clerkSource()]) }
const DETAIL: SettingsAnswers = { ...LIST, dataSourceCatalog: Effect.succeed(fx.shopCatalog()) }
const OPEN = { _tag: "Detail", id: fx.SHOP_ID } as const
const CLICKHOUSE_FORM = { _tag: "Form", kind: "clickhouse", editing: null } as const

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	["failed", { answers: { dataSources: DOWN() } }],
	["empty", { answers: { dataSources: Effect.succeed([]) } }],
	["list", { answers: LIST }],
	["list-member", { answers: LIST, grants: MEMBER }],
	["pick-kind", { answers: LIST, screen: { _tag: "PickKind" } }],
	["form-clickhouse", { answers: LIST, screen: CLICKHOUSE_FORM }],
	[
		"form-invalid",
		{
			answers: LIST,
			screen: CLICKHOUSE_FORM,
			seeds: { draft: { ...emptyDraft, name: "warehouse" }, isSubmitted: true },
		},
	],
	["form-clerk-link", { answers: LIST, search: { connect: "clerk" } }],
	[
		"form-edit",
		{
			answers: LIST,
			screen: { _tag: "Form", kind: "clickhouse", editing: fx.SHOP_ID },
			seeds: { draft: draftOf(fx.shopSource()) },
		},
	],
	["detail", { answers: DETAIL, screen: OPEN }],
	["detail-catalog-loading", { answers: LIST, screen: OPEN }],
	["detail-catalog-failed", { answers: { ...LIST, dataSourceCatalog: DOWN() }, screen: OPEN }],
	[
		"detail-editing-entry",
		{
			answers: DETAIL,
			screen: OPEN,
			seeds: {
				entryDraft: {
					name: "shop.payments",
					note: "One row per charge attempt.",
					timeField: null,
					fieldNotes: {},
				},
			},
		},
	],
	["detail-testing", { answers: DETAIL, screen: OPEN, seeds: { testingIds: [fx.SHOP_ID] } }],
	["detail-refreshing", { answers: DETAIL, screen: OPEN, seeds: { refreshingId: fx.SHOP_ID } }],
	["detail-delete-open", { answers: DETAIL, screen: OPEN, seeds: { isDeleteOpen: true } }],
	["detail-member", { answers: DETAIL, screen: OPEN, grants: MEMBER }],
	["detail-link", { answers: DETAIL, search: { source: fx.SHOP_ID } }],
]

describe("/settings Data sources parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({
					page: { nowMs: SETTINGS_NOW, dataSourcesScreen: state.screen ?? null },
					dataSources: state.seeds ?? {},
				}),
				settingsFixtureProps({ tab: "data-sources", ...state.search }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(state.grants ?? ADMIN)),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
