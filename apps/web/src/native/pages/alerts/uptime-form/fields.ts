// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime form's fields: text and select rows, the request, its checks and its cadence. */
import type { UptimeMonitorId } from "@maple/domain"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { NativeSelect, nativeOption } from "@maple/views/kit/NativeSelect"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import {
	ASSERTION_OPS,
	ASSERTION_TYPES,
	type AssertionDraft,
	AssertionType,
	type Form,
	HttpMethod,
	INTERVALS,
	type TextField,
} from "../../../../page/kit/uptime/form"
import { FormSection } from "../../../kit/FormSection"
import { UptimeFormMessage as Msg } from "./messages"

export type H = Html.H<Msg>

/** What the sections draw from: the form and the org's services, zones and destinations. */
export type Draft = Readonly<{
	form: Form
	/** The monitor being edited; `null` creates. */
	editingId: UptimeMonitorId | null
	services: ReadonlyArray<string>
	timeZones: ReadonlyArray<string>
	/** `null` until the destinations sync. */
	destinations: ReadonlyArray<AlertDestinationRow> | null
}>

const changed = (field: TextField) => (value: string) => Msg.ChangedText({ field, value })

const FieldLabel = (h: H, id: string, text: string, isHidden: boolean | undefined) =>
	Label(h, {
		className: isHidden === true ? "sr-only" : typographyClass({ size: "xs", tone: "muted" }),
	})
		.attr("for", id)
		.children(text)

export const InputField = (
	h: H,
	options: Readonly<{
		field: TextField
		label: string
		value: string
		placeholder?: string
		suffix?: string
		hint?: string
		inputMode?: "numeric" | "text"
		className?: string
		/** The row already names it; the label stays for screen readers. */
		isLabelHidden?: boolean
	}>,
) => {
	const id = `uptime-${options.field}`
	const bind = <B extends ReturnType<typeof Input<Msg>>>(input: B) =>
		input
			.attrs({
				placeholder: options.placeholder,
				inputmode: options.inputMode === "numeric" ? "numeric" : undefined,
			})
			.value(options.value)
			.on("input", ({ value }) => changed(options.field)(value))
	return h.div
		.class(cn(vstackClass({ gap: "1.5" }), options.className))
		.children(
			FieldLabel(h, id, options.label, options.isLabelHidden),
			options.suffix === undefined
				? bind(Input(h, { id }))
				: InputGroup(h).children(
						bind(InputGroupInput(h, { id })),
						InputGroupAddon(h, { align: "inline-end" }).children(
							InputGroupText(h).children(options.suffix),
						),
					),
			options.hint !== undefined &&
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(options.hint),
		)
}

export const SelectField = (
	h: H,
	options: Readonly<{
		id: string
		label: string
		value: string
		entries: ReadonlyArray<{ value: string; label: string }>
		onChange: (value: string) => Msg
		className?: string
		isLabelHidden?: boolean
	}>,
) =>
	h.div.class(cn(vstackClass({ gap: "1.5" }), options.className)).children(
		FieldLabel(h, options.id, options.label, options.isLabelHidden),
		NativeSelect(
			h,
			// Fills its slot, so stacked rows line their controls up.
			{ value: options.value, className: "w-full" },
			Arr.map(options.entries, (entry) => nativeOption(entry.value, entry.label)),
		)
			.attr("id", options.id)
			.on("change", ({ value }) => options.onChange(value)),
	)

/** One row of the form card: what it is on the left, its controls on the right. */
export const Section = (h: H, title: string, hint: string | undefined, children: View.Children<Msg>) =>
	FormSection(h, { title, hint }, children)

/** The monitor's name, its own row so every kind places it the same way. */
export const NameSection = (h: H, form: Form, placeholder: string) =>
	Section(h, "Name", undefined, [
		InputField(h, { field: "name", label: "Name", value: form.name, placeholder, isLabelHidden: true }),
	])

const isMethod = (value: string): value is HttpMethod =>
	Arr.some(HttpMethod.literals, (method) => method === value)
const isAssertionType = (value: string): value is AssertionType =>
	Arr.some(AssertionType.literals, (type) => type === value)

const LabelledTextarea = (
	h: H,
	field: "headers" | "body",
	label: string,
	value: string,
	placeholder?: string,
) =>
	VStack(h, { gap: "1.5" }).children(
		FieldLabel(h, `uptime-${field}`, label, false),
		Textarea(h, { id: `uptime-${field}` })
			.attr("placeholder", placeholder)
			.value(value)
			.on("input", ({ value: next }) => changed(field)(next)),
	)

