import type { Attribute, HtmlBuilder } from "foldkit/html"
export {
	CHIP_TONE_CLASSES,
	CHIP_KEY_TONE_CLASSES,
	CHIP_FILTER_ACTION_CLASS,
	CHIP_CLASS,
} from "./styles.helpers"

/**
 * Fast class attribute for virtualized log rows (one attribute, not a class object). `h.Class` adds
 * classes token by token on every created element, ~1.2ms of every scroll frame (S4 profile).
 */
export const rowClass = <Message>(h: HtmlBuilder<Message>, value: string): Attribute<Message> =>
	h.Attribute("class", value)
