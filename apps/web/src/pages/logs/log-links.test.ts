import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { fromString } from "@/route/url"
import { AppRoute, urlToAppRoute } from "../../route"
import { LOG_LINKS } from "./list-search"
import { logRowTraceHref, logTraceHref } from "./log-links"

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
const SPAN = "00f067aa0ba902b7"
const AT = "2026-10-01 08:15:30.123"

const parse = (href: string) => urlToAppRoute(Option.getOrThrow(fromString(`http://maple.test${href}`)))

describe("logTraceHref", () => {
	it("opens the trace with the log's span selected, at the log's instant", () => {
		expect(parse(logTraceHref(TRACE, SPAN, AT))).toMatchObject({
			_tag: "Trace",
			traceId: TRACE,
			search: { spanId: SPAN, t: AT },
		})
	})

	it("selects no span for a log that names none", () => {
		expect(parse(logTraceHref(TRACE, undefined, AT))).toEqual(
			AppRoute.Trace({ traceId: TRACE, search: { t: AT } }),
		)
		expect(logTraceHref(TRACE, "", AT)).toBe(logTraceHref(TRACE, undefined, AT))
	})

	it("a stream row selects the span too, over the whole trace: no time bound to cut a long one", () => {
		expect(parse(logRowTraceHref(TRACE, SPAN))).toEqual(
			AppRoute.Trace({ traceId: TRACE, search: { spanId: SPAN } }),
		)
		expect(LOG_LINKS.trace(TRACE, SPAN)).toBe(logRowTraceHref(TRACE, SPAN))
	})
})
