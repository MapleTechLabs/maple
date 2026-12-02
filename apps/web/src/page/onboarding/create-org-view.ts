import { MapleRegion } from "@maple/domain/organization-regions"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { label } from "@maple/views/ui/label"
import { hasMultipleRegions } from "../../platform/region"
import type { ClerkOrganization, UserInvitation } from "../../platform/clerk"
import { switchTargetOf } from "../../shell/clerk-org-switcher"
import { button } from "@maple/views/ui/button"
import { heading } from "@maple/views/ui/heading"
import { textLink } from "@maple/views/ui/text-link"
import { icon, type IconName } from "@maple/views/ui/icon"
import { input } from "@maple/views/ui/input"
import { isBusy, isOrgFixed, Message, type Model, MountDitherField } from "./create-org"
import { optionCard } from "./option-card"
import { REGION_CARDS } from "./quick-start-region-view"
import { regionFlag } from "./region-flag"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { grid } from "@maple/views/ui/grid"
import { layer } from "@maple/views/ui/layer"
import { Array as Arr, String as Str } from "effect"

// The `/org-required` screen: the form on the left, a preview of the workspace being made on the right.

type H = HtmlBuilder<Message>

/** The name as typed, or what an untitled org is called until it has one. */
const nameOf = (name: string): string => Str.trim(name) || "your organization"

/** The org's initial, as its avatar tile and the preview's switcher show it. */
const initialOf = (name: string): string => Str.toUpperCase(Str.takeLeft(1)(nameOf(name)))

const header = (h: H, email: string | null): Html =>
	hstack(h, { gap: "4", justify: "between" }, [
		hstack(h, { gap: "2", align: "center", className: "text-foreground" }, [
			icon(h, "MapleMark", {
				size: 20,
				className: "text-brand-maple",
				attributes: [h.AriaHidden(true)],
			}),
			h.span([h.Class("font-display text-lg font-semibold tracking-tight")], ["maple"]),
		]),
		hstack(h, { gap: "3", align: "center", shrink: true, className: "text-xs" }, [
			...(email === null ? [] : [typography(h, { tone: "muted", truncate: true }, [email])]),
			textLink(
				h,
				{
					tone: "foreground",
					className: "shrink-0 underline-offset-4",
					onClick: Message.ClickedSignOut(),
				},
				["Sign out"],
			),
		]),
	])

const nameField = (h: H, model: Model): Html =>
	vstack(h, { gap: "2.5" }, [
		label(h, { className: "text-sm sm:text-sm", attributes: [h.For("org-required-name")] }, [
			"What should we call it?",
		]),
		hstack(h, { gap: "3" }, [
			hstack(
				h,
				{
					align: "center",
					justify: "center",
					as: "span",
					className:
						"size-12 shrink-0 rounded-lg border border-border bg-surface-strong font-display text-xl font-semibold text-foreground",
					attributes: [h.AriaHidden(true)],
				},
				[initialOf(model.name)],
			),
			input(h, {
				id: "org-required-name",
				size: "lg",
				className: "flex-1",
				controlClassName: "h-12 leading-12 text-base sm:h-12 sm:leading-12 sm:text-base",
				isDisabled: isOrgFixed(model.phase),
				attributes: [
					h.Maxlength(100),
					h.Placeholder("Organization name"),
					h.Required(true),
					h.Autocomplete("organization"),
					h.Value(model.name),
					h.OnInput((value) => Message.ChangedName({ value })),
				],
			}),
		]),
		typography(h, { size: "xs", tone: "muted", as: "p" }, [
			model.suggestedFrom === null
				? "You can rename it whenever you like."
				: `We guessed from ${model.suggestedFrom}. Rename it whenever you like.`,
		]),
	])

const regionField = (h: H, model: Model): Html =>
	h.fieldset(
		[h.Class("flex min-w-0 flex-col gap-2.5")],
		[
			h.legend([h.Class("mb-2.5 text-sm font-medium")], ["Where should your data live?"]),
			grid(
				h,
				{ sm: 2, gap: "3" },
				Arr.map(MapleRegion.literals, (region) =>
					optionCard(h, {
						type: "radio",
						name: "org-required-region",
						layout: "stacked",
						isChecked: model.region === region,
						isDisabled: isOrgFixed(model.phase),
						onChange: Message.PickedRegion({ region }),
						label: REGION_CARDS[region].name,
						title: REGION_CARDS[region].name,
						description: REGION_CARDS[region].residency,
						media: regionFlag(h, region, "h-7 w-[42px]"),
					}),
				),
			),
			typography(h, { size: "xs", tone: "muted", as: "p" }, [
				"Pick once: the region can't be changed later.",
			]),
		],
	)

