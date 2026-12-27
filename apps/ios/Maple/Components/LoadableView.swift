import MapleAPI
import SwiftUI

/// The four states every screen in this app can be in.
///
/// `empty` is separated from `loaded([])` on purpose: "No services reported in
/// the last 24 hours" is a fact about the time window, and rendering it as an
/// error — or as a blank list — is the difference between a screen that
/// explains itself and one that looks broken.
enum LoadState<Value> {
	case loading
	case empty
	case failed(MapleAPIError)
	case loaded(Value)

	var value: Value? {
		if case .loaded(let value) = self { return value }
		return nil
	}

	/// True once there is something on screen, so a refresh can leave it there
	/// instead of flashing a placeholder.
	var hasContent: Bool {
		switch self {
		case .loaded, .empty: true
		case .loading, .failed: false
		}
	}
}

/// Sendable exactly when its payload is, so a load can be traced across the
/// span helper's isolation boundary without an unchecked escape hatch.
/// `ScreenLoader` already constrains `Value: Sendable`, so this costs nothing.
extension LoadState: Sendable where Value: Sendable {}

/// Renders a screen's `ScreenLoader` uniformly, and owns the scroll view.
///
/// One `ScrollView` for all four states, so pull-to-refresh works on the empty
/// state ("No open alerts" pulls to re-check), on the error state, and is not
/// torn down mid-gesture when a refresh ends somewhere other than `.loaded`.
/// `content` therefore supplies the inner stack, not a `ScrollView`.
///
/// A `nil` loader is the frame before the screen's model exists; it renders
/// the same skeleton the loader's `.loading` renders, so nothing flashes.
struct LoadableView<Value: Sendable, Skeleton: View, Content: View, Header: View>: View {
	let loader: ScreenLoader<Value>?
	let emptyTitle: String
	let emptyMessage: String
	/// A tab root's org / environment bar and title, above every state.
	let header: Header
	let skeleton: () -> Skeleton
	let content: (Value) -> Content

	init(
		loader: ScreenLoader<Value>?,
		emptyTitle: String,
		emptyMessage: String,
		@ViewBuilder header: () -> Header,
		@ViewBuilder skeleton: @escaping () -> Skeleton,
		@ViewBuilder content: @escaping (Value) -> Content
	) {
		self.loader = loader
		self.emptyTitle = emptyTitle
		self.emptyMessage = emptyMessage
		self.header = header()
		self.skeleton = skeleton
		self.content = content
	}

	private var state: LoadState<Value> { loader?.state ?? .loading }

	/// What the animation keys on: the kind of state, not its payload, so a
	/// refresh that swaps one loaded value for another doesn't crossfade.
	private var phase: Int {
		switch state {
		case .loading: 0
		case .empty: 1
		case .failed: 2
		case .loaded: 3
		}
	}

	var body: some View {
		ScrollView {
			VStack(spacing: 0) {
				header
				if let loader, let error = loader.refreshError, loader.state.hasContent {
					RefreshFailedStrip(error: error, retry: loader.retry)
						.transition(.move(edge: .top).combined(with: .opacity))
				}

				switch state {
				case .loading:
					// DESIGN.md: "Don't ship loading spinners by default." A
					// skeleton keeps the layout still, so arriving data doesn't
					// shove the page.
					skeleton()
						.transition(.opacity)

				case .empty:
					EmptyStateView(title: emptyTitle, message: emptyMessage)
						.containerRelativeFrame(.vertical) { height, _ in height * 0.7 }
						.transition(.opacity)
						.onAppear { loader?.markPainted() }

				case .failed(let error):
					ErrorStateView(error: error, retry: { loader?.retry() })
						.containerRelativeFrame(.vertical) { height, _ in height * 0.7 }
						.transition(.opacity)
						.onAppear { loader?.markPainted() }

				case .loaded(let value):
					content(value)
						// A `.replace` load (window / filter change): the rows on
						// screen no longer answer the question, so they step
						// back until the replacement lands.
						.opacity(loader?.isReplacing == true ? 0.5 : 1)
						.allowsHitTesting(loader?.isReplacing != true)
						.transition(.opacity)
						.onAppear { loader?.markPainted() }
				}
			}
			.animation(.easeOut(duration: 0.2), value: phase)
			.animation(.easeOut(duration: 0.2), value: loader?.isReplacing ?? false)
			.animation(.easeOut(duration: 0.2), value: loader?.refreshError == nil)
		}
		.scrollContentBackground(.hidden)
		.onDisappear { loader?.abandonReady() }
		.refreshable {
			if let loader { Telemetry.track(Telemetry.Event.screenRefreshed, ["screen": loader.screen]) }
			await loader?.load(.refresh)
		}
	}
}

