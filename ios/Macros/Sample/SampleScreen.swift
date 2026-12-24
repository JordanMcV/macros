import Foundation

// DEBUG launch argument `-screen <name>`: opens one screen at launch in sample mode, for
// screenshots. Release builds always start normally.
enum SampleScreen: String {
    case day, dayEnd, addFood, foodSheet, quickAdd, editEntry, editQuickAdd, undo, settings, health, signIn, offline, scan, meals
    case reports, reports30, reports90, goals, goalsBackdated, dataSources
    case chat, chatVoice, chatStates, chatQuestion, chatLookup, chatLabel, chatLabelCheck, chatLabelPhoto
    case scanLabel, createFoodLabel, labelNotRead, chatOff, addFoodChatOff
    case foods, foodsSaved, createFood, createFoodScan, foodCreated, savedMealEdit, savedMealConflict, savedMealDelete
    case foodEdit
    case supplements, supplementsNutrients, supplementsEmpty, supplementNew, supplementLabel, supplementEdit

    var opensSupplements: Bool {
        [.supplements, .supplementsNutrients, .supplementsEmpty, .supplementNew, .supplementLabel, .supplementEdit].contains(self)
    }

    static var current: SampleScreen? {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("-sample"), let index = arguments.firstIndex(of: "-screen"),
            arguments.indices.contains(index + 1)
        else { return nil }
        return SampleScreen(rawValue: arguments[index + 1])
        #else
        return nil
        #endif
    }
}
