// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sections each monitor kind adds, then the service and who hears about it. */
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr } from "effect"
import { EveryUnit, type Form, GraceUnit, RecordType, ScheduleMode } from "../../../kit/uptime/form"
import { DestinationPicker } from "../../../kit/PickList"
import { type Draft, type H, InputField, NameSection, Section, SelectField } from "./fields"
import { UptimeFormMessage as Msg } from "./messages"

export const DESTINATION_MENU_ID = "uptime-form-destinations"

const isRecordType = (value: string): value is RecordType =>
	Arr.some(RecordType.literals, (type) => type === value)
const isUnit = (value: string): value is typeof EveryUnit.Type =>
	Arr.some(EveryUnit.literals, (unit) => unit === value)
const isGraceUnit = (value: string): value is typeof GraceUnit.Type =>
	Arr.some(GraceUnit.literals, (unit) => unit === value)
const isMode = (value: string): value is typeof ScheduleMode.Type =>
	Arr.some(ScheduleMode.literals, (mode) => mode === value)

export const TcpSection = (h: H, form: Form) => [
	Section(h, "Host and port", undefined, [
		HStack(h, { gap: "2", align: "start" }).children(
			InputField(h, {
				field: "host",
				label: "Host",
				value: form.host,
				placeholder: "db.example.com",
				className: "min-w-0 flex-1",
				isLabelHidden: true,
			}),
			InputField(h, {
				field: "port",
				label: "Port",
				value: form.port,
				placeholder: "5432",
				inputMode: "numeric",
				className: "w-24 shrink-0",
				isLabelHidden: true,
			}),
		),
	]),
	NameSection(h, form, "Defaults to host:port"),
]

/** A multi-step check's steps, read only here: the form edits the settings around them. */
export const MultistepSection = (h: H, form: Form) => [
	Section(
		h,
		"Steps",
		"Steps are set through the REST API (PATCH /v2/uptime_monitors/{id}); this form keeps them as they are.",
		[
			KeyValueList(h, { layout: "stacked", divided: true }).children(
				Arr.map(form.multistep?.steps ?? [], (step, index) =>
					KeyValue(
						h,
						{ label: `Step ${Num.increment(index)} · ${step.name}`, mono: true, wrap: true },
						[`${step.method ?? "GET"} ${step.url}`],
					),
				),
			),
		],
	),
	NameSection(h, form, "Name this check"),
]

export const DnsSection = (h: H, form: Form) => [
	Section(h, "Record", undefined, [
		HStack(h, { gap: "2", align: "start" }).children(
			SelectField(h, {
				id: "uptime-record-type",
				label: "Record type",
				isLabelHidden: true,
				value: form.recordType,
				entries: Arr.map(RecordType.literals, (type) => ({ value: type, label: type })),
				onChange: (value) => Msg.ChangedRecordType({ recordType: isRecordType(value) ? value : "A" }),
				className: "w-24 shrink-0",
			}),
			InputField(h, {
				field: "hostname",
				label: "Hostname",
				value: form.hostname,
				placeholder: "example.com",
				className: "min-w-0 flex-1",
				isLabelHidden: true,
			}),
		),
		InputField(h, {
			field: "expected",
			label: "Expected value (optional)",
			value: form.expected,
			placeholder: "Any answer passes when empty",
		}),
	]),
	NameSection(h, form, "Defaults to the record"),
]

const HeartbeatSchedule = (h: H, form: Form, timeZones: ReadonlyArray<string>) => {
	const zones = Arr.contains(timeZones, form.cronTimezone) ? timeZones : [form.cronTimezone, ...timeZones]
	return form.scheduleMode === "interval"
		? HStack(h, { gap: "2", align: "start" }).children(
				InputField(h, {
					field: "everyValue",
					label: "Every",
					value: form.everyValue,
					inputMode: "numeric",
					className: "w-24",
					isLabelHidden: true,
				}),
				SelectField(h, {
					id: "uptime-every-unit",
					label: "Unit",
					isLabelHidden: true,
					value: form.everyUnit,
					entries: Arr.map(EveryUnit.literals, (unit) => ({ value: unit, label: unit })),
					onChange: (value) => Msg.ChangedEveryUnit({ unit: isUnit(value) ? value : "hours" }),
					className: "w-32",
				}),
			)
		: HStack(h, { gap: "2", align: "start", wrap: true }).children(
				InputField(h, {
					field: "cronExpression",
					label: "Cron expression",
					value: form.cronExpression,
					placeholder: "0 2 * * *",
					className: "min-w-40 flex-1",
					isLabelHidden: true,
				}),
				SelectField(h, {
					id: "uptime-cron-timezone",
					label: "Time zone",
					isLabelHidden: true,
					value: form.cronTimezone,
					entries: Arr.map(zones, (zone) => ({ value: zone, label: zone })),
					onChange: (value) => Msg.ChangedText({ field: "cronTimezone", value }),
					className: "w-52",
				}),
			)
}

export const HeartbeatSection = (h: H, draft: Draft) => {
	const form = draft.form
	return [
		NameSection(h, form, "nightly-billing-export"),
		Section(h, "Expect a ping", undefined, [
			SegmentedSelect(h, {
				ariaLabel: "Schedule",
				size: "sm",
				className: "w-fit",
				value: form.scheduleMode,
				onChange: (value) => Msg.ChangedScheduleMode({ mode: isMode(value) ? value : "interval" }),
				options: [
					{ value: "interval", label: "Every…" },
					{ value: "cron", label: "Cron expression" },
				],
			}),
			HeartbeatSchedule(h, form, draft.timeZones),
		]),
		Section(h, "Grace period", "how late a ping may be", [
			HStack(h, { gap: "2", align: "start" }).children(
				InputField(h, {
					field: "graceValue",
					label: "Grace period",
					value: form.graceValue,
					inputMode: "numeric",
					className: "w-24",
					isLabelHidden: true,
				}),
				SelectField(h, {
					id: "uptime-grace-unit",
					label: "Grace unit",
					isLabelHidden: true,
					value: form.graceUnit,
					entries: Arr.map(GraceUnit.literals, (unit) => ({ value: unit, label: unit })),
					onChange: (value) =>
						Msg.ChangedGraceUnit({ unit: isGraceUnit(value) ? value : "minutes" }),
					className: "w-32",
				}),
			),
		]),
	]
}

/** Optional service, from the services traced in the last day. */
export const ServiceSection = (h: H, draft: Draft) => {
	const current = draft.form.serviceName
	const names =
		current === "" || Arr.contains(draft.services, current)
			? draft.services
			: [current, ...draft.services]
	return Section(h, "Service", "optional", [
		SelectField(h, {
			id: "uptime-service",
			label: "Service",
			isLabelHidden: true,
			value: current,
			entries: [
				{ value: "", label: "No service" },
				...Arr.map(names, (name) => ({ value: name, label: name })),
			],
			onChange: (value) => Msg.ChangedText({ field: "serviceName", value }),
			className: "max-w-xs",
		}),
	])
}

/** Who hears about it: the chosen destinations and a menu of the rest. */
export const NotifySection = (h: H, draft: Draft) =>
	Section(h, "Notify", undefined, [
		DestinationPicker(h, {
			menuId: DESTINATION_MENU_ID,
			rows: draft.destinations,
			selectedIds: draft.form.destinationIds,
			onPick: (id) => Msg.PickedDestination({ id }),
			onRemove: (id) => Msg.RemovedDestination({ id }),
			emptyText: "Nobody yet. The incident still opens in the inbox.",
		}),
	])
