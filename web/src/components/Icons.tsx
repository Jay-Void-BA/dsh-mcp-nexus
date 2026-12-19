import type { ComponentType, ReactNode, SVGProps } from "react";
import type { ConnectionPhase, WorkerStatus } from "./types";

/**
 * All product icons are inline SVG, drawn on a 24x24 grid with a geometric
 * 1.5px stroke. No emoji, icon font, remote sprite or third-party icon package
 * is used. Decorative icons are hidden from assistive technology by default;
 * supply aria-label or title for a standalone meaning-bearing icon.
 */
export interface IconProps
  extends Omit<SVGProps<SVGSVGElement>, "children" | "width" | "height" | "strokeWidth"> {
  size?: number | string;
  strokeWidth?: number;
  title?: string;
}

interface IconBaseProps extends IconProps {
  children: ReactNode;
}

function IconBase({
  size = 16,
  strokeWidth = 1.5,
  title,
  children,
  ...rest
}: IconBaseProps) {
  const labelled = Boolean(title || rest["aria-label"]);
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      role={labelled ? "img" : undefined}
      aria-hidden={labelled ? undefined : true}
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {children}
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* Brand, navigation and shell                                                 */
/* -------------------------------------------------------------------------- */

export function LogoIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4l8-4.6Z" />
      <circle cx="12" cy="12" r="2.2" />
      <path d="M12 9.8V5.4M14 13.1l3.8 2.2M10 13.1l-3.8 2.2" />
    </IconBase>
  );
}

export function LiveIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M3 12h3.4l2.1-5.4 3.1 10.8 2.2-7.2 1.5 3.8H21" />
    </IconBase>
  );
}

export function ActivityIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M3 12h3.4l2.1-5.4 3.1 10.8 2.2-7.2 1.5 3.8H21" />
    </IconBase>
  );
}

export function HistoryIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4.6 7.8A8.3 8.3 0 1 1 4 12" />
      <path d="M4.6 3.8v4h4" />
      <path d="M12 7.6V12l3 1.8" />
    </IconBase>
  );
}

export function GridIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1" />
    </IconBase>
  );
}

export function SlotsIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="2" />
      <path d="M9.2 3.5v17M14.8 3.5v17M3.5 9.2h17M3.5 14.8h17" />
    </IconBase>
  );
}

export function FocusIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M9 4H5.8A1.8 1.8 0 0 0 4 5.8V9M15 4h3.2A1.8 1.8 0 0 1 20 5.8V9M9 20H5.8A1.8 1.8 0 0 1 4 18.2V15M15 20h3.2a1.8 1.8 0 0 0 1.8-1.8V15" />
      <circle cx="12" cy="12" r="2.4" />
    </IconBase>
  );
}

export function DensityIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 6.5h16M4 12h16M4 17.5h16" />
      <path d="M6.5 6.5v0M6.5 12v0M6.5 17.5v0" strokeWidth={2.6} />
    </IconBase>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m6 9 6 6 6-6" />
    </IconBase>
  );
}

export function ChevronUpIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m6 15 6-6 6 6" />
    </IconBase>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m15 6-6 6 6 6" />
    </IconBase>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m9 6 6 6-6 6" />
    </IconBase>
  );
}

export function ArrowRightIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 12h16M14 6l6 6-6 6" />
    </IconBase>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 4v16M6 14l6 6 6-6" />
    </IconBase>
  );
}

export function ArrowUpIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 20V4M6 10l6-6 6 6" />
    </IconBase>
  );
}

export function ArrowUpDownIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 4v16M5 17l3 3 3-3M16 20V4M13 7l3-3 3 3" />
    </IconBase>
  );
}

export function ArrowDownCircleIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v9M8.8 13.2 12 16.4l3.2-3.2" />
    </IconBase>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </IconBase>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 5v14M5 12h14" />
    </IconBase>
  );
}

export function MinusIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 12h14" />
    </IconBase>
  );
}

/* -------------------------------------------------------------------------- */
/* Worker 8-state glyphs (unique geometry, colour-blind safe)                 */
/* -------------------------------------------------------------------------- */

export function IdleIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="7" />
    </IconBase>
  );
}

