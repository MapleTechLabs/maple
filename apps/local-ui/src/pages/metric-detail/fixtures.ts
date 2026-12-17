// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local metric detail page on fixture data, for its tests: no server, no root. */
import type { NativeContext, NativePageProps } from "../../context"
import { testContext } from "../../testing/context"

export const detailProps = (
	metricName: string,
	search = "",
	overrides: Partial<NativeContext> = {},
): NativePageProps => ({
	context: testContext(`/metrics/${encodeURIComponent(metricName)}`, search, overrides),
})
