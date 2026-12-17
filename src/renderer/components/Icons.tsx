import React, { useId } from "react";

interface IconProps {
  size?: number;
  className?: string;
}

const VATRA_INDIGO_RIBBON_PATH =
  "M 10.2 16.0 C 12.8 15.6, 15.6 17.6, 18.4 23.0 C 21.4 28.8, 25.0 39.8, 28.2 48.2 C 29.6 51.4, 31.8 51.6, 34.8 48.0 C 36.0 46.5, 37.2 44.8, 37.8 45.2 C 36.2 49.8, 33.2 54.4, 29.8 54.6 C 26.6 54.8, 24.0 49.6, 19.6 37.4 C 15.8 26.8, 12.8 19.2, 10.2 16.0 Z";

const VATRA_TEAL_RIBBON_PATH =
  "M 14.2 16.4 C 17.6 16.8, 21.0 20.6, 23.8 28.0 C 26.2 34.8, 28.2 43.0, 30.0 47.0 C 31.3 49.6, 33.4 49.6, 36.4 45.6 C 37.2 44.6, 38.0 44.8, 37.4 46.4 C 34.8 50.8, 32.0 52.4, 29.4 51.2 C 27.0 50.0, 24.6 43.6, 21.4 33.8 C 18.8 25.6, 16.4 19.4, 14.2 16.4 Z";

const VATRA_GOLD_RIBBON_PATH =
  "M 30.2 46.8 C 31.4 48.2, 33.2 47.6, 35.4 44.0 C 38.6 38.8, 41.8 29.4, 46.2 22.0 C 49.2 17.0, 52.0 13.8, 54.6 12.6 C 55.2 12.3, 55.6 13.0, 55.0 13.8 C 52.0 17.4, 48.4 23.6, 44.6 32.4 C 41.2 40.2, 38.4 46.6, 35.2 49.2 C 33.0 50.8, 30.8 49.8, 29.6 47.6 Z";

const VATRA_CORAL_RIBBON_PATH =
  "M 29.8 43.8 C 31.0 45.4, 32.8 44.8, 34.8 41.2 C 37.8 35.8, 40.6 27.0, 44.8 20.4 C 47.4 16.2, 49.8 14.0, 51.6 13.2 C 52.2 13.0, 52.4 13.6, 51.8 14.4 C 49.0 17.8, 45.8 23.8, 42.4 32.0 C 39.4 39.2, 36.8 44.8, 34.2 46.8 C 32.2 48.2, 30.2 46.8, 29.2 44.6 Z";

const VATRA_TERRACOTTA_RIBBON_PATH =
  "M 29.2 40.4 C 30.4 42.2, 32.0 41.6, 33.8 38.2 C 36.4 33.0, 38.8 25.0, 42.4 19.2 C 44.6 15.8, 46.6 14.4, 48.2 14.0 C 48.8 13.8, 49.0 14.4, 48.4 15.0 C 45.8 18.0, 43.0 23.8, 40.0 31.2 C 37.4 37.6, 35.2 42.6, 33.0 44.2 C 31.2 45.4, 29.6 44.0, 28.8 41.6 Z";

const VATRA_ECHO_FEATHER_PATH =
  "M 43.0 35.4 C 45.4 29.4, 48.8 23.4, 53.2 19.2 C 55.4 17.1, 57.4 15.8, 59.0 15.4 C 59.4 15.3, 59.5 15.8, 59.0 16.3 C 56.4 18.6, 53.0 22.8, 49.6 28.4 C 47.0 32.6, 44.8 35.6, 43.2 36.4 C 42.8 36.6, 42.7 36.0, 43.0 35.4 Z";

