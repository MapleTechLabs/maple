/** A rules draft's edits, as `page/sources/kit/rules`' `update` made them (no toggle-group submodel). */
import { SourceAttributeMode, type SourceSignal } from "@maple/primitives"
import { Number as Num, Array as Arr, Schema } from "effect"
import { expiryChoicesOf, isExpiryChoice, MAX_ATTRIBUTES, type Model as RulesModel } from "./model/kit/rules"

const isMode = Schema.is(SourceAttributeMode)

export const toggleSignal = (model: RulesModel, signal: SourceSignal): RulesModel => ({
	...model,
	signals: model.signals.includes(signal)
		? Arr.filter(model.signals, (value) => value !== signal)
		: [...model.signals, signal],
})

export const setRateLimit = (model: RulesModel, value: string): RulesModel => ({
	...model,
	rateLimitText: value,
})

export const setAttribute = (
	model: RulesModel,
	rowId: string,
	field: "key" | "value",
	value: string,
): RulesModel => ({
	...model,
	attributes: Arr.map(model.attributes, (row) => (row.rowId === rowId ? { ...row, [field]: value } : row)),
})

/** A pressed mode; anything else (a value the group does not offer) changes nothing. */
export const setMode = (model: RulesModel, rowId: string, value: string): RulesModel =>
	!isMode(value)
		? model
		: {
				...model,
				attributes: Arr.map(model.attributes, (row) =>
					row.rowId === rowId ? { ...row, mode: value } : row,
				),
			}

export const removeAttribute = (model: RulesModel, rowId: string): RulesModel => ({
	...model,
	attributes: Arr.filter(model.attributes, (row) => row.rowId !== rowId),
})

export const addAttribute = (model: RulesModel): RulesModel =>
	model.attributes.length >= MAX_ATTRIBUTES
		? model
		: {
				...model,
				attributes: [
					...model.attributes,
					{ rowId: `added-${model.nextRowId}`, key: "", value: "", mode: "set" },
				],
				nextRowId: Num.increment(model.nextRowId),
			}

/** A pressed expiry, when it is one the draft offers. */
export const setExpiry = (model: RulesModel, value: string): RulesModel =>
	isExpiryChoice(value) && Arr.some(expiryChoicesOf(model), (choice) => choice.value === value)
		? { ...model, expiry: value }
		: model
