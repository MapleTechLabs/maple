import { parseErrorBody } from "@maple/ui/lib/error-body"
import { memoizeByText } from "../lib/display-text"

// The framework-free part of `./error-section`: what Effect UI code takes from it.

// `ErrorSection`: the error banner, its highlighted body that copies itself, the "Copy as
// prompt" control and the Show more toggle.

export const COLLAPSED_LINES = 3
export const LINE_HEIGHT = 1.625
/** Past this the body is one text node: tokenizing builds a VNode per token. */
export const TOKENIZE_MAX_CHARS = 50_000

export const parsedErrorBody = memoizeByText(parseErrorBody)