const INFINITY_CENTER_PATH =
  "M 12.40 8.15 C 12.90 8.57,13.54 9.10,14.11 9.54 C 14.68 9.98,15.24 10.43,15.80 10.81 C 16.36 11.18,16.91 11.54,17.45 11.82 C 17.98 12.10,18.51 12.33,19.02 12.48 C 19.53 12.63,20.02 12.71,20.48 12.71 C 20.94 12.71,21.38 12.63,21.78 12.47 C 22.18 12.31,22.56 12.06,22.88 11.76 C 23.20 11.45,23.48 11.06,23.70 10.63 C 23.93 10.20,24.11 9.70,24.22 9.20 C 24.34 8.69,24.40 8.14,24.40 7.61 C 24.40 7.08,24.34 6.53,24.22 6.04 C 24.11 5.55,23.93 5.06,23.70 4.65 C 23.48 4.25,23.20 3.88,22.88 3.60 C 22.56 3.32,22.18 3.11,21.78 2.99 C 21.38 2.86,20.94 2.82,20.48 2.86 C 20.02 2.90,19.53 3.03,19.02 3.22 C 18.51 3.42,17.98 3.70,17.45 4.03 C 16.91 4.35,16.36 4.76,15.80 5.19 C 15.24 5.62,14.68 6.11,14.11 6.60 C 13.54 7.10,12.90 7.69,12.40 8.15 C 11.90 8.61,11.52 8.99,11.09 9.38 C 10.65 9.77,10.22 10.17,9.79 10.51 C 9.37 10.85,8.94 11.17,8.53 11.43 C 8.12 11.70,7.71 11.92,7.32 12.07 C 6.94 12.23,6.56 12.33,6.20 12.36 C 5.85 12.39,5.51 12.36,5.21 12.26 C 4.90 12.16,4.61 11.99,4.37 11.77 C 4.12 11.54,3.91 11.25,3.73 10.93 C 3.56 10.60,3.42 10.21,3.34 9.82 C 3.25 9.43,3.20 8.98,3.20 8.56 C 3.20 8.14,3.25 7.70,3.34 7.30 C 3.42 6.90,3.56 6.49,3.73 6.15 C 3.91 5.81,4.12 5.50,4.37 5.26 C 4.61 5.01,4.90 4.82,5.21 4.69 C 5.51 4.56,5.85 4.50,6.20 4.50 C 6.56 4.50,6.94 4.56,7.32 4.68 C 7.71 4.80,8.12 4.99,8.53 5.21 C 8.94 5.44,9.37 5.72,9.79 6.03 C 10.22 6.33,10.65 6.68,11.09 7.04 C 11.52 7.39,11.90 7.73,12.40 8.15 Z";

const INFINITY_RIBBON_PATH =
  "M 12.11 8.50 C 12.60 8.93,13.21 9.52,13.75 10.00 C 14.30 10.48,14.84 10.97,15.39 11.40 C 15.94 11.83,16.49 12.25,17.05 12.59 C 17.60 12.93,18.16 13.24,18.74 13.44 C 19.31 13.65,19.90 13.81,20.49 13.84 C 21.07 13.87,21.69 13.81,22.24 13.62 C 22.79 13.43,23.34 13.10,23.79 12.71 C 24.24 12.32,24.63 11.81,24.93 11.28 C 25.24 10.74,25.46 10.13,25.61 9.52 C 25.76 8.91,25.84 8.24,25.83 7.61 C 25.83 6.98,25.76 6.32,25.60 5.71 C 25.45 5.11,25.21 4.51,24.90 3.99 C 24.59 3.48,24.19 2.98,23.72 2.62 C 23.26 2.26,22.69 1.98,22.14 1.84 C 21.58 1.70,20.97 1.70,20.39 1.78 C 19.81 1.86,19.24 2.08,18.68 2.34 C 18.12 2.59,17.57 2.95,17.03 3.34 C 16.48 3.73,15.94 4.19,15.40 4.67 C 14.85 5.15,14.32 5.68,13.77 6.22 C 13.23 6.75,12.63 7.39,12.13 7.86 C 11.63 8.32,11.21 8.65,10.76 9.02 C 10.31 9.39,9.87 9.75,9.44 10.07 C 9.01 10.38,8.58 10.67,8.18 10.89 C 7.79 11.11,7.40 11.29,7.06 11.40 C 6.72 11.52,6.40 11.56,6.14 11.57 C 5.87 11.58,5.66 11.52,5.47 11.44 C 5.28 11.36,5.13 11.25,4.98 11.09 C 4.83 10.93,4.68 10.73,4.57 10.48 C 4.45 10.23,4.34 9.93,4.28 9.61 C 4.21 9.29,4.17 8.91,4.18 8.56 C 4.18 8.21,4.21 7.84,4.28 7.51 C 4.35 7.18,4.45 6.85,4.58 6.58 C 4.70 6.31,4.85 6.08,5.01 5.90 C 5.17 5.72,5.33 5.58,5.53 5.48 C 5.73 5.38,5.94 5.31,6.21 5.29 C 6.47 5.27,6.78 5.29,7.11 5.37 C 7.45 5.46,7.83 5.60,8.22 5.78 C 8.61 5.97,9.04 6.22,9.46 6.49 C 9.89 6.76,10.34 7.08,10.78 7.42 C 11.22 7.75,11.61 8.07,12.11 8.50 Z M 11.40 6.66 C 10.97 6.28,10.55 5.90,10.12 5.56 C 9.70 5.23,9.27 4.91,8.84 4.65 C 8.41 4.38,7.98 4.15,7.54 3.99 C 7.10 3.83,6.65 3.72,6.20 3.70 C 5.76 3.69,5.29 3.75,4.88 3.90 C 4.47 4.05,4.06 4.31,3.73 4.61 C 3.40 4.92,3.11 5.32,2.89 5.73 C 2.67 6.14,2.50 6.62,2.39 7.09 C 2.28 7.56,2.22 8.07,2.23 8.56 C 2.23 9.05,2.28 9.56,2.39 10.03 C 2.50 10.50,2.67 10.97,2.90 11.37 C 3.13 11.77,3.42 12.15,3.76 12.44 C 4.10 12.72,4.52 12.95,4.94 13.07 C 5.36 13.19,5.83 13.21,6.27 13.15 C 6.71 13.10,7.16 12.94,7.59 12.75 C 8.03 12.55,8.45 12.28,8.88 11.98 C 9.30 11.68,9.72 11.32,10.15 10.95 C 10.57 10.58,11.00 10.16,11.42 9.74 C 11.84 9.33,12.17 8.90,12.67 8.44 C 13.18 7.99,13.86 7.45,14.45 6.99 C 15.04 6.54,15.63 6.09,16.20 5.71 C 16.77 5.33,17.34 4.98,17.87 4.71 C 18.39 4.45,18.91 4.24,19.36 4.11 C 19.81 3.98,20.23 3.93,20.57 3.94 C 20.92 3.94,21.19 4.02,21.43 4.13 C 21.67 4.24,21.85 4.38,22.03 4.58 C 22.21 4.78,22.37 5.02,22.51 5.31 C 22.64 5.61,22.77 5.98,22.85 6.36 C 22.92 6.74,22.97 7.19,22.97 7.61 C 22.96 8.03,22.92 8.48,22.83 8.88 C 22.75 9.27,22.62 9.66,22.48 9.98 C 22.33 10.30,22.15 10.58,21.96 10.80 C 21.77 11.02,21.57 11.19,21.33 11.32 C 21.08 11.45,20.81 11.55,20.48 11.58 C 20.14 11.62,19.74 11.61,19.30 11.52 C 18.86 11.43,18.36 11.27,17.85 11.05 C 17.33 10.83,16.77 10.54,16.21 10.21 C 15.64 9.88,15.05 9.49,14.47 9.08 C 13.88 8.68,13.20 8.20,12.69 7.80 C 12.18 7.39,11.83 7.03,11.40 6.66 Z";

