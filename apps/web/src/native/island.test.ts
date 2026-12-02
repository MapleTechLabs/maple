// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The island as the Foldkit root sees it: the page hooks it fills from its page's reports, and
// the root events it sends back into the page.
import { Html } from "@effect/ui/html"
import { OrgId } from "@maple/domain"
import { Array as Arr, Option, Schema } from "effect"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { describe, expect, it } from "vitest"
import {
	type PageContext,
	type PageMessageBase,
	PageOutMessage,
	type PageSlotBase,
	type PageStep,
} from "../page/contract"
import { AppRoute } from "../route"
import { nativePageProps } from "./context"
import { defineNativePage, islandPropsJson, type NativePageSpec } from "./island"
import type { IslandReport } from "./outbox"

const TestProps = nativePageProps({ recommendationKey: Schema.String })

const TestPage = Html.component({
	name: "IslandTestPage",
	props: TestProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({ init: () => ({}), update: {}, view: (h) => h.div })

const spec = {
	routes: ["Recommendation"],
	key: (route) => route.recommendationKey,
	propsSchema: TestProps,
	props: (route, envelope) => ({ recommendationKey: route.recommendationKey, ...envelope }),
	breadcrumbs: [{ label: "Ingestion" }],
} satisfies NativePageSpec<"Recommendation", typeof TestProps.Type>

const page = defineNativePage("IslandTest", TestPage, spec)
const revivable = defineNativePage("IslandTestRevivable", TestPage, {
	...spec,
	isRevivable: true,
	hasSource: true,
})

const context: PageContext = { orgId: OrgId.make("org_acme"), pinnedNamespace: null, timeZone: "UTC" }
const route = AppRoute.Recommendation({ recommendationKey: "rec_1" })

type Page = typeof page | typeof revivable

/** The island's Foldkit Model in a slot of either test page. */
const modelOf = (slot: PageSlotBase) =>
	Schema.is(page.Slot)(slot) || Schema.is(revivable.Slot)(slot) ? slot.model : undefined

/** A step of either test page, as the registry widens it. */
type Step = PageStep<PageSlotBase, PageMessageBase>

const entered = (target: Page = page) => {
	const step: Option.Option<Step> = target.init(route, context, 1)
	return Option.getOrThrow(step)
}

/** The slot after its page reports `report`, with what the root was asked for. */
const afterReport = (slot: PageSlotBase, report: IslandReport, target: Page = page) => {
	const message = {
		_tag: target.id,
		key: slot.key,
		orgId: slot.orgId,
		instance: slot.instance,
		message: { _tag: "Reported", report },
	}
	const step: Option.Option<Step> = target.update(slot, message, context)
	return Option.getOrThrow(step)
}

const islandKeyOf = (slot: PageSlotBase) => modelOf(slot)?.islandKey

describe("native page island", () => {
	it("holds a navigation only while the page reports unsaved state, and tells the page", () => {
		const { slot } = entered()
		expect(page.isBlockingNavigation(slot)).toBe(false)
		expect(Option.isNone(page.blockedNavigation(slot, "/alerts", context))).toBe(true)

		const blocking = afterReport(slot, { _tag: "Blocking", isBlocking: true }).slot
		expect(page.isBlockingNavigation(blocking)).toBe(true)
		const held = Option.getOrThrow(page.blockedNavigation(blocking, "/alerts", context))
		expect(held.slot).toBe(blocking)
		expect(Option.isNone(held.outMessage)).toBe(true)
		expect(Arr.map(held.commands, ({ name, args }) => ({ name, args }))).toEqual([
			{
				name: "DeliverToNativeIsland",
				args: {
					islandKey: "IslandTest|rec_1|org_acme",
					event: { _tag: "BlockedNavigation", url: "/alerts" },
				},
			},
		])
	})

	it("drops the guard before a confirmed leave, so the root does not hold it again", () => {
		const blocking = afterReport(entered().slot, { _tag: "Blocking", isBlocking: true }).slot
		const left = afterReport(blocking, { _tag: "Leave", url: "/alerts", isReplace: false })
		expect(page.isBlockingNavigation(left.slot)).toBe(false)
		expect(left.outMessage).toEqual(
			Option.some(PageOutMessage.RequestedNavigation({ url: "/alerts", isReplace: false })),
		)
	})

	it("sends a toast's action back into the page that raised it", () => {
		const { slot } = entered()
		const toasted = afterReport(slot, {
			_tag: "Toast",
			toast: {
				type: "success",
				title: "Widget removed",
				description: "",
				action: { label: "Undo", actionId: "undo" },
			},
		})
		const out = Option.getOrThrow(toasted.outMessage)
		expect(out._tag).toBe("RequestedToast")
		const action = out._tag === "RequestedToast" ? out.action : undefined
		expect(action?.label).toBe("Undo")
		// The root keeps the action as this instance's own message and sends it back on click.
		const clicked = Option.getOrThrow(
			page.update(toasted.slot, Schema.decodeUnknownSync(page.Wrapped)(action?.message), context),
		)
		expect(Arr.map(clicked.commands, ({ name, args }) => ({ name, args }))).toEqual([
			{
				name: "DeliverToNativeIsland",
				args: {
					islandKey: islandKeyOf(slot),
					event: { _tag: "ClickedToastAction", actionId: "undo" },
				},
			},
		])
	})

	it("passes the page's requests to the root as they are", () => {
		const out = PageOutMessage.RequestedNamespacePin({ maybeNamespace: Option.some("payments") })
		expect(afterReport(entered().slot, { _tag: "Request", out }).outMessage).toEqual(Option.some(out))
	})

	it("fills the trail, the source link and the infra hook from the page", () => {
		const { slot } = entered(revivable)
		expect(revivable.breadcrumbs(slot)).toEqual([{ label: "Ingestion" }])
		const trail = afterReport(
			slot,
			{ _tag: "Breadcrumbs", entries: [{ label: "Rec #3" }] },
			revivable,
		).slot
		expect(revivable.breadcrumbs(trail)).toEqual([{ label: "Rec #3" }])

		expect(page.hasSource).toBe(false)
		expect(revivable.hasSource).toBe(true)
		const sourced = afterReport(
			trail,
			{ _tag: "Source", source: { _tag: "Id", sourceId: "src_1" } },
			revivable,
		)
		expect(revivable.source(sourced.slot)).toEqual({ _tag: "Id", sourceId: "src_1" })

		const settled = Option.getOrThrow(revivable.infraSurfacesSettled(sourced.slot, context))
		expect(Arr.map(settled.commands, ({ args }) => args)).toEqual([
			{ islandKey: islandKeyOf(slot), event: { _tag: "SettledInfraSurfaces" } },
		])
	})

	it("revives only a revivable page, as the parked island under the new route", () => {
		expect(page.isRevivable).toBe(false)
		expect(Option.isNone(page.revive(entered().slot, route, context, 2))).toBe(true)

		expect(revivable.isRevivable).toBe(true)
		const { slot } = entered(revivable)
		const back = AppRoute.Recommendation({ recommendationKey: "rec_1" })
		const revived = Option.getOrThrow(revivable.revive(slot, back, context, 5))
		expect(revived.slot.instance).toBe(5)
		expect(islandKeyOf(revived.slot)).toBe(islandKeyOf(slot))
		expect(modelOf(revived.slot)?.mode).toBe("revive")
		// Another org's parked island never comes back.
		const other = { ...context, orgId: OrgId.make("org_other") }
		expect(Option.isNone(revivable.revive(slot, back, other, 6))).toBe(true)
	})

	it("hands the page its route props, the whole context and the media flags", () => {
		const json = islandPropsJson(spec, route, {
			context: {
				...context,
				pinnedNamespace: "payments",
				audience: "analyst",
				hasProfiling: true,
				infra: {
					presence: ["hosts"],
					isPresenceFailed: false,
					integrations: {
						cloudflare: true,
						railway: null,
						vercel: false,
						planetscale: null,
						gcp: null,
						supabase: null,
						aws: null,
					},
					remembered: undefined,
				},
			},
			isMobile: true,
		})
		expect(Schema.decodeSync(Schema.fromJsonString(TestProps))(json)).toEqual({
			recommendationKey: "rec_1",
			context: {
				orgId: "org_acme",
				pinnedNamespace: "payments",
				timeZone: "UTC",
				infra: {
					presence: ["hosts"],
					isPresenceFailed: false,
					integrations: {
						cloudflare: true,
						railway: null,
						vercel: false,
						planetscale: null,
						gcp: null,
						supabase: null,
						aws: null,
					},
					remembered: null,
				},
				audience: "analyst",
				hasProfiling: true,
				hasLlmEvals: false,
				hasSecurityPosture: false,
				aiCardGate: null,
				requiresSession: isClerkAuthEnabled,
			},
			media: { isMobile: true, isBelowSm: false, isBelowLg: false },
		})
	})
})
