import { AiSessionSpan } from "@maple/domain/http"
import { Option, Schema, Array as Arr } from "effect"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeSpan = Schema.decodeUnknownOption(Schema.fromJsonString(AiSessionSpan))

/**
 * Fixture spans through the wire schema, as the page receives them: the builders leave `sessionId`
 * and the unset gen_ai fields `undefined`, which the read never carries.
 */
export const toWire = (
	spans: ReadonlyArray<AiSessionSpan>,
	sessionId: string,
): ReadonlyArray<AiSessionSpan> =>
	Arr.flatMap(spans, (span) => Option.toArray(decodeSpan(encodeJson({ ...span, sessionId }))))