export const VatraMark: React.FC<IconProps & { animated?: boolean }> = ({
  size = 28,
  animated = false,
  className,
}) => {
  const baseId = `v_mark_${useId().replace(/:/gu, "")}`;
  const goldId = `${baseId}_gold`;
  const coralId = `${baseId}_coral`;
  const terraId = `${baseId}_terra`;
  const echoId = `${baseId}_echo`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={className ? `v-vatra-mark ${className}` : "v-vatra-mark"}
      data-animated={animated ? "true" : "false"}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={goldId} x1="54" y1="13" x2="31" y2="49" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F2D76B" />
          <stop offset="55%" stopColor="#E7BA4A" />
          <stop offset="100%" stopColor="#DC9B35" />
        </linearGradient>
        <linearGradient id={coralId} x1="52" y1="14" x2="30" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F26C3B" />
          <stop offset="100%" stopColor="#DE572B" />
        </linearGradient>
        <linearGradient id={terraId} x1="48" y1="14" x2="29" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#C87551" />
          <stop offset="100%" stopColor="#B55F3D" />
        </linearGradient>
        <linearGradient id={echoId} x1="59" y1="15" x2="43" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F39D5D" />
          <stop offset="100%" stopColor="#EEC567" />
        </linearGradient>
      </defs>
      <path
        className="v-vatra-wing-main"
        d={VATRA_INDIGO_RIBBON_PATH}
        fill="var(--vatra-crayon-indigo, #122D59)"
        fillRule="nonzero"
      />
      <path
        className="v-vatra-wing-main"
        d={VATRA_TEAL_RIBBON_PATH}
        fill="var(--vatra-crayon-teal, #116B62)"
        fillRule="nonzero"
      />
      <path
        className="v-vatra-wing-wake"
        d={VATRA_GOLD_RIBBON_PATH}
        fill={`url(#${goldId})`}
        fillRule="nonzero"
      />
      <path
        className="v-vatra-wing-wake"
        d={VATRA_CORAL_RIBBON_PATH}
        fill={`url(#${coralId})`}
        fillRule="nonzero"
      />
      <path
        className="v-vatra-wing-wake"
        d={VATRA_TERRACOTTA_RIBBON_PATH}
        fill={`url(#${terraId})`}
        fillRule="nonzero"
      />
      <path
        className="v-vatra-wing-echo"
        d={VATRA_ECHO_FEATHER_PATH}
        fill={`url(#${echoId})`}
        fillOpacity={0.78}
        fillRule="nonzero"
      />
    </svg>
  );
};

