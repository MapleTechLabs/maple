// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `VercelConfigure`, as `view-vercel-configure`: the one place the connection is configured
 * (connect, its settings, a new token), as steps in one dialog, and "Forward less from Vercel?"
 * beside it. Every primary button says what it does on Vercel, and when.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { VercelIntegrationStatus, VercelTeam } from "@maple/domain/http"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr, Option } from "effect"
import { draftProblem } from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import { VERCEL_CONFIGURE_DIALOG_ID } from "../../../../page/infra-integrations/vercel/integration/vercel"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import {
	FooterNote,
	isTokenValid,
	Refusal,
	HobbyWarning,
	SIGNALS,
	TokenFields,
} from "./vercel-configure-parts"
import { SettingsFields, TeamList } from "./vercel-configure-settings"
import { VercelCardMessage as Msg, type VercelConfigure, settingsChange } from "./vercel-model"

type H = Html.H<Msg>
type Status = VercelIntegrationStatus
type Close = <B>(button: B) => B

const ID = VERCEL_CONFIGURE_DIALOG_ID
const FORM_ID = "vercel-token-form"

const isBusy = (configure: VercelConfigure) => configure.isLookingUp || configure.isSaving

const Header = (h: H, title: string) =>
	DialogHeader(h, "dialog").children(
		DialogTitle(h, "dialog", ID, "flex items-center gap-3 pr-8 text-lg").children(
			HStack(h, {
				as: "span",
				justify: "center",
				className: "size-8 shrink-0 rounded-md border bg-surface-strong",
			}).children(Icon(h, "VercelIcon", { size: 16, className: "text-foreground" })),
			h.span.class("min-w-0").children(title),
		),
	)

const Body = (h: H, ...children: ReadonlyArray<View.Content<Msg>>) =>
	DialogPanel(h, "dialog", ID, { className: "flex flex-col gap-5" }).children(...children)

const Cancel = (h: H, configure: VercelConfigure, close: Close) => {
	const button = Button(h, { variant: "outline", isDisabled: isBusy(configure), slot: "dialog-close" }, [
		"Cancel",
	])
	return isBusy(configure) ? button : close(button)
}

const Back = (h: H, configure: VercelConfigure) => {
	const button = Button(h, { variant: "outline", isDisabled: isBusy(configure) }, ["Back"])
	return isBusy(configure) ? button : button.on("click", Msg.ClickedConfigureBack())
}

/** A primary button that sends `message` while enabled. */
const Primary = (
	h: H,
	options: Readonly<{ label: string; isDisabled: boolean; isLoading: boolean }>,
	message: Msg,
) => {
	const button = Button(h, { isDisabled: options.isDisabled, isLoading: options.isLoading }, [
		options.label,
	])
	return options.isDisabled ? button : button.on("click", message)
}

const TokenStage = (
	h: H,
	configure: VercelConfigure,
	close: Close,
	copy: Readonly<{ title: string; note: string; submit: string }>,
) => [
	Header(h, copy.title),
	Body(
		h,
		h.form
			.attr("id", FORM_ID)
			.on("submit", Msg.SubmittedToken(), { preventDefault: true })
			.children(TokenFields(h, configure)),
	),
	DialogFooter(h, "dialog").children(
		FooterNote(h, [copy.note]),
		Cancel(h, configure, close),
		Button(
			h,
			{
				type: "submit",
				isDisabled: !isTokenValid(configure.token.value),
				isLoading: isBusy(configure),
			},
			[copy.submit],
		).attr("form", FORM_ID),
	),
]

const TeamStage = (h: H, configure: VercelConfigure, teams: ReadonlyArray<VercelTeam>) => [
	Header(h, "Connect Vercel"),
	Body(
		h,
		TeamList(h, configure, teams),
		Refusal(h, "Vercel didn't list the team's projects", configure.error),
	),
	DialogFooter(h, "dialog").children(
		FooterNote(h, ["Nothing changes on Vercel until you connect."]),
		Back(h, configure),
		Primary(
			h,
			{ label: "Continue", isDisabled: configure.team === null, isLoading: configure.isLookingUp },
			Msg.SubmittedTeam(),
		),
	),
]

