// Vitest looks up the test iframe by name, which under load can return the previous file's removed one
// ("Frame was detached"). Ask the page for the iframe it shows. Drop once vitest-dev/vitest#11876 is fixed.
export function currentTestFrame(provider) {
	return {
		...provider,
		providerFactory(project) {
			const created = provider.providerFactory(project)
			const contextOf = created.getCommandsContext.bind(created)
			created.getCommandsContext = (sessionId) => {
				const context = contextOf(sessionId)
				const byName = context.frame
				// Assigned in place: `iframe` is a getter, which a spread would call.
				context.frame = async () => {
					const element = await context.iframe.owner().elementHandle()
					const frame = await element?.contentFrame()
					await element?.dispose()
					return frame ?? byName()
				}
				return context
			}
			return created
		},
	}
}