export const AsymmetricInfinityMark: React.FC<IconProps & { active?: boolean }> = ({
  size = 18,
  active = false,
  className,
}) => {
  const uid = useId().replace(/:/gu, "");
  const maskId = `v_inf_${uid}`;
  const flowGradId = `v_inf_flow_${uid}`;
  const sparkGradId = `v_inf_spark_${uid}`;
  return (
    <svg
      width={Math.round(size * 1.56)}
      height={Math.round(size * 0.94)}
      viewBox="0 0 28 16"
      fill="none"
      className={className ? `v-infinity-svg ${className}` : "v-infinity-svg"}
      data-active={active ? "true" : "false"}
      aria-hidden="true"
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="-4" y="-4" width="36" height="24">
          <path d={INFINITY_RIBBON_PATH} fill="#FFFFFF" fillRule="nonzero" />
        </mask>
        <linearGradient id={flowGradId} x1="2" y1="3" x2="26" y2="14" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B82F6" />
          <stop offset="34%" stopColor="#14B8A6" />
          <stop offset="68%" stopColor="#F06A3B" />
          <stop offset="100%" stopColor="#EAB949" />
        </linearGradient>
        <linearGradient id={sparkGradId} x1="25" y1="2" x2="3" y2="13" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="45%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#60A5FA" />
        </linearGradient>
      </defs>
      <path
        className="v-infinity-track"
        d={INFINITY_RIBBON_PATH}
        fill={active ? `url(#${flowGradId})` : "currentColor"}
        fillRule="nonzero"
      />
      {active ? (
        <g mask={`url(#${maskId})`}>
          <path
            className="v-infinity-comet"
            d={INFINITY_CENTER_PATH}
            pathLength={100}
            fill="none"
            stroke={`url(#${flowGradId})`}
            strokeWidth={6.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className="v-infinity-comet-tail"
            d={INFINITY_CENTER_PATH}
            pathLength={100}
            fill="none"
            stroke={`url(#${sparkGradId})`}
            strokeWidth={3.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className="v-infinity-comet-echo"
            d={INFINITY_CENTER_PATH}
            pathLength={100}
            fill="none"
            stroke="#FFFFFF"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      ) : null}
    </svg>
  );
};

export const SidebarToggleIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M9 4v16" />
  </svg>
);

export const PlusIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round">
    <path d="M12 5v14M5 12h14" />
  </svg>
);

export const SortModeIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 7h10M4 12h7M4 17h4" />
    <path d="M17 6v12M14 15l3 3 3-3" />
  </svg>
);

export const FolderIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.56.75L12 7.3h7a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  </svg>
);

export const FolderClosedIcon = FolderIcon;

export const FolderOpenIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7a2 2 0 0 1 2-2h4l1.6 2H19a2 2 0 0 1 2 2v1.2" />
    <path d="M3 10.5h15.2a1.8 1.8 0 0 1 1.74 2.24l-1.45 5.4A2 2 0 0 1 16.56 19.6H4.8a1.8 1.8 0 0 1-1.8-1.8v-7.3Z" />
  </svg>
);

export const MathSigmaIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 5H6l6.2 7L6 19h12" />
  </svg>
);

export const MathDifferentialIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M8.6 6.8C9.8 4.6 14.8 4.4 16.4 7.4c1.2 2.4 1.1 7.2-.6 10-1.5 2.4-6 2.6-8.1.4-1.6-1.7-1-5.2 1.9-6.2 2.9-1 6.2.2 7.3 2" />
  </svg>
);

export const MathIntegralIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M16.6 5.6C16 3.7 13 3.8 12.4 7.4L11.4 16.6C10.8 20.2 7.8 20.3 7.2 18.4" />
    <circle cx="16.4" cy="5.8" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="7.4" cy="18.2" r="0.95" fill="currentColor" stroke="none" />
  </svg>
);

export const CodeBracketsIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12" />
  </svg>
);

