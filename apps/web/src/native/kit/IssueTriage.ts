// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { IssueSeverity, WorkflowState } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import type { InvestigationSummary } from "../model/errors/kit/error-signal"
import { INVESTIGATION_STATUS } from "../model/kit/investigation-status"
import { isIssueSeverity, SEVERITY_FILL, SEVERITY_LABEL } from "../model/kit/issue-severity"
import { WORKFLOW_LABEL } from "../model/kit/issue-workflow"
import { IssueSeverityIcon } from "./AlertMarks"
import { WorkflowRingIcon } from "./WorkflowRing"

// An error issue's triage marks (Effect UI): the severity and status picker triggers and their
// read-only forms, as `page/errors/kit/pickers`; the severity dot, as `page/kit/issue-severity`;
// the investigation chip, as the Foldkit `page/errors/kit/state-chip` drew it.

/** A filled dot, or a hollow ring for "not set". */
export const SeverityDot = <M>(h: Html.H<M>, severity: IssueSeverity | null, className?: string) =>
	StatusDot(h, {
		tone: "custom",
		size: "lg",
		className: cn(
			severity === null ? "border border-foreground-subtle" : SEVERITY_FILL[severity],
			className,
		),
	})

/** A select option's severity dot, for a value that names a severity; nothing for "All". */
export const severityOptionDot = <M>(h: Html.H<M>, value: string) =>
	isIssueSeverity(value) ? SeverityDot(h, value) : undefined

const TRIGGER =
	"rounded-md hover:bg-surface-sunken active:bg-surface-sunken data-popup-open:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none"

/** Base UI's popover trigger attributes while closed; an open popover supplies its own. */
const CLOSED_TRIGGER = {
	"aria-expanded": "false",
	"aria-haspopup": "dialog",
	"data-base-ui-click-trigger": "",
	"data-slot": "popover-trigger",
	tabindex: "0",
} as const

const closedTrigger = (isOpen: boolean) => ({
	"aria-expanded": isOpen ? undefined : CLOSED_TRIGGER["aria-expanded"],
	"aria-haspopup": isOpen ? undefined : CLOSED_TRIGGER["aria-haspopup"],
	"data-base-ui-click-trigger": isOpen ? undefined : CLOSED_TRIGGER["data-base-ui-click-trigger"],
	"data-slot": isOpen ? undefined : CLOSED_TRIGGER["data-slot"],
	tabindex: isOpen ? undefined : CLOSED_TRIGGER.tabindex,
})

/** The severity lane's button; closed, chain `.on("click", message)`. */
export const SeverityPickerTrigger = <M>(
	h: Html.H<M>,
	value: IssueSeverity | null,
	options: Readonly<{ isOpen: boolean; className?: string | undefined }>,
) => {
	const label = value === null ? "Severity not set" : `Severity: ${SEVERITY_LABEL[value]}`
	return Pressable(h, {
		label: `${label}. Change severity`,
		className: cn(TRIGGER, "inline-flex size-6 items-center justify-center", options.className),
	})
		.attrs({
			...closedTrigger(options.isOpen),
			"data-picker": "severity",
			title: `${label} · click to change`,
		})
		.children(IssueSeverityIcon(h, value, 16))
}

/** The status lane's button; closed, chain `.on("click", message)`. */
export const StatePickerTrigger = <M>(
	h: Html.H<M>,
	current: WorkflowState,
	options: Readonly<{ isOpen: boolean; className?: string | undefined }>,
) =>
	Pressable(h, {
		className: cn(
			TRIGGER,
			"-ml-1.5 inline-flex h-6 max-w-full items-center gap-1.5 px-1.5 text-2xs whitespace-nowrap text-muted-foreground hover:text-foreground active:text-foreground data-popup-open:text-foreground",
			options.className,
		),
	})
		.attrs({
			...closedTrigger(options.isOpen),
			"data-picker": "state",
			title: `Status: ${WORKFLOW_LABEL[current]} · click to change`,
		})
		.children(
			WorkflowRingIcon(h, current, 12, "shrink-0"),
			Typography(h, { truncate: true }).children(WORKFLOW_LABEL[current]),
		)

/** The severity lane's mark for a viewer who cannot change it. */
export const SeverityReadout = <M>(h: Html.H<M>, value: IssueSeverity | null) =>
	HStack(h, { as: "span", justify: "center" })
		.attr("title", value === null ? "Severity not set" : `Severity: ${SEVERITY_LABEL[value]}`)
		.children(IssueSeverityIcon(h, value, 16))

/** The status lane's ring and label for a viewer who cannot change it. */
export const StateReadout = <M>(h: Html.H<M>, current: WorkflowState) =>
	HStack(h, {
		as: "span",
		gap: "1.5",
		shrink: true,
		className: typographyClass({ size: "2xs", tone: "muted" }),
	})
		.attr("title", `Status: ${WORKFLOW_LABEL[current]}`)
		.children(
			WorkflowRingIcon(h, current, 12, "shrink-0"),
			Typography(h, { truncate: true }).children(WORKFLOW_LABEL[current]),
		)

/** What each investigation state means, for the chip's tooltip. */
export const INVESTIGATION_DESCRIPTION = {
	investigating: "Maple's agent is looking into this error now.",
	diagnosed: "Maple's agent found a likely root cause.",
	inconclusive: "Maple's agent looked into this error but couldn't pin down a cause.",
	failed: "The investigation stopped before it reached an answer.",
	resolved: "The investigation is closed.",
} satisfies Record<InvestigationSummary["status"], string>

/** "Investigating" / "Diagnosed": a button that opens the investigation, never the row it sits in. */
export const InvestigationChip = <M>(
	h: Html.H<M>,
	investigation: InvestigationSummary,
	options: Readonly<{
		withConfidence?: boolean | undefined
		compact?: boolean | undefined
		className?: string | undefined
		onOpen: M
	}>,
) => {
	const look = INVESTIGATION_STATUS[investigation.status]
	const label = look.label
	const shownConfidence =
		(options.withConfidence ?? true) && investigation.confidence && investigation.status === "diagnosed"
			? investigation.confidence
			: null
	return TextLinkButton(h, {
		tone: "muted",
		weight: "medium",
		size: "2xs",
		className: cn(
			"max-w-full gap-1.5 rounded-sm whitespace-nowrap focus-visible:rounded-sm",
			options.className,
		),
	})
		.attrs({
			// The label can be hidden (compact), so the button is named here.
			"aria-label": `Open investigation: ${label}${shownConfidence === null ? "" : `, ${shownConfidence} confidence`}`,
			...tooltipTrigger(`${INVESTIGATION_DESCRIPTION[investigation.status]} Click to open it.`, {
				title: investigation.confidence ? `${label} · ${investigation.confidence} confidence` : label,
				icon: look.icon,
				tone: look.tone,
			}),
		})
		.on("click", options.onOpen, { preventDefault: "always" })
		.children(
			StatusDot(h, { tone: look.tone }),
			h.span
				.class(cn("truncate", options.compact === true && "hidden @5xl/page:inline"))
				.children(label),
			shownConfidence === null
				? null
				: Typography(h, { tone: "subtle" }).children("· ", shownConfidence),
		)
}
