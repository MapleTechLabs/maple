import { abs } from "@maple/math"
import { codeUnitAt } from "@maple/strings"
import { Number as Num, Option, String as Str } from "effect"
import type { AttrValue } from "./engine"

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const decodeUtf8 = Option.liftThrowable((bytes: Uint8Array) => utf8Decoder.decode(bytes))

/**
 * Printable UTF-8 text carried in a `Uint8Array`, matching the gateway's `telemetry::any_value_text`.
 * Invalid UTF-8 or any Unicode Cc control code other than `\t`, `\n`, `\r` returns `null`.
 */
export const printableUtf8 = (bytes: Uint8Array): string | null =>
	Option.match(decodeUtf8(bytes), {
		onNone: () => null,
		onSome: (text) => {
			for (let i = 0; i < text.length; i = Num.increment(i)) {
				const code = codeUnitAt(text, i)
				if (
					(code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
					(code >= 0x7f && code <= 0x9f)
				)
					return null
			}
			return text
		},
	})

/** A double as Rust's `{}` prints it: never exponent form, `-0` kept, `inf`/`NaN` spelled out. */
export const formatDouble = (value: number): string => {
	if (Number.isNaN(value)) return "NaN"
	if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf"
	if (Object.is(value, -0)) return "-0"
	const text = String(abs(value))
	if (!Str.includes("e")(text)) return String(value)
	// Shortest round-trip digits, then shifted: `1e+21` is "1000000000000000000000", `1.5e-7` "0.00000015".
	const [mantissa, exponentText = "0"] = Str.split("e")(text)
	const digits = Str.replace(".", "")(mantissa)
	const point = Num.sum(
		Option.getOrElse(Str.indexOf(".")(mantissa), () => mantissa.length),
		Number(exponentText),
	)
	const unsigned =
		point >= digits.length
			? `${digits}${Str.repeat(Num.subtract(point, digits.length))("0")}`
			: point <= 0
				? `0.${Str.repeat(-point)("0")}${digits}`
				: `${Str.slice(0, point)(digits)}.${Str.slice(point)(digits)}`
	return value < 0 ? `-${unsigned}` : unsigned
}

/** The string a value compares as; null for binary bytes, arrays and kvlists. */
export const comparable = (value: AttrValue): string | null => {
	if (typeof value === "string") return value
	if (typeof value === "number") return formatDouble(value)
	if (typeof value === "bigint") return String(value)
	if (typeof value === "boolean") return value ? "true" : "false"
	if (value instanceof Uint8Array) return printableUtf8(value)
	return null
}