export const CodeClosedIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 5.5c-1.7 0-2.5.9-2.5 2.4v2.3c0 1.1-.6 1.7-1.6 1.8 1 .1 1.6.7 1.6 1.8v2.3c0 1.5.8 2.4 2.5 2.4" />
    <path d="M14 5.5c1.7 0 2.5.9 2.5 2.4v2.3c0 1.1.6 1.7 1.6 1.8-1 .1-1.6.7-1.6 1.8v2.3c0 1.5-.8 2.4-2.5 2.4" />
  </svg>
);

export const CodeOpenIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 5.5c-1.4 0-2.1.8-2.1 2.2v2.4c0 1.1-.5 1.7-1.5 1.9 1 .2 1.5.8 1.5 1.9v2.4c0 1.4.7 2.2 2.1 2.2" />
    <path d="M17 5.5c1.4 0 2.1.8 2.1 2.2v2.4c0 1.1.5 1.7 1.5 1.9-1 .2-1.5.8-1.5 1.9v2.4c0 1.4-.7 2.2-2.1 2.2" />
    <path d="M9.4 9.2h5.2M10.4 12h4.2M9.4 14.8h3.4" />
  </svg>
);

export const BookClosedIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.5 18.2V6.3A2.3 2.3 0 0 1 7.8 4h9.7a1.5 1.5 0 0 1 1.5 1.5v11.2a1 1 0 0 1-1 1H7.8a2.3 2.3 0 0 0-2.3 2.3Z" />
    <path d="M7.8 17.7H19M7.8 20H18" />
    <path d="M13 4v5l-1.5-1.1L10 9V4" />
  </svg>
);

export const BookOpenIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 6.8C9.8 5.2 6.8 4.8 4 5.4v12.4c2.8-.6 5.8-.2 8 1.4 2.2-1.6 5.2-2 8-1.4V5.4c-2.8-.6-5.8-.2-8 1.4Z" />
    <path d="M12 6.8v12.4M6.8 9.6h2.8M6.8 12.6h2.4M14.4 9.6h2.8M14.4 12.6h2.4" />
  </svg>
);

export const FolderPlusIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.56.75L12 7.3h7a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
    <path d="M12 11v5M9.5 13.5h5" />
  </svg>
);

export const PinIcon: React.FC<IconProps> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 4.5 19.5 9l-3.8 3.8v4.2L12 13.3l-4.5 4.5-.8-2.3 4.5-4.5L7.5 7.3h4.2L15 4.5Z" />
  </svg>
);

export const EditPencilIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M16.5 4.5a2.12 2.12 0 0 1 3 3L8 19l-4 1 1-4 11.5-11.5Z" />
  </svg>
);

export const MoreDotsIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <circle cx="5.5" cy="12" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="18.5" cy="12" r="1.6" />
  </svg>
);

export const SettingsGearIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3.2" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
  </svg>
);

export const CopyIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

export const CheckIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 13l4 4L19 7" />
  </svg>
);

export const ChevronIcon: React.FC<IconProps & { rotated?: boolean }> = ({ size = 13, rotated }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ transform: rotated ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 130ms ease" }}
  >
    <path d="M9 6l6 6-6 6" />
  </svg>
);

export const ChevronLeftIcon: React.FC<IconProps> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 6l-6 6 6 6" />
  </svg>
);

export const ChevronRightIcon: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" className={className}>
    <path d="M9 6l6 6-6 6" />
  </svg>
);

export const ChevronDownIcon: React.FC<IconProps> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 9l6 6 6-6" />
  </svg>
);

export const SendArrowIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5M5 12l7-7 7 7" />
  </svg>
);

export const StopSquareIcon: React.FC<IconProps> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
    <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
  </svg>
);

export const RefreshIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </svg>
);

export const SteerIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 3L5 14h6l-1 7 9-11h-6l0-7Z" />
  </svg>
);

export const UndoIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 14L4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </svg>
);

export const ShieldIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3l7 3v5.5c0 4.5-2.9 8.1-7 9.5-4.1-1.4-7-5-7-9.5V6l7-3Z" />
  </svg>
);

export const AlertTriangleIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.3 4.3L2.6 17.5A1.8 1.8 0 0 0 4.2 20h15.6a1.8 1.8 0 0 0 1.6-2.5L13.7 4.3a2 2 0 0 0-3.4 0Z" />
    <path d="M12 9.5v4.5M12 17h.01" />
  </svg>
);

export const GitBranchSandboxIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6.5" cy="6" r="2.2" />
    <circle cx="6.5" cy="18" r="2.2" />
    <circle cx="17.5" cy="8.5" r="2.2" />
    <path d="M6.5 8.2v7.6M8.7 16c4 0 8.8-1 8.8-5.3" />
  </svg>
);

