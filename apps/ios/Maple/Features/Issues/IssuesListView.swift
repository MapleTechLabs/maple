import MapleAPI
import SwiftUI

@MainActor
@Observable
final class IssuesListModel {
	private(set) var loader: ScreenLoader<[ErrorIssue]>!
	private(set) var isLoadingMore = false

	/// Unresolved by default, as the triage design opens on it.
	var query = IssueQuery(actionableOnly: true, sort: .lastSeen) {
		didSet {
			// The server rejects a cursor carried across a sort change
			// (`cursor_sort_mismatch`), so any filter edit restarts pagination.
			guard query != oldValue else { return }
			Telemetry.track(
				Telemetry.Event.issuesFiltered,
				[
					"sort": query.sort.rawValue,
					"actionable_only": String(query.actionableOnly),
					"severity": query.severity?.rawValue ?? "any",
					"state": query.workflowState?.rawValue ?? "any",
				]
			)
			Task { await loader.load(.replace) }
		}
	}

	private var nextCursor: String?
	private var hasMore = false
	/// A later page failed to load, so issues past the rows on screen are unread.
	private(set) var isCutShort = false
	/// Rows a change here dropped since the last first page: one that matches again needs a reload.
	private var dropped: Set<String> = []

	private let api: any MapleAPI

	init(api: any MapleAPI, session: SessionController) {
		self.api = api
		// Not empty while a page is left to read: the list then loads it.
		self.loader = ScreenLoader(
			session: session,
			screen: Screen.issues,
			isEmpty: { [unowned self] in $0.isEmpty && !self.hasMore && !self.isCutShort }
		) { [unowned self] in try await self.fetchFirstPage() }
	}

	var state: LoadState<[ErrorIssue]> { loader.state }

	private func fetchFirstPage() async throws -> [ErrorIssue] {
		let page = try await api.issues(query: query, window: nil, limit: 20, cursor: nil)
		nextCursor = page.nextCursor
		hasMore = page.hasMore
		isCutShort = false
		dropped = []
		return page.items
	}

	/// Append the next page. A pagination failure offers a retry under the rows: it must not
	/// throw away the rows already on screen, and a page that arrives after a
	/// refresh or filter change replaced the list is dropped rather than
	/// appended to rows it was never a continuation of.
	func loadMore() async {
		guard hasMore, !isLoadingMore, let cursor = nextCursor, state.value != nil else { return }
		isLoadingMore = true
		defer { isLoadingMore = false }
		let generation = loader.generation

		guard let page = try? await api.issues(query: query, window: nil, limit: 20, cursor: cursor) else {
			if generation == loader.generation {
				hasMore = false
				isCutShort = true
				await reloadIfCutShort()
			}
			return
		}
		guard generation == loader.generation else { return }
		nextCursor = page.nextCursor
		hasMore = page.hasMore
		loader.update(ifGeneration: generation) { $0 + page.items }
	}

	/// With every row resolved away and later issues unread, only a new first page can tell what is left.
	private func reloadIfCutShort() async {
		if isCutShort, state.value?.isEmpty == true { await loader.load(.replace) }
	}

	var canLoadMore: Bool { hasMore }
	/// Issues exist past the rows on screen.
	var hasUnread: Bool { hasMore || isCutShort }

	/// Brings back the loading row, which reads the page that failed.
	func retryMore() {
		isCutShort = false
		hasMore = true
	}

	/// The card's section label, named for the active chips.
	var listTitle: String {
		switch (query.actionableOnly, query.workflowState == .regressed) {
		case (_, true): "Regressed issues"
		case (true, false): "Unresolved issues"
		case (false, false): "All issues"
		}
	}

	/// Set when a row action fails; the list shows it as an alert.
	var actionError: String?

	/// Swaps in an issue changed here or on its own screen, or drops its row once
	/// the active filter no longer matches it. Only a dropped issue that matches again reloads.
	func apply(_ updated: ErrorIssue, ifGeneration generation: Int? = nil) {
		if dropped.contains(updated.id), matches(updated) {
			Task { await loader.load(.afterWrite) }
			return
		}
		loader.update(ifGeneration: generation ?? loader.generation) { issues in
			issues.compactMap { issue in
				guard issue.id == updated.id else { return issue }
				if matches(updated) { return updated }
				dropped.insert(updated.id)
				return nil
			}
		}
		if isCutShort { Task { await reloadIfCutShort() } }
	}

	private func matches(_ issue: ErrorIssue) -> Bool {
		if let state = query.workflowState, issue.workflowState != state { return false }
		return !(query.actionableOnly && issue.workflowState.isClosed)
	}

	/// A row action from the list, with the issue the server returns.
	func perform(_ action: IssueAction, on id: String) async {
		let generation = loader.generation
		do {
			let updated: ErrorIssue =
				switch action {
				case .resolve: try await api.transitionIssue(id: id, to: .done, note: nil)
				case .ignore: try await api.transitionIssue(id: id, to: .wontfix, note: nil)
				case .reopen: try await api.transitionIssue(id: id, to: .todo, note: nil)
				case .claim: try await api.claimIssue(id: id)
				case .release: try await api.releaseIssue(id: id)
				case .severity(let severity): try await api.setIssueSeverity(id: id, severity: severity)
				}
			apply(updated, ifGeneration: generation)
		} catch is CancellationError {
		} catch let error as MapleAPIError {
			actionError = error.message
		} catch {
			actionError = "Couldn't update the issue. Try again."
		}
	}
}