type OrgRowOptions = Readonly<{
	name: string
	imageUrl: string
	lead: string
	action: string
	actionLabel: string
	isLoading: boolean
	isDisabled: boolean
	onClick: Message
}>

/** An org the user can go to instead of creating one: an invitation, or one they already belong to. */
const orgRow = (h: H, options: OrgRowOptions): Html =>
	hstack(h, { gap: "3", align: "center", className: "rounded-md border border-dashed border-input p-3" }, [
		options.imageUrl === ""
			? hstack(
					h,
					{
						align: "center",
						justify: "center",
						as: "span",
						className: "size-7 shrink-0 rounded-md bg-muted text-xs font-semibold",
						attributes: [h.AriaHidden(true)],
					},
					[initialOf(options.name)],
				)
			: h.img([h.Src(options.imageUrl), h.Alt(""), h.Class("size-7 shrink-0 rounded-md object-cover")]),
		h.span(
			[h.Class("min-w-0 flex-1 text-sm leading-snug text-muted-foreground line-clamp-2")],
			[options.lead, " ", typography(h, { tone: "foreground", weight: "medium" }, [options.name])],
		),
		button(
			h,
			{
				variant: "ghost-primary",
				size: "sm",
				isLoading: options.isLoading,
				isDisabled: options.isDisabled,
				attributes: [h.OnClick(options.onClick), h.AriaLabel(options.actionLabel)],
			},
			[options.action],
		),
	])

const joiningId = (model: Model): string | null => (model.phase._tag === "Joining" ? model.phase.id : null)
const openingId = (model: Model): string | null => (model.phase._tag === "Opening" ? model.phase.id : null)

/** Another org's row waits while anything is out, and once this page has made its own org. */
const isRowBlocked = (model: Model): boolean => isBusy(model.phase) || model.phase._tag === "Created"

const invitationRow = (h: H, model: Model, invitation: UserInvitation): Html =>
	orgRow(h, {
		name: invitation.orgName,
		imageUrl: invitation.imageUrl,
		lead: "You're invited to",
		action: "Join instead",
		actionLabel: `Join ${invitation.orgName}`,
		isLoading: joiningId(model) === invitation.id,
		isDisabled: isRowBlocked(model) && joiningId(model) !== invitation.id,
		onClick: Message.ClickedJoin({ invitationId: invitation.id }),
	})

const membershipRow = (h: H, model: Model, organization: ClerkOrganization): Html =>
	orgRow(h, {
		name: organization.name,
		imageUrl: organization.imageUrl,
		lead: "You're a member of",
		action: "Open",
		actionLabel: `Open ${organization.name}`,
		isLoading: openingId(model) === organization.id,
		isDisabled: isRowBlocked(model) && openingId(model) !== organization.id,
		onClick: Message.ClickedOpen({ orgId: organization.id, targetUrl: switchTargetOf(organization) }),
	})

const form = (
	h: H,
	model: Model,
	memberships: ReadonlyArray<ClerkOrganization>,
	showRegions: boolean,
): Html =>
	h.form(
		[
			h.Class("flex flex-col gap-8"),
			h.AriaLabel("Create your organization"),
			h.OnSubmit(Message.SubmittedCreate()),
		],
		[
			nameField(h, model),
			...(showRegions ? [regionField(h, model)] : []),
			vstack(h, { gap: "3" }, [
				...(model.errorMessage === null
					? []
					: [h.p([h.Role("alert"), h.Class(cn("text-xs", TONE_TEXT.crit))], [model.errorMessage])]),
				button(
					h,
					{
						type: "submit",
						size: "lg",
						className: "h-12 w-full text-title font-semibold",
						isLoading:
							model.phase._tag === "Creating" ||
							(model.phase._tag === "Created" && model.phase.isOpening),
						isDisabled:
							Str.trim(model.name) === "" ||
							model.phase._tag === "Joining" ||
							model.phase._tag === "Opening",
					},
					[
						`${model.phase._tag === "Created" ? "Open" : "Create"} ${nameOf(model.name)}`,
						icon(h, "ArrowRightIcon", { size: 16 }),
					],
				),
				...Arr.map(memberships, (organization) => membershipRow(h, model, organization)),
				...Arr.map(model.invitations ?? [], (invitation) => invitationRow(h, model, invitation)),
				...(model.invitationsError === null
					? []
					: [
							typography(h, { size: "xs", tone: "muted", as: "p" }, [
								`Couldn't check whether anyone invited you: ${model.invitationsError}`,
							]),
						]),
			]),
		],
	)

const NAV: ReadonlyArray<readonly [IconName, string]> = [
	["HouseIcon", "Overview"],
	["NetworkNodesIcon", "Services"],
	["PulseIcon", "Traces"],
	["FileIcon", "Logs"],
	["ChartLineIcon", "Metrics"],
	["BellIcon", "Alerts"],
]

