/** The uptime form's edits as pure steps on the draft, shared by the page's update and its tests. */
import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr } from "effect"
import { defaultName, wireConfig } from "../../../kit/uptime/form-derive"
import {
	ASSERTION_OPS,
	type AssertionDraft,
	type AssertionType,
	type Form,
	MonitorKind,
	type TextField,
} from "../../../kit/uptime/form"

const isKind = (value: string): value is Form["kind"] =>
	Arr.some(MonitorKind.literals, (kind) => kind === value)

/** The route's `?kind=`, HTTP when missing or unknown. */
export const kindOf = (raw: string | undefined): Form["kind"] =>
	raw !== undefined && isKind(raw) ? raw : "http"

/** Until a name is typed it follows the target: the URL, `host:port`, or `<type> <hostname>`. */
export const named = (form: Form): Form => (form.isNameEdited ? form : { ...form, name: defaultName(form) })

/** `patch` over the form, the name following the target. */
export const withPatch = (form: Form, patch: Partial<Form>): Form => named({ ...form, ...patch })

export const changedText = (form: Form, field: TextField, value: string): Form =>
	field === "name"
		? { ...form, name: value, isNameEdited: value !== "" }
		: withPatch(form, { [field]: value })

export const mapAssertion = (form: Form, id: number, change: (row: AssertionDraft) => AssertionDraft): Form =>
	withPatch(form, { assertions: Arr.map(form.assertions, (row) => (row.id === id ? change(row) : row)) })

export const addAssertion = (form: Form): Form =>
	withPatch(form, {
		assertions: [
			...form.assertions,
			{ id: form.nextAssertionId, type: "body", op: "contains", target: "", value: "" },
		],
		nextAssertionId: Num.increment(form.nextAssertionId),
	})

/** A row switched to `type`: its first operator and that type's starting value. */
export const retyped = (row: AssertionDraft, type: AssertionType): AssertionDraft => ({
	...row,
	type,
	op: ASSERTION_OPS[type][0]?.value ?? "",
	value: type === "status" ? "2xx" : type === "latency" ? "2000" : "",
	target: "",
})

/** The tested config as a comparable key; destinations and name are not part of it. */
export const configKey = (form: Form): string => encodeJson(wireConfig(form))
