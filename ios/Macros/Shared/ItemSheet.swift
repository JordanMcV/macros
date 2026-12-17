import SwiftUI

extension View {
    // Use this instead of `sheet(item:)`. SwiftUI reuses a sheet that is still closing when the next
    // item opens, so the sheet's @State kept the previous item.
    func itemSheet<Item: Identifiable, Sheet: View>(
        _ item: Binding<Item?>, onDismiss: (() -> Void)? = nil, @ViewBuilder content: @escaping (Item) -> Sheet
    ) -> some View {
        modifier(ItemSheet(item: item, onDismiss: onDismiss, sheet: content))
    }
}

extension EnvironmentValues {
    // Add this to a sheet's fixed height. A reused sheet opens at full height unless its heights change.
    @Entry var sheetHeightNudge: CGFloat = 0
}

private struct ItemSheet<Item: Identifiable, Sheet: View>: ViewModifier {
    @Binding var item: Item?
    let onDismiss: (() -> Void)?
    let sheet: (Item) -> Sheet
    @State private var opened = 0

    func body(content: Content) -> some View {
        let opened = opened
        content
            .sheet(item: $item, onDismiss: onDismiss) { item in
                sheet(item)
                    .id(opened)
                    .environment(\.sheetHeightNudge, opened.isMultiple(of: 2) ? 0 : 0.5)
            }
            .onChange(of: item?.id, initial: true) { _, id in
                if id != nil { self.opened += 1 }
            }
    }
}