extension LoadableView where Header == EmptyView {
	init(
		loader: ScreenLoader<Value>?,
		emptyTitle: String,
		emptyMessage: String,
		@ViewBuilder skeleton: @escaping () -> Skeleton,
		@ViewBuilder content: @escaping (Value) -> Content
	) {
		self.init(
			loader: loader, emptyTitle: emptyTitle, emptyMessage: emptyMessage,
			header: { EmptyView() }, skeleton: skeleton, content: content
		)
	}
}

extension LoadableView where Skeleton == SkeletonList {
	/// The list screens: a `SkeletonList` at the screen's real row height.
	init(
		loader: ScreenLoader<Value>?,
		emptyTitle: String,
		emptyMessage: String,
		skeletonRowHeight: CGFloat = 64,
		@ViewBuilder header: () -> Header,
		@ViewBuilder content: @escaping (Value) -> Content
	) {
		self.init(
			loader: loader,
			emptyTitle: emptyTitle,
			emptyMessage: emptyMessage,
			header: header,
			skeleton: { SkeletonList(rowHeight: skeletonRowHeight) },
			content: content
		)
	}
}

extension LoadableView where Skeleton == SkeletonList, Header == EmptyView {
	init(
		loader: ScreenLoader<Value>?,
		emptyTitle: String,
		emptyMessage: String,
		skeletonRowHeight: CGFloat = 64,
		@ViewBuilder content: @escaping (Value) -> Content
	) {
		self.init(
			loader: loader, emptyTitle: emptyTitle, emptyMessage: emptyMessage,
			skeletonRowHeight: skeletonRowHeight, header: { EmptyView() }, content: content
		)
	}
}

/// A refresh failed but the content underneath is still good, so it stays.
/// A hairline strip above it says so — the alternative, replacing a full
/// list with the error panel because one pull timed out, is what this exists
/// to prevent.
struct RefreshFailedStrip: View {
	let error: MapleAPIError
	let retry: () -> Void

	var body: some View {
		HStack(spacing: 10) {
			Circle()
				.fill(Token.destructive)
				.frame(width: 5, height: 5)
			VStack(alignment: .leading, spacing: 1) {
				Text("Couldn't refresh")
					.font(Typo.smallMedium)
					.foregroundStyle(Token.foreground)
				Text(error.title)
					.font(Typo.tiny)
					.foregroundStyle(Token.mutedForeground)
					.lineLimit(1)
			}
			Spacer(minLength: 8)
			if error.isRetryable {
				Button(action: retry) {
					Text("Try again")
						.font(Typo.smallMedium)
						.foregroundStyle(Token.foreground)
						.padding(.horizontal, 10)
						.frame(height: 26)
						.background(Token.muted, in: .rect(cornerRadius: Token.Radius.md))
				}
				.buttonStyle(.plain)
			}
		}
		.padding(.horizontal, 16)
		.padding(.vertical, 8)
		.frame(maxWidth: .infinity)
		.background(Token.card)
		.overlay(alignment: .bottom) { Hairline() }
		.accessibilityElement(children: .combine)
	}
}

struct EmptyStateView: View {
	let title: String
	let message: String

	var body: some View {
		VStack(spacing: 10) {
			Text(title)
				.font(Typo.heading)
				.foregroundStyle(Token.foreground)
			Text(message)
				.font(Typo.small)
				.foregroundStyle(Token.mutedForeground)
				.multilineTextAlignment(.center)
		}
		.padding(.horizontal, 32)
		.frame(maxWidth: .infinity, maxHeight: .infinity)
	}
}

/// Drawn as `RefreshFailedStrip` is, under the rows that did load.
struct LoadMoreFailedRow: View {
	let title: String
	let retry: () -> Void

