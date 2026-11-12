import type { ReactNode } from "react";

interface IconProps {
  size?: number;
  color?: string;
}

function Stroke({ size = 20, color = "currentColor", children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function LogoMark({ size = 32 }: { size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#34539C" />
      <path
        d="M9 21V12l4 5 3-4 3 4 4-5v9"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const LinkIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M10 14a4 4 0 005.66 0l3-3a4 4 0 00-5.66-5.66l-1 1" />
    <path d="M14 10a4 4 0 00-5.66 0l-3 3a4 4 0 005.66 5.66l1-1" />
  </Stroke>
);

export const KeyIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="8" cy="9" r="4" />
    <path d="M11 12l9 9M17 18l2-2M15 16l2-2" />
  </Stroke>
);

export const AlertIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v5M12 16h.01" />
  </Stroke>
);

export const InfoIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  </Stroke>
);

export const CheckIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="12" cy="12" r="9" />
    <path d="M8 12.5l2.5 2.5L16 9.5" />
  </Stroke>
);

export const EyeIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
    <circle cx="12" cy="12" r="3" />
  </Stroke>
);

export const PencilIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M4 20h4L19 9l-4-4L4 16v4z" />
    <path d="M13 7l4 4" />
  </Stroke>
);

export const RefreshIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M20 11a8 8 0 00-14.9-3M4 4v4h4" />
    <path d="M4 13a8 8 0 0014.9 3M20 20v-4h-4" />
  </Stroke>
);

export const LockIcon = (props: IconProps) => (
  <Stroke {...props}>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V8a4 4 0 018 0v3" />
  </Stroke>
);

export const PlusIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M12 5v14M5 12h14" />
  </Stroke>
);

export function MoreIcon({ size = 20 }: IconProps) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </svg>
  );
}

export const ChevronLeftIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M15 6l-6 6 6 6" />
  </Stroke>
);

export const ChevronRightIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M9 6l6 6-6 6" />
  </Stroke>
);

export const CalendarIcon = (props: IconProps) => (
  <Stroke {...props}>
    <rect x="3" y="5" width="18" height="16" rx="2" />
    <path d="M3 10h18M8 3v4M16 3v4" />
  </Stroke>
);

export const SearchIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="11" cy="11" r="6" />
    <path d="M20 20l-4.5-4.5" />
  </Stroke>
);

export const DiaryIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3V4z" />
    <path d="M9 9h6M9 13h6" />
  </Stroke>
);

export const ReportsIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
  </Stroke>
);

export const PersonIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0116 0" />
  </Stroke>
);

export const CloseIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Stroke>
);

export const ScanIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M4 8V5a1 1 0 011-1h3M16 4h3a1 1 0 011 1v3M20 16v3a1 1 0 01-1 1h-3M8 20H5a1 1 0 01-1-1v-3" />
    <path d="M8 9v6M11 9v6M14 9v6M17 9v6" />
  </Stroke>
);

export const CameraOffIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M3 3l18 18" />
    <path d="M15 15v1a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h2M10 6h3a2 2 0 012 2v3l6-4v10" />
  </Stroke>
);

function Filled({ size = 20, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

// Filled variants mark the current tab in the bottom navigation.
export const DiaryFilledIcon = (props: IconProps) => (
  <Filled {...props}>
    <path d="M6 3h11a3 3 0 013 3v15H8a3 3 0 01-3-3V4a1 1 0 011-1z" />
    <path d="M9 8.5h7M9 12.5h7" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
  </Filled>
);

export const SearchFilledIcon = (props: IconProps) => (
  <svg
    className="icon"
    width={props.size ?? 20}
    height={props.size ?? 20}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <circle cx="11" cy="11" r="6" />
    <path d="M20 20l-4.5-4.5" />
  </svg>
);

export const ReportsFilledIcon = (props: IconProps) => (
  <Filled {...props}>
    <rect x="3.5" y="10" width="4.5" height="11" rx="1.2" />
    <rect x="9.75" y="3" width="4.5" height="18" rx="1.2" />
    <rect x="16" y="12.5" width="4.5" height="8.5" rx="1.2" />
  </Filled>
);

export const PersonFilledIcon = (props: IconProps) => (
  <Filled {...props}>
    <circle cx="12" cy="8" r="4.5" />
    <path d="M3.5 21a8.5 8.5 0 0117 0z" />
  </Filled>
);

export const CirclePlusIcon = (props: IconProps) => (
  <Stroke {...props}>
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 8v8M8 12h8" />
  </Stroke>
);

export const ChevronDownIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M6 9l6 6 6-6" />
  </Stroke>
);

export const DownloadIcon = (props: IconProps) => (
  <Stroke {...props}>
    <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 20h14" />
  </Stroke>
);

export const PhoneIcon = (props: IconProps) => (
  <Stroke {...props}>
    <rect x="7" y="3" width="10" height="18" rx="2.5" />
    <path d="M11 18h2" />
  </Stroke>
);

export const TickIcon = (props: IconProps) => (
  <svg
    className="icon"
    width={props.size ?? 20}
    height={props.size ?? 20}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.25"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);