export function QueuedIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8" strokeDasharray="2.4 2.4" />
      <path d="M9.2 8.7h5.6M9.2 15.3h5.6M9.7 8.7c0 1.7 2.3 2.2 2.3 3.3s-2.3 1.6-2.3 3.3M14.3 8.7c0 1.7-2.3 2.2-2.3 3.3s2.3 1.6 2.3 3.3" />
    </IconBase>
  );
}

export function ThinkingIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M3.5 9.4c2.4-3 5-3 7.4 0s5 3 7.4 0" />
      <path d="M3.5 14.6c2.4-3 5-3 7.4 0s5 3 7.4 0" />
      <path d="M6.6 18.6c1.8-1.6 3.6-1.6 5.4 0s3.6 1.6 5.4 0" opacity="0.55" />
    </IconBase>
  );
}

export function ToolRunningIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3.2" y="4.3" width="17.6" height="15.4" rx="2" />
      <path d="m7 9 3.2 3L7 15M12.8 15H17" />
    </IconBase>
  );
}

export function AwaitingApprovalIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path
        d="M12 2.9 21.1 12 12 21.1 2.9 12 12 2.9Z"
        fill="currentColor"
        fillOpacity="0.18"
      />
      <path d="M12 8.2v4.9" />
      <circle cx="12" cy="16.2" r="0.7" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function CompletedIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="m8.2 12.1 2.6 2.6 5.2-5.4" />
    </IconBase>
  );
}

export function ErrorIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8.6 3h6.8L21 8.6v6.8L15.4 21H8.6L3 15.4V8.6L8.6 3Z" />
      <path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" />
    </IconBase>
  );
}

export function CancelledIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="m8.2 8.2 7.6 7.6" />
    </IconBase>
  );
}

const WORKER_GLYPHS: Record<WorkerStatus, ComponentType<IconProps>> = {
  idle: IdleIcon,
  queued: QueuedIcon,
  thinking: ThinkingIcon,
  "tool-running": ToolRunningIcon,
  "awaiting-approval": AwaitingApprovalIcon,
  completed: CompletedIcon,
  error: ErrorIcon,
  cancelled: CancelledIcon,
};

export interface WorkerStatusIconProps extends IconProps {
  status: WorkerStatus;
}

export function WorkerStatusIcon({ status, size = 14, ...rest }: WorkerStatusIconProps) {
  const Glyph = WORKER_GLYPHS[status];
  return <Glyph size={size} {...rest} />;
}

/* -------------------------------------------------------------------------- */
/* Connection, gateway and topology                                           */
/* -------------------------------------------------------------------------- */

export function SignalIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4.5 15.5a10.6 10.6 0 0 1 15 0M7.7 18.2a6.1 6.1 0 0 1 8.6 0" />
      <circle cx="12" cy="20" r="0.8" fill="currentColor" stroke="none" />
      <path d="M2 12.2a14.2 14.2 0 0 1 20 0" opacity="0.55" />
    </IconBase>
  );
}

export function ConnectedIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4.4 12.4a10.8 10.8 0 0 1 15.2 0M7.5 15.5a6.4 6.4 0 0 1 9 0" />
      <circle cx="12" cy="19" r="1.2" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function DisconnectedIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m4 4 16 16M4.6 12.4a10.6 10.6 0 0 1 3.1-2.1M16.3 10.3a10.7 10.7 0 0 1 3.1 2.1M7.6 15.5a6.3 6.3 0 0 1 6.2-1.7M15.5 17.4a2.8 2.8 0 0 1-2.9 1.4" />
    </IconBase>
  );
}

export function ReconnectIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M20 7v4h-4M4 17v-4h4" />
      <path d="M18.4 11A7 7 0 0 0 6.1 7.2L4 11M5.6 13A7 7 0 0 0 17.9 16.8L20 13" />
    </IconBase>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M20 6.5v4.2h-4.2" />
      <path d="M19.2 10.7A7.7 7.7 0 1 0 20 14" />
    </IconBase>
  );
}

export function CatchingUpIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m4 6 6 6-6 6M12 6l6 6-6 6" />
      <path d="M20 6v12" opacity="0.45" />
    </IconBase>
  );
}