export const HistoryUndoIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5" />
    <path d="M12 7v5l3 2" />
  </svg>
);

export const QuoteAskIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2v6a4 4 0 0 1-4 4" />
    <path d="M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2v6a4 4 0 0 1-4 4" />
  </svg>
);

export const TerminalIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 17l6-5-6-5M12 19h8" />
  </svg>
);

export const FileTextIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
    <path d="M14 3v5h5M9 13h6M9 17h4" />
  </svg>
);

export const CloseIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

export const SlidersIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4" />
  </svg>
);

export const SplitModelIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="7" height="7" rx="2" />
    <rect x="14" y="13" width="7" height="7" rx="2" />
    <path d="M10 7.5h4a3 3 0 0 1 3 3V13" />
  </svg>
);

export const LinkPlugIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </svg>
);

export const ChartBarIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 20h16" />
    <rect x="6" y="11" width="3.2" height="6" rx="1" />
    <rect x="10.4" y="7" width="3.2" height="10" rx="1" />
    <rect x="14.8" y="4" width="3.2" height="13" rx="1" />
  </svg>
);

export const ArrowRightMiniIcon: React.FC<IconProps> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

export const ComposeNewIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 5H6.5A2.5 2.5 0 0 0 4 7.5v10A2.5 2.5 0 0 0 6.5 20h10a2.5 2.5 0 0 0 2.5-2.5V12" />
    <path d="M18.2 3.8a1.9 1.9 0 0 1 2.7 2.7L12 15.4l-3.4.8.8-3.4 8.8-9Z" />
  </svg>
);

export const AutomationClockIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.2" />
    <path d="M12 7.6v4.6l3 1.8" />
    <path d="M4.6 5.6 6.8 3.6M19.4 5.6 17.2 3.6" />
  </svg>
);

export const ExtensionsPuzzleIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.6" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" />
    <path d="M16.75 13.5v6.5M13.5 16.75H20" />
  </svg>
);

export const PaletteAppearanceIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 3.5A8.5 8.5 0 0 1 20.5 12H12V3.5Z" fill="currentColor" fillOpacity="0.16" />
  </svg>
);

export const WorkbenchToggleIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M14.5 4.2v15.6" />
  </svg>
);

export const CompassPlanIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M15.4 8.6l-2.1 5.1-4.7 1.7 2.1-5.1 4.7-1.7Z" />
  </svg>
);

export const TargetGoalIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.5" />
    <circle cx="12" cy="12" r="4.5" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" />
  </svg>
);

export const GrillChatIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 17.5V7a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H9l-4 3Z" />
    <path d="M10.5 8.8a1.7 1.7 0 0 1 3.1.9c0 1.1-1.6 1.4-1.6 2.3M12 14.3h.01" />
  </svg>
);

export const MathCurveIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 18h16M5.5 4.5v15" />
    <path d="M6.5 14.5c2.2-6 4.6-8 6.8-3.8 1.9 3.6 4.2 3.2 6.2-3.2" />
  </svg>
);

export const DiffSplitIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 7h10M12 4.5v5M7 17h10" />
  </svg>
);

export const MemoryBrainIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M9.5 4.5a3.5 3.5 0 0 0-3.5 3.5c0 .7.2 1.3.6 1.9A3.3 3.3 0 0 0 5 12.8c0 1.4.8 2.6 2 3.1.2 2 1.8 3.6 3.8 3.6h.7V4.5h-2Z" />
    <path d="M14.5 4.5a3.5 3.5 0 0 1 3.5 3.5c0 .7-.2 1.3-.6 1.9A3.3 3.3 0 0 1 19 12.8c0 1.4-.8 2.6-2 3.1-.2 2-1.8 3.6-3.8 3.6h-.7V4.5h2Z" />
  </svg>
);

export const OpenInPanelIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.6" />
    <path d="M14 4.7v14.6M7.5 12h4M9.8 9.7 12.1 12l-2.3 2.3" />
  </svg>
);

export const PaperclipIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="m21.44 11.05-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
  </svg>
);

export const BlindVerifyIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.2 19 6v5.2c0 4.6-2.9 8.2-7 9.6-4.1-1.4-7-5-7-9.6V6l7-2.8Z" />
    <path d="m9 12.2 2 2 4.2-4.2" />
  </svg>
);

export const SearchGlassIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="11" cy="11" r="6.8" />
    <path d="m20 20-4.2-4.2" />
  </svg>
);

