// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Policy from "@maple/domain/policy"
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import {
	componentFields,
	componentList,
	removeButton,
} from "../../../../page/status-pages/shared/component-list"
import { emptyComponentForm } from "../../../../page/status-pages/shared/form"
import { BUILDER_MONITORS } from "../builder-states"
import { ENGINEER, MEMBER } from "../list-states"
import { ComponentFields, ComponentList, RemoveButton } from "./ComponentList"

const ROWS = [
	{ key: "a", name: "API", group: "Core", status: "operational", source: "Monitor: api", isOpen: false },
	{
		key: "b",
		name: "Web",
		group: "Core",
		status: "degraded_performance",
		source: "Monitor: web",
		isOpen: true,
	},
	{ key: "c", name: "Docs", group: null, status: "major_outage", source: "No monitor", isOpen: false },
] as const

const rowsOf = (grouped: boolean) =>
	Arr.map(ROWS, (row) => ({
		...row,
		group: grouped ? row.group : null,
		rowId: `row-${row.key}`,
		gripId: `grip-${row.key}`,
		onToggle: `toggle-${row.key}`,
		onMove: (offset: -1 | 1) => `move-${row.key}-${offset}`,
	}))

const listOptions = (grants: ReadonlyArray<Policy.Permission>, isReorderBusy: boolean) => ({
	grants: { grants },
	hintId: "hint",
	isReorderBusy,
	onMoveGroup: (group: string | null, offset: -1 | 1) => `group-${group}-${offset}`,
	groupGripId: (group: string | null) => `group-grip-${group ?? "none"}`,
})

describe("status page component list parity", () => {
	it("grouped and flat, editable, busy and locked", async () => {
		const cases: ReadonlyArray<readonly [ReadonlyArray<Policy.Permission>, boolean, boolean]> = [
			[ENGINEER, true, false],
			[ENGINEER, false, true],
			[MEMBER, true, false],
		]
		for (const [grants, grouped, busy] of cases)
			expect(
				await parityDifference(
					(h) =>
						componentList(h, {
							...listOptions(grants, busy),
							rows: Arr.map(rowsOf(grouped), (row) => ({
								...row,
								body: [h.span([], ["Fields"])],
							})),
						}),
					(h) =>
						ComponentList(h, {
							...listOptions(grants, busy),
							rows: Arr.map(rowsOf(grouped), (row) => ({ ...row, body: [h.span("Fields")] })),
						}),
				),
			).toBeNull()
	})

	it("a component's fields, with and without a monitor, and read only", async () => {
		const monitored = { ...emptyComponentForm, name: "API", monitorId: BUILDER_MONITORS[0]?.id ?? "" }
		const cases = [
			[emptyComponentForm, false],
			[monitored, false],
			[monitored, true],
		] as const
		for (const [form, isReadOnly] of cases) {
			const options = {
				idPrefix: "c",
				form,
				monitors: BUILDER_MONITORS,
				isReadOnly,
				onField: (field: string, value: string) => `${field}=${value}`,
				onToggleUptime: "uptime",
			}
			expect(
				await parityDifference(
					(h) => h.div([], componentFields(h, { ...options, group: h.span([], ["Group"]) })),
					(h) => h.div.children(ComponentFields(h, { ...options, group: h.span("Group") })),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => removeButton(h, { isDisabled: false, onClick: "remove" }),
				(h) => RemoveButton(h, { isDisabled: false, onClick: "remove" }),
			),
		).toBeNull()
	})
})
