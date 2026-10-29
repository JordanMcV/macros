import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { DiaryIcon, PersonIcon, ReportsIcon, SearchIcon } from "./icons.tsx";

// The signed-in pages: content above, the main navigation fixed at the bottom on a phone.
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="app-shell">
      <div className="app-shell__content">{children}</div>
      <nav aria-label="Main" className="bottom-nav">
        <Link to="/diary">
          <DiaryIcon size={22} />
          Diary
        </Link>
        <Link to="/foods">
          <SearchIcon size={22} />
          Foods
        </Link>
        <Link to="/reports">
          <ReportsIcon size={22} />
          Reports
        </Link>
        <Link to="/account">
          <PersonIcon size={22} />
          Account
        </Link>
      </nav>
    </div>
  );
}
