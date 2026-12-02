// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The log filter under Logs on the data step, as `view-gcp-configure-filter`, `-filter-mode` and
 * `-runtimes`: closed on its current choice; open, keep or replace an existing sink's filter, and
 * forward application output from the runtimes picked.
 */
import { PRETTY_LINES, SUMMARY_TERM } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { Html } from "@effect/ui/html"
import type { GcpLogRuntime } from "@maple/primitives"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { labelIdOf } from "@maple/views/kit/Choice"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { Field, FieldDescription, type FieldIds, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import { GCP_LOG_RUNTIMES, gcpLogFilterChoice } from "../../../../page/infra-integrations/gcp/connector-state"
import {
	DOCS,
	FILTER_MODES,
	OTEL_DOCS,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import {
	filterShort,
	runtimeLabels,
} from "../../../../page/infra-integrations/gcp/integration/view-gcp-configure-filter"
import { ExternalLink, GCP_LINK, LINK_BUTTON_CLASS } from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

const PANEL_ID = "gcp-log-filter-panel"
const FORWARD_ID = "gcp-forward"
const MODE_ID = "gcp-filter-mode"

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(FILTER_MODES, (mode) => ({
	_tag: "Item",
	item: { value: mode.value, label: mode.label },
}))

/** The mode by name, with what it does beside it. */
const FilterMode = (h: H, value: string) =>
	Option.match(
		Arr.findFirst(FILTER_MODES, (entry) => entry.value === value),
		{
			onNone: () => [],
			onSome: (mode) => [
				HStack(h, { gap: "2.5", align: "baseline", shrink: true, as: "span" }).children(
					Typography(h, { weight: "medium", className: "shrink-0" }).children(mode.label),
					Typography(h, { size: "xs", tone: "muted", truncate: true }).children(mode.hint),
				),
			],
		},
	)

const FilterModeSelect = (h: H, keep: boolean) =>
	Select(h, {
		key: MODE_ID,
		props: { id: MODE_ID, value: keep ? "keep" : "set", entries: ENTRIES },
		onEmit: { ChangedValue: ({ value }) => Msg.ChangedFilterMode({ value }) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries: ENTRIES,
					className: "w-full",
					renderValue: (value) => FilterMode(h, value),
					renderItem: (option) => FilterMode(h, option.value),
				}),
			),
	})

const SummaryRow = (h: H, mark: ReturnType<typeof Icon<Msg>>, term: string, detail: string) =>
	h.div
		.class(
			"grid grid-cols-[1rem_1fr] items-center gap-x-3 gap-y-0.5 px-3.5 py-2.5 sm:grid-cols-[1rem_11.875rem_1fr]",
		)
		.children(
			HStack(h, {
				align: "stretch",
				justify: "center",
				as: "span",
				className: "text-muted-foreground",
			}).children(mark),
			h.dt.class(SUMMARY_TERM).children(term),
			h.dd
				.class("col-start-2 font-prose text-xs text-pretty text-muted-foreground sm:col-start-3")
				.children(detail),
		)

const RuntimeRow = (h: H, value: GcpLogRuntime, label: string, hint: string, checked: boolean) => {
	const inputId = `${FORWARD_ID}-${value}`
	const ids: FieldIds = { control: inputId, label: labelIdOf(inputId), error: `${inputId}-error` }
	return Field(h, {
		className:
			"grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-0.5 px-3.5 py-2.5 sm:grid-cols-[auto_11.875rem_1fr]",
		state: IDLE,
	}).children(
		...Checkbox(h, {
			id: `${inputId}-checkbox`,
			inputId,
			isChecked: checked,
			onToggle: Msg.ToggledRuntime({ runtime: value }),
		}),
		FieldLabel(h, { ids, state: IDLE, className: "sm:text-sm/5" }).children(label),
		FieldDescription(h, {
			ids,
			state: IDLE,
			className: "col-start-2 text-pretty sm:col-start-3",
		}).children(hint),
	)
}

