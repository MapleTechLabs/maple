// Chat drafts by textarea, outside the composer: switching tabs unmounts it, and the typed text
// must survive that. The composer reads its draft on mount and keeps it through `KeepChatDraft`.

const drafts = new Map<string, string>()

/** The kept draft of a textarea, empty when there is none. */
export const draftOf = (textareaId: string): string => drafts.get(textareaId) ?? ""

/** Keeps a textarea's draft; an empty one is forgotten. */
export const keepDraft = (textareaId: string, text: string): void => {
	if (text === "") drafts.delete(textareaId)
	else drafts.set(textareaId, text)
}