	var body: some View {
		HStack(spacing: 10) {
			Circle()
				.fill(Token.destructive)
				.frame(width: 5, height: 5)
			Text(title)
				.font(Typo.smallMedium)
				.foregroundStyle(Token.foreground)
			Spacer(minLength: 8)
			Button(action: retry) {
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
}

/// The error state, following `common/error-state.tsx`: a dashed panel, the
/// signature "dropped signal" glyph, then title and body.
struct ErrorStateView: View {
	let error: MapleAPIError
	let retry: () -> Void

	var body: some View {
		VStack(spacing: 16) {
			DroppedSignalGlyph()
				.frame(width: 72, height: 28)

			VStack(spacing: 6) {
				Text(error.title)
					.font(Typo.bodyMedium)
					.foregroundStyle(Token.foreground)
				Text(error.message)
					.font(Typo.small)
					.foregroundStyle(Token.mutedForeground)
					.multilineTextAlignment(.center)
			}

			// Offering "Try again" on a validation error would be a lie — the
			// same request fails the same way.
			if error.isRetryable {
				Button(action: retry) {
					Text("Try again")
						.font(Typo.smallMedium)
						.foregroundStyle(Token.foreground)
						.padding(.horizontal, 12)
						.frame(height: 28)
						.background(Token.muted, in: .rect(cornerRadius: Token.Radius.md))
				}
				.buttonStyle(.plain)
			}
		}
		.padding(24)
		.frame(maxWidth: .infinity)
		.background(
			RoundedRectangle(cornerRadius: Token.Radius.lg)
				.strokeBorder(Token.border, style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
		)
		.padding(16)
	}
}

/// A telemetry line that stops, with a pulsing break and a dashed trail.
/// Reproduced from the web's bespoke SVG — it is a signature element, and a
/// generic warning triangle would read as someone else's app.
struct DroppedSignalGlyph: View {
	@State private var pulsing = false

	var body: some View {
		Canvas { context, size in
			let midY = size.height / 2
			let breakX = size.width * 0.52

			var signal = Path()
			signal.move(to: CGPoint(x: 0, y: midY))
			signal.addLine(to: CGPoint(x: size.width * 0.14, y: midY))
			signal.addLine(to: CGPoint(x: size.width * 0.22, y: midY - size.height * 0.32))
			signal.addLine(to: CGPoint(x: size.width * 0.32, y: midY + size.height * 0.28))
			signal.addLine(to: CGPoint(x: size.width * 0.42, y: midY - size.height * 0.12))
			signal.addLine(to: CGPoint(x: breakX, y: midY))
			context.stroke(
				signal,
				with: .color(Token.mutedForeground),
				style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round)
			)

			var trail = Path()
			trail.move(to: CGPoint(x: breakX + 6, y: midY))
			trail.addLine(to: CGPoint(x: size.width, y: midY))
			context.stroke(
				trail,
				with: .color(Token.destructive),
				style: StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [3, 5])
			)

			let dot = CGRect(x: breakX - 2.5, y: midY - 2.5, width: 5, height: 5)
			context.fill(Path(ellipseIn: dot), with: .color(Token.destructive))
		}
		.opacity(pulsing ? 0.6 : 1)
		.animation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true), value: pulsing)
		.onAppear { pulsing = true }
		.accessibilityHidden(true)
	}
}

extension SessionController {
	/// Run a screen's load and turn the outcome into a `LoadState`.
	///
	/// This is the do/catch every model used to carry by hand: a 401 re-mints
	/// the token and retries once; a second 401 signs out; a cancellation
	/// (window change, org switch) yields `nil` so the caller leaves the
	/// current state alone rather than flashing a placeholder.
	func perform<T>(_ work: () async throws -> T) async -> LoadState<T>? {
		do {
			return .loaded(try await work())
		} catch is CancellationError {
			return nil
		} catch let error as MapleAPIError {
			// A cancelled Task can surface as whatever the transport threw at
			// the moment; none of it is news the user should see.
			if error.isCancellation || Task.isCancelled { return nil }
			guard await handle(error) else { return .failed(error) }
			do {
				return .loaded(try await work())
			} catch is CancellationError {
				return nil
			} catch let error as MapleAPIError {
				if error.isCancellation || Task.isCancelled { return nil }
				if error.requiresReauthentication { await signOutLocally() }
				return .failed(error)
			} catch {
				return Task.isCancelled ? nil : .failed(.transport(error))
			}
		} catch {
			return Task.isCancelled ? nil : .failed(.transport(error))
		}
	}
}
