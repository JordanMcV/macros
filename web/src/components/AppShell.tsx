import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  DiaryFilledIcon,
  DiaryIcon,
  PersonFilledIcon,
  PersonIcon,
  ReportsFilledIcon,
  ReportsIcon,
  SearchFilledIcon,
  SearchIcon,
} from "./icons.tsx";

const TABS = [
  { to: "/diary", label: "Diary", Off: DiaryIcon, On: DiaryFilledIcon },
  { to: "/foods", label: "Foods", Off: SearchIcon, On: SearchFilledIcon },
  { to: "/reports", label: "Reports", Off: ReportsIcon, On: ReportsFilledIcon },
  { to: "/account", label: "Account", Off: PersonIcon, On: PersonFilledIcon },
] as const;

// The signed-in pages: content above, the main navigation fixed at the bottom on a phone. The
// current tab shows a filled icon as well as the tint, so it does not depend on colour alone.
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="app-shell">
      <div className="app-shell__content">{children}</div>
      <nav aria-label="Main" className="bottom-nav">
        {TABS.map(({ to, label, Off, On }) => (
          <Link key={to} to={to}>
            <span className="bottom-nav__icon bottom-nav__icon--off">
              <Off size={24} />
            </span>
            <span className="bottom-nav__icon bottom-nav__icon--on">
              <On size={24} />
            </span>
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
