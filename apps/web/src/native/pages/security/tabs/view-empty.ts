// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * No target yet: the on-ramp (Effect UI), as `page/security/tabs/view-empty`. Without a GitHub
 * installation it points at GitHub; with one, at Add target.
 */
import type { Html } from "@effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { GatedControl } from "../../../kit/GatedControl"
import { activeRepositoriesOf } from "./derive"
import { TabsMessage as Msg, type TabsView } from "./messages"

type H = Html.H<Msg>

const STEPS = [
	{ title: "Recon", body: "Maps entry points, trust boundaries and subsystems into a coverage ledger." },
	{ title: "Hunting waves", body: "One agent per unit. A critic adds missed units after each wave." },
	{ title: "Validation", body: "A different model tries to disprove each candidate finding." },
	{ title: "Verification", body: "Every surviving record is re-read and re-checked by a fresh verifier." },
	{ title: "Report", body: "Findings with evidence, exploit reasoning and fix guidance." },
] as const

export const AuditSteps = (h: H) =>
	Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "What one audit run does",
			action: Typography(h, { size: "xs", tone: "muted" }).children(
				"Runs stop at the org's monthly spend limit and report tokens and cost",
			),
		}),
		HStack(h, { align: "stretch", wrap: true, as: "ul", className: "gap-px bg-border" }).children(
			...Arr.map(STEPS, (step) =>
				VStack(h, { gap: "1.5", grow: true, as: "li", className: "min-w-44 bg-card px-4 py-4" })
					.key(step.title)
					.children(
						Typography(h, { size: "sm", weight: "medium" }).children(step.title),
						Typography(h, { size: "xs", tone: "muted" }).children(step.body),
					),
			),
		),
	)

export const EmptyOnRamp = (h: H, view: TabsView) => {
	const isConnected = activeRepositoriesOf(view.data).length > 0
	return Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "GithubIcon")),
			EmptyTitle(h).children(
				isConnected ? "Add a repository to audit" : "Connect a repository to audit",
			),
			EmptyDescription(h).children(
				"Maple maps the code into coverage units, audits each one, and has a second model try to disprove every finding before you see it.",
			),
		),
		EmptyContent(h).children(
			HStack(h, { gap: "2", justify: "center", wrap: true }).children(
				isConnected
					? GatedControl(h, view, "security_audit:run", (isDisabled) => {
							const button = Button(h, { isDisabled }, [Icon(h, "PlusIcon"), "Add target"])
							return isDisabled ? button : button.on("click", Msg.ClickedAddTarget())
						})
					: LinkButton(h, { href: hrefOf(AppRoute.Integrations({ search: {} })) }, [
							Icon(h, "GithubIcon"),
							"Connect GitHub",
						]),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Read-only access to the repositories you pick. Target code is never executed.",
			),
		),
	)
}
