// Dependency-free JSON narrowing for scripts CI runs before `bun install`, where effect is missing.
// A field of the wrong shape reads as absent.

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const stringField = (value: unknown, key: string): string | undefined => {
	const found = isRecord(value) ? value[key] : undefined
	return typeof found === "string" ? found : undefined
}

export const numberField = (value: unknown, key: string): number | undefined => {
	const found = isRecord(value) ? value[key] : undefined
	return typeof found === "number" ? found : undefined
}

export const arrayField = (value: unknown, key: string): ReadonlyArray<unknown> | undefined => {
	const found = isRecord(value) ? value[key] : undefined
	return Array.isArray(found) ? found : undefined
}

export const recordField = (value: unknown, key: string): Readonly<Record<string, unknown>> | undefined => {
	const found = isRecord(value) ? value[key] : undefined
	return isRecord(found) ? found : undefined
}

export const strings = (value: ReadonlyArray<unknown>): ReadonlyArray<string> =>
	value.filter((item): item is string => typeof item === "string")

export const stringRecordField = (
	value: unknown,
	key: string,
): Readonly<Record<string, string>> | undefined => {
	const found = recordField(value, key)
	return found === undefined
		? undefined
		: Object.fromEntries(
				Object.entries(found).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as const] : [])),
			)
}

/** A field that is there but is not an array: an answer this script cannot read. */
export const isMalformedArrayField = (value: unknown, key: string): boolean => {
	const found = isRecord(value) ? value[key] : undefined
	return found !== undefined && found !== null && !Array.isArray(found)
}

/** Whether every entry of a list is an object; a `null` or scalar entry makes the list unreadable. */
export const allRecords = (items: ReadonlyArray<unknown>): boolean => items.every(isRecord)
