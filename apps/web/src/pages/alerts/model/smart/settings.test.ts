import { SMART_ALERTS_MAX_DESTINATIONS } from "@maple/domain/http/v2"
import { AlertDestinationId } from "@maple/primitives"
import { Array as Arr, Schema } from "effect"
import { describe, expect, test } from "vitest"
import {
	SMART_ALERTS_SETTINGS,
	smartAlertsDestination,
	smartAlertsDraft,
} from "../../../../lab/smart-alerts-fixture"
import {
	draftOfSettings,
	isRowFull,
	isSameDraft,
	paramsOfDraft,
	withDestination,
	withoutDestination,
} from "./settings"

const STORED = draftOfSettings(SMART_ALERTS_SETTINGS)
const INCIDENTS = smartAlertsDestination("#incidents").id
const EMAIL = smartAlertsDestination("platform-oncall").id

describe("smart alerts settings draft", () => {
	test("a draft goes out as both lists, each as stored", () => {
		expect(paramsOfDraft(STORED)).toEqual({
			page_destination_ids: SMART_ALERTS_SETTINGS.page_destination_ids,
			warning_destination_ids: SMART_ALERTS_SETTINGS.warning_destination_ids,
		})
	})

	test("adding appends once, to one row; removing and adding back is no edit", () => {
		const added = withDestination(STORED, "warnings", EMAIL)
		expect(added.warnings).toEqual([...STORED.warnings, EMAIL])
		expect(added.pages).toEqual(STORED.pages)
		expect(withDestination(added, "warnings", EMAIL)).toBe(added)
		expect(isSameDraft(added, STORED)).toBe(false)

		const readded = withDestination(withoutDestination(STORED, "pages", INCIDENTS), "pages", INCIDENTS)
		expect(isSameDraft(readded, STORED)).toBe(true)
		// The same destinations in the other row are another setting.
		expect(isSameDraft(smartAlertsDraft(["#incidents"], []), smartAlertsDraft([], ["#incidents"]))).toBe(
			false,
		)
	})

	test("a row takes no more than the API's limit", () => {
		const ids = Schema.decodeSync(Schema.Array(AlertDestinationId))(
			Arr.makeBy(
				SMART_ALERTS_MAX_DESTINATIONS,
				(index) => `0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d${20 + index}`,
			),
		)
		const full = { pages: ids, warnings: [] }
		expect(isRowFull(full.pages)).toBe(true)
		expect(withDestination(full, "pages", EMAIL)).toBe(full)
		expect(withDestination(full, "warnings", EMAIL).warnings).toEqual([EMAIL])
	})
})
