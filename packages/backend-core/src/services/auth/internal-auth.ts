import { Number as Num, Option, String as Str } from "effect"
import { secretsEqual } from "./secret-equal"

/**
 * Timing-safe check of an `Authorization: Bearer <token>` header against the
 * shared internal token (`SD_INTERNAL_TOKEN`). Used by the internal scraper
 * endpoints; never configured ⇒ always unauthorized.
 */
export const isValidInternalBearer = (
	authorizationHeader: string | undefined,
	internalToken: string | undefined,
): boolean => {
	if (!internalToken || authorizationHeader === undefined) return false
	const space = Str.indexOf(" ")(authorizationHeader)
	if (Option.isNone(space)) return false
	const scheme = Str.slice(0, space.value)(authorizationHeader)
	if (Str.toLowerCase(scheme) !== "bearer") return false
	const token = Str.trim(Str.slice(Num.increment(space.value))(authorizationHeader))
	return token.length > 0 && secretsEqual(token, internalToken)
}