/** Connect: what to send on the picked team, then the drains are created. */
const ConnectSettingsStage = (h: H, configure: VercelConfigure, team: VercelTeam) => {
	const problem = draftProblem(configure.draft)
	const drains = Arr.filter(SIGNALS, (signal) => configure.draft[signal.flag]).length
	return [
		Header(h, `Connect ${team.name}`),
		Body(
			h,
			HobbyWarning(h, team),
			SettingsFields(h, configure, configure.projects ?? []),
			Refusal(h, "Vercel refused the drains", configure.error),
		),
		DialogFooter(h, "dialog").children(
			FooterNote(h, [problem ?? `Creates ${countLabel(drains, "drain")} on ${team.name} right away.`]),
			Back(h, configure),
			Primary(
				h,
				{ label: "Connect", isDisabled: problem !== null, isLoading: configure.isSaving },
				Msg.SubmittedConnect(),
			),
		),
	]
}

/** Configure: saving re-applies the drains on Vercel at once. */
const SettingsStage = (h: H, configure: VercelConfigure, status: Status, close: Close) => {
	const change = settingsChange(status, configure.draft)
	return [
		Header(h, `Configure ${status.team?.name ?? "Vercel"}`),
		Body(
			h,
			SettingsFields(h, configure, configure.projects ?? []),
			Refusal(h, "Vercel refused the change", configure.error),
		),
		DialogFooter(h, "dialog").children(
			FooterNote(h, [change.problem ?? "Saving updates the drains on Vercel immediately."]),
			Cancel(h, configure, close),
			Primary(
				h,
				{
					label: "Save and apply",
					isDisabled: !change.isChanged || change.problem !== null,
					isLoading: configure.isSaving && !configure.isConfirmOpen,
				},
				Msg.ClickedSave(),
			),
		),
	]
}

const stages = (h: H, configure: VercelConfigure, status: Status | null, close: Close) => {
	if (configure.target === "configure" && status !== null) return SettingsStage(h, configure, status, close)
	if (configure.target === "token")
		return TokenStage(h, configure, close, {
			title: `New token for ${status?.team?.name ?? "Vercel"}`,
			note: `Maple checks it can see ${status?.team?.name ?? "the team"} and re-applies the drains.`,
			submit: "Save token",
		})
	const team = Option.getOrUndefined(
		Arr.findFirst(configure.teams ?? [], (candidate) => candidate.id === configure.team),
	)
	if (configure.projects !== null && team !== undefined) return ConnectSettingsStage(h, configure, team)
	if (configure.teams !== null && configure.teams.length > 1)
		return TeamStage(h, configure, configure.teams)
	return TokenStage(h, configure, close, {
		title: "Connect Vercel",
		note: "Maple lists the token's teams and projects. Nothing is created yet.",
		submit: "Continue",
	})
}

/** "Forward less from Vercel?": what saving stops, confirmed before it acts. */
const ForwardLessConfirm = (h: H, configure: VercelConfigure, status: Status) =>
	ConfirmDialog(h, {
		id: "vercel-configure-confirm",
		open: configure.isConfirmOpen,
		onClose: Msg.ClosedConfirm(),
		isNested: true,
		title: "Forward less from Vercel?",
		description: "This takes effect on Vercel as soon as you confirm.",
		confirmLabel: "Apply",
		onConfirm: Msg.ConfirmedSave(),
		isPending: configure.isSaving,
		children: [
			VStack(h, { as: "ul", gap: "1", className: "list-disc pb-3 pl-5 text-sm" }).children(
				...Arr.map(settingsChange(status, configure.draft).stops, (stop) =>
					h.li.key(stop).children(stop),
				),
			),
		],
	})

/** The dialog every step renders in, open while `configure` is; the confirmation sits beside it. */
export const VercelConfigureDialogs = (
	h: H,
	model: Readonly<{ configure: VercelConfigure | null }>,
	statusSlot: Keyed<Status, LoadFailure>,
) => {
	const configure = model.configure
	const status = successOf(statusSlot.data) ?? null
	return [
		Dialog(h, {
			key: ID,
			props: { id: ID, kind: "dialog", open: configure !== null, hasTrigger: false },
			onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedConfigure() : undefined),
			view: (dialog) =>
				(configure === null
					? null
					: DialogPortal(h, dialog, {
							hasDescription: false,
							className: "sm:max-w-xl",
							nestedDialogs: configure.isConfirmOpen ? 1 : 0,
						})?.children(...stages(h, configure, status, (button) => dialog.close(button)))) ??
				h.text(""),
		}),
		configure !== null &&
			configure.target === "configure" &&
			status !== null &&
			ForwardLessConfirm(h, configure, status),
	]
}
