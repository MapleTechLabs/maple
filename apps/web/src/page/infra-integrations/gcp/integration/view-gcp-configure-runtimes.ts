import type { GcpLogRuntime } from "@maple/primitives"
import { PRETTY_LINES } from "./gcp-classes"
import { cn } from "@maple/ui/lib/utils"
import { GCP_LOG_RUNTIMES } from "../connector-state"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alert, alertDescription, alertTitle } from "@maple/views/ui/alert"
import { button } from "@maple/views/ui/button"
import { dividedList } from "@maple/views/ui/rule"
import { field, fieldDescription, type FieldIds, fieldLabel, type FieldState } from "@maple/views/ui/field"
import * as Checkbox from "@maple/views/ui/checkbox"
import { labelIdOf } from "@maple/views/ui/choice"
import { icon } from "@maple/views/ui/icon"
import { OTEL_DOCS } from "./gcp-configure-copy"
import type { Message } from "../../../integrations/message"
import { GCP_LINK, toHub } from "./view-gcp-parts"
import { GcpMessage } from "./gcp"
import { externalLink } from "./view-gcp-configure-parts"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { hstack } from "@maple/views/ui/stack"

type H = HtmlBuilder<Message>

const FORWARD_ID = "gcp-forward"

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const runtimeRow = (
	h: H,
	forwardId: string,
	value: GcpLogRuntime,
	label: string,
	hint: string,
	checked: boolean,
): Html => {
	const inputId = `${forwardId}-${value}`
	const ids: FieldIds = { control: inputId, label: labelIdOf(inputId), error: `${inputId}-error` }
	return field(
		h,
		{
			className:
				"grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-0.5 px-3.5 py-2.5 sm:grid-cols-[auto_11.875rem_1fr]",
			state: IDLE,
		},
		[
			...Checkbox.view(h, {
				model: { isChecked: checked },
				toParentMessage: () => toHub(GcpMessage.ToggledGcpRuntime({ runtime: value })),
				id: `${inputId}-checkbox`,
				inputId,
			}),
			fieldLabel(h, { ids, state: IDLE, className: "sm:text-sm/5" }, [label]),
			fieldDescription(h, { ids, state: IDLE, className: "col-start-2 text-pretty sm:col-start-3" }, [
				hint,
			]),
		],
	)
}

/** `forwardId` names the fieldset and prefixes its checkboxes: unique per field on a page. */
export const runtimeFields = (
	h: H,
	runtimes: ReadonlyArray<GcpLogRuntime>,
	forwardId: string = FORWARD_ID,
): Html =>
	h.fieldset(
		[h.AriaLabelledBy(forwardId), h.Class("flex flex-col gap-2.5 pt-1")],
		[
			hstack(
				h,
				{ align: "baseline", justify: "between", wrap: true, className: "gap-x-4 gap-y-1 text-xs/5" },
				[
					typography(h, { weight: "medium", attributes: [h.Id(forwardId)] }, [
						"Forward application output from Google Cloud",
					]),
					button(
						h,
						{
							variant: "link",
							size: "xs",
							className: cn(
								typographyClass({
									size: "xs",
									tone: "muted",
									weight: "normal",
									hoverTone: "foreground",
									className: "h-auto p-0",
								}),
								GCP_LINK,
							),
							attributes: [h.OnClick(toHub(GcpMessage.ClickedGcpUseOpenTelemetry()))],
						},
						["Use OpenTelemetry instead"],
					),
				],
			),
			dividedList(
				h,
				{ as: "div" },
				Arr.map(GCP_LOG_RUNTIMES, ({ value, label, hint }) =>
					runtimeRow(h, forwardId, value, label, hint, runtimes.includes(value)),
				),
			),
			// Maple does not know which workloads send their logs another way: the call is the admin's.
			alert(h, { variant: "warn", size: "sm", role: "note" }, [
				icon(h, "AlertWarningIcon", { size: 14 }),
				alertTitle(h, ["Only for workloads that don't send logs over OpenTelemetry"]),
				alertDescription(
					h,
					[
						"Otherwise every line arrives twice, both count toward your plan, and the Google Cloud copy has no trace link. ",
						externalLink(h, `${OTEL_DOCS}#application-output`, "Details"),
					],
					PRETTY_LINES,
				),
			]),
		],
	)
