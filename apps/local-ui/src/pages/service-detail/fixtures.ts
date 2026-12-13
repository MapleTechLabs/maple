// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local service detail page on fixture data, for its tests: no server, no root. */
import type { NativeContext, NativePageProps } from "../../context"
import { testContext } from "../../testing/context"
import { SERVICE_NAME } from "./detail-data"

export const detailProps = (search = "", overrides: Partial<NativeContext> = {}): NativePageProps => ({
	context: testContext(`/services/${SERVICE_NAME}`, search, overrides),
})
