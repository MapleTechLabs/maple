/**
 * The team step (the tools Maple plugs into, then teammates; every part optional) and its preview of
 * where Maple shows up. As `page/onboarding/quick-start-team-view`.
 */
import type { Html } from "effect/ui/html"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import type { StepId } from "../model/quick-start-state"
import { isAlreadyInvited, type Team } from "../model/quick-start-team"
import { AppRoute } from "../../../route/app-route"
import { hrefOf } from "../../../route/routers"
import { QuickStartMessage } from "./messages"
import type { SetupEmail } from "./model"
import { NoteRow, SetupEmailButton, SetupEmailText, SetupLinkButton } from "./SetupEmail"
import { STEP_BODY_CLASS } from "./Shell"
import { PreviewHeadline, PreviewLabel, STEP_FOOTER_LAYOUT, StepLede } from "../../../kit/OnboardingParts"

type H = Html.H<QuickStartMessage>

const InvitedList = (h: H, invited: ReadonlyArray<string>) =>
	h.ul.attrs({ "aria-label": "Pending invitations", class: "space-y-2" }).children(
		...Arr.map(invited, (address) =>
			HStack(h, { gap: "2", align: "center", as: "li", className: "text-xs" })
				.key(address)
				.children(
					Icon(h, "CircleCheckIcon", { size: 14, className: "shrink-0 text-primary" }),
					h.span.class("min-w-0 break-all").children(address),
					h.span.class("ml-auto text-muted-foreground").children("Invited"),
				),
		),
	)

type Tool = Readonly<{ icon: IconName; name: string; line: string; action: string; href: string }>

/** Where Maple shows up besides the dashboard; each opens its own setup page in a new tab. */
const TOOLS: ReadonlyArray<Tool> = [
	{
		icon: "GithubIcon",
		name: "GitHub",
		line: "Deploy markers on every chart, and reviews of pull requests against production traces.",
		action: "Connect",
		href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })),
	},
	{
		icon: "SlackIcon",
		name: "Slack",
		line: "Alerts and incident updates in a channel, with the trace one click away.",
		action: "Add to Slack",
		href: hrefOf(AppRoute.Integrations({ search: { integration: "chat-slack" } })),
	},
	{
		icon: "ClaudeIcon",
		name: "Maple in your editor",
		line: "Ask Claude, Codex or Cursor about production while you code.",
		action: "Set up",
		href: hrefOf(AppRoute.Mcp()),
	},
]

