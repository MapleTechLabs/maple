// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/org-required`: a signed-in user with no organization names their first one (the name guessed from
 * their email), picks its region, or joins an organization that already invited them. The root draws
 * it outside the shell.
 */
import type { BrandId } from "@maple/domain/brand"
import { BRAND } from "../../../../platform/brand"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Heading } from "@maple/views/kit/Heading"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Layer } from "@maple/views/kit/Layer"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema, String as Str } from "effect"
import { suggestOrganizationName } from "../../../model/onboarding/onboarding-org-name"
import { ClerkOrganization } from "../../../../platform/clerk"
import { currentRegion, hasMultipleRegions } from "../../../../platform/region"
import { createdTargetOf } from "../../../root/shell/org-switcher"
import {
	DitherBackdrop,
	OnboardingHeaderBand,
	OnboardingLede,
	PreviewLabel,
} from "../../../kit/OnboardingParts"
import { RegionFlag } from "../../../kit/RegionFlag"
import { Form, Header, initialOf, nameOf } from "./CreateOrgForm"
import {
	AcceptUserInvitation,
	CreateFirstOrganization,
	CreateOrgMessage,
	CreateOrgModel,
	isBusy,
	isOrgFixed,
	LoadUserInvitations,
	OpenFirstOrganization,
	Phase,
	SignOutOfClerk,
} from "./messages"

export const CreateOrgProps = Schema.Struct({
	/** The signed-in user's email and name, for the suggested org name. */
	email: Schema.NullOr(Schema.String),
	fullName: Schema.NullOr(Schema.String),
	/** The user's own orgs, each one they could open instead. */
	memberships: Schema.Array(ClerkOrganization),
	/** Region cards and the preview's flag; the deployment's `hasMultipleRegions` when left out. */
	showRegions: Schema.optional(Schema.Boolean),
})
export type CreateOrgProps = typeof CreateOrgProps.Type

type H = Html.H<CreateOrgMessage>

/** What each product's org opens on: the preview's sidebar, its empty page and the pitch above the form. */
const WORKSPACE = {
	maple: {
		pitch: "Your traces, logs, dashboards and alerts live in one organization.",
		nav: [
			["HouseIcon", "Overview"],
			["NetworkNodesIcon", "Services"],
			["PulseIcon", "Traces"],
			["FileIcon", "Logs"],
			["ChartLineIcon", "Metrics"],
			["BellIcon", "Alerts"],
		],
		emptyIcon: "FrameworkOpenTelemetryIcon",
		emptyTitle: "Waiting for your first span",
		emptyBody: "Connect a service and it shows up here.",
	},
	safesight: {
		pitch: "Findings from your code, dependencies and cloud live in one organization.",
		nav: [
			["ShieldIcon", "All findings"],
			["CodeIcon", "Code"],
			["CubeIcon", "Dependencies"],
			["CloudNodesIcon", "Cloud"],
			["ShieldCheckIcon", "Compliance"],
		],
		emptyIcon: "GithubIcon",
		emptyTitle: "No findings yet",
		emptyBody: "Connect a repository and its first scan starts.",
	},
} as const satisfies Record<
	BrandId,
	Readonly<{
		pitch: string
		nav: ReadonlyArray<readonly [IconName, string]>
		emptyIcon: IconName
		emptyTitle: string
		emptyBody: string
	}>
>

const SHOWN = WORKSPACE[BRAND.id]

const PreviewSidebar = (h: H, model: CreateOrgModel, showRegions: boolean) =>
	VStack(h, {
		gap: "4",
		className: "w-52 shrink-0 border-r border-sidebar-border bg-sidebar p-3",
	}).children(
		HStack(h, {
			gap: "2",
			align: "center",
			className: "rounded-md border border-border bg-sidebar-accent p-1.5",
		}).children(
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className:
					"size-6 shrink-0 rounded-sm border border-border bg-surface-strong text-xs font-semibold text-foreground",
			}).children(initialOf(model.name)),
			PreviewLabel(h, "min-w-0 flex-1 truncate").children(nameOf(model.name)),
			showRegions && RegionFlag(h, model.region, "h-2.5 w-[15px]"),
		),
		VStack(h, { gap: "0.5" }).children(
			Arr.map(SHOWN.nav, ([iconName, label], index) =>
				h.div
					.class(
						cn(
							"flex h-7 items-center gap-2 rounded-md px-2 text-xs",
							index === 0 ? "bg-sidebar-accent text-foreground" : "text-muted-foreground",
						),
					)
					.children(Icon(h, iconName, { size: 14 }), label),
			),
		),
	)

