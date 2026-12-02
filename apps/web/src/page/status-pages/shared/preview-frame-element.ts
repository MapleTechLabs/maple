import { CustomElement } from "foldkit"
import { PREVIEW_FRAME_TAG } from "../../../native/pages/status-pages/preview-frame-element"

export {
	PREVIEW_FRAME_TAG,
	SCROLL_MESSAGE,
	SCROLL_NAME_PREFIX,
} from "../../../native/pages/status-pages/preview-frame-element"

/** The typed tag for views; attributes go through `h.Srcdoc`, `h.Sandbox`, `h.Attribute`. */
export const previewFrameElement = CustomElement.define({
	tag: PREVIEW_FRAME_TAG,
	properties: {},
	events: {},
})