const ToolRow = (h: H, tool: Tool) =>
	HStack(h, { align: "center", wrap: true, as: "li", className: "gap-x-3.5 gap-y-3 px-4 py-4" }).children(
		HStack(h, {
			align: "center",
			justify: "center",
			as: "span",
			className: "size-10 shrink-0 rounded-md border border-border",
		})
			.attr("aria-hidden", "true")
			.children(Icon(h, tool.icon, { size: 20 })),
		VStack(h, { gap: "1", shrink: true, grow: true, className: "basis-48" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children(tool.name),
			Typography(h, { size: "xs", tone: "muted", className: "leading-snug" }).children(tool.line),
		),
		LinkButton(h, { href: tool.href, variant: "outline", size: "sm", className: "max-sm:ml-13.5" }, [
			tool.action,
			Icon(h, "ExternalLinkIcon", { size: 12 }),
		]).attrs({
			target: "_blank",
			rel: "noopener",
			"aria-label": `${tool.action}: ${tool.name} (opens a new tab)`,
		}),
	)

const InviteForm = (h: H, team: Team, isBusy: boolean) =>
	h.form
		.class("space-y-3")
		.on("submit", QuickStartMessage.SubmittedInvite())
		.children(
			Label(h).attr("for", "onboarding-teammate-email").children("Invite a teammate"),
			HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
				Input(h, {
					id: "onboarding-teammate-email",
					type: "email",
					className: "min-w-56 flex-1",
					isDisabled: !team.canManage || isBusy,
				})
					.attrs({
						autocomplete: "email",
						placeholder: "teammate@company.com",
						required: "",
						"aria-describedby": "onboarding-invite-help",
					})
					.value(team.email)
					.on("input", ({ value }) => QuickStartMessage.ChangedTeammateEmail({ value })),
				Button(
					h,
					{
						type: "submit",
						variant: "outline",
						isLoading: team.pending === "invite",
						isDisabled:
							!team.canManage ||
							isBusy ||
							Str.trim(team.email) === "" ||
							isAlreadyInvited(team),
					},
					["Send invitation"],
				),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" })
				.attr("id", "onboarding-invite-help")
				.children(
					isAlreadyInvited(team)
						? "This teammate already has a pending invitation."
						: "They get an email invitation to join as a member.",
				),
		)

const TeamSection = (h: H, team: Team, isBusy: boolean) =>
	VStack(h, { gap: "4" }).children(
		team.unavailableReason !== null &&
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(team.unavailableReason),
		InviteForm(h, team, isBusy),
		team.invited.length > 0 && InvitedList(h, team.invited),
		h.div.attrs({ "aria-live": "polite", "aria-atomic": "true", class: "min-h-5 text-xs" }).children(
			Typography(h, {
				as: "p",
				tone: team.feedback?.isError === true ? "error" : "muted",
			}).children(team.feedback === null ? null : team.feedback.message),
		),
	)

/** The tools Maple plugs into, then teammates. Every part is optional. `setupEmail` is set after a deferral. */
export const TeamStep = (
	h: H,
	team: Team,
	orgName: string,
	backTo: StepId,
	setupEmail: SetupEmail | null,
	setupLink: string,
) => {
	const isBusy = team.pending !== null
	return VStack(h, { grow: true, className: STEP_BODY_CLASS }).children(
		VStack(h, { gap: "2.5" }).children(
			Heading(h, { level: 1, variant: "display" }).children("Bring in your team and tools"),
			StepLede(h).children("Maple shows up where you already work. Every one of these is optional."),
		),
		setupEmail !== null &&
			h.div.children(
				NoteRow(h).children(
					SetupEmailText(
						h,
						setupEmail,
						"Nothing is connected yet. We can email you the setup link and the prompt for your coding agent.",
					),
					SetupEmailButton(h, setupEmail, "team_step"),
					SetupLinkButton(h, setupLink),
				),
			),
		// Wrapped, so the column's side padding lands outside the list's border, not inside it.
		h.div.children(
			DividedList(h, { as: "ul", className: "overflow-hidden bg-card" })
				.attr("aria-label", "Tools")
				.children(...Arr.map(TOOLS, (tool) => ToolRow(h, tool))),
		),
		team.isLoaded
			? TeamSection(h, team, isBusy)
			: h.output.class(typographyClass({ size: "sm", tone: "muted" })).children("Loading your team…"),
		ActionBar(h, {
			label: "Step actions",
			as: "footer",
			className: STEP_FOOTER_LAYOUT,
			leading: [
				Button(h, { variant: "ghost", isDisabled: isBusy }, [Icon(h, "ArrowLeftIcon"), "Back"]).on(
					"click",
					QuickStartMessage.ClickedBack({ to: backTo }),
				),
			],
			actions: [
				Button(h, { size: "lg", isDisabled: isBusy }, [
					Typography(h, { truncate: true, className: "max-w-64" }).children(`Go to ${orgName}`),
					Icon(h, "ArrowRightIcon", { size: 16 }),
				]).on("click", QuickStartMessage.ClickedContinue({ step: "team" })),
			],
		}),
	)
}

type Surface = Readonly<{ icon: IconName; where: string; title: string; body: string }>

/** Illustrations of what each tool looks like once connected; none of it is the org's data. */
const SURFACES: ReadonlyArray<Surface> = [
	{
		icon: "SlackIcon",
		where: "#alerts",
		title: "checkout-api p95 latency is 1.2s, over 800ms",
		body: "Started 4 min after deploy 3f9a1c2. Slowest span: db.query orders.",
	},
	{
		icon: "GithubIcon",
		where: "Pull request review",
		title: "maple reviewed this pull request",
		body: "getOrders runs 14k times an hour in production. This change removes an N+1 that accounts for 61% of its time.",
	},
	{
		icon: "ClaudeIcon",
		where: "Claude Code",
		title: "> why did signups drop this morning?",
		body: "POST /signup started returning 502 at 09:12. 214 errors, all one issue: TimeoutError in sendWelcomeEmail.",
	},
]

/** Where Maple shows up, as examples. */
export const TeamPreview = (h: H) =>
	VStack(h, { className: "gap-3.5" }).children(
		VStack(h, { gap: "1", className: "mb-1" }).children(
			Eyebrow(h, { variant: "label" }, ["Where Maple shows up"]),
			PreviewHeadline(h).children("Right where the work happens"),
		),
		...Arr.map(SURFACES, (surface) =>
			VStack(h, {
				gap: "2.5",
				className: "rounded-md border border-border bg-background p-3.5",
			}).children(
				HStack(h, {
					gap: "2",
					align: "center",
					className: typographyClass({ size: "xs", tone: "muted" }),
				}).children(Icon(h, surface.icon, { size: 14 }), surface.where),
				PreviewLabel(h).children(surface.title),
				Typography(h, { size: "xs", tone: "muted", className: "leading-snug" }).children(
					surface.body,
				),
			),
		),
		Typography(h, { size: "2xs", tone: "muted" }).children("Examples of what each one looks like."),
	)