/** A small, static copy of the dashboard the org will open on, its name and region as typed so far. */
const WorkspacePreview = (h: H, model: CreateOrgModel, showRegions: boolean) =>
	VStack(h, { gap: "5", align: "center", className: "relative w-full max-w-[640px]" })
		.attr("aria-hidden", "true")
		.children(
			Typography(h, { size: "xs", tone: "muted" }).children("A peek at your new workspace"),
			h.div.class("w-full overflow-hidden rounded-md border border-border bg-background").children(
				HStack(h, { align: "stretch", className: "h-[420px]" }).children(
					PreviewSidebar(h, model, showRegions),
					VStack(h, { gap: "4", grow: true, className: "p-5" }).children(
						h.span
							.class("font-display text-title font-semibold")
							.children(`Welcome to ${nameOf(model.name)}`),
						VStack(h, {
							gap: "2.5",
							align: "center",
							justify: "center",
							grow: true,
							className: "rounded-md border border-dashed border-input",
						}).children(
							Typography(h, { tone: "muted" }).children(Icon(h, SHOWN.emptyIcon, { size: 28 })),
							PreviewLabel(h).children(SHOWN.emptyTitle),
							Typography(h, { size: "xs", tone: "muted" }).children(SHOWN.emptyBody),
						),
					),
				),
			),
		)

/** The form on the left, a preview of the workspace being made on the right. */
export const CreateOrgView = (
	h: H,
	model: CreateOrgModel,
	email: string | null,
	memberships: ReadonlyArray<ClerkOrganization>,
	showRegions: boolean,
) =>
	// One screen high: the form column scrolls under its fixed header, the preview stays put.
	h.main.class("flex h-dvh overflow-hidden bg-background text-foreground").children(
		VStack(h, { className: "h-dvh w-full shrink-0 xl:w-[760px]" }).children(
			OnboardingHeaderBand(h).children(Header(h, email)),
			h.div
				.class("min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-10 sm:px-12 lg:px-16")
				.children(
					VStack(h, { className: "max-w-lg gap-10 pt-4" }).children(
						VStack(h, { gap: "3" }).children(
							Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
								`Welcome to ${BRAND.name}`,
							),
							Heading(h, { level: 1, variant: "display" }).children("Give your team a home"),
							OnboardingLede(h).children(SHOWN.pitch),
						),
						Form(h, model, memberships, showRegions),
					),
				),
		),
		h.div.class("relative hidden h-dvh flex-1 border-l border-border bg-sidebar xl:block").children(
			Layer(h, { clip: true }).children(DitherBackdrop(h, "0.55")),
			VStack(h, { className: "absolute inset-0 overflow-y-auto p-14" }).children(
				HStack(h, {
					align: "stretch",
					justify: "center",
					className: "m-auto w-full max-w-[640px]",
				}).children(WorkspacePreview(h, model, showRegions)),
			),
		),
	)

const CreateOrgDef = Html.component({
	name: "CreateOrgPage",
	props: CreateOrgProps,
	model: CreateOrgModel,
	message: CreateOrgMessage,
})

const failedOr = (message: string, fallback: string) => Str.trim(message) || fallback