const CONNECTION_GLYPHS: Record<ConnectionPhase, ComponentType<IconProps>> = {
  connected: ConnectedIcon,
  reconnecting: ReconnectIcon,
  catching_up: CatchingUpIcon,
  disconnected: DisconnectedIcon,
};

export interface ConnectionStatusIconProps extends IconProps {
  status: ConnectionPhase;
}

export function ConnectionStatusIcon({ status, size = 14, ...rest }: ConnectionStatusIconProps) {
  const Glyph = CONNECTION_GLYPHS[status];
  return <Glyph size={size} {...rest} />;
}

export function GatewayIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3.5" y="3.5" width="17" height="5.4" rx="1.4" />
      <rect x="3.5" y="12" width="17" height="5.4" rx="1.4" />
      <path d="M7 6.2h.01M7 14.7h.01M10.5 6.2H17M10.5 14.7H17" />
      <path d="M12 8.9v3.1" />
    </IconBase>
  );
}

export function AgentIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3.2 19.6 7.6v8.8L12 20.8l-7.6-4.4V7.6L12 3.2Z" />
      <circle cx="12" cy="12" r="2.1" />
      <circle cx="12" cy="6.6" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="16.6" cy="14.8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="7.4" cy="14.8" r="0.9" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function WorkersIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="6.2" cy="7" r="2.1" />
      <circle cx="17.8" cy="7" r="2.1" />
      <circle cx="12" cy="17.3" r="2.1" />
      <path d="M8.2 8.4 10.6 15M15.8 8.4 13.4 15M8.3 7h7.4" />
    </IconBase>
  );
}

export function UpstreamIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="6" cy="17" r="2.2" />
      <circle cx="18" cy="7" r="2.2" />
      <path d="M8.2 16.2 15.8 7.8M8.1 7.8l3 2.1M15.9 16.2l-3-2.1" opacity="0.5" />
      <path d="M6 14.8V8.5h3.2M18 9.2v6.3h-3.2" />
    </IconBase>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3.2" y="4.3" width="17.6" height="15.4" rx="2" />
      <path d="m7 9 3.2 3L7 15M12.8 15H17" />
    </IconBase>
  );
}

export function BatchIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 4.5H5.5A1.5 1.5 0 0 0 4 6v12a1.5 1.5 0 0 0 1.5 1.5H8" />
      <rect x="9" y="5" width="11" height="4.4" rx="1" />
      <rect x="9" y="14.6" width="11" height="4.4" rx="1" />
      <path d="M12 7.2h4.6M12 16.8h4.6" />
    </IconBase>
  );
}

export function SyncIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 8.2A7.8 7.8 0 0 1 18.4 7L20 9.5M19 15.8A7.8 7.8 0 0 1 5.6 17L4 14.5" />
      <path d="M20 4.8v4.7h-4.7M4 19.2v-4.7h4.7" />
    </IconBase>
  );
}

export function DatabaseIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" />
      <path d="M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13" />
      <path d="M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8" />
    </IconBase>
  );
}

export function MemoryIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="0.6" />
      <path d="M9 6V3.5M12 6V3.5M15 6V3.5M9 20.5V18M12 20.5V18M15 20.5V18M6 9H3.5M6 12H3.5M6 15H3.5M20.5 9H18M20.5 12H18M20.5 15H18" />
    </IconBase>
  );
}

export function FileDescriptorIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M6 3.5h8l4 4v13H6v-17Z" />
      <path d="M14 3.5v4h4M9 11h6M9 14h6M9 17h3.5" />
    </IconBase>
  );
}

/* -------------------------------------------------------------------------- */
/* Actions, disclosure and utility                                             */
/* -------------------------------------------------------------------------- */

export function ApproveIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m4.5 12.5 4.7 4.7L19.5 6.8" />
    </IconBase>
  );
}

export function RejectIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m6 6 12 12M18 6 6 18" />
    </IconBase>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m4.5 12.5 4.7 4.7L19.5 6.8" />
    </IconBase>
  );
}

export function CheckCircleIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="m8.2 12.1 2.6 2.6 5.2-5.4" />
    </IconBase>
  );
}

