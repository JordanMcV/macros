import Foundation
import Observation

// The undo bar: the last change, with Undo while it can be reversed, and Redo after an undo. It
// closes after 5 seconds, as the web toast does.
@MainActor
@Observable
final class ToastCenter {
    struct Toast: Identifiable, Equatable {
        enum Action: Equatable {
            case undo(operationId: String)
            case redo(operationId: String)
        }

        let id = UUID()
        var message: String
        var action: Action?
        var isError = false
    }

    private(set) var current: Toast?
    private var dismissTask: Task<Void, Never>?

    func show(_ message: String, action: Toast.Action? = nil, isError: Bool = false) {
        let toast = Toast(message: message, action: action, isError: isError)
        current = toast
        dismissTask?.cancel()
        dismissTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled, self?.current?.id == toast.id else { return }
            self?.current = nil
        }
    }

    func dismiss() {
        dismissTask?.cancel()
        current = nil
    }
}
