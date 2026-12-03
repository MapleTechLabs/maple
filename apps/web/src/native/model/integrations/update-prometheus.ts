import { ScrapeIntervalSeconds } from "@maple/domain/http"
import { Option, Schema, String as Str } from "effect"
import { type ScrapeForm } from "./prometheus"

const decodeInterval = Schema.decodeUnknownOption(ScrapeIntervalSeconds)

export const parsedInterval = (form: ScrapeForm): number | null => {
	const parsed = Number.parseInt(form.interval.value, 10)
	return Option.getOrNull(decodeInterval(Number.isNaN(parsed) || parsed === 0 ? 15 : parsed))
}

export const isFormValid = (form: ScrapeForm): boolean =>
	Str.trim(form.name.value).length > 0 &&
	Str.trim(form.url.value).length > 0 &&
	parsedInterval(form) !== null
