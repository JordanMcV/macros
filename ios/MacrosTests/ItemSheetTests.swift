import SwiftUI
import Testing
import UIKit

@testable import Macros

@MainActor @Observable private final class Probe {
    struct Item: Identifiable { var id: String }
    var item: Item?
    var typed = ""
    var shown = ""
}

private struct ProbeSheet: View {
    let probe: Probe
    @Environment(\.sheetHeightNudge) private var heightNudge
    // Set once from the item, as the edit sheets do.
    @State private var text: String

    init(item: Probe.Item, probe: Probe) {
        self.probe = probe
        _text = State(initialValue: item.id)
    }

    var body: some View {
        Text(text)
            .presentationDetents([.height(460 + heightNudge), .large])
            .onChange(of: probe.typed) { _, typed in if !typed.isEmpty { text = typed } }
            .onChange(of: text, initial: true) { probe.shown = text }
    }
}

private struct ProbeHost: View {
    @Bindable var probe: Probe

    var body: some View {
        Color.white.itemSheet($probe.item) { ProbeSheet(item: $0, probe: probe) }
    }
}

@MainActor struct ItemSheetTests {
    // The second item opens while the first sheet is still closing.
    @Test(arguments: ["B", "A"], [false, true])
    func opensFreshWhileTheLastSheetCloses(next: String, swiped: Bool) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let probe = Probe()
        let window = UIWindow(windowScene: scene)
        let root = UIHostingController(rootView: ProbeHost(probe: probe))
        window.rootViewController = root
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(100))

        probe.item = .init(id: "A")
        try await Task.sleep(for: .milliseconds(900))
        #expect(probe.shown == "A")
        probe.typed = "edited"
        try await Task.sleep(for: .milliseconds(50))
        #expect(probe.shown == "edited")
        let height = try #require(root.presentedViewController).view.frame.height

        if swiped { root.presentedViewController?.dismiss(animated: true) }
        probe.item = nil
        try await Task.sleep(for: .milliseconds(200))
        probe.typed = ""
        probe.item = .init(id: next)
        try await Task.sleep(for: .milliseconds(1500))
        #expect(probe.shown == next)
        #expect(abs(try #require(root.presentedViewController).view.frame.height - height) < 2)
    }
}
