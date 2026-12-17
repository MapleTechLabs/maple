/** Distinct models the trace list read keeps per trace: a list cell shows one name or a count. */
export const TRACE_GENAI_MAX_NAMES = 20

/**
 * What a Model cell says: the one model, or how many the trace ran on. A list as long as the
 * read's cap may have been cut there, so it reads "20+ models" and never a count it cannot know.
 */
export const genAiModelLabel = (models: ReadonlyArray<string>): string =>
	models.length >= TRACE_GENAI_MAX_NAMES
		? `${TRACE_GENAI_MAX_NAMES}+ models`
		: models.length > 1
			? `${models.length} models`
			: (models[0] ?? "")