/** The screen with no requests wired: tests, labs and parity renders give its Commands fakes. */
export const CreateOrgPageNoDeps = CreateOrgDef.make({
	init: ($) => {
		const suggestion = suggestOrganizationName($.props.email, $.props.fullName)
		return $.set({
			name: suggestion.name,
			suggestedFrom: suggestion.domain,
			region: currentRegion,
			phase: Phase.Idle(),
			errorMessage: null,
			invitations: null,
			invitationsError: null,
		}).run(LoadUserInvitations.make())
	},
	update: {
		ChangedName: ($, { value }) =>
			isOrgFixed($.model.phase) ? $.model : $.evolve({ name: value, errorMessage: null }),
		PickedRegion: ($, { region }) =>
			isBusy($.model.phase) || isOrgFixed($.model.phase) ? $.model : $.evolve({ region }),
		SubmittedCreate: ($) => {
			const { phase } = $.model
			if (isBusy(phase)) return $.model
			if (phase._tag === "Created")
				return $.evolve({ phase: { ...phase, isOpening: true }, errorMessage: null }).run(
					OpenFirstOrganization.make({
						orgId: phase.orgId,
						targetUrl: createdTargetOf(phase.region),
					}),
				)
			return Str.trim($.model.name) === ""
				? $.model
				: $.evolve({
						phase: Phase.Creating({ name: $.model.name, region: $.model.region }),
						errorMessage: null,
					}).run(CreateFirstOrganization.make({ name: $.model.name, region: $.model.region }))
		},
		SucceededCreate: ($, { orgId }) => {
			const { phase } = $.model
			if (phase._tag !== "Creating") return $.model
			return $.evolve({
				name: phase.name,
				region: phase.region,
				phase: Phase.Created({ orgId, name: phase.name, region: phase.region, isOpening: true }),
			}).run(OpenFirstOrganization.make({ orgId, targetUrl: createdTargetOf(phase.region) }))
		},
		FailedCreate: ($, { message }) =>
			$.model.phase._tag !== "Creating"
				? $.model
				: $.evolve({
						phase: Phase.Idle(),
						errorMessage: failedOr(message, "Couldn't create your organization. Try again."),
					}),
		LoadedInvitations: ($, { invitations }) => $.evolve({ invitations, invitationsError: null }),
		FailedLoadInvitations: ($, { message }) =>
			$.evolve({ invitations: [], invitationsError: failedOr(message, "Clerk did not answer.") }),
		ClickedJoin: ($, { invitationId }) =>
			isBusy($.model.phase) || $.model.phase._tag === "Created"
				? $.model
				: $.evolve({ phase: Phase.Joining({ id: invitationId }), errorMessage: null }).run(
						AcceptUserInvitation.make({ invitationId }),
					),
		// An invited org may live in another region: the reload lands on its wrong-region notice.
		SucceededJoin: ($, { orgId }) =>
			$.model.phase._tag !== "Joining"
				? $.model
				: $.run(OpenFirstOrganization.make({ orgId, targetUrl: null })),
		// Accepted in another tab: the re-read drops the row, and the org shows up among the user's own.
		FailedJoin: ($, { message }) =>
			$.model.phase._tag !== "Joining"
				? $.model
				: $.evolve({
						phase: Phase.Idle(),
						errorMessage: failedOr(message, "Couldn't join that organization. Try again."),
					}).run(LoadUserInvitations.make()),
		ClickedOpen: ($, { orgId, targetUrl }) =>
			isBusy($.model.phase) || $.model.phase._tag === "Created"
				? $.model
				: $.evolve({ phase: Phase.Opening({ id: orgId }), errorMessage: null }).run(
						OpenFirstOrganization.make({ orgId, targetUrl }),
					),
		ClickedSignOut: ($) => $.run(SignOutOfClerk.make()),
		CompletedLeave: ($) => $.model,
		// A created org stays the one Create opens; anything else goes back to idle.
		FailedLeave: ($, { message }) =>
			$.evolve({
				phase:
					$.model.phase._tag === "Created" ? { ...$.model.phase, isOpening: false } : Phase.Idle(),
				errorMessage: message,
			}),
	},
	view: (h, model) =>
		CreateOrgView(
			h,
			model,
			h.props.email,
			h.props.memberships,
			h.props.showRegions ?? hasMultipleRegions,
		),
})

/** The screen with Clerk's invitations, the create API, the org switch and sign-out. */
export const CreateOrgPage = CreateOrgPageNoDeps.pipe(
	Component.provide([
		LoadUserInvitations.layer,
		CreateFirstOrganization.layer,
		AcceptUserInvitation.layer,
		OpenFirstOrganization.layer,
		SignOutOfClerk.layer,
	]),
)
