// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { pickerView } from "../../../../page/status-pages/shared/picker-view"
import { BUILDER_MONITORS } from "../builder-states"
import { emptyPicker, type Picker, PickerMessage, seedPicker, updatePicker } from "./picker"
import { PickerView } from "./PickerView"

const steps = (picker: Picker, messages: ReadonlyArray<PickerMessage>): Picker =>
	Arr.reduce(messages, picker, (current, message) => updatePicker(current, message).picker)

const SEEDED = seedPicker(BUILDER_MONITORS, true)
const WITH_MANUAL = steps(SEEDED, [PickerMessage.ClickedAddManual(), PickerMessage.ClickedOpenUrl()])
const URL_REFUSED = steps(SEEDED, [
	PickerMessage.ClickedOpenUrl(),
	PickerMessage.ChangedUrl({ value: "" }),
	PickerMessage.SubmittedUrl(),
])
const CREATING = steps(SEEDED, [
	PickerMessage.ClickedOpenUrl(),
	PickerMessage.ChangedUrl({ value: "api.acme.dev" }),
	PickerMessage.SubmittedUrl(),
])

const CASES: ReadonlyArray<
	readonly [string, Picker, Readonly<{ isDisabled?: boolean; isOrderable?: boolean }>]
> = [
	["seeded", SEEDED, {}],
	["unchecked", seedPicker(BUILDER_MONITORS, false), {}],
	["a manual row and the URL field", WITH_MANUAL, {}],
	["a refused URL", URL_REFUSED, {}],
	["a monitor being created", CREATING, {}],
	["empty", seedPicker([], true), {}],
	["nothing at all", emptyPicker, {}],
	["disabled", WITH_MANUAL, { isDisabled: true }],
	["not orderable", WITH_MANUAL, { isOrderable: false }],
]

describe("status page picker view parity", () => {
	it.each(CASES)("draws %s", async (_name, picker, extra) => {
		const options = {
			picker,
			monitors: BUILDER_MONITORS,
			idPrefix: "p",
			toMessage: (message: PickerMessage) => message,
			...extra,
		}
		expect(
			await parityDifference(
				(h) => pickerView(h, options),
				(h) => PickerView(h, options),
			),
		).toBeNull()
	})
})
