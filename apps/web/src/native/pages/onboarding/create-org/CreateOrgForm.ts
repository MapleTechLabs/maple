// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/org-required`'s header and form: the name, the region, and the orgs the user could open instead. */
import type { Html } from "@effect/ui/html"
import { MapleRegion } from "@maple/domain/organization-regions"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { REGION_CARDS } from "../../../../page/onboarding/quick-start-region-view"
import type { ClerkOrganization, UserInvitation } from "../../../../platform/clerk"
import { switchTargetOf } from "../../../../shell/clerk-org-switcher"
import { OptionCard } from "../../../kit/OptionCard"
import { RegionFlag } from "../../../kit/RegionFlag"
import { CreateOrgMessage, type CreateOrgModel, isBusy, isOrgFixed } from "./messages"

type H = Html.H<CreateOrgMessage>

/** The name as typed, or what an untitled org is called until it has one. */
export const nameOf = (name: string): string => Str.trim(name) || "your organization"

/** The org's initial, as its avatar tile and the preview's switcher show it. */
export const initialOf = (name: string): string => Str.toUpperCase(Str.takeLeft(1)(nameOf(name)))

export const Header = (h: H, email: string | null) =>
	HStack(h, { gap: "4", justify: "between" }).children(
		HStack(h, { gap: "2", align: "center", className: "text-foreground" }).children(
			Icon(h, "MapleMark", { size: 20, className: "text-brand-maple" }).attr("aria-hidden", "true"),
			h.span.class("font-display text-lg font-semibold tracking-tight").children("maple"),
		),
		HStack(h, { gap: "3", align: "center", shrink: true, className: "text-xs" }).children(
			email !== null && Typography(h, { tone: "muted", truncate: true }).children(email),
			TextLinkButton(h, { tone: "foreground", className: "shrink-0 underline-offset-4" })
				.on("click", CreateOrgMessage.ClickedSignOut())
				.children("Sign out"),
		),
	)

const NameField = (h: H, model: CreateOrgModel) =>
	VStack(h, { gap: "2.5" }).children(
		Label(h, { className: "text-sm sm:text-sm" })
			.attr("for", "org-required-name")
			.children("What should we call it?"),
		HStack(h, { gap: "3" }).children(
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className:
					"size-12 shrink-0 rounded-lg border border-border bg-surface-strong font-display text-xl font-semibold text-foreground",
			})
				.attr("aria-hidden", "true")
				.children(initialOf(model.name)),
			Input(h, {
				id: "org-required-name",
				size: "lg",
				className: "flex-1",
				controlClassName: "h-12 leading-12 text-base sm:h-12 sm:leading-12 sm:text-base",
				isDisabled: isOrgFixed(model.phase),
			})
				.attrs({
					maxlength: "100",
					placeholder: "Organization name",
					required: "",
					autocomplete: "organization",
				})
				.value(model.name)
				.on("input", ({ value }) => CreateOrgMessage.ChangedName({ value })),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			model.suggestedFrom === null
				? "You can rename it whenever you like."
				: `We guessed from ${model.suggestedFrom}. Rename it whenever you like.`,
		),
	)

const RegionField = (h: H, model: CreateOrgModel) =>
	h.fieldset.class("flex min-w-0 flex-col gap-2.5").children(
		h.legend.class("mb-2.5 text-sm font-medium").children("Where should your data live?"),
		Grid(h, { sm: 2, gap: "3" }).children(
			Arr.map(MapleRegion.literals, (region) =>
				OptionCard(h, {
					type: "radio",
					name: "org-required-region",
					layout: "stacked",
					isChecked: model.region === region,
					isDisabled: isOrgFixed(model.phase),
					onChange: CreateOrgMessage.PickedRegion({ region }),
					label: REGION_CARDS[region].name,
					title: REGION_CARDS[region].name,
					description: REGION_CARDS[region].residency,
					media: RegionFlag(h, region, "h-7 w-[42px]"),
				}),
			),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Pick once: the region can't be changed later.",
		),
	)

