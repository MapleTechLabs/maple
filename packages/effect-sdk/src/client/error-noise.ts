// Errors that are not the app's: a browser extension's own failures and the benign
// `ResizeObserver loop` notice, plus whatever the app's `errors` options name. The rules
// are `@maple/sdk-core`'s, the same ones `@maple/browser` applies.
import { asError, type ErrorFilterOptions, type ErrorSource, makeErrorFilter } from "@maple/sdk-core"

/** Which captured errors to drop. The same options as `errors` in `@maple-dev/browser`. */
export type ClientErrorOptions = Pick<
	ErrorFilterOptions,
	"ignore" | "allowUrls" | "denyUrls" | "beforeCapture" | "defaultFilters"
>

/** True for an error `options` drop. `filename` is `ErrorEvent.filename`. */
export const makeNoiseFilter = (options?: ClientErrorOptions) => {
	const keep = makeErrorFilter(options)
	return (error: unknown, source: ErrorSource, filename?: string): boolean =>
		!keep(asError(error), { source, originalError: error }, filename || undefined)
}

/** The default rules alone: the app's own lists decide issues, not a session's error count. */
export const defaultNoiseFilter = (options?: ClientErrorOptions) =>
	makeNoiseFilter(options?.defaultFilters === false ? { defaultFilters: false } : undefined)
