// Sentence cards: a form that reads top to bottom as one sentence, each card a clause joined by a
// status rail ("When ... Alert when ... Notify ... Name"). No numbers: a status dot marks each card.

export type SentenceCardStatus = "done" | "missing"

/** The open card's heading: focus lands here when the card opens. */
export const sentenceCardHeadingId = (id: string): string => `sentence-card-${id}`

/** The closed card's summary button: focus returns here when the card closes. */
export const sentenceCardSummaryId = (id: string): string => `sentence-card-${id}-summary`