export function WarningIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3.4 21 19.7H3L12 3.4Z" />
      <path d="M12 9v4.8" />
      <circle cx="12" cy="16.8" r="0.75" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 10.8v5.2" />
      <circle cx="12" cy="7.9" r="0.8" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3.2 20 6.6v5.2c0 4.5-3.4 7.6-8 9-4.6-1.4-8-4.5-8-9V6.6l8-3.4Z" />
    </IconBase>
  );
}

export function WriteConflictShieldIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3.2 20 6.6v5.2c0 4.5-3.4 7.6-8 9-4.6-1.4-8-4.5-8-9V6.6l8-3.4Z" />
      <path d="M12 8v5" />
      <circle cx="12" cy="16.1" r="0.8" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="4.5" y="10" width="15" height="10" rx="1.8" />
      <path d="M8 10V7.2a4 4 0 0 1 8 0V10M12 14v2.5" />
    </IconBase>
  );
}

export function ReadOnlyLockIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="4.5" y="10" width="15" height="10" rx="1.8" />
      <path d="M8 10V7.2a4 4 0 0 1 8 0V10" />
      <path d="M9.2 15s1.2-1.6 2.8-1.6 2.8 1.6 2.8 1.6-1.2 1.6-2.8 1.6S9.2 15 9.2 15Z" />
      <circle cx="12" cy="15" r="0.7" fill="currentColor" stroke="none" />
    </IconBase>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M2.8 12s3.3-5.5 9.2-5.5 9.2 5.5 9.2 5.5-3.3 5.5-9.2 5.5S2.8 12 2.8 12Z" />
      <circle cx="12" cy="12" r="2.3" />
    </IconBase>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="8.5" y="8.5" width="11" height="11" rx="1.6" />
      <path d="M15.5 8.5v-2A1.5 1.5 0 0 0 14 5H6a1.5 1.5 0 0 0-1.5 1.5v8A1.5 1.5 0 0 0 6 16h2.5" />
    </IconBase>
  );
}

export function CopiedIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="8.5" y="8.5" width="11" height="11" rx="1.6" />
      <path d="M15.5 8.5v-2A1.5 1.5 0 0 0 14 5H6a1.5 1.5 0 0 0-1.5 1.5v8A1.5 1.5 0 0 0 6 16h2.5" />
      <path d="m11.3 13.7 1.8 1.8 3.3-3.6" />
    </IconBase>
  );
}

export function ExpandIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
      <path d="M4 4l5.5 5.5M20 4l-5.5 5.5M4 20l5.5-5.5M20 20l-5.5-5.5" opacity="0.55" />
    </IconBase>
  );
}

export function CollapseIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
      <path d="M9.5 9.5 4 4M14.5 9.5 20 4M9.5 14.5 4 20M14.5 14.5 20 20" opacity="0.55" />
    </IconBase>
  );
}

export function FilterIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M3.5 5h17l-6.6 7.5v6.1l-3.8 1.9v-8L3.5 5Z" />
    </IconBase>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m15.5 15.5 4.8 4.8" />
    </IconBase>
  );
}

export function SortIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 4v16M5 17l3 3 3-3M16 20V4M13 7l3-3 3 3" />
    </IconBase>
  );
}

export function PauseIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8.5 5v14M15.5 5v14" strokeWidth={2.2} />
    </IconBase>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M7.5 4.8 19 12 7.5 19.2V4.8Z" />
    </IconBase>
  );
}

export function SpinnerIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M20 12a8 8 0 1 1-2.4-5.7" />
    </IconBase>
  );
}

export function ClockIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 7.6V12l3 1.8" />
    </IconBase>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3.8v10.4M7.8 10.5 12 14.7l4.2-4.2" />
      <path d="M4.5 16.5v2.2A1.6 1.6 0 0 0 6.1 20h11.8a1.6 1.6 0 0 0 1.6-1.6v-2.2" />
    </IconBase>
  );
}

export function CodeIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m8 6-6 6 6 6M16 6l6 6-6 6M13.6 3.8l-3.2 16.4" />
    </IconBase>
  );
}

export function GripIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01" strokeWidth={2.6} />
    </IconBase>
  );
}

