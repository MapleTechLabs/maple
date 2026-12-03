/** The billing details form's pickers: tax id types (the common ones first) and countries by name. */
import { TAX_ID_TYPES } from "@maple/domain/billing-tax-ids"
import { Array as Arr, String as Str } from "effect"
import { countryName, sortedCountryCodes } from "./countries"

// Type picker order: the handful most customers want, then the rest by label.
const FEATURED_TYPES: ReadonlyArray<string> = [
	"eu_vat",
	"gb_vat",
	"ch_vat",
	"us_ein",
	"ca_gst_hst",
	"au_abn",
	"in_gst",
]
export const TYPE_OPTIONS = Arr.map(
	[
		...Arr.flatMap(FEATURED_TYPES, (type) => Arr.filter(TAX_ID_TYPES, (info) => info.type === type)),
		...Arr.filter(TAX_ID_TYPES, (info) => !FEATURED_TYPES.includes(info.type)).sort((a, b) =>
			Str.localeCompare(b.label)(a.label),
		),
	],
	(info) => ({ value: info.type, label: info.label }),
)

/** Countries by name, in the picker's order; the combobox filters on the name. */
export const COUNTRY_CODES = sortedCountryCodes()
export const COUNTRY_NAMES = Arr.map(COUNTRY_CODES, countryName)
