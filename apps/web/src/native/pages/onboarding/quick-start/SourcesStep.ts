// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Safesight's last onboarding step: connect the sources findings come from, then the Security hub.
 * Each source opens its own connect flow in a new tab, so this page waits.
 */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { PROVIDERS } from "../../../model/kit/providers"
import type { StepId } from "../../../model/onboarding/quick-start-state"
import { AppRoute } from "../../../../route/app-route"
import { hrefOf } from "../../../../route/routers"
import { StepLede } from "../../../kit/OnboardingParts"
import { QuickStartMessage } from "./messages"
import { STEP_BODY_CLASS, StepFooter } from "./Shell"
import { type Tool, ToolRow } from "./TeamStep"

type H = Html.H<QuickStartMessage>

type SourceId = "github" | "aws" | "gcp"

const SOURCES: ReadonlyArray<readonly [SourceId, string]> = [
	["github", "Repositories: code audit, dependencies, secrets and infrastructure as code."],
	["aws", "Cloud findings from AWS security services, and the CloudTrail audit log."],
	["gcp", "Security Command Center findings, and the Cloud Audit Logs."],
]

const toolOf = ([id, line]: readonly [SourceId, string]): Tool => ({
	icon: PROVIDERS[id].icon,
	name: PROVIDERS[id].name,
	line,
	action: "Connect",
	href: hrefOf(AppRoute.SourcesNew({ search: { integration: id } })),
})

/** `back`: the plan step, while the org has no plan yet. */
export const SourcesStep = (h: H, back: StepId | null) =>
	h.div.class(STEP_BODY_CLASS).children(
		VStack(h, { gap: "2.5" }).children(
			Heading(h, { level: 1, variant: "display" }).children("Connect your sources"),
			StepLede(h).children(
				"Findings start arriving as each source connects. The first repository scan runs as soon as GitHub is in.",
			),
		),
		// Wrapped, so the column's side padding lands outside the list's border, not inside it.
		h.div.children(
			DividedList(h, { as: "ul", className: "overflow-hidden bg-card" })
				.attr("aria-label", "Sources")
				.children(...Arr.map(SOURCES, (source) => ToolRow(h, toolOf(source)))),
		),
		StepFooter(
			h,
			[
				Button(h, { size: "lg" }, ["Go to findings", Icon(h, "ArrowRightIcon", { size: 16 })]).on(
					"click",
					QuickStartMessage.ClickedContinue({ step: "sources" }),
				),
			],
			back,
		),
	)
