// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The finding's sheet (Effect UI): what was found, where, and its triage. A secret's value is never
 * shown: the scanner redacts it and the server never stores it.
 */
import type { RepoScanFindingView } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import {
	Field,
	FieldDescription,
	FieldError,
	type FieldIds,
	FieldLabel,
	stateOf,
} from "@maple/views/kit/Field"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { String as Str } from "effect"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SheetDetailHeader } from "../../../kit/SheetDetailHeader"
import { AdvisorySeverityBadge } from "../Parts"
import {
	fileHrefOf,
	locationOf,
	reasonErrorOf,
	selectedFindingOf,
	shortSha,
	STATUS_FILTER_LABEL,
} from "./derive"
import { RepoScanMessage as Msg } from "./messages"
import type { Clock, RepoScanView } from "./view-repositories"

type H = Html.H<Msg>

const EXTERNAL = { target: "_blank", rel: "noopener noreferrer" } as const

/** The sheet's id, as the Foldkit page's Dialog named it. */
export const sheetIdOf = (kind: RepoScanView["data"]["kind"]) => `security-${kind}-finding`

const Value = (h: H, text: string, mono = false) =>
	Typography(h, { size: mono ? "xs" : "sm", mono, truncate: true })
		.attr("title", text)
		.children(text)

const Commit = (h: H, sha: string) =>
	Typography(h, { size: "xs", mono: true }).attr("title", sha).children(shortSha(sha))

const When = (h: H, epochMs: number, clock: Clock) =>
	RelativeTime(h, {
		value: epochMs,
		nowMs: clock.nowMs,
		timeZone: clock.timeZone,
		variant: "orDate",
		className: typographyClass({ size: "xs", tone: "muted" }),
	})

const Location = (h: H, finding: RepoScanFindingView) => {
	const href = fileHrefOf(finding)
	return href === null
		? Value(h, locationOf(finding), true)
		: TextLink(h, { href, size: "xs", isMono: true, className: "min-w-0 truncate" })
				.attrs({ title: locationOf(finding), ...EXTERNAL })
				.children(locationOf(finding))
}

const Row = (h: H, label: string, value: View.Content<Msg>) => DetailRailRow(h, { label }).children(value)

const Details = (h: H, finding: RepoScanFindingView, clock: Clock) =>
	DetailRailGroup(h, "Details").children(
		Row(
			h,
			finding.kind === "secret" ? "Rule" : "Check",
			finding.primaryUrl === null
				? Value(h, finding.ruleId, true)
				: TextLink(h, { href: finding.primaryUrl, size: "xs", isMono: true })
						.attrs(EXTERNAL)
						.children(finding.ruleId),
		),
		Row(h, "Repository", Value(h, finding.repositoryFullName)),
		Row(h, "Location", Location(h, finding)),
		finding.resource === null ? null : Row(h, "Resource", Value(h, finding.resource, true)),
		finding.resourceType === null ? null : Row(h, "File type", Value(h, finding.resourceType)),
		finding.commitSha === null
			? null
			: Row(
					h,
					"Committed",
					HStack(h, { gap: "1.5", align: "center", shrink: true, as: "span" }).children(
						Commit(h, finding.commitSha),
						finding.authoredAt === null ? null : When(h, finding.authoredAt, clock),
					),
				),
		Row(
			h,
			"First seen",
			HStack(h, { gap: "1.5", align: "center", shrink: true, as: "span" }).children(
				Commit(h, finding.firstSeenSha),
				When(h, finding.createdAt, clock),
			),
		),
		Row(h, "Last seen", Commit(h, finding.lastSeenSha)),
		finding.fixedSha === null ? null : Row(h, "Fixed at", Commit(h, finding.fixedSha)),
	)

const Prose = (h: H, text: string) =>
	Typography(h, { size: "sm", as: "p", className: "font-prose text-pretty" }).children(text)

/** What to do about it: rotate a secret, apply Trivy's resolution to a misconfiguration. */
const Guidance = (h: H, finding: RepoScanFindingView) =>
	finding.kind === "secret"
		? DetailRailGroup(h, "What to do").children(
				Prose(
					h,
					"Revoke and rotate the credential. Deleting the file or rewriting history does not make it safe: anyone with a clone still has it.",
				),
			)
		: finding.resolution === null
			? null
			: DetailRailGroup(h, "Resolution").children(Prose(h, finding.resolution))

const REASON_IDS: FieldIds = {
	control: "repo-scan-triage-reason",
	label: "repo-scan-triage-reason-label",
	error: "repo-scan-triage-reason-error",
	description: "repo-scan-triage-reason-description",
}

