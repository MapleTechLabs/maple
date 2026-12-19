import { expect, it } from "vitest"
import {
	TAX_ID_TYPES,
	TAX_ID_TYPE_VALUES,
	defaultTaxIdTypeFor,
	taxIdExampleFor,
	taxIdLabel,
} from "./billing-tax-ids"
import { Array as Arr } from "effect"

it("tax-id catalog", () => {
	// describes every accepted type exactly once
	const described = Arr.map(TAX_ID_TYPES, (info) => info.type)
	expect.soft(new Set(described).size).toBe(described.length)
	expect.soft([...described].sort()).toEqual([...TAX_ID_TYPE_VALUES].sort())

	// preselects the shared EU VAT type for EU members and the country's own type elsewhere
	expect.soft(defaultTaxIdTypeFor("DE")).toBe("eu_vat")
	expect.soft(defaultTaxIdTypeFor("fr")).toBe("eu_vat")
	expect.soft(defaultTaxIdTypeFor("GB")).toBe("gb_vat")
	expect.soft(defaultTaxIdTypeFor("CH")).toBe("ch_vat")
	expect.soft(defaultTaxIdTypeFor("US")).toBe("us_ein")
	expect.soft(defaultTaxIdTypeFor("AQ")).toBeUndefined()
	expect.soft(defaultTaxIdTypeFor(null)).toBeUndefined()

	// shows the country-specific EU VAT example and falls back to the type's own
	expect.soft(taxIdExampleFor("eu_vat", "NL")).toBe("NL123456789B12")
	expect.soft(taxIdExampleFor("eu_vat", "US")).toBe("DE123456789")
	expect.soft(taxIdExampleFor("gb_vat")).toBe("GB123456789")
	expect.soft(taxIdExampleFor("nope")).toBe("")

	// labels unknown upstream types by their raw value
	expect.soft(taxIdLabel("eu_vat")).toBe("EU VAT number")
	expect.soft(taxIdLabel("xx_new")).toBe("xx_new")
})
