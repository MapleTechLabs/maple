// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Detections page's pieces (Effect UI) (it replaced the Foldkit page). */
import type { AuditDetection } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@maple/views/kit/Item"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { typographyClass } from "@maple/views/ui/typography"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import { BELOW_LAPTOP, LAPTOP_COLUMN } from "../../../../page/kit/laptop-column"
import { denialReason } from "../../../../page/kit/session-grants"
import {
	conditionText,
	detectionFormHref,
	EVERY_EVENT,
	matchText,
} from "../../../../page/security/kit/detection-format"
import {
	DETECTION_TEMPLATES,
	type DetectionTemplate,
} from "../../../../page/security/kit/detection-templates"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { RowWarning } from "../../../kit/ChainConnector"
import { ListEmpty } from "../../../kit/ListEmpty"
import { DetectionsMessage as Msg } from "./messages"

type H = Html.H<Msg>

// Below a laptop's width the name column takes what the hidden ones leave, and a long name wraps.
const NARROW_NAME =
	"max-w-44 whitespace-normal sm:max-w-none min-[1360px]:max-w-72 min-[1360px]:whitespace-nowrap"

/** What the detection counts: the filters by name, then the exact action as the platform writes it. */
const MatchLine = (h: H, detection: AuditDetection) => {
	const labels = matchText(detection.filters)
	const { action } = detection.filters
	const small = typographyClass({ size: "xs", tone: "muted" })
	if (labels === "" && action === undefined)
		return Typography(h, { size: "xs", tone: "muted", truncate: true }).children(EVERY_EVENT)
	// The names stay whole; a long action is what gives way, onto its own line on a phone.
	return HStack(h, { gap: "1.5", align: "center", wrap: true, shrink: true }).children(
		labels !== "" && Typography(h, { size: "xs", tone: "muted" }).children(labels),
		labels !== "" &&
			action !== undefined &&
			// A phone wraps the action onto its own line, where a trailing dot would dangle.
			Typography(h, { size: "xs", tone: "faint", className: "hidden sm:inline" })
				.attr("aria-hidden", "true")
				.children("·"),
		action !== undefined &&
			TruncatedText(h, {
				text: action,
				mono: true,
				tooltip: "overflow",
				className: `max-w-full ${small}`,
			}),
	)
}

/** "2 destinations", or null when the detection notifies nobody. */
const notifiesText = (detection: AuditDetection): string | null =>
	detection.destinationIds.length === 0 ? null : countLabel(detection.destinationIds.length, "destination")

/** Who is told when it fires. Nobody is a state worth seeing: the incident opens and no one hears. */
const Notifies = (h: H, detection: AuditDetection) => {
	const text = notifiesText(detection)
	return text === null
		? RowWarning(h, { icon: "BellSlashIcon", text: "Notifies no one" })
		: Typography(h, { size: "xs", tone: "muted" }).children(text)
}

export type RowState = Readonly<{ isBusy: boolean }>