export const ImageFileIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <circle cx="9" cy="10" r="1.5" fill="currentColor" />
    <path d="m4.5 17 4.8-4.5 3.6 3.2 2.8-2.4 4.3 3.7" />
  </svg>
);

export const ExternalOpenIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 5h5v5" />
    <path d="M10 14 19 5" />
    <path d="M19 14v3.5A2.5 2.5 0 0 1 16.5 20h-10A2.5 2.5 0 0 1 4 17.5v-10A2.5 2.5 0 0 1 6.5 5H10" />
  </svg>
);

export const ZoomExpandIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6" />
  </svg>
);

export const StepDoneCircleIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.55} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.4" />
    <path d="m8.7 12.2 2.2 2.2 4.5-4.7" />
  </svg>
);

export const StepPendingCircleIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.55}>
    <circle cx="12" cy="12" r="8.4" />
  </svg>
);

export const StepFailedCircleIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.55} strokeLinecap="round">
    <circle cx="12" cy="12" r="8.4" />
    <path d="m9.5 9.5 5 5M14.5 9.5l-5 5" />
  </svg>
);

export const StepCheckIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12.6 9.8 17.2 19 7.8" />
  </svg>
);

export const StepDashedCircleIcon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" className={className}>
    <circle cx="12" cy="12" r="8.2" strokeDasharray="3.3 2.8" />
  </svg>
);

export const ArrowUpCircleIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 15.8V8.4M8.8 11.4 12 8.2l3.2 3.2" />
  </svg>
);

export const DownloadExportIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 4.5v10.5M8.2 11.6 12 15.3l3.8-3.7" />
    <path d="M5 16.5v2.2a1.8 1.8 0 0 0 1.8 1.8h10.4a1.8 1.8 0 0 0 1.8-1.8v-2.2" />
  </svg>
);

export const TrashDeleteIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7" />
    <path d="M6.8 7l.9 11.4a1.8 1.8 0 0 0 1.8 1.6h5a1.8 1.8 0 0 0 1.8-1.6L17.2 7" />
  </svg>
);

export const MicIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="3.5" width="6" height="11" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3.2M9 21.2h6" />
  </svg>
);

export const CommandKeyIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 9h6v6H9z" />
    <path d="M9 9V6.5a2.5 2.5 0 1 0-2.5 2.5H9Zm6 0h2.5a2.5 2.5 0 1 0-2.5-2.5V9ZM9 15H6.5a2.5 2.5 0 1 0 2.5 2.5V15Zm6 0v2.5a2.5 2.5 0 1 0 2.5-2.5H15Z" />
  </svg>
);

export const GitCommitIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3.4" />
    <path d="M3.5 12h5.1M15.4 12h5.1" />
  </svg>
);

export const FilePdfIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
    <path d="M6.5 3.5h7.2L18.5 8.3v11.2a1.6 1.6 0 0 1-1.6 1.6H6.5a1.6 1.6 0 0 1-1.6-1.6V5.1a1.6 1.6 0 0 1 1.6-1.6Z" />
    <path d="M13.5 3.7v4.8h4.8M8.4 14.5h3.2M8.4 17.5h5.2" />
  </svg>
);

export const SlashCommandIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <rect x="4" y="4.5" width="16" height="15" rx="3" />
    <path d="m14.2 8.2-4.4 7.6" />
  </svg>
);

export const ToolReadEyeIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 12s3.6-6 9.5-6 9.5 6 9.5 6-3.6 6-9.5 6-9.5-6-9.5-6Z" />
    <circle cx="12" cy="12" r="2.7" />
  </svg>
);

export const ToolEditDiffIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.5 5H6.6A2.1 2.1 0 0 0 4.5 7.1v10.3a2.1 2.1 0 0 0 2.1 2.1h10.3a2.1 2.1 0 0 0 2.1-2.1v-5.9" />
    <path d="M18.4 3.9a1.8 1.8 0 0 1 2.5 2.5L12.7 14.6l-3.4.9.9-3.4 8.2-8.2Z" />
  </svg>
);

export const ToolCreateSparkIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M13.5 3.8H6.8A2 2 0 0 0 4.8 5.8v12.4a2 2 0 0 0 2 2h10.4a2 2 0 0 0 2-2V9.5L13.5 3.8Z" />
    <path d="M13.5 4v5.5H19" />
    <path d="M12 12.2v4.8M9.6 14.6h4.8" />
  </svg>
);

export const ToolDirTreeIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.5 6.8A1.8 1.8 0 0 1 5.3 5h4.2l1.8 2.2h7.4a1.8 1.8 0 0 1 1.8 1.8v8.4a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8V6.8Z" />
    <path d="M8 12h8M8 15.2h5.2" />
  </svg>
);

