// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { DependencyFindingView } from "@maple/domain/http"
import { displayAdvisoryId } from "@maple/domain/package-advisories"
import { formatRate } from "@maple/ui/lib/format"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { SheetDetailHeader } from "../../../kit/SheetDetailHeader"
import { RELATION_LABEL, reasonErrorOf, selectedFindingOf, shortSha, STATUS_FILTER_LABEL } from "./derive"
import { DependenciesMessage as Message } from "./messages"
import { canManage, type ViewState as Model } from "./model"
import { advisoryLink } from "./view-findings"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, String as Str } from "effect"
import { AdvisorySeverityBadge } from "../Parts"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Button } from "@maple/views/kit/Button"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Badge } from "@maple/views/kit/Display"
import * as Field from "@maple/views/kit/Field"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"

// The finding's sheet: what the advisory says, where the package is locked, and its triage.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const value = (h: H, text: string, mono = false) =>
	h.span
		.class(
			mono
				? typographyClass({ size: "xs", mono: true, truncate: true })
				: typographyClass({ size: "sm", truncate: true }),
		)
		.attr("title", text)
		.children(text)

const at = (h: H, sha: string, epochMs: number, clock: Clock) =>
	HStack(h, { gap: "1.5", align: "center", shrink: true, as: "span", className: "text-sm" }).children(
		Typography(h, { size: "xs", mono: true }).attr("title", sha).children(shortSha(sha)),
		RelativeTime(h, {
			value: epochMs,
			nowMs: clock.nowMs,
			timeZone: clock.timeZone,
			variant: "orDate",
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
	)

/** The services running a commit that carries the finding, busiest first. */
const production = (h: H, finding: DependencyFindingView): ReadonlyArray<View.Content<Message>> =>
	finding.production.length === 0
		? []
		: [
				DetailRailGroup(h, "Running in production").children(
					...Arr.map(finding.production, (service) =>
						DetailRailRow(h, { label: service.environment }).children(
							HStack(h, {
								gap: "1.5",
								align: "center",
								justify: "end",
								shrink: true,
								as: "span",
								className: "text-xs",
							}).children(
								Typography(h, { size: "sm", truncate: true })
									.attr("title", service.serviceName)
									.children(service.serviceName),
								Typography(h, { tone: "muted", mono: true, className: "shrink-0" })
									.attr("title", service.commitSha)
									.children(shortSha(service.commitSha)),
								Typography(h, {
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(`${formatRate(service.spanCount)} spans/day`),
							),
						),
					),
				),
			]

/** The ids besides the one the advisory link already shows. */
const aliasesBesides = (finding: DependencyFindingView): ReadonlyArray<string> => {
	const shown = displayAdvisoryId({ id: finding.advisoryId, aliases: finding.aliases })
	return Arr.filter([finding.advisoryId, ...finding.aliases], (name) => name !== shown)
}

const details = (h: H, finding: DependencyFindingView, clock: Clock) =>
	DetailRailGroup(h, "Details").children(
		DetailRailRow(h, { label: "Advisory" }).children(advisoryLink(h, finding)),
		...(aliasesBesides(finding).length === 0
			? []
			: [
					DetailRailRow(h, { label: "Aliases" }).children(
						value(h, Arr.join(aliasesBesides(finding), ", "), true),
					),
				]),
		DetailRailRow(h, { label: "Versions" }).children(value(h, Arr.join(finding.versions, ", "), true)),
		DetailRailRow(h, { label: "Fixed in" }).children(
			finding.fixedIn === null ? value(h, "No fix yet") : value(h, finding.fixedIn, true),
		),
		DetailRailRow(h, { label: "Relation" }).children(value(h, RELATION_LABEL[finding.relation])),
		DetailRailRow(h, { label: "Repository" }).children(value(h, finding.repositoryFullName)),
		DetailRailRow(h, { label: "Lockfile" }).children(value(h, finding.lockfilePath, true)),
		DetailRailRow(h, { label: "First seen" }).children(
			at(h, finding.firstSeenSha, finding.createdAt, clock),
		),
		DetailRailRow(h, { label: "Last seen" }).children(commit(h, finding.lastSeenSha)),
		...(finding.fixedSha === null
			? []
			: [DetailRailRow(h, { label: "Fixed at" }).children(commit(h, finding.fixedSha))]),
	)

const commit = (h: H, sha: string) =>
	Typography(h, { size: "xs", mono: true }).attr("title", sha).children(shortSha(sha))

const REASON_IDS: Field.FieldIds = {
	control: "dependency-triage-reason",
	label: "dependency-triage-reason-label",
	error: "dependency-triage-reason-error",
	description: "dependency-triage-reason-description",
}

const reasonField = (h: H, model: Model) => {
	// Trimmed as triage sends it, so the field never errors on a reason that was written.
	const error = model.isReasonSubmitted ? reasonErrorOf(Str.trim(model.reason.value)) : null
	const state = Field.stateOf(model.reason, error !== null)
	return Field.Field(h, { state }).children(
		Field.FieldLabel(h, { ids: REASON_IDS, state }).children("Reason"),
		Textarea(h, { id: REASON_IDS.control })
			.attrs({
				placeholder: "Why is this not a risk here?",
				"aria-labelledby": REASON_IDS.label,
				"aria-describedby": error === null ? (REASON_IDS.description ?? "") : REASON_IDS.error,
				"aria-invalid": error !== null ? "true" : "false",
				rows: "3",
			})
			.value(model.reason.value)
			.on("input", ({ value: next }) => Message.ChangedReason({ value: next }))
			.on("blur", Message.BlurredReason()),
		error === null
			? Field.FieldDescription(h, { ids: REASON_IDS, state }).children(
					"Required to dismiss or accept the risk.",
				)
			: Field.FieldError(h, { ids: REASON_IDS, state }).attr("role", "alert").children(error),
	)
}

const note = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

const triage = (h: H, model: Model, finding: DependencyFindingView, clock: Clock) => {
	const gated = (control: (isLocked: boolean) => View.Content<Message>) =>
		GatedControl(h, model, "security:manage", control)
	if (finding.status === "fixed")
		return DetailRailGroup(h, "Triage").children(
			note(h, "A later scan no longer finds this package version. It reopens if it comes back."),
		)
	if (finding.status !== "open")
		return DetailRailGroup(h, "Triage").children(
			VStack(h, { gap: "3" }).children(
				Typography(h, { size: "sm", as: "p" }).children(
					STATUS_FILTER_LABEL[finding.status],
					...(finding.statusChangedAt === null
						? []
						: [
								" ",
								RelativeTime(h, {
									value: finding.statusChangedAt,
									nowMs: clock.nowMs,
									timeZone: clock.timeZone,
									variant: "orDate",
									className: "text-muted-foreground",
								}),
							]),
				),
				...(finding.statusReason === null
					? []
					: [
							Typography(h, {
								size: "sm",
								tone: "muted",
								as: "p",
								className: "font-prose",
							}).children(finding.statusReason),
						]),
				gated((isLocked) =>
					Button(
						h,
						{
							variant: "outline",
							isLoading: model.savingStatus === "open",
							isDisabled: isLocked,
							className: "self-start",
						},
						["Reopen"],
					).on("click", Message.ClickedTriage({ status: "open" })),
				),
			),
		)
	return DetailRailGroup(h, "Triage").children(
		VStack(h, { gap: "3" }).children(
			canManage(model) ? reasonField(h, model) : null,
			HStack(h, { gap: "2", align: "stretch" }).children(
				gated((isLocked) =>
					Button(
						h,
						{
							variant: "outline",
							isLoading: model.savingStatus === "dismissed",
							isDisabled: isLocked || model.savingStatus !== null,
						},
						["Dismiss"],
					).on("click", Message.ClickedTriage({ status: "dismissed" })),
				),
				gated((isLocked) =>
					Button(
						h,
						{
							variant: "outline",
							isLoading: model.savingStatus === "accepted_risk",
							isDisabled: isLocked || model.savingStatus !== null,
						},
						["Accept risk"],
					).on("click", Message.ClickedTriage({ status: "accepted_risk" })),
				),
			),
		),
	)
}

/** The sheet's element ids' stem. */
export const SHEET_ID = "security-dependency-finding"

const content = (
	h: H,
	model: Model,
	finding: DependencyFindingView,
	clock: Clock,
): ReadonlyArray<View.Content<Message>> => [
	SheetDetailHeader(h, {
		dialogId: SHEET_ID,
		kind: [finding.ecosystem, finding.repositoryFullName],
		title: [finding.packageName],
		adornment:
			finding.status === "open"
				? null
				: Badge(h, { variant: "meta" }).children(STATUS_FILTER_LABEL[finding.status]),
		description: finding.summary ?? `A known vulnerability in ${finding.packageName}`,
		meta: [AdvisorySeverityBadge(h, finding.severity), advisoryLink(h, finding)],
	}),
	DialogPanel(h, "sheet", SHEET_ID, { className: vstackClass({ gap: "6" }) }).children(
		h.p
			.class("font-prose text-sm text-pretty")
			.children(finding.summary ?? "The advisory publishes no summary. Read it on OSV.dev."),
		...production(h, finding),
		details(h, finding, clock),
		triage(h, model, finding, clock),
	),
]

/** The sheet; its content renders only while a finding is picked and still in the list. */
export const findingSheet = (h: H, model: Model, clock: Clock) => {
	const finding = selectedFindingOf(model)
	return Dialog(h, {
		key: SHEET_ID,
		props: {
			id: SHEET_ID,
			kind: "sheet",
			open: model.isSheetOpen,
			hasTrigger: false,
			isPopupFocused: true,
		},
		onEmit: (event) => (event._tag === "RequestedClose" ? Message.ClosedSheet() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: "p-0",
				size: "detail",
				side: "right",
			})?.children(...(finding === null ? [] : content(h, model, finding, clock))) ?? h.text(""),
	})
}