type OrgRowOptions = Readonly<{
	name: string
	imageUrl: string
	lead: string
	action: string
	actionLabel: string
	isLoading: boolean
	isDisabled: boolean
	onClick: CreateOrgMessage
}>

/** An org the user can go to instead of creating one: an invitation, or one they already belong to. */
const OrgRow = (h: H, options: OrgRowOptions) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "rounded-md border border-dashed border-input p-3",
	}).children(
		options.imageUrl === ""
			? HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className: "size-7 shrink-0 rounded-md bg-muted text-xs font-semibold",
				})
					.attr("aria-hidden", "true")
					.children(initialOf(options.name))
			: h.img.attrs({
					src: options.imageUrl,
					alt: "",
					class: "size-7 shrink-0 rounded-md object-cover",
				}),
		h.span
			.class("min-w-0 flex-1 text-sm leading-snug text-muted-foreground line-clamp-2")
			.children(
				options.lead,
				" ",
				Typography(h, { tone: "foreground", weight: "medium" }).children(options.name),
			),
		Button(
			h,
			{
				variant: "ghost-primary",
				size: "sm",
				isLoading: options.isLoading,
				isDisabled: options.isDisabled,
			},
			[options.action],
		)
			.attr("aria-label", options.actionLabel)
			.on("click", options.onClick),
	)

const joiningId = (model: CreateOrgModel) => (model.phase._tag === "Joining" ? model.phase.id : null)
const openingId = (model: CreateOrgModel) => (model.phase._tag === "Opening" ? model.phase.id : null)

/** Another org's row waits while anything is out, and once this page has made its own org. */
const isRowBlocked = (model: CreateOrgModel) => isBusy(model.phase) || model.phase._tag === "Created"

const InvitationRow = (h: H, model: CreateOrgModel, invitation: UserInvitation) =>
	OrgRow(h, {
		name: invitation.orgName,
		imageUrl: invitation.imageUrl,
		lead: "You're invited to",
		action: "Join instead",
		actionLabel: `Join ${invitation.orgName}`,
		isLoading: joiningId(model) === invitation.id,
		isDisabled: isRowBlocked(model) && joiningId(model) !== invitation.id,
		onClick: CreateOrgMessage.ClickedJoin({ invitationId: invitation.id }),
	})

const MembershipRow = (h: H, model: CreateOrgModel, organization: ClerkOrganization) =>
	OrgRow(h, {
		name: organization.name,
		imageUrl: organization.imageUrl,
		lead: "You're a member of",
		action: "Open",
		actionLabel: `Open ${organization.name}`,
		isLoading: openingId(model) === organization.id,
		isDisabled: isRowBlocked(model) && openingId(model) !== organization.id,
		onClick: CreateOrgMessage.ClickedOpen({
			orgId: organization.id,
			targetUrl: switchTargetOf(organization),
		}),
	})

export const Form = (
	h: H,
	model: CreateOrgModel,
	memberships: ReadonlyArray<ClerkOrganization>,
	showRegions: boolean,
) =>
	h.form
		.attrs({ class: "flex flex-col gap-8", "aria-label": "Create your organization" })
		.on("submit", CreateOrgMessage.SubmittedCreate())
		.children(
			NameField(h, model),
			showRegions && RegionField(h, model),
			VStack(h, { gap: "3" }).children(
				model.errorMessage !== null &&
					h.p
						.attrs({ role: "alert", class: cn("text-xs", TONE_TEXT.crit) })
						.children(model.errorMessage),
				Button(
					h,
					{
						type: "submit",
						size: "lg",
						className: "h-12 w-full",
						isProminent: true,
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
						Icon(h, "ArrowRightIcon", { size: 16 }),
					],
				),
				Arr.map(memberships, (organization) => MembershipRow(h, model, organization)),
				Arr.map(model.invitations ?? [], (invitation) => InvitationRow(h, model, invitation)),
				model.invitationsError !== null &&
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						`Couldn't check whether anyone invited you: ${model.invitationsError}`,
					),
			),
		)
