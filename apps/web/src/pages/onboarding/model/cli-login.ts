import { String as Str } from "effect"

/** Upper-case alphanumerics, eight at most, as `XXXX-XXXX`. */
export const normalizeCliUserCode = (value: string): string => {
	const normalized = Str.slice(0, 8)(Str.replace(/[^A-Z0-9]/g, "")(Str.toUpperCase(value)))
	return normalized.length > 4 ? `${Str.slice(0, 4)(normalized)}-${Str.slice(4)(normalized)}` : normalized
}

/** The code field's id: the first slot, which its label's `for` points at. */
export const CODE_FIELD_ID = "cli-login-code"

export const CODE_LABEL_ID = `${CODE_FIELD_ID}-label`
