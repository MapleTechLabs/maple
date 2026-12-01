import type { RepoScanFindingView } from "@maple/domain/http"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { detailRailGroup, detailRailRow } from "@maple/views/ui/detail-rail"
import { badge } from "@maple/views/ui/display"
import * as DialogView from "@maple/views/ui/dialog-view"
import * as Field from "@maple/views/ui/field"
import { textLink } from "@maple/views/ui/text-link"
import { textarea } from "@maple/views/ui/textarea"
import { relativeTime } from "../../kit/relative-time"
import { sheetDetailHeader } from "../../kit/sheet-detail-header"
import { gatedControl } from "../../kit/session-grants"
import { advisorySeverityBadge } from "../kit/parts"
import {
	fileHrefOf,
	locationOf,
	reasonErrorOf,
	selectedFindingOf,
	shortSha,
	STATUS_FILTER_LABEL,
} from "./derive"
import { canManage, Message, type Model } from "./model"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack, vstackClass } from "@maple/views/ui/stack"
import { String as Str } from "effect"

// The finding's sheet: what was found, where, and its triage. A secret's value is never shown:
// the scanner redacts it and the server never stores it.

type H = HtmlBuilder<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const EXTERNAL = (h: H) => [h.Target("_blank"), h.Rel("noopener noreferrer")]

const value = (h: H, text: string, mono = false): Html =>
	typography(h, { size: mono ? "xs" : "sm", mono, truncate: true, attributes: [h.Title(text)] }, [text])

const commit = (h: H, sha: string): Html =>
	typography(h, { size: "xs", mono: true, attributes: [h.Title(sha)] }, [shortSha(sha)])

const when = (h: H, epochMs: number, clock: Clock): Html =>
	relativeTime(h, {
		value: epochMs,
		nowMs: clock.nowMs,
		timeZone: clock.timeZone,
		variant: "orDate",
		className: typographyClass({ size: "xs", tone: "muted" }),
	})

const location = (h: H, finding: RepoScanFindingView): Html => {
	const href = fileHrefOf(finding)
	return href === null
		? value(h, locationOf(finding), true)
		: textLink(
				h,
				{
					href,
					size: "xs",
					isMono: true,
					className: "min-w-0 truncate",
					attributes: [h.Title(locationOf(finding)), ...EXTERNAL(h)],
				},
				[locationOf(finding)],
			)
}

const details = (h: H, finding: RepoScanFindingView, clock: Clock): Html =>
	detailRailGroup(h, "Details", [
		detailRailRow(h, { label: finding.kind === "secret" ? "Rule" : "Check" }, [
			finding.primaryUrl === null
				? value(h, finding.ruleId, true)
				: textLink(
						h,
						{
							href: finding.primaryUrl,
							size: "xs",
							isMono: true,
							attributes: EXTERNAL(h),
						},
						[finding.ruleId],
					),
		]),
		detailRailRow(h, { label: "Repository" }, [value(h, finding.repositoryFullName)]),
		detailRailRow(h, { label: "Location" }, [location(h, finding)]),
		...(finding.resource === null
			? []
			: [detailRailRow(h, { label: "Resource" }, [value(h, finding.resource, true)])]),
		...(finding.resourceType === null
			? []
			: [detailRailRow(h, { label: "File type" }, [value(h, finding.resourceType)])]),
		...(finding.commitSha === null
			? []
			: [
					detailRailRow(h, { label: "Committed" }, [
						hstack(h, { gap: "1.5", align: "center", shrink: true, as: "span" }, [
							commit(h, finding.commitSha),
							...(finding.authoredAt === null ? [] : [when(h, finding.authoredAt, clock)]),
						]),
					]),
				]),
		detailRailRow(h, { label: "First seen" }, [
			hstack(h, { gap: "1.5", align: "center", shrink: true, as: "span" }, [
				commit(h, finding.firstSeenSha),
				when(h, finding.createdAt, clock),
			]),
		]),
		detailRailRow(h, { label: "Last seen" }, [commit(h, finding.lastSeenSha)]),
		...(finding.fixedSha === null
			? []
			: [detailRailRow(h, { label: "Fixed at" }, [commit(h, finding.fixedSha)])]),
	])

const prose = (h: H, text: string): Html =>
	typography(h, { size: "sm", as: "p", className: "font-prose text-pretty" }, [text])

/** What to do about it: rotate a secret, apply Trivy's resolution to a misconfiguration. */
const guidance = (h: H, finding: RepoScanFindingView): ReadonlyArray<Html> =>
	finding.kind === "secret"
		? [
				detailRailGroup(h, "What to do", [
					prose(
						h,
						"Revoke and rotate the credential. Deleting the file or rewriting history does not make it safe: anyone with a clone still has it.",
					),
				]),
			]
		: finding.resolution === null
			? []
			: [detailRailGroup(h, "Resolution", [prose(h, finding.resolution)])]

const REASON_IDS: Field.FieldIds = {
	control: "repo-scan-triage-reason",
	label: "repo-scan-triage-reason-label",
	error: "repo-scan-triage-reason-error",
	description: "repo-scan-triage-reason-description",
}

