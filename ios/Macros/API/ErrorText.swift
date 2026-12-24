import Foundation

// The words of web/src/lib/errors.ts and writeError in web/src/lib/writes.tsx.
enum ErrorText {
    static let offlineTitle = "Can't reach macros"
    static let offlineMessage = "Is Tailscale on?"

    private static let messages: [String: String] = [
        "rate_limited": "Too many attempts. Wait a minute and try again.",
        "invalid_request": "Check the values and try again.",
        "invalid_date": "That date is not valid.",
        "invalid_time_zone": "That time zone is not valid.",
        "invalid_shape": "Give one amount: grams, millilitres, or a serving count.",
        "not_finite": "Enter a number.",
        "not_positive": "Enter an amount above 0.",
        "above_limit": "That amount is too large.",
        "unknown_serving": "That serving no longer exists. Choose another serving.",
        "no_conversion": "This food has no serving or density for that unit. Choose another serving.",
        "conflicting_density": "This food's servings disagree on its density. Log it in its own unit.",
        "invalid_conversion": "That amount cannot be converted for this food.",
        "not_rescalable": "This entry has no amount to change, because it was quick added.",
        "not_quick_add": "Only a quick add has values to change here. Change the amount instead.",
        "not_found": "This entry no longer exists. The day now shows the latest data.",
        "food_not_found": "This food is no longer available. Search for it again.",
        "version_conflict": "Someone changed this entry meanwhile. The editor now shows the latest version.",
        "undo_conflict": "An entry changed after this change, so it cannot be undone.",
        "undo_expired": "Changes older than 7 days cannot be undone.",
        "not_undoable": "This change cannot be undone.",
        "already_undone": "This change was already undone.",
        "idempotency_conflict": "This change was already sent with different values. Try again.",
        "name_taken": "Another saved meal has this name. Choose a different name.",
        "saved_meal_limit": "You have 100 saved meals, the most allowed. Delete one first.",
        "saved_meal_item_unavailable": "An item of this saved meal cannot be logged now. Replace the item first.",
        "no_items": "This diary meal has no food entries to save.",
        "too_many_items": "This diary meal has more than 20 foods. A saved meal holds at most 20.",
        "supplement_not_found": "This supplement no longer exists. Close this screen and open it again.",
        "invalid_code": "The link did not work, or it took too long. Try again.",
        "app_token_limit": "3 iPhones are linked, the most allowed. Unlink an old iPhone on the web Account page, then try again.",
        "assistant_disabled": "The server cannot read photos. It has no OpenRouter key.",
        "assistant_unavailable": "The label could not be read now. Try again.",
        "confirm_failed": "The food could not be saved. Check the values and try again.",
        "payload_too_large": "The photo is too large.",
        "forbidden_for_app_token": "The iPhone app cannot do this. Use the web.",
    ]

    static func describe(_ error: Error) -> String {
        guard let error = error as? APIError else { return "Something went wrong. Try again." }
        switch error {
        case .offline: return "\(offlineTitle). \(offlineMessage)"
        case .unauthenticated: return "This iPhone is no longer linked. Sign in again."
        case .decoding: return "macros sent an answer this app does not understand. Update the app."
        case .rateLimited: return messages["rate_limited"]!
        case .server(_, let code, _):
            if let text = messages[code] { return text }
            return "Something went wrong. Try again."
        }
    }

    // Answers that mean the day changed elsewhere, so the screen reloads it.
    static func isStale(_ error: Error) -> Bool {
        guard let code = (error as? APIError)?.code else { return false }
        return ["version_conflict", "undo_conflict", "already_undone", "not_found"].contains(code)
    }
}
