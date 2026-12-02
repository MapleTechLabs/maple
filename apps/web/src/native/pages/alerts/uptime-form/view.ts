// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime form's own pieces: the kind picker, the test panel and the notices over the action bar. */
import type { V2UptimeMonitorTestResult } from "@maple/domain/http/v2"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { failureMessage, type LoadFailure } from "@maple/views/data/load-failure"
import { hstackClass } from "@maple/views/ui/stack"
import { typographyClass } from "@maple/views/ui/typography"
import { String as Str, Array as Arr, Option } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import type { MonitorCostNotice } from "../../../../page/kit/billing/uptime-allowance"
import { LIMIT_REACHED_CODE } from "../../../../page/kit/uptime/commands"
import { formatMs } from "../../../../page/kit/uptime/derive"
import {
	ASSERTION_OPS,
	type AssertionDraft,
	type Form,
	type MonitorKind,
} from "../../../../page/kit/uptime/form"
import { FormSection } from "../../../kit/FormSection"
import { UptimePanelBody } from "../../../kit/UptimeParts"
import type { H } from "./fields"
import { UptimeFormMessage as Msg } from "./messages"

const BILLING_HREF = hrefOf(AppRoute.Settings({ search: { tab: "billing" } }))

const KINDS: ReadonlyArray<{ kind: MonitorKind; label: string; icon: IconName; description: string }> = [
	{
		kind: "http",
		label: "HTTP",
		icon: "GlobeIcon",
		description: "Checks the status, response time, a keyword or JSON in the body.",
	},
	{
		kind: "tcp",
		label: "TCP port",
		icon: "ServerIcon",
		description: "Checks that a host and port accept connections.",
	},
	{
		kind: "dns",
		label: "DNS record",
		icon: "NetworkNodesIcon",
		description: "Checks that a record resolves to the value you expect.",
	},
	{
		kind: "multistep",
		label: "Multi-step",
		icon: "UnorderedListIcon",
		description: "Runs HTTP requests in order, passing values from one response to the next.",
	},
	{
		kind: "heartbeat",
		label: "Heartbeat",
		icon: "PulseIcon",
		description: "Your job pings Maple, and Maple alerts when the pings stop.",
	},
]

/** The kind as a segmented control; the picked kind's sentence sits under it. */
export const KindPicker = (h: H, form: Form, isEdit: boolean) =>
	FormSection(h, { title: "Type", isCompact: true }, [
		VStack(h, { gap: "2", shrink: true }).children(
			SegmentedSelect(h, {
				ariaLabel: "Monitor type",
				size: "sm",
				// Four labelled kinds outgrow a phone column, so the track wraps like the old picker.
				className: "w-fit flex-wrap",
				value: form.kind,
				onChange: (kind) => Msg.PickedKind({ kind }),
				// Editing keeps the kind; multi-step steps are written through the API, so it is not offered new.
				options: Arr.map(KINDS, (option) => ({
					value: option.kind,
					label: option.label,
					icon: Icon(h, option.icon, { size: 14 }),
					isDisabled:
						(isEdit && option.kind !== form.kind) || (!isEdit && option.kind === "multistep"),
				})),
			}),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				Option.getOrElse(
					Option.map(
						Arr.findFirst(KINDS, (option) => option.kind === form.kind),
						(found) => found.description,
					),
					() => "",
				),
			),
		),
	])

const describeAssertion = (row: AssertionDraft): string => {
	const op = Option.getOrElse(
		Option.map(
			Arr.findFirst(ASSERTION_OPS[row.type], (entry) => entry.value === row.op),
			(found) => found.label,
		),
		() => row.op,
	)
	switch (row.type) {
		case "status":
			return `Status code ${op} ${row.value}`
		case "latency":
			return `Response time under ${row.value} ms`
		case "body":
			return `Body ${op} "${row.value}"`
		case "json_path":
			return row.op === "exists"
				? `JSON path ${row.target} exists`
				: `JSON path ${row.target} equals ${row.value}`
		case "header":
			return row.op === "exists"
				? `Header ${row.target} exists`
				: `Header ${row.target} ${op} ${row.value}`
	}
}