export function WarningTriangleIcon(props: IconProps) {
  return <WarningIcon {...props} />;
}

/* ----------------------------------------------------------------------------
   DSH-C locked public icon surface
   -------------------------------------------------------------------------- */

const WORKER_STATUS_LABELS: Record<WorkerStatus, string> = {
  idle: "Idle",
  queued: "Queued",
  thinking: "Thinking",
  "tool-running": "Running tool",
  "awaiting-approval": "Needs approval",
  completed: "Completed",
  error: "Error",
  cancelled: "Cancelled",
};

/** Human label paired with every state glyph (colour is never the only cue). */
export function statusLabel(status: WorkerStatus): string {
  return WORKER_STATUS_LABELS[status];
}

/** 14x14 geometric status glyph, exactly matching UI_UX_SPEC §2.2. */
export function StatusIcon({ status, size = 14 }: { status: WorkerStatus; size?: number }) {
  const Glyph = WORKER_GLYPHS[status];
  return <Glyph size={size} aria-hidden="true" />;
}

export function FolderIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M3.2 6.2A1.8 1.8 0 0 1 5 4.4h4.1l1.8 2.1H19a1.8 1.8 0 0 1 1.8 1.8v8.9A1.8 1.8 0 0 1 19 19.6H5a1.8 1.8 0 0 1-1.8-1.8V6.2Z" />
    </IconBase>
  );
}

export function GitBranchIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="6.5" cy="5" r="2" />
      <circle cx="17.5" cy="5" r="2" />
      <circle cx="12" cy="19" r="2" />
      <path d="M6.5 7v3.2A2.8 2.8 0 0 0 9.3 13h5.4a2.8 2.8 0 0 0 2.8-2.8V7M12 13v4" />
    </IconBase>
  );
}

export function SlidersIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="8" cy="17" r="2" />
    </IconBase>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M20 12H4M10 6l-6 6 6 6" />
    </IconBase>
  );
}

export function HelpIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M9.6 9.2a2.5 2.5 0 0 1 4.9.6c0 1.7-2.5 2-2.5 3.6" />
      <path d="M12 16.9h.01" strokeWidth={2.2} />
    </IconBase>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m12 3.4 8.4 4.4L12 12.2 3.6 7.8 12 3.4Z" />
      <path d="m4.2 12 7.8 4.1 7.8-4.1M4.2 16.2l7.8 4.1 7.8-4.1" />
    </IconBase>
  );
}

export type IconName =
  | "brand"
  | "shield"
  | "warning"
  | "folder"
  | "git-branch"
  | "cancel"
  | "check"
  | "x"
  | "search"
  | "chevron-down"
  | "chevron-right"
  | "sliders"
  | "pause"
  | "play"
  | "arrow-down"
  | "arrow-left"
  | "copy"
  | "download"
  | "help"
  | "activity"
  | "terminal"
  | "layers"
  | "refresh"
  | "focus"
  | "compact";

const ICON_GLYPHS: Record<IconName, ComponentType<IconProps>> = {
  brand: LogoIcon,
  shield: ShieldIcon,
  warning: WarningTriangleIcon,
  folder: FolderIcon,
  "git-branch": GitBranchIcon,
  cancel: CancelledIcon,
  check: CheckIcon,
  x: CloseIcon,
  search: SearchIcon,
  "chevron-down": ChevronDownIcon,
  "chevron-right": ChevronRightIcon,
  sliders: SlidersIcon,
  pause: PauseIcon,
  play: PlayIcon,
  "arrow-down": ArrowDownIcon,
  "arrow-left": ArrowLeftIcon,
  copy: CopyIcon,
  download: DownloadIcon,
  help: HelpIcon,
  activity: ActivityIcon,
  terminal: TerminalIcon,
  layers: LayersIcon,
  refresh: RefreshIcon,
  focus: FocusIcon,
  compact: DensityIcon,
};

/** Decorative inline-SVG icon registry. Always hidden from assistive tech. */
export function Icon({
  name,
  size = 16,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  const Glyph = ICON_GLYPHS[name];
  return <Glyph size={size} className={className} aria-hidden="true" />;
}

