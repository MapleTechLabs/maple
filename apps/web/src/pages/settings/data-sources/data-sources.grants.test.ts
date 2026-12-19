import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import { SETTINGS_PAGE_ENTRY, SettingsPageNoDeps } from "../page/SettingsPage"
import { DataSourcesTab } from "./DataSourcesTab"
import * as fx from "./fixture-data-sources"
import { DataSourcesTabProps } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const CUSTOM: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:analyst"]), "data_sources:manage"]
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
const ASK_ADMIN = "Ask an organization admin to connect a data source."

const GRANTS = [
	["an admin", ADMIN],
	["a member", MEMBER],
	["a custom role with data_sources:manage", CUSTOM],
] as const

const tabProps = (canManage: boolean, screen: DataSourcesTabProps["screen"] = { _tag: "List" }) => ({
	orgId: "org_parity",
	canManage,
	nowMs: Date.UTC(2026, 10, 20, 12),
	timeZone: "UTC",
	screen,
})

describe("/settings Data sources grants", () => {
	it("manages sources only with `data_sources:manage`, and only then does a connect link open the form", async () => {
		for (const [_name, grants] of GRANTS) {
			const canManage = Policy.can(grants, "data_sources:manage")
			await expect(
				run(
					Effect.gen(function* () {
						const page = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "data-sources", connect: "clerk" }),
						)
						page.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
						page.loaded("dataSources", [fx.shopSource()])
						const tab = Arr.findFirst(Scene.children(page.view, DataSourcesTab), () => true)
						const props = Option.map(tab, (child) =>
							Schema.decodeUnknownSync(DataSourcesTabProps)(child.props),
						)
						expect(
							Option.map(props, (p) => p.canManage),
							String(_name),
						).toEqual(Option.some(canManage))
						expect(
							Option.map(props, (p) => p.screen),
							String(_name),
						).toEqual(
							Option.some(
								canManage ? { _tag: "Form", kind: "clerk", editing: null } : { _tag: "List" },
							),
						)
						// On the list the header's Connect is the gated one.
						if (!canManage)
							page.expect(
								HtmlLocator.role("button", { name: "Connect a source" }),
							).toBeDisabled()
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("connects a first source only with `data_sources:manage`", async () => {
		for (const [_name, grants] of GRANTS) {
			const canManage = Policy.can(grants, "data_sources:manage")
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(DataSourcesTab, tabProps(canManage))
						s.loaded("sources", [])
						const connect = HtmlLocator.role("button", { name: "Connect a source" })
						if (canManage) {
							s.expect(connect).toBeDisabled(false)
							s.expect(Locator.text(ASK_ADMIN)).toBeAbsent()
						} else {
							s.expect(connect).toBeDisabled()
							s.expect(Locator.text(ASK_ADMIN)).toExist()
						}
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("curates the catalog only with `data_sources:manage`", async () => {
		for (const [_name, grants] of GRANTS) {
			const canManage = Policy.can(grants, "data_sources:manage")
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(
							DataSourcesTab,
							tabProps(canManage, { _tag: "Detail", id: fx.SHOP_ID }),
						)
						s.loaded("sources", [fx.shopSource(), fx.clerkSource()])
						s.loaded("catalog", fx.shopCatalog())
						const fieldsAndNotes = HtmlLocator.role("button", { name: "Fields and notes" })
						if (canManage) {
							s.expect(fieldsAndNotes).toExist()
							s.expect(HtmlLocator.role("button", { name: "Edit" })).toBeDisabled(false)
						} else {
							s.expect(fieldsAndNotes).toBeAbsent()
							s.expect(HtmlLocator.role("button", { name: "Edit" })).toBeDisabled()
						}
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})
})