/// The Errors segment of the triage hub. Content only: the hub owns the
/// `NavigationStack`, the header and the destinations; this view contributes
/// its filter chips and the issues card.
struct IssuesListContent: View {
	/// Owned by the hub so switching segments doesn't refetch; see
	/// `AlertsHubModels`.
	let model: IssuesListModel
	@State private var openSwipeID: String?

	var body: some View {
		LoadableView(
			loader: model.loader,
			emptyTitle: "No issues",
			emptyMessage: model.query.workflowState == .regressed
				? "No fix has failed to hold."
				: model.query.actionableOnly
				? "Nothing needs attention right now."
				: "No error issues match these filters.",
			skeletonRowHeight: 84,
			header: {
				FilterChipBar {
					FilterChip(title: "Unresolved", isOn: model.query.actionableOnly) {
						model.query.actionableOnly.toggle()
					}
					FilterChip(title: "Regressed", isOn: model.query.workflowState == .regressed) {
						model.query.workflowState = model.query.workflowState == .regressed ? nil : .regressed
					}
				}
			}
		) { issues in
			ListCard(
				title: model.listTitle,
				count: "\(issues.count)\(model.hasUnread ? "+" : "")",
				trailing: "Last seen"
			) {
				ForEach(issues, id: \.id) { issue in
					row(issue)
					if issue.id != issues.last?.id || model.hasUnread { Hairline() }
				}
				if model.canLoadMore {
					// Trigger on the appearance of the trailing row rather than
					// on a scroll offset, so row heights never matter.
					SkeletonList(rowHeight: 84, rows: 1)
						.task { await model.loadMore() }
				} else if model.isCutShort {
					loadMoreFailed
				}
			}
		}
		.task {
			await model.loader.loadIfNeeded()
		}
		// Changed on its own screen, pushed over this list.
		.onChange(of: IssueChanges.shared.latest) { _, issue in
			if let issue { model.apply(issue) }
		}
		.alert(
			"Couldn't update",
			isPresented: Binding(get: { model.actionError != nil }, set: { if !$0 { model.actionError = nil } })
		) {
			Button("OK", role: .cancel) {}
		} message: {
			Text(model.actionError ?? "")
		}
		.mapleScreen(Screen.issues)
	}

	/// Drawn as `RefreshFailedStrip` is, under the rows that did load.
	private var loadMoreFailed: some View {
		HStack(spacing: 10) {
			Circle()
				.fill(Token.destructive)
				.frame(width: 5, height: 5)
			Text("Couldn't load more issues")
				.font(Typo.smallMedium)
				.foregroundStyle(Token.foreground)
			Spacer(minLength: 8)
			Button(action: model.retryMore) {
				Text("Try again")
					.font(Typo.smallMedium)
					.foregroundStyle(Token.foreground)
					.padding(.horizontal, 10)
					.frame(height: 26)
					.background(Token.muted, in: .rect(cornerRadius: Token.Radius.md))
			}
			.buttonStyle(.plain)
		}
		.padding(.horizontal, 16)
		.padding(.vertical, 8)
		.frame(maxWidth: .infinity)
	}

	private func row(_ issue: ErrorIssue) -> some View {
		SwipeActionRow(id: issue.id, openID: $openSwipeID, actions: swipeActions(for: issue)) {
			NavigationLink(value: Route.issue(id: issue.id)) {
				IssueListRow(issue: issue)
			}
			.buttonStyle(RowButtonStyle())
		}
		.contextMenu {
			// Offered by state, as the detail screen's action bar does.
			if issue.workflowState.isClosed {
				Button("Reopen", systemImage: "arrow.uturn.backward") {
					Task { await model.perform(.reopen, on: issue.id) }
				}
			} else {
				Button("Resolve", pixelIcon: .circleCheck) {
					Task { await model.perform(.resolve, on: issue.id) }
				}
				Button(issue.claimedAt == nil ? "Claim" : "Release", pixelIcon: .user) {
					Task { await model.perform(issue.claimedAt == nil ? .claim : .release, on: issue.id) }
				}
				Button("Ignore", systemImage: "eye.slash") {
					Task { await model.perform(.ignore, on: issue.id) }
				}
			}
		}
	}

	/// Assign (claim, or release when already claimed) and Resolve, or Reopen
	/// once the issue is closed: the same calls the long-press menu makes.
	private func swipeActions(for issue: ErrorIssue) -> [SwipeAction] {
		let claimed = issue.claimedAt != nil
		let assign = SwipeAction(
			id: "assign", title: claimed ? "Release" : "Assign", icon: .user,
			fill: Token.muted, tint: Token.foreground
		) {
			Task { await model.perform(claimed ? .release : .claim, on: issue.id) }
		}
		let close = issue.workflowState.isClosed
			? SwipeAction(id: "reopen", title: "Reopen", icon: .circleCheck, fill: Token.muted, tint: Token.foreground) {
				Task { await model.perform(.reopen, on: issue.id) }
			}
			: SwipeAction(id: "resolve", title: "Resolve", icon: .circleCheck, fill: Token.success, tint: Token.primaryForeground) {
				Task { await model.perform(.resolve, on: issue.id) }
			}
		return [assign, close]
	}
}
