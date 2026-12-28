import { investigationLimits, ProbeComparison } from "@maple/domain/http/probes"
import { encodeJson } from "@maple/views/data/request-key"
import { humanize } from "../humanize"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import type { IconName } from "@maple/views/kit/Icon"
import * as Policy from "@maple/domain/policy"
import { GatedControl } from "../../../kit/GatedControl"
import { toolLabel } from "./tool-metadata"
import { inputRecord } from "./tool-output"
import { DashboardSummary } from "./view-approval"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Icon } from "@maple/views/kit/Icon"
import { Item, ItemContent, ItemMedia, ItemTitle } from "@maple/views/kit/Item"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"

const encodePrettyJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const stringify = (input: unknown): string =>
	Option.getOrElse(encodePrettyJsonOption(input), () => String(input))

type Formatted =
	| { readonly kind: "scalar"; readonly text: string }
	| { readonly kind: "time"; readonly instant: string }
	| { readonly kind: "prose"; readonly text: string }
	| { readonly kind: "blob"; readonly chars: number }

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/
/** Zone-less tool arguments are UTC instants; `new Date` would read them as browser-local. */
export const asUtcInstant = (iso: string): string => (/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`)

/** An argument key for display: `RuleId`, `rule_id` and `ruleId` all read "Rule id". */
const argumentLabel = (key: string): string => {
	const words = Arr.map(
		Arr.filter(Str.split(/[-_\s]+/)(Str.replace(/([a-z\d])([A-Z])/g, "$1 $2")(key)), Boolean),
		(word) => Str.toLowerCase(word),
	)
	const sentence = Arr.join(words, " ")
	return `${Str.toUpperCase(Str.slice(0, 1)(sentence))}${Str.slice(1)(sentence)}`
}

/** An object or array sent as text, such as a widget's `patch_json`. */
const isJsonText = (value: string): boolean =>
	Option.isSome(Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(value))

const formatValue = (value: unknown): Formatted => {
	if (value === null || value === undefined) return { kind: "scalar", text: EMPTY_VALUE }
	if (typeof value === "boolean") return { kind: "scalar", text: value ? "true" : "false" }
	if (typeof value === "number") return { kind: "scalar", text: String(value) }
	if (typeof value === "string" && ISO_TIMESTAMP.test(value))
		return { kind: "time", instant: asUtcInstant(value) }
	const text = typeof value === "string" ? value : encodeJson(value)
	if (text.length <= 200) return { kind: "scalar", text }
	return typeof value === "string" && !isJsonText(value)
		? { kind: "prose", text }
		: { kind: "blob", chars: text.length }
}

const RAW_CLASS =
	"max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-surface-sunken p-2 font-mono text-2xs leading-snug"

const probeLabels = new Map<string, string>(
	Rec.toEntries({
		question: "Unanswered question",
		if_supported: "If supported",
		if_refuted: "If refuted",
		trace_id: "Affected trace",
		reference_trace_id: "Reference trace",
		root_operation: "Request operation",
		span_name: "Observed span",
	}),
)

const approvalSummary = <M>(h: Html.H<M>, input: unknown, timeZone: string, tool: string) =>
	Option.match(inputRecord(input), {
		onNone: () => h.pre.class(RAW_CLASS).children(stringify(input)),
		onSome: (record) => {
			const entries = Arr.filter(
				Rec.toEntries(record),
				([, value]) => value !== undefined && value !== null && value !== "",
			)
			if (entries.length === 0)
				return Typography(h, { size: "xs", tone: "muted", as: "div" }).children("No input fields")
			return KeyValueList(h, { layout: "grid", className: "gap-x-2 gap-y-1" }).children(
				Arr.map(entries, ([key, value]) => {
					const comparison =
						tool === "investigate_probe" && key === "comparison"
							? Schema.decodeUnknownOption(ProbeComparison)(value)
							: Option.none()
					const formatted = Option.isSome(comparison)
						? formatValue(
								comparison.value.kind === "error"
									? "Error vs. no recorded error on the same root operation"
									: `Same root operation, below vs. at or above ${comparison.value.threshold_ms} ms`,
							)
						: tool === "investigate_probe" && typeof value === "string" && value.length <= 320
							? { kind: "scalar" as const, text: value }
							: formatValue(value)
					const label =
						(tool === "investigate_probe" ? probeLabels.get(key) : undefined) ??
						argumentLabel(key)
					return KeyValue(h, { label, labelContent: h.span.class("font-prose").children(label) }, [
						tool === "investigate_probe" &&
						(key === "trace_id" || key === "reference_trace_id") &&
						typeof value === "string" &&
						/^[0-9a-f]{32}$/.test(value)
							? TextLink(h, {
									href: `/traces/${value}`,
									tone: "foreground",
									isMono: true,
									isUnderlined: true,
									className: "break-all",
								})
									.attrs({ target: "_blank", rel: "noreferrer" })
									.children(value)
							: formatted.kind === "scalar"
								? Typography(h, { weight: "medium" }).children(formatted.text)
								: formatted.kind === "time"
									? Timestamp(h, {
											value: formatted.instant,
											timeZone,
											withYear: true,
											className: "font-medium",
										})
									: formatted.kind === "prose"
										? h.div.class(RAW_CLASS).children(formatted.text)
										: Typography(h, { tone: "muted", className: "italic" }).children(
												"JSON · ",
												String(formatted.chars),
												" chars",
											),
					])
				}),
			)
		},
	})

/** "Update Alert Rule" reads "Update alert rule"; acronyms like "SQL" keep their case. */
const sentenceCase = (label: string): string =>
	Arr.join(
		Arr.map(Str.split(" ")(label), (word, index) =>
			index > 0 && /^[A-Z][a-z]+$/.test(word) ? Str.toLowerCase(word) : word,
		),
		" ",
	)

/** What denying a probe takes: less than approving one, which also reads what it captures. */
const PROBE_DENY_PERMISSIONS: ReadonlyArray<Policy.Permission> = ["probes:manage", "ai:act"]

/**
 * What a decision on a proposal takes, as the server checks it: analysts may build dashboards. A probe
 * takes several, so this is the first one the viewer lacks.
 */
const decidePermission = (
	toolName: string,
	grants: Policy.Grants,
	decision: "approve" | "deny",
): Policy.Permission =>
	toolName === "investigate_probe"
		? Option.getOrElse(
				Arr.findFirst(
					decision === "approve" ? Policy.probeApprovalPermissions : PROBE_DENY_PERMISSIONS,
					(permission) => !Policy.can(grants, permission),
				),
				() => "probes:manage" as const,
			)
		: Str.includes("dashboard")(toolName)
			? "dashboards:edit"
			: "ai:act"

export type ApprovalCardOptions<M> = Readonly<{
	/** The viewer's permissions: without the one a decision takes, the buttons are locked. */
	grants: ReadonlyArray<Policy.Permission>
	toolName: string
	input: unknown
	timeZone: string
	resolved: "applied" | "denied" | undefined
	isRawOpen: boolean
	isDeciding: boolean
	onToggleRaw: M
	onApprove: M
	onDeny: M
}>

export const ApprovalCard = <M>(h: Html.H<M>, options: ApprovalCardOptions<M>) =>
	h.div
		.class("overflow-hidden rounded-md border border-severity-warn-a4 bg-severity-warn-a1 text-xs")
		.children(
			Item(h, { size: "xs", variant: "flush", className: "gap-2 px-3" }).children(
				ItemMedia(h, { variant: "icon" }).children(
					Icon(h, "CircleWarningIcon", { className: cn("size-3.5", TONE_TEXT.warn) }),
				),
				ItemContent(h).children(
					ItemTitle(h).children(
						h.span
							.class("font-prose")
							.children("Approval required: ", sentenceCase(toolLabel(options.toolName))),
					),
				),
			),
			h.div.class("border-t border-severity-warn-a3 bg-surface-well p-3").children(
				DashboardSummary(h, options.toolName, options.input) ??
					approvalSummary(h, options.input, options.timeZone, options.toolName),
				options.toolName === "investigate_probe"
					? [
							Typography(h, {
								as: "p",
								size: "xs",
								className: "mt-3 leading-relaxed",
							}).children(
								`For up to ${investigationLimits.duration_seconds} seconds, each opted-in process can record up to ${investigationLimits.max_events} events with the named argument and duration. Only approve values safe to store in traces and share with Maple AI. Maple requests an early stop once the requested event or comparison pair arrives and continues this investigation automatically.`,
							),
						]
					: [],
				TextLinkButton(h, { tone: "muted", size: "ui", weight: "medium", className: "mt-3 gap-1.5" })
					.on("click", options.onToggleRaw)
					.children(
						DisclosureChevron(h, { isOpen: options.isRawOpen }),
						options.isRawOpen ? "Hide raw input" : "Show raw input",
					),
				options.isRawOpen
					? [h.pre.class(cn("mt-2", RAW_CLASS)).children(stringify(options.input))]
					: [],
				options.resolved === "applied"
					? HStack(h, {
							gap: "1.5",
							align: "center",
							className: "mt-3 font-medium text-severity-info",
						}).children(Icon(h, "CircleCheckIcon", { className: "size-3.5 shrink-0" }), "Applied")
					: options.resolved === "denied"
						? HStack(h, {
								gap: "1.5",
								align: "center",
								className: "mt-3 font-medium text-muted-foreground",
							}).children(
								Icon(h, "CircleXmarkIcon", { className: "size-3.5 shrink-0" }),
								"Denied",
							)
						: h.div.class("mt-3").children(
								HStack(h, { gap: "2", align: "stretch" }).children(
									GatedControl(
										h,
										options,
										decidePermission(options.toolName, options.grants, "approve"),
										(isLocked) =>
											Button(
												h,
												{
													size: "sm",
													isLoading: options.isDeciding,
													isDisabled: isLocked,
												},
												["Approve"],
											).on("click", options.onApprove),
									),
									GatedControl(
										h,
										options,
										decidePermission(options.toolName, options.grants, "deny"),
										(isLocked) =>
											Button(
												h,
												{
													size: "sm",
													variant: "ghost",
													isDisabled: options.isDeciding || isLocked,
												},
												["Deny"],
											).on("click", options.onDeny),
									),
								),
							),
			),
		)

type AgentPresentation = Readonly<{ label: string; activity: string; icon: IconName }>

const AGENTS = new Map<string, AgentPresentation>([
	["explore", { label: "Explore", activity: "Exploring", icon: "MagnifierIcon" }],
	["investigation-planner", { label: "Planner", activity: "Planning", icon: "CompassIcon" }],
	["investigation-validator", { label: "Validator", activity: "Validating", icon: "ShieldIcon" }],
])

/** `agentPresentation`: a sub-agent's label and look. */
export const agentPresentation = (agent: string): AgentPresentation =>
	AGENTS.get(agent) ??
	(Str.startsWith("hypothesis-")(agent)
		? { label: "Hypothesis", activity: "Testing", icon: "CompassIcon" }
		: { label: humanize(agent), activity: "Working", icon: "FaceRobotIcon" })
