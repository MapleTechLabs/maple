// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The wrong-region notice: the active org lives in another region, so this dashboard has nothing to
 * show for it on any org-scoped route. A user with no org served here goes to the org's region on the
 * same page (`leaveTarget`, from `plan-gate`'s `leaveTargetOf`); the rest are offered "Open in" and
 * the switcher. Not mounted yet: the Foldkit root replaces every org route with this screen until the
 * root swap (see `docs/effect-ui-migration.md`, "Onboarding screens").
 */
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { MapleRegion } from "@maple/domain/organization-regions"
import { Schema } from "effect"
import { ClerkOrganization } from "../../../../platform/clerk"
import { currentRegion, MAPLE_REGION_LABELS, regionAppUrl } from "../../../../platform/region"
import { AuthDescription, AuthLayout, AuthTitle } from "../../../kit/AuthLayout"
import { BootSplash } from "../../../kit/BootSplash"
import { OrgSwitcherLayout, OrgSwitcherNoDeps } from "../../../kit/OrgSwitcher"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { LeaveForUrl } from "../workspace"

export const WrongRegionProps = Schema.Struct({
	/** The org's region. */
	region: MapleRegion,
	/** The page to open there. */
	href: Schema.String,
	/** Where the page goes on its own (no org of the user's is served here), or `null` to stay. */
	leaveTarget: Schema.NullOr(Schema.String),
	/** The active org's name; "This organization" without one. */
	orgName: Schema.NullOr(Schema.String),
	memberships: Schema.Array(ClerkOrganization),
	activeOrgId: Schema.NullOr(Schema.String),
	/** The region's app URL (`regionAppUrl`), for tests. */
	regionUrl: Schema.optional(Schema.NullOr(Schema.String)),
})
export type WrongRegionProps = typeof WrongRegionProps.Type

/** The notice for these props: the splash while leaving, else the copy and its actions. */
export const WrongRegionView = (h: Html.H<never>, props: WrongRegionProps) => {
	if (props.leaveTarget !== null) return BootSplash(h)
	const target = MAPLE_REGION_LABELS[props.region]
	const here = MAPLE_REGION_LABELS[currentRegion]
	const url = props.regionUrl === undefined ? (regionAppUrl(props.region) ?? null) : props.regionUrl
	return AuthLayout(h, "max-w-lg", [
		// One text node per part.
		AuthTitle(h, [props.orgName ?? "This organization", " is in the ", target.short, " region"]),
		AuthDescription(h, [
			"Its data is stored in the ",
			target.name,
			". You are on the ",
			here.short,
			" dashboard, which keeps a separate set of organizations.",
		]),
		OrgSwitcherNoDeps(h, {
			props: {
				id: "onboarding-org-switcher",
				memberships: props.memberships,
				activeOrgId: props.activeOrgId,
				name: props.orgName ?? "This organization",
				layout: OrgSwitcherLayout.RegionActions({
					openHref: url === null ? null : `${url}${props.href}`,
					openLabel: `Open in ${target.short}`,
				}),
			},
		}),
	])
}

const WrongRegionDef = Html.component({
	name: "WrongRegionPage",
	props: WrongRegionProps,
	model: Schema.Struct({}),
	message: Schema.Never,
})

/** The notice with no requests wired: tests and labs give its Commands fakes. */
export const WrongRegionPageNoDeps = WrongRegionDef.make({
	init: ($) =>
		$.props.leaveTarget === null
			? $.set({})
			: $.set({}).run(LeaveForUrl.make({ url: $.props.leaveTarget })),
	update: ($) => $.model,
	view: (h) => WrongRegionView(h, h.props),
})

export const WrongRegionPage = WrongRegionPageNoDeps.pipe(
	Component.provide([LeaveForUrl.layer, SwitchOrganization.layer, CreateOrganization.layer]),
)
