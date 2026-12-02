import type { CostBudget } from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { FINANCE_CHANNEL_ID } from "../../../../lab/cost-budgets-fixture"
import { BUDGETS } from "../budgets/states"
import {
	formFromBudget,
	formFromSearch,
	formIssues,
	scopeItemOf,
	scopeItemValue,
	wirePayload,
} from "./derive"
import { emptyForm, type Form } from "./form"

/** One of the fixture's budgets as `get` answers it: without where it stands. */
const stored = (index: number): CostBudget => {
	const { progress: _, ...budget } = Option.getOrThrow(Arr.get(BUDGETS.budgets, index))
	return budget
}
const EDITED = stored(1)

const named = (fields: Partial<Form> = {}): Form => emptyForm({ name: "x", amount: "1", ...fields })

describe("budget form rules", () => {
	// All spend, monthly, a warning on the forecast and a critical on the spend: only a name and an amount are missing.
	it("a new budget starts with both alerts on and needs a name and an amount", () => {
		expect(formIssues(emptyForm())).toEqual(["Name the budget.", "Set an amount above zero."])
	})

	it("a link from the Cost page prefills the slice it was filtered to", () => {
		const form = formFromSearch({ provider: ["aws"], region: ["us-east-1"] })
		expect(Option.getOrThrow(wirePayload({ ...form, name: "x", amount: "1" })).filters).toEqual({
			provider: ["aws"],
			region: ["us-east-1"],
		})
	})

	// A service's own name can hold a colon: only the first one splits.
	it("a menu pick names its dimension and value", () => {
		expect(scopeItemOf(scopeItemValue("cloud_service", "Amazon EC2: Compute"))).toEqual(
			Option.some({ dimension: "cloud_service", value: "Amazon EC2: Compute" }),
		)
		expect(scopeItemOf("planet:earth")).toEqual(Option.none())
	})

	it("a budget needs an alert, and an alert that is on needs a percent the API takes", () => {
		const base = named({ name: "Everything", amount: "100" })
		const bothOff = {
			...base,
			alerts: {
				warning: { ...base.alerts.warning, isOn: false },
				critical: { ...base.alerts.critical, isOn: false },
			},
		}
		const badPercent = {
			...base,
			alerts: { ...base.alerts, critical: { ...base.alerts.critical, percent: "0" } },
		}
		expect(formIssues(base)).toEqual([])
		expect(formIssues(bothOff)).toEqual(["Turn on at least one alert."])
		expect(formIssues(badPercent)).toEqual(["Set the critical alert from 1% to 1,000%."])
		// Off, the same bad percent blocks nothing: it is not sent.
		expect(
			formIssues({
				...badPercent,
				alerts: { ...badPercent.alerts, critical: { ...badPercent.alerts.critical, isOn: false } },
			}),
		).toEqual([])
	})

	it("an amount that is not a positive number is refused before the API is asked", () => {
		const saidOf = (amounts: ReadonlyArray<string>) =>
			Arr.dedupe(Arr.map(amounts, (amount) => Arr.join(formIssues(named({ amount })), " ")))
		expect(saidOf(["", "0", "0.00"])).toEqual(["Set an amount above zero."])
		expect(saidOf(["-20", "12,000", "abc"])).toEqual([
			"Write the amount as a plain number, like 1000 or 49.50.",
		])
		// As a decimal keypad types it, a leading or trailing point included.
		expect(saidOf(["49.50", ".5", "1."])).toEqual([""])
		// Above the API's cap the amount is a number: the form says what is wrong with it.
		expect(formIssues(named({ amount: "2000000000000" }))).toEqual([
			"Keep the amount to a trillion or less.",
		])
	})

	it("a link that prefills more values than the API takes is refused before it is asked", () => {
		const provider = Arr.makeBy(51, (index) => `provider-${index}`)
		expect(formIssues({ ...formFromSearch({ provider }), name: "x", amount: "1" })).toEqual([
			"Keep each filter to 50 values of at most 300 characters.",
		])
	})

	it("an edit fills the form from the budget", () => {
		expect(formFromBudget(EDITED)).toMatchObject({
			name: "AWS production",
			amount: "6000",
			period: "month",
			scope: { provider: ["aws"], account: ["123456789012"] },
			alerts: {
				warning: {
					isOn: true,
					percent: "100",
					basis: "forecast",
					destinationIds: [FINANCE_CHANNEL_ID],
				},
				critical: { isOn: true, percent: "100", basis: "actual" },
			},
		})
	})

	// A budget with one alert reads back with the other off, not missing: it can be turned on.
	it("an alert the budget does not have is off, at a new budget's values", () => {
		const oneAlert = { ...EDITED, alerts: [EDITED.alerts[0]] } satisfies CostBudget
		expect(formFromBudget(oneAlert).alerts.critical).toEqual({
			isOn: false,
			percent: "100",
			basis: "actual",
			destinationIds: [],
		})
	})

	it("an edit saves the budget's own currency, metric and switch, not a new budget's", () => {
		expect(
			Option.getOrThrow(wirePayload(formFromBudget({ ...stored(3), metric: "effective" }))),
		).toMatchObject({
			currency: "EUR",
			metric: "effective",
			enabled: true,
			period: "quarter",
		})
		expect(Option.getOrThrow(wirePayload(formFromBudget(stored(4))))).toMatchObject({
			currency: "USD",
			metric: "billed",
			enabled: false,
			period: "year",
		})
	})

	// The API takes a dimension the form's menu does not offer: it stays beside the rest.
	it("an edit keeps a filter only the API can set", () => {
		const narrowed = {
			...EDITED,
			filters: { ...EDITED.filters, usage_type: ["BoxUsage"], service: ["checkout"] },
		} satisfies CostBudget
		expect(Option.getOrThrow(wirePayload(formFromBudget(narrowed))).filters).toEqual(narrowed.filters)
	})
})
