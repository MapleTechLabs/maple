import { UnauthorizedError } from "@maple/domain/http"
import { Cause, Option, Schema } from "effect"
import type { OrganizationCreateError } from "../../../root/shell/org-switcher"

export const SIGN_IN_EXPIRED_MESSAGE =
	"Your sign-in expired before the organization was created. Reload the page to sign in again."

/** A 401 that a fresh token did not fix: another click cannot help, signing in again can. */
export const createFailureMessage = (error: OrganizationCreateError): string =>
	Cause.isCause(error.cause) &&
	Option.exists(Cause.findErrorOption(error.cause), Schema.is(UnauthorizedError))
		? SIGN_IN_EXPIRED_MESSAGE
		: error.message