const ReasonField = (h: H, view: RepoScanView) => {
	const { reason } = view.model
	// Trimmed as triage sends it, so the field never errors on a reason that was written.
	const error = view.model.isReasonSubmitted ? reasonErrorOf(Str.trim(reason.value)) : null
	const state = stateOf(reason, error !== null)
	return Field(h, { state }).children(
		FieldLabel(h, { ids: REASON_IDS, state }).children("Reason"),
		Textarea(h, { id: REASON_IDS.control })
			.attrs({
				placeholder:
					view.data.kind === "secret"
						? "Why is this not a live credential?"
						: "Why is this not a risk here?",
				"aria-labelledby": REASON_IDS.label,
				"aria-describedby": error === null ? (REASON_IDS.description ?? "") : REASON_IDS.error,
				"aria-invalid": error === null ? "false" : "true",
				rows: "3",
			})
			.value(reason.value)
			.on("input", ({ value }) => Msg.ChangedReason({ value }))
			.on("blur", Msg.BlurredReason()),
		error === null
			? FieldDescription(h, { ids: REASON_IDS, state }).children(
					"Required to dismiss or accept the risk.",
				)
			: FieldError(h, { ids: REASON_IDS, state }).attr("role", "alert").children(error),
	)
}

const Note = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

// Only misconfigurations are marked fixed: a secret stays in history, so only triage closes it.
const FIXED_NOTE = "A later scan no longer finds this misconfiguration. It reopens if it comes back."

const Triage = (h: H, view: RepoScanView, finding: RepoScanFindingView) => {
	const saving = view.model.savingStatus
	const gated = (control: (isLocked: boolean) => View.Content<Msg>) =>
		GatedControl(h, view, "security:manage", control)
	const TriageButton = (status: "dismissed" | "accepted_risk", label: string) =>
		gated((isLocked) =>
			Button(
				h,
				{ variant: "outline", isLoading: saving === status, isDisabled: isLocked || saving !== null },
				[label],
			).on("click", Msg.ClickedTriage({ status })),
		)
	if (finding.status === "fixed") return DetailRailGroup(h, "Triage").children(Note(h, FIXED_NOTE))
	if (finding.status !== "open")
		return DetailRailGroup(h, "Triage").children(
			VStack(h, { gap: "3" }).children(
				Typography(h, { size: "sm", as: "p" }).children(
					STATUS_FILTER_LABEL[finding.status],
					...(finding.statusChangedAt === null
						? []
						: [" ", When(h, finding.statusChangedAt, view.clock)]),
				),
				finding.statusReason === null
					? null
					: Typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }).children(
							finding.statusReason,
						),
				gated((isLocked) =>
					Button(
						h,
						{
							variant: "outline",
							isLoading: saving === "open",
							isDisabled: isLocked,
							className: "self-start",
						},
						["Reopen"],
					).on("click", Msg.ClickedTriage({ status: "open" })),
				),
			),
		)
	return DetailRailGroup(h, "Triage").children(
		VStack(h, { gap: "3" }).children(
			// The reason only matters to someone who can submit it.
			Policy.can(view.grants, "security:manage") ? ReasonField(h, view) : null,
			HStack(h, { gap: "2", align: "stretch" }).children(
				TriageButton("dismissed", "Dismiss"),
				TriageButton("accepted_risk", "Accept risk"),
			),
		),
	)
}

const KIND_LABEL = { secret: "Secret", misconfiguration: "Misconfiguration" } as const

const Content = (h: H, view: RepoScanView, finding: RepoScanFindingView, id: string) => [
	SheetDetailHeader(h, {
		dialogId: id,
		kind: [KIND_LABEL[finding.kind], finding.repositoryFullName],
		title: [finding.title],
		adornment:
			finding.status === "open"
				? null
				: Badge(h, { variant: "meta" }).children(STATUS_FILTER_LABEL[finding.status]),
		description: finding.description ?? finding.title,
		meta: [AdvisorySeverityBadge(h, finding.severity)],
	}),
	DialogPanel(h, "sheet", id, { className: vstackClass({ gap: "6" }) }).children(
		finding.description === null ? null : Prose(h, finding.description),
		Guidance(h, finding),
		Details(h, finding, view.clock),
		Triage(h, view, finding),
	),
]

/** The sheet, opened from code; its content renders only while a finding is picked and still in the list. */
export const FindingSheet = (h: H, view: RepoScanView) => {
	const id = sheetIdOf(view.data.kind)
	const finding = selectedFindingOf(view.data, view.model)
	return Dialog(h, {
		key: id,
		props: { id, kind: "sheet", open: view.model.isSheetOpen, hasTrigger: false, isPopupFocused: true },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedSheet() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "p-0", side: "right", size: "detail" })?.children(
				finding === null ? [] : Content(h, view, finding, id),
			) ?? h.text(""),
	})
}
