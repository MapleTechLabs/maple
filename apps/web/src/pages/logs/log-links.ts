import { Option, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../route"

// The stream prints its links per row; printing one costs a schema encode, so each is kept.
const MAX_HREFS = 10_000

const remembered = (hrefs: Map<string, string>, key: string, print: () => string): string => {
	const known = hrefs.get(key)
	if (known !== undefined) return known
	if (hrefs.size >= MAX_HREFS) hrefs.clear()
	const href = print()
	hrefs.set(key, href)
	return href
}

const logHrefs = new Map<string, string>()
const traceHrefs = new Map<string, string>()

export const logPageHref = (logKey: string): string =>
	remembered(logHrefs, logKey, () => hrefOf(AppRoute.Log({ logId: logKey })))

export const LOG_PAGE_PATH = logPageHref("")

/** The trace page at the log's instant, with the log's span selected when the log names one. */
export const logTraceHref = (traceId: string, spanId: string | undefined, timestamp: string): string =>
	remembered(traceHrefs, `${traceId}\u0000${spanId ?? ""}\u0000${timestamp}`, () =>
		hrefOf(
			AppRoute.Trace({
				traceId,
				search: {
					spanId: Option.getOrUndefined(
						Option.filter(Option.fromNullishOr(spanId), Str.isNonEmpty),
					),
					t: timestamp,
				},
			}),
		),
	)