/** A small, static copy of the dashboard the org will open on, its name and region as typed so far. */
const workspacePreview = (h: H, model: Model, showRegions: boolean): Html =>
	vstack(
		h,
		{
			gap: "5",
			align: "center",
			className: "relative w-full max-w-[640px]",
			attributes: [h.AriaHidden(true)],
		},
		[
			typography(h, { size: "xs", tone: "muted" }, ["A peek at your new workspace"]),
			h.div(
				[h.Class("w-full overflow-hidden rounded-md border border-border bg-background")],
				[
					hstack(h, { align: "stretch", className: "h-[420px]" }, [
						vstack(
							h,
							{
								gap: "4",
								className: "w-52 shrink-0 border-r border-sidebar-border bg-sidebar p-3",
							},
							[
								hstack(
									h,
									{
										gap: "2",
										align: "center",
										className: "rounded-md border border-border bg-sidebar-accent p-1.5",
									},
									[
										hstack(
											h,
											{
												align: "center",
												justify: "center",
												as: "span",
												className:
													"size-6 shrink-0 rounded-sm border border-border bg-surface-strong text-xs font-semibold text-foreground",
											},
											[initialOf(model.name)],
										),
										h.span(
											[h.Class("min-w-0 flex-1 truncate text-ui font-medium")],
											[nameOf(model.name)],
										),
										...(showRegions
											? [regionFlag(h, model.region, "h-2.5 w-[15px]")]
											: []),
									],
								),
								vstack(
									h,
									{ gap: "0.5" },
									Arr.map(NAV, ([iconName, label], index) =>
										h.div(
											[
												h.Class(
													cn(
														"flex h-7 items-center gap-2 rounded-md px-2 text-xs",
														index === 0
															? "bg-sidebar-accent text-foreground"
															: "text-muted-foreground",
													),
												),
											],
											[icon(h, iconName, { size: 14 }), label],
										),
									),
								),
							],
						),
						vstack(h, { gap: "4", grow: true, className: "p-5" }, [
							h.span(
								[h.Class("font-display text-title font-semibold")],
								[`Welcome to ${nameOf(model.name)}`],
							),
							vstack(
								h,
								{
									gap: "2.5",
									align: "center",
									justify: "center",
									grow: true,
									className: "rounded-md border border-dashed border-input",
								},
								[
									typography(h, { tone: "muted" }, [
										icon(h, "FrameworkOpenTelemetryIcon", { size: 28 }),
									]),
									h.span([h.Class("text-ui font-medium")], ["Waiting for your first span"]),
									typography(h, { size: "xs", tone: "muted" }, [
										"Connect a service and it shows up here.",
									]),
								],
							),
						]),
					]),
				],
			),
		],
	)

export const view = (
	h: H,
	model: Model,
	email: string | null,
	memberships: ReadonlyArray<ClerkOrganization>,
	/** Region cards and the preview's flag, on a deployment with more than one region. */
	showRegions: boolean = hasMultipleRegions,
): Html =>
	h.main(
		// One screen high: the form column scrolls under its fixed header, the preview stays put.
		[h.Class("flex h-dvh overflow-hidden bg-background text-foreground")],
		[
			vstack(h, { className: "h-dvh w-full shrink-0 xl:w-[760px]" }, [
				h.div([h.Class("shrink-0 px-6 py-5 sm:px-12 lg:px-16")], [header(h, email)]),
				h.div(
					[
						h.Class(
							"min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-10 sm:px-12 lg:px-16",
						),
					],
					[
						vstack(h, { className: "max-w-lg gap-10 pt-4" }, [
							vstack(h, { gap: "3" }, [
								typography(h, { size: "sm", tone: "muted", as: "p" }, ["Welcome to Maple"]),
								heading(h, { level: 1, variant: "display" }, ["Give your team a home"]),
								h.p(
									[h.Class("max-w-md text-title leading-relaxed text-muted-foreground")],
									["Your traces, logs, dashboards and alerts live in one organization."],
								),
							]),
							form(h, model, memberships, showRegions),
						]),
					],
				),
			]),
			h.div(
				[h.Class("relative hidden h-dvh flex-1 border-l border-border bg-sidebar xl:block")],
				[
					layer(h, { clip: true }, [
						h.canvas(
							[
								h.Class("absolute left-0 top-0 size-full"),
								h.DataAttribute("reach", "0.55"),
								h.OnMount(MountDitherField()),
							],
							[],
						),
					]),
					vstack(h, { className: "absolute inset-0 overflow-y-auto p-14" }, [
						hstack(
							h,
							{ align: "stretch", justify: "center", className: "m-auto w-full max-w-[640px]" },
							[workspacePreview(h, model, showRegions)],
						),
					]),
				],
			),
		],
	)