const DetectionRow = (h: H, detection: AuditDetection, { isBusy }: RowState) => {
	const condition = conditionText(detection.threshold, detection.windowMinutes)
	return TableRow(h)
		.key(detection.id)
		.children(
			TableCell(h, NARROW_NAME).children(
				VStack(h, { gap: "0.5", shrink: true }).children(
					TextLink(h, {
						tone: "inherit",
						href: detectionFormHref({ detectionId: detection.id }),
						className: typographyClass({
							size: "sm",
							weight: "medium",
							className: "block break-words min-[1360px]:truncate",
						}),
					}).children(detection.name),
					MatchLine(h, detection),
					// Without the Condition, Severity and Notifies columns they ride under the name.
					HStack(h, { gap: "2", align: "center", wrap: true, className: BELOW_LAPTOP }).children(
						Typography(h, { size: "xs", tone: "muted" }).children(condition),
						AlertSeverityBadge(h, detection.severity),
						// No column heading down here, so the count says what it counts.
						detection.destinationIds.length === 0
							? Notifies(h, detection)
							: Typography(h, { size: "xs", tone: "muted" }).children(
									`Notifies ${notifiesText(detection) ?? ""}`,
								),
					),
				),
			),
			TableCell(h, LAPTOP_COLUMN).children(
				Typography(h, { size: "xs", numeric: true }).children(condition),
			),
			TableCell(h, LAPTOP_COLUMN).children(AlertSeverityBadge(h, detection.severity)),
			TableCell(h, LAPTOP_COLUMN).children(Notifies(h, detection)),
			TableCell(h).children(
				HStack(h, { gap: "1", align: "center", justify: "end" }).children(
					...SwitchControl(h, {
						id: `detection-switch-${detection.id}`,
						inputId: `detection-switch-input-${detection.id}`,
						isChecked: detection.enabled,
						isDisabled: isBusy,
						ariaLabel: `${detection.enabled ? "Disable" : "Enable"} ${detection.name}`,
						className: "mr-2",
						onToggle: Msg.ToggledDetection({ id: detection.id }),
					}),
					IconButton(h, { label: `Edit ${detection.name}` }, [Icon(h, "PencilIcon")]).on(
						"click",
						Msg.ClickedEdit({ id: detection.id }),
					),
					IconButton(h, { label: `Delete ${detection.name}`, isDisabled: isBusy }, [
						Icon(h, "TrashIcon"),
					]).on("click", Msg.ClickedDelete({ id: detection.id })),
				),
			),
		)
}

export const DetectionsTable = (
	h: H,
	detections: ReadonlyArray<AuditDetection>,
	stateOf: (detection: AuditDetection) => RowState,
) =>
	Table(h, { ariaLabel: "Detections" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Detection"]),
				TableHead(h, ["Fires on"], `w-44 ${LAPTOP_COLUMN}`),
				TableHead(h, ["Severity"], `w-24 ${LAPTOP_COLUMN}`),
				TableHead(h, ["Notifies"], `w-36 ${LAPTOP_COLUMN}`),
				TableHead(
					h,
					[Typography(h, { className: "sr-only" }).children("Enabled and actions")],
					"w-36",
				),
			),
		),
		TableBody(h).children(
			Arr.map(detections, (detection) => DetectionRow(h, detection, stateOf(detection))),
		),
	)

/** One ready-made detection: what it is, when it fires, and the editor filled in with it. */
const TemplateCard = (h: H, template: DetectionTemplate) =>
	Item(h, { variant: "card", size: "lg", className: "text-left", tag: "li" }).children(
		ItemContent(h).children(
			ItemTitle(h).children(template.title),
			ItemDescription(h).children(template.summary),
		),
		ItemActions(h).children(
			LinkButton(
				h,
				{ variant: "outline", size: "sm", href: detectionFormHref({ template: template.id }) },
				["Use template"],
			).attr("aria-label", `Use template: ${template.title}`),
		),
	)

/** Nothing set up yet: the common detections to start from, so the page is never a blank slate. */
export const OnRamp = (h: H) =>
	ListEmpty(h, {
		icon: "RadarIcon",
		title: "No detections yet",
		description: [
			"Start from a common one. It opens in the editor filled in, and nothing is created until you save.",
		],
		content: [
			VStack(h, { as: "ul", gap: "2", className: "w-full max-w-2xl" }).children(
				Arr.map(DETECTION_TEMPLATES, (template) => TemplateCard(h, template)),
			),
		],
		actions: [
			LinkButton(h, { variant: "ghost", size: "sm", href: detectionFormHref() }, [
				Icon(h, "PlusIcon"),
				"Start from scratch",
			]),
		],
	})

/** A role without `audit_log:read`: the page says which permission reads it. */
export const AdminsOnly = (h: H) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "LockIcon")),
			EmptyTitle(h).children("Your role can't see or change detections"),
			EmptyDescription(h).children(
				denialReason("audit_log:read"),
				" A detection counts audit events, which record who did what. You still see its incidents in Alerts.",
			),
		),
	)

/** What a member sees of a detection, said once: its rule row syncs to every member's browser. */
export const Footnote = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		"Every member of the org can see a detection's name and that it fired. Only roles that read the audit log see the events it counted.",
	)

export const NewDetectionButton = (h: H) =>
	LinkButton(h, { size: "sm", href: detectionFormHref() }, [Icon(h, "PlusIcon"), "New detection"])
