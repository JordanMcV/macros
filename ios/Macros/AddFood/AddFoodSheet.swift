import SwiftUI

struct AddFoodSheet: View {
    let target: AddTarget

    var body: some View {
        QuickAddSheet(target: target)
    }
}