/** Method and URL with the collapsible headers and body editor, then the name. */
export const RequestSection = (h: H, form: Form, isAdvancedOpen: boolean) => [
	Section(h, "Request", undefined, [
		HStack(h, { gap: "2", align: "end" }).children(
			SelectField(h, {
				id: "uptime-method",
				label: "Method",
				isLabelHidden: true,
				value: form.method,
				entries: Arr.map(HttpMethod.literals, (method) => ({ value: method, label: method })),
				onChange: (value) => Msg.ChangedMethod({ method: isMethod(value) ? value : "GET" }),
				className: "w-24 shrink-0",
			}),
			InputField(h, {
				field: "url",
				label: "URL",
				value: form.url,
				placeholder: "https://api.example.com/health",
				className: "min-w-0 flex-1",
				isLabelHidden: true,
			}),
		),
		h.details
			.class("group")
			.attr("open", isAdvancedOpen ? "" : undefined)
			.children(
				h.summary
					.class(
						"flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground [&::-webkit-details-marker]:hidden",
					)
					.children(
						Icon(h, "ChevronRightIcon", {
							size: 12,
							className: "transition-transform group-open:rotate-90",
						}),
						"Headers, body and auth",
					),
				VStack(h, { gap: "3", className: "mt-2" }).children(
					LabelledTextarea(
						h,
						"headers",
						"Headers, one per line",
						form.headers,
						"Authorization: Bearer …",
					),
					form.method === "POST" && LabelledTextarea(h, "body", "Body", form.body),
				),
			),
	]),
	NameSection(h, form, "Defaults to the URL"),
]

const AssertionRow = (h: H, row: AssertionDraft, index: number) => {
	const needsTarget = row.type === "json_path" || row.type === "header"
	const check = `Check ${index + 1}`
	return HStack(h, { gap: "2", wrap: true, as: "li" })
		.key(String(row.id))
		.children(
			SelectField(h, {
				id: `uptime-assertion-${row.id}-type`,
				label: `${check} type`,
				isLabelHidden: true,
				value: row.type,
				entries: ASSERTION_TYPES,
				onChange: (value) =>
					Msg.ChangedAssertionType({ id: row.id, type: isAssertionType(value) ? value : "status" }),
				className: "w-40",
			}),
			needsTarget &&
				h.div.class("w-36").children(
					Input(h, { id: `uptime-assertion-${row.id}-target` })
						.attrs({
							"aria-label": row.type === "header" ? `${check} header name` : `${check} path`,
							placeholder: row.type === "header" ? "content-type" : "$.status",
						})
						.value(row.target)
						.on("input", ({ value }) =>
							Msg.ChangedAssertion({ id: row.id, part: "target", value }),
						),
				),
			SelectField(h, {
				id: `uptime-assertion-${row.id}-op`,
				label: `${check} operator`,
				isLabelHidden: true,
				value: row.op,
				entries: ASSERTION_OPS[row.type],
				onChange: (value) => Msg.ChangedAssertion({ id: row.id, part: "op", value }),
				className: "w-32",
			}),
			row.op !== "exists"
				? h.div.class("min-w-32 flex-1").children(
						Input(h, { id: `uptime-assertion-${row.id}-value` })
							.attrs({
								"aria-label": `${check} value`,
								placeholder: row.type === "latency" ? "Milliseconds" : undefined,
							})
							.value(row.value)
							.on("input", ({ value }) =>
								Msg.ChangedAssertion({ id: row.id, part: "value", value }),
							),
					)
				: h.span.class("flex-1"),
			IconButton(h, { variant: "ghost-muted", label: `Remove check ${index + 1}` }, [
				Icon(h, "XmarkIcon"),
			]).on("click", Msg.RemovedAssertion({ id: row.id })),
		)
}

/** "Up when": every row must pass. */
export const AssertionsSection = (h: H, form: Form) =>
	Section(h, "Up when", "every check passes", [
		form.assertions.length > 0 &&
			VStack(h, { gap: "2", as: "ul" }).children(
				Arr.map(form.assertions, (row, index) => AssertionRow(h, row, index)),
			),
		h.div.children(
			Button(h, { variant: "ghost-muted", size: "xs", className: "-ml-2" }, [
				Icon(h, "PlusIcon"),
				"Add check",
			]).on("click", Msg.AddedAssertion()),
		),
	])

/** A short numeric input with its unit, inline in a sentence. */
const InlineNumber = (h: H, field: TextField, labelText: string, value: string, unit: string) =>
	HStack(h, { gap: "2" }).children(
		Label(h, { className: typographyClass({ size: "sm", tone: "muted" }) })
			.attr("for", `uptime-${field}`)
			.children(labelText),
		InputGroup(h, { className: "w-36 shrink-0" }).children(
			InputGroupInput(h, { id: `uptime-${field}`, className: "min-w-0" })
				.attr("inputmode", "numeric")
				.value(value)
				.on("input", ({ value: next }) => changed(field)(next)),
			InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children(unit)),
		),
	)

/** Cadence, then failures in a row and the timeout on one line. */
export const ScheduleSection = (h: H, form: Form) =>
	Section(h, "Check every", undefined, [
		SegmentedSelect(h, {
			ariaLabel: "Check every",
			size: "sm",
			className: "w-fit",
			value: String(form.intervalSeconds),
			onChange: (value) => Msg.PickedInterval({ seconds: Number(value) }),
			options: Arr.map(INTERVALS, (interval) => ({
				value: String(interval.seconds),
				label: interval.label,
			})),
		}),
		HStack(h, { align: "center", wrap: true, className: "gap-x-5 gap-y-2" }).children(
			InlineNumber(h, "failuresToDown", "Down after", form.failuresToDown, "failures"),
			InlineNumber(h, "timeoutMs", "Timeout", form.timeoutMs, "ms"),
		),
	])
