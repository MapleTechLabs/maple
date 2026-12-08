import { SavedViewId, UserId } from "@maple/domain/http"
import type { SavedViewState, SavedViewSurface } from "@maple/domain/saved-views"
import { Schema } from "effect"
import { type SavedView } from "./model"

// Saved views for the explorers' scene tests, and the steps a person takes with the Views control,
// sent through the page's own update.

const decodeViewId = Schema.decodeSync(SavedViewId)

const VIEWER = Schema.decodeSync(UserId)("user_ana")

/** One of the viewer's own private views, as the API lists it; `suffix` is two hex digits. */
export const savedView = (
	surface: SavedViewSurface,
	suffix: string,
	name: string,
	state: SavedViewState,
): SavedView => ({
	id: decodeViewId(`00000000-0000-4000-8000-0000000000${suffix}`),
	surface,
	name,
	state,
	visibility: "private",
	ownerUserId: VIEWER,
	ownerName: null,
	isOwner: true,
	canDelete: true,
	createdAt: 0,
	updatedAt: 0,
})