/** What the test run says: the status and time, each check or the failed one, and the body's start. */
const TestResultBody = (h: H, form: Form, result: V2UptimeMonitorTestResult) => [
	h.p
		.class(hstackClass({ gap: "2", align: "baseline" }))
		.children(
			h.span
				.class(cn("font-mono text-2xl font-semibold", TONE_TEXT[result.ok ? "ok" : "crit"]))
				.children(result.status_code === null ? "No response" : String(result.status_code)),
			Typography(h, { size: "xs", tone: "muted", mono: true }).children(formatMs(result.duration_ms)),
		),
	result.error !== null && h.p.class(cn("text-sm", TONE_TEXT.crit)).children(result.error),
	VStack(h, { gap: "1.5", as: "ul", className: typographyClass({ size: "sm" }) }).children(
		result.ok
			? Arr.map(form.assertions, (row) =>
					HStack(h, { gap: "2", as: "li" })
						.key(String(row.id))
						.children(
							Icon(h, "CheckIcon", { size: 14, className: "shrink-0 text-severity-info" }),
							describeAssertion(row),
						),
				)
			: h.li
					.class(cn(hstackClass({ gap: "2" }), TONE_TEXT.crit))
					.children(Icon(h, "XmarkIcon"), result.failed_assertion ?? "The check did not pass."),
	),
	result.body_prefix !== null &&
		h.pre
			.class(
				"max-h-40 overflow-auto rounded-md bg-surface-sunken p-2 font-mono text-xs whitespace-pre-wrap",
			)
			.children(result.body_prefix, result.body_truncated && "…"),
]

/** The HTTP form's side panel: run the check once before saving it. */
export const TestPanel = (
	h: H,
	options: Readonly<{
		form: Form
		isTesting: boolean
		result: V2UptimeMonitorTestResult | null
		failure: LoadFailure | null
	}>,
) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Test check",
			action: Button(
				h,
				{
					size: "sm",
					variant: "outline",
					isLoading: options.isTesting,
					isDisabled: Str.trim(options.form.url) === "",
				},
				[Icon(h, "ArrowRotateClockwiseIcon"), options.result === null ? "Run test" : "Run again"],
			).on("click", Msg.ClickedTest()),
		}),
		UptimePanelBody(h).children(
			VStack(h, { gap: "3" }).children(
				options.failure !== null
					? Typography(h, { size: "sm", tone: "destructive", as: "p" })
							.attr("role", "alert")
							.children(options.failure.message)
					: options.result === null
						? Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
								"Run the check once from Ashburn, US before you save it.",
							)
						: TestResultBody(h, options.form, options.result),
			),
		),
	)

/** The callout above the create button that says what the next uptime monitor costs. */
export const MonitorCostCallout = (h: H, notice: MonitorCostNotice, className: string) =>
	Alert(h, { variant: notice.tone, size: "sm", role: "status", className }).children(
		Icon(h, "CreditCardIcon"),
		AlertTitle(h, "text-foreground").children(notice.title),
		AlertDescription(h).children(notice.body),
		notice.needsCard &&
			AlertAction(h).children(LinkButton(h, { size: "sm", href: BILLING_HREF }, ["Add card"])),
	)

/** The last save's failure, in the server's words: the plan's limit, or why it was refused. */
export const SaveFailureNotice = (h: H, failure: LoadFailure, className: string) =>
	failure.code === LIMIT_REACHED_CODE
		? Alert(h, { variant: "warn", size: "sm", className }).children(
				Icon(h, "CircleWarningIcon"),
				AlertTitle(h).children("Uptime monitor limit reached"),
				AlertDescription(h).children(failure.message),
			)
		: Alert(h, { variant: "crit", size: "sm", className }).children(
				Icon(h, "CircleXmarkIcon"),
				AlertTitle(h).children("Couldn't save the monitor"),
				AlertDescription(h).children(failureMessage(failure)),
			)

/** What happens after creating, for the kinds without a test run; editing has nothing to announce. */
export const AfterSaveNote = (h: H, kind: MonitorKind) =>
	h.p
		.class(typographyClass({ size: "xs", tone: "muted", className: "px-1" }))
		.children(
			kind === "heartbeat"
				? "The ping URL appears after you create the monitor."
				: "The first check runs from Ashburn, US right after you create the monitor.",
		)
