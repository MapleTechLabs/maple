import {
	type ErrorIssueDocument,
	type ErrorIssueEventDocument,
	type ErrorIssueVerificationDocument,
	verificationVerdictAutoCloses,
	type WorkflowState,
} from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { formatRatePerHour } from "@maple/ui/lib/format"
import { formatRelativeShort, toEpochMs } from "@maple/ui/lib/time-format"
import { AppRoute, hrefOf } from "../../route"
import { type BadgeBaseOptions } from "@maple/views/kit/display.helpers"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"

type Status = ErrorIssueVerificationDocument["status"]
/** Where nobody is left to close the issue. */
const CLOSED_STATES: ReadonlyArray<WorkflowState> = ["done", "cancelled", "wontfix"]

/** In-flight checks read `live`, like a running investigation. */
const STATUS_VARIANT = {
	waiting: "live",
	running: "live",
	verified: "ok",
	not_fixed: "crit",
	inconclusive: "warn",
	abandoned: "muted",
} as const satisfies Record<Status, BadgeBaseOptions["variant"]>

const STATUS_LABEL = {
	waiting: "Watching",
	running: "Checking",
	verified: "Fix holds",
	not_fixed: "Still broken",
	inconclusive: "Inconclusive",
	abandoned: "Stopped",
} satisfies Record<Status, string>

const headline = (verification: ErrorIssueVerificationDocument, nowMs: number): string => {
	switch (verification.status) {
		case "waiting": {
			const rate =
				verification.baselineRatePerHour > 0
					? ` It was firing about ${formatRatePerHour(verification.baselineRatePerHour)} before the merge.`
					: " It fires too rarely to judge quickly, so this takes a while."
			if (toEpochMs(verification.verifyAfter) <= nowMs)
				return `The verification window has closed; the next check records the result.${rate}`
			return `Watching for another ${formatRelativeShort(verification.verifyAfter, nowMs)} to see whether this error comes back.${rate}`
		}
		case "running":
			return "An agent is checking whether the merged fix actually resolved this."
		case "verified":
			return "No occurrences from builds that postdate the merge. The fix holds."
		case "not_fixed":
			return `This error fired ${verification.postMergeOccurrenceCount} more time(s) from builds that postdate the merge, so the fix did not resolve it.`
		case "inconclusive":
			return "There was not enough traffic after the merge to say either way."
		case "abandoned":
			return "This check stopped before reaching an answer."
	}
}

const note = <M>(h: Html.H<M>, className: string, text: string) => h.p.class(className).children(text)

/** Whether this verdict closed the issue: the severity may have changed since, so ask its event first. */
const closedByVerdict = (
	verification: ErrorIssueVerificationDocument,
	severity: ErrorIssueDocument["severity"],
	events: ReadonlyArray<ErrorIssueEventDocument>,
): boolean =>
	Option.match(
		Arr.findFirst(
			events,
			(event) =>
				event.type === "verification_verdict" && event.payload.verificationId === verification.id,
		),
		{
			onNone: () => verificationVerdictAutoCloses(severity),
			onSome: (event) => event.payload.autoClosed === true,
		},
	)

export const VerificationCard = <M>(
	h: Html.H<M>,
	verification: ErrorIssueVerificationDocument,
	issue: Pick<ErrorIssueDocument, "workflowState" | "severity">,
	events: ReadonlyArray<ErrorIssueEventDocument>,
	nowMs: number,
) => {
	const isAwaitingClose =
		verification.status === "verified" &&
		!closedByVerdict(verification, issue.severity, events) &&
		!Arr.contains(CLOSED_STATES, issue.workflowState)
	const isSettled =
		verification.status === "verified" ||
		verification.status === "not_fixed" ||
		verification.status === "inconclusive"
	return Panel(h).children(
		PanelHeader(h, {
			title: HStack(h, { gap: "2", as: "span" }).children(
				Icon(h, "MagnifierCheckIcon", { className: "size-4 text-muted-foreground" }),
				"Fix verification",
			),
			action: Badge(h, {
				variant: STATUS_VARIANT[verification.status],
				className: "shrink-0",
			}).children(STATUS_LABEL[verification.status]),
		}),
		VStack(h, { className: "px-4 pt-1 pb-3" }).children(
			note(h, "mt-2 text-xs leading-relaxed text-muted-foreground", headline(verification, nowMs)),
			isAwaitingClose
				? [
						note(
							h,
							"mt-2 text-xs leading-relaxed text-foreground",
							"Maple leaves high and critical issues for a human to close. This one stays open until you do.",
						),
					]
				: [],
			verification.verdictNote && isSettled
				? [
						note(
							h,
							"mt-2 border-l-2 border-border pl-3 text-xs leading-relaxed text-muted-foreground",
							verification.verdictNote,
						),
					]
				: [],
			verification.status === "verified" && verification.baselineVersions.length > 0
				? [
						note(
							h,
							"mt-2 text-xs text-foreground-subtle",
							"Occurrences from builds that predate the merge were ignored. Those are older clients still running the broken version.",
						),
					]
				: [],
			verification.investigationId
				? [
						TextLink(h, {
							href: hrefOf(
								AppRoute.Investigation({ id: verification.investigationId, search: {} }),
							),
							size: "xs",
							className: "mt-2",
						}).children("View the verification run"),
					]
				: [],
			verification.attempt > 0 && verification.status === "waiting"
				? [
						note(
							h,
							"mt-2 text-xs text-foreground-subtle",
							"First check was inconclusive; watching for longer.",
						),
					]
				: [],
		),
	)
}