export const ToolSearchRadarIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="10.8" cy="10.8" r="6.3" />
    <path d="m15.6 15.6 4.6 4.6" />
    <circle cx="10.8" cy="10.8" r="2.2" />
  </svg>
);

export const ToolShellBoxIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.2" y="4.5" width="17.6" height="15" rx="3" />
    <path d="m7.6 9.5 3.1 2.7-3.1 2.7M12.5 14.9h3.9" />
  </svg>
);

export const ToolShellFailIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.2" y="4.5" width="17.6" height="15" rx="3" />
    <path d="m8.2 9.4 3.2 2.8-3.2 2.8M13.5 9.8l3.5 3.5m0-3.5-3.5 3.5" />
  </svg>
);

export const ToolWebGlobeIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.5" />
    <ellipse cx="12" cy="12" rx="3.8" ry="8.5" />
    <path d="M4 12h16M5.5 7.6h13M5.5 16.4h13" />
  </svg>
);

export const ToolMemoryPinIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M6.8 4.2h10.4a1.6 1.6 0 0 1 1.6 1.6v14.2l-6.8-4.1-6.8 4.1V5.8a1.6 1.6 0 0 1 1.6-1.6Z" />
  </svg>
);

export const ToolMcpCubeIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.2 19.6 7.6v8.8L12 20.8l-7.6-4.4V7.6L12 3.2Z" />
    <path d="M12 12v8.8M12 12l7.6-4.4M12 12 4.4 7.6" />
  </svg>
);

export const ThumbUpIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 10.8V20H4.5A1.5 1.5 0 0 1 3 18.5v-6.2a1.5 1.5 0 0 1 1.5-1.5H7Zm0 0 3.7-6.6A1.8 1.8 0 0 1 14 5.1V9.5h4.7a2 2 0 0 1 1.9 2.5l-1.4 5.8a2 2 0 0 1-1.9 1.5H7" />
  </svg>
);

export const ThumbDownIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 13.2V4H4.5A1.5 1.5 0 0 0 3 5.5v6.2a1.5 1.5 0 0 0 1.5 1.5H7Zm0 0 3.7 6.6a1.8 1.8 0 0 0 3.3-.9V14.5h4.7a2 2 0 0 0 1.9-2.5l-1.4-5.8a2 2 0 0 0-1.9-1.5H7" />
  </svg>
);

export const FileReviewDiffIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M8.5 3.8h7.4L19.5 7.4v10.8a1.6 1.6 0 0 1-1.6 1.6H8.5a1.6 1.6 0 0 1-1.6-1.6V5.4a1.6 1.6 0 0 1 1.6-1.6Z" />
    <path d="M4.5 8v10.8a2 2 0 0 0 2 2h8.2" />
    <path d="M13.2 9.4v3.4M11.5 11.1h3.4M11.5 15.2h3.4" />
  </svg>
);

export const ClockMiniIcon: React.FC<IconProps> = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.6" />
    <path d="M12 7.4V12l3.1 2" />
  </svg>
);

export const ClaudeSparkleClusterIcon: React.FC<IconProps & { active?: boolean }> = ({ size = 14, active }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="currentColor"
    className={active ? "v-claude-dots is-active" : "v-claude-dots"}
    aria-hidden="true"
  >
    <circle cx="5.2" cy="5.2" r="1.55" />
    <circle cx="10.8" cy="5.2" r="1.55" />
    <circle cx="5.2" cy="10.8" r="1.55" />
    <circle cx="10.8" cy="10.8" r="1.55" />
  </svg>
);

export const MonitorSystemIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4.2" width="18" height="12.6" rx="2.2" />
    <path d="M8.5 20h7M12 16.8V20" />
  </svg>
);

export const SunLightIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="4.2" />
    <path d="M12 2.8v2.1M12 19.1v2.1M4.9 4.9l1.5 1.5M17.6 17.6l1.5 1.5M2.8 12h2.1M19.1 12h2.1M4.9 19.1l1.5-1.5M17.6 6.4l1.5-1.5" />
  </svg>
);

export const MoonDarkIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M20.2 14.5A8.2 8.2 0 0 1 9.5 3.8a8.5 8.5 0 1 0 10.7 10.7Z" />
  </svg>
);

export const ClaudeProgressListIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4" width="17" height="16" rx="3.2" />
    <path d="M8 9.2h.01M11 9.2h5.2M8 12.2h.01M11 12.2h5.2M8 15.2h.01M11 15.2h4" />
  </svg>
);