const reasonField = (h: H, model: Model): Html => {
	// Trimmed as triage sends it, so the field never errors on a reason that was written.
	const error = model.isReasonSubmitted ? reasonErrorOf(Str.trim(model.reason.value)) : null
	const state = Field.stateOf(model.reason, error !== null)
	return Field.field(h, { state }, [
		Field.fieldLabel(h, { ids: REASON_IDS, state }, "Reason"),
		textarea(h, {
			id: REASON_IDS.control,
			attributes: [
				h.Placeholder(
					model.kind === "secret"
						? "Why is this not a live credential?"
						: "Why is this not a risk here?",
				),
				h.AriaLabelledBy(REASON_IDS.label),
				h.AriaDescribedBy(error === null ? (REASON_IDS.description ?? "") : REASON_IDS.error),
				h.AriaInvalid(error !== null),
				h.Rows(3),
				h.Value(model.reason.value),
				h.OnInput((next) =>
					Message.GotReasonMessage({ message: Field.Message.ChangedValue({ value: next }) }),
				),
				h.OnBlur(Message.GotReasonMessage({ message: Field.Message.BlurredControl() })),
			],
		}),
		error === null
			? Field.fieldDescription(h, { ids: REASON_IDS, state }, "Required to dismiss or accept the risk.")
			: Field.fieldError(h, { ids: REASON_IDS, state, attributes: [h.Role("alert")] }, error),
	])
}

const note = (h: H, text: string): Html => typography(h, { size: "xs", tone: "muted", as: "p" }, [text])

// Only misconfigurations are marked fixed: a secret stays in history, so only triage closes it.
const FIXED_NOTE = "A later scan no longer finds this misconfiguration. It reopens if it comes back."

const triage = (h: H, model: Model, finding: RepoScanFindingView, clock: Clock): Html => {
	const gated = (control: (isLocked: boolean) => Html): Html =>
		gatedControl(h, model, "security:manage", control)
	const triageButton = (status: "dismissed" | "accepted_risk", label: string) =>
		gated((isLocked) =>
			button(
				h,
				{
					variant: "outline",
					isLoading: model.savingStatus === status,
					isDisabled: isLocked || model.savingStatus !== null,
					attributes: [h.OnClick(Message.ClickedTriage({ status }))],
				},
				[label],
			),
		)
	if (finding.status === "fixed") return detailRailGroup(h, "Triage", [note(h, FIXED_NOTE)])
	if (finding.status !== "open")
		return detailRailGroup(h, "Triage", [
			vstack(h, { gap: "3" }, [
				typography(h, { size: "sm", as: "p" }, [
					STATUS_FILTER_LABEL[finding.status],
					...(finding.statusChangedAt === null
						? []
						: [" ", when(h, finding.statusChangedAt, clock)]),
				]),
				...(finding.statusReason === null
					? []
					: [
							typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }, [
								finding.statusReason,
							]),
						]),
				gated((isLocked) =>
					button(
						h,
						{
							variant: "outline",
							isLoading: model.savingStatus === "open",
							isDisabled: isLocked,
							className: "self-start",
							attributes: [h.OnClick(Message.ClickedTriage({ status: "open" }))],
						},
						["Reopen"],
					),
				),
			]),
		])
	return detailRailGroup(h, "Triage", [
		vstack(h, { gap: "3" }, [
			// The reason only matters to someone who can submit it.
			...(canManage(model) ? [reasonField(h, model)] : []),
			hstack(h, { gap: "2", align: "stretch" }, [
				triageButton("dismissed", "Dismiss"),
				triageButton("accepted_risk", "Accept risk"),
			]),
		]),
	])
}

const KIND_LABEL = { secret: "Secret", misconfiguration: "Misconfiguration" } as const

const content = (h: H, model: Model, finding: RepoScanFindingView, clock: Clock): ReadonlyArray<Html> => [
	sheetDetailHeader(h, {
		dialogId: model.sheet.id,
		kind: [KIND_LABEL[finding.kind], finding.repositoryFullName],
		title: [finding.title],
		adornment:
			finding.status === "open"
				? null
				: badge(h, { variant: "meta" }, [STATUS_FILTER_LABEL[finding.status]]),
		description: finding.description ?? finding.title,
		meta: [advisorySeverityBadge(h, finding.severity)],
	}),
	DialogView.dialogPanel(
		h,
		"sheet",
		model.sheet.id,
		[
			...(finding.description === null ? [] : [prose(h, finding.description)]),
			...guidance(h, finding),
			details(h, finding, clock),
			triage(h, model, finding, clock),
		],
		vstackClass({ gap: "6" }),
	),
]

/** The sheet; its content renders only while a finding is picked and still in the list. */
export const findingSheet = (h: H, model: Model, clock: Clock): Html =>
	h.submodel({
		slotId: `${model.sheet.id}-sheet`,
		model: model.sheet,
		view: DialogView.view,
		viewInputs: {
			className: "p-0",
			size: "detail",
			side: "right",
			hasTrigger: false,
			isPopupFocused: true,
			toView: ({ portal }) => portal,
			toContent: () => {
				const finding = selectedFindingOf(model)
				return finding === null ? [] : content(h, model, finding, clock)
			},
		},
		toParentMessage: (message) => Message.GotSheetMessage({ message }),
	})