const RuntimeFields = (h: H, runtimes: ReadonlyArray<GcpLogRuntime>) =>
	h.fieldset.attrs({ "aria-labelledby": FORWARD_ID, class: "flex flex-col gap-2.5 pt-1" }).children(
		HStack(h, {
			align: "baseline",
			justify: "between",
			wrap: true,
			className: "gap-x-4 gap-y-1 text-xs/5",
		}).children(
			Typography(h, { weight: "medium" })
				.attr("id", FORWARD_ID)
				.children("Forward application output from Google Cloud"),
			Button(h, { variant: "link", size: "xs", className: cn(LINK_BUTTON_CLASS, GCP_LINK) }, [
				"Use OpenTelemetry instead",
			]).on("click", Msg.ClickedUseOpenTelemetry()),
		),
		DividedList(h, { as: "div" }).children(
			...Arr.map(GCP_LOG_RUNTIMES, ({ value, label, hint }) =>
				RuntimeRow(h, value, label, hint, runtimes.includes(value)),
			),
		),
		// Maple does not know which workloads send their logs another way: the call is the admin's.
		Alert(h, { variant: "warn", size: "sm", role: "note" }).children(
			Icon(h, "AlertWarningIcon", { size: 14 }),
			AlertTitle(h).children("Only for workloads that don't send logs over OpenTelemetry"),
			AlertDescription(h, PRETTY_LINES).children(
				"Otherwise every line arrives twice, both count toward your plan, and the Google Cloud copy has no trace link. ",
				ExternalLink(h, `${OTEL_DOCS}#application-output`, "Details"),
			),
		),
	)

/** The ticks are an escape hatch: a workload sending over OpenTelemetry would store each line twice. */
const ForwardOutputPrompt = (h: H) =>
	HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-4 gap-y-2 pt-1",
	}).children(
		h.span
			.class("font-prose text-xs/5 text-muted-foreground")
			.children("No way to add OpenTelemetry to a workload?"),
		Button(h, { variant: "outline", size: "sm" }, ["Forward application output instead"]).on(
			"click",
			Msg.ClickedForwardOutput(),
		),
	)

const FilterField = (h: H, configure: GcpConfigure, sinkExists: boolean, logRouter: string | undefined) => {
	const choice = gcpLogFilterChoice(configure.filter, sinkExists)
	const state: FieldState = { ...IDLE, isFilled: sinkExists }
	return Field(h, { className: "items-stretch gap-2.5", state }).children(
		HStack(h, {
			gap: "4",
			align: "baseline",
			justify: "between",
			className: typographyClass({ size: "xs", tone: "muted" }),
		}).children(
			h.span,
			choice.keep && logRouter !== undefined
				? ExternalLink(h, logRouter, "Current filter in Log Router")
				: ExternalLink(h, `${DOCS}#log-filter`, "Custom filter"),
		),
		sinkExists && FilterModeSelect(h, choice.keep),
		!choice.keep &&
			VStack(h, { gap: "2.5" }).children(
				DividedList(h, { as: "dl" }).children(
					SummaryRow(
						h,
						Icon(h, "CheckIcon", { size: 14, className: "text-severity-info" }),
						"Platform logs",
						"Requests, deploys, crashes, scaling, and admin activity for the audit log",
					),
					SummaryRow(
						h,
						// Off reads as off: a cross, not an ambiguous dash; ticked runtimes get a check.
						choice.runtimes.length === 0
							? Icon(h, "XmarkIcon", { size: 14 })
							: Icon(h, "CheckIcon", { size: 14, className: "text-severity-info" }),
						"Application output",
						choice.runtimes.length === 0
							? "Not collected: stdout and stderr stay in Google Cloud"
							: `stdout and stderr, from ${runtimeLabels(choice.runtimes)} only`,
					),
				),
				h.p
					.class(
						"flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 font-prose text-xs/5 text-pretty text-muted-foreground",
					)
					.children(
						"Send application logs with your OpenTelemetry setup, where they link to traces.",
						ExternalLink(h, OTEL_DOCS, "Set up OpenTelemetry"),
					),
				choice.forwardsOutput ? RuntimeFields(h, choice.runtimes) : ForwardOutputPrompt(h),
			),
	)
}

/** The log filter under Logs, closed on its current choice; `logRouter` links the sink's current filter. */
export const LogFilter = (
	h: H,
	configure: GcpConfigure,
	sinkExists: boolean,
	logRouter: string | undefined,
) =>
	CollapsibleView(
		h,
		{
			isOpen: configure.isFilterOpen,
			onToggle: Msg.ClickedLogFilter(),
			panelId: PANEL_ID,
			className: "rounded-md border border-border-subtle bg-surface-sunken",
			triggerClassName:
				"group flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
			trigger: [
				Typography(h, { tone: "foreground" }).children("Log filter"),
				Typography(h, { tone: "muted", truncate: true }).children(
					filterShort(gcpLogFilterChoice(configure.filter, sinkExists)),
				),
				Icon(h, "ChevronDownIcon", {
					size: 12,
					className:
						"ml-auto shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-180",
				}),
			],
		},
		[
			h.div
				.class("border-t border-border-subtle p-3")
				.children(FilterField(h, configure, sinkExists, logRouter)),
		],
	)
