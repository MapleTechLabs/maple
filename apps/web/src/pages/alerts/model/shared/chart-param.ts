import { Base64Url } from "effect/encoding"
import { encodeJson } from "@maple/views/data/request-key"

/** Keeps the encoded param well under practical URL limits. */
const MAX_ENCODED_LENGTH = 12_000

type ChartSnapshot = Readonly<{
	id: string
	visualization: string
	dataSource: unknown
	display: Readonly<{ title?: string | undefined }>
}>

/** `/alerts/new`'s `chart` param: the chart a rule starts from, `undefined` when it is too long. */
export const encodeChartParam = (dashboardId: string, widget: ChartSnapshot): string | undefined => {
	const encoded = Base64Url.encode(encodeJson({ dashboardId, widget }))
	return encoded.length > MAX_ENCODED_LENGTH ? undefined : encoded
}
