import React from 'react';

export type SentinelState = 'calm' | 'alert' | 'concerned' | 'sleeping' | 'celebrating';

interface SentinelMascotProps {
  state: SentinelState;
  size?: number;
  className?: string;
}

/**
 * Sentinel mascot — a cosmic eye with concentric event-horizon rings.
 * Five state variants with CSS-driven animations.
 */
export function SentinelMascot({ state, size = 64, className }: SentinelMascotProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      xmlns="http://www.w3.org/2000/svg"
      className={`sentinel sentinel--${state}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <defs>
        {/* Iris gradient — cyan core fading to emerald edge */}
        <radialGradient id={`iris-${state}`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#22D3EE" />
          <stop offset="60%" stopColor="#10B981" />
          <stop offset="100%" stopColor="#065F46" />
        </radialGradient>

        {/* Glow filter for the iris */}
        <filter id={`glow-${state}`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="3" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>

        {/* Outer glow for celebrating state */}
        <filter id={`outerGlow-${state}`} x="-80%" y="-80%" width="260%" height="260%">
          <feGaussianBlur stdDeviation="6" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      <style>{`
        /* ── Ring rotation ── */
        @keyframes sentinel-spin-slow {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        @keyframes sentinel-spin-reverse {
          from { transform: rotate(360deg); }
          to { transform: rotate(0deg); }
        }

        /* ── Pulse (scale oscillation) ── */
        @keyframes sentinel-pulse {
          0%, 100% { transform: scale(1); opacity: 0.7; }
          50% { transform: scale(1.06); opacity: 1; }
        }
        @keyframes sentinel-pulse-fast {
          0%, 100% { transform: scale(1); opacity: 0.8; }
          50% { transform: scale(1.12); opacity: 1; }
        }

        /* ── Iris glow breathe ── */
        @keyframes sentinel-breathe {
          0%, 100% { r: 10; opacity: 0.9; }
          50% { r: 12; opacity: 1; }
        }

        /* ── Wobble for concerned ── */
        @keyframes sentinel-wobble {
          0%, 100% { transform: rotate(0deg); }
          25% { transform: rotate(3deg); }
          75% { transform: rotate(-3deg); }
        }

        /* ── Burst for celebrating ── */
        @keyframes sentinel-burst {
          0%, 100% { transform: scale(1); opacity: 0.6; }
          50% { transform: scale(1.15); opacity: 1; }
        }

        /* ── Sparkle ── */
        @keyframes sentinel-sparkle {
          0%, 100% { opacity: 0; transform: scale(0.5); }
          50% { opacity: 1; transform: scale(1); }
        }

        /* ── Fade dim for sleeping ── */
        @keyframes sentinel-dim {
          0%, 100% { opacity: 0.25; }
          50% { opacity: 0.35; }
        }

        /* ── State: calm ── */
        .sentinel--calm .ring-outer {
          animation: sentinel-spin-slow 20s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--calm .ring-mid {
          animation: sentinel-spin-reverse 15s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--calm .ring-inner {
          animation: sentinel-spin-slow 10s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--calm .iris-group {
          animation: sentinel-pulse 4s ease-in-out infinite;
          transform-origin: 60px 60px;
        }

        /* ── State: alert ── */
        .sentinel--alert .ring-outer {
          animation: sentinel-spin-slow 8s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--alert .ring-mid {
          animation: sentinel-spin-reverse 6s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--alert .ring-inner {
          animation: sentinel-spin-slow 4s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--alert .iris-group {
          animation: sentinel-pulse-fast 1.5s ease-in-out infinite;
          transform-origin: 60px 60px;
        }

        /* ── State: concerned ── */
        .sentinel--concerned .ring-outer {
          animation: sentinel-wobble 2s ease-in-out infinite, sentinel-spin-slow 20s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--concerned .ring-mid {
          animation: sentinel-wobble 1.8s ease-in-out infinite, sentinel-spin-reverse 15s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--concerned .ring-inner {
          animation: sentinel-wobble 1.5s ease-in-out infinite, sentinel-spin-slow 10s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--concerned .iris-group {
          animation: sentinel-pulse-fast 2s ease-in-out infinite;
          transform-origin: 60px 60px;
        }

        /* ── State: sleeping ── */
        .sentinel--sleeping .ring-outer {
          animation: sentinel-dim 6s ease-in-out infinite;
          transform-origin: 60px 60px;
          opacity: 0.25;
        }
        .sentinel--sleeping .ring-mid {
          animation: sentinel-dim 5s ease-in-out infinite;
          transform-origin: 60px 60px;
          opacity: 0.2;
        }
        .sentinel--sleeping .ring-inner {
          animation: sentinel-dim 4s ease-in-out infinite;
          transform-origin: 60px 60px;
          opacity: 0.15;
        }
        .sentinel--sleeping .iris-group {
          opacity: 0.3;
        }

        /* ── State: celebrating ── */
        .sentinel--celebrating .ring-outer {
          animation: sentinel-burst 3s ease-in-out infinite, sentinel-spin-slow 12s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--celebrating .ring-mid {
          animation: sentinel-burst 2.5s ease-in-out infinite, sentinel-spin-reverse 8s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--celebrating .ring-inner {
          animation: sentinel-burst 2s ease-in-out infinite, sentinel-spin-slow 6s linear infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--celebrating .iris-group {
          animation: sentinel-pulse 2s ease-in-out infinite;
          transform-origin: 60px 60px;
        }
        .sentinel--celebrating .sparkle {
          animation: sentinel-sparkle 1.8s ease-in-out infinite;
          transform-origin: center;
        }
        .sentinel--celebrating .sparkle:nth-child(2) { animation-delay: 0.4s; }
        .sentinel--celebrating .sparkle:nth-child(3) { animation-delay: 0.8s; }
        .sentinel--celebrating .sparkle:nth-child(4) { animation-delay: 1.2s; }
        .sentinel--celebrating .sparkle:nth-child(5) { animation-delay: 1.6s; }

        @media (prefers-reduced-motion: reduce) {
          .sentinel * {
            animation: none !important;
          }
        }
      `}</style>

      {/* ── Ring 1: outer ── */}
      <circle
        className="ring-outer"
        cx="60" cy="60" r="54"
        fill="none"
        stroke="#A7F3D0"
        strokeWidth="1"
        strokeDasharray={state === 'calm' ? '8 12' : state === 'alert' ? '4 6' : state === 'concerned' ? '6 4 2 4' : state === 'sleeping' ? '2 18' : '10 5'}
        opacity={state === 'sleeping' ? 0.25 : 0.5}
      />

      {/* ── Ring 2: middle ── */}
      <circle
        className="ring-mid"
        cx="60" cy="60" r="42"
        fill="none"
        stroke="#34D399"
        strokeWidth="1.5"
        strokeDasharray={state === 'calm' ? '12 8' : state === 'alert' ? '6 4' : state === 'concerned' ? '4 6 8 2' : state === 'sleeping' ? '3 16' : '14 4'}
        opacity={state === 'sleeping' ? 0.2 : 0.6}
      />

      {/* ── Ring 3: inner ── */}
      <circle
        className="ring-inner"
        cx="60" cy="60" r="30"
        fill="none"
        stroke="#10B981"
        strokeWidth="2"
        strokeDasharray={state === 'calm' ? '16 6' : state === 'alert' ? '8 4' : state === 'concerned' ? '3 5 7 3' : state === 'sleeping' ? '4 14' : '18 3'}
        opacity={state === 'sleeping' ? 0.15 : 0.8}
      />

      {/* ── Eye socket (void) ── */}
      <circle
        cx="60" cy="60" r="18"
        fill="#09090B"
        opacity={state === 'sleeping' ? 0.5 : 1}
      />

      {/* ── Iris + pupil group ── */}
      <g className="iris-group" filter={`url(#glow-${state})`}>
        {/* Iris */}
        <circle
          cx="60" cy="60"
          r={state === 'sleeping' ? 4 : state === 'alert' ? 14 : 11}
          fill={`url(#iris-${state})`}
          opacity={state === 'sleeping' ? 0.3 : 1}
        />

        {/* Pupil */}
        <circle
          cx="60" cy="60"
          r={state === 'sleeping' ? 1.5 : state === 'alert' ? 3 : 4}
          fill="#09090B"
          opacity={state === 'sleeping' ? 0.3 : 1}
        />

        {/* Highlight catch-light */}
        {state !== 'sleeping' && (
          <circle
            cx={state === 'alert' ? 55 : 56}
            cy={state === 'alert' ? 55 : 56}
            r={state === 'alert' ? 2.5 : 2}
            fill="#FAFAFA"
            opacity={0.9}
          />
        )}
      </g>

      {/* ── Alert: danger ring pulse ── */}
      {state === 'alert' && (
        <circle
          cx="60" cy="60" r="22"
          fill="none"
          stroke="#EF4444"
          strokeWidth="1.5"
          opacity="0.6"
        >
          <animate
            attributeName="r"
            values="20;26;20"
            dur="1.5s"
            repeatCount="indefinite"
          />
          <animate
            attributeName="opacity"
            values="0.6;0.2;0.6"
            dur="1.5s"
            repeatCount="indefinite"
          />
        </circle>
      )}

      {/* ── Concerned: warning arcs ── */}
      {state === 'concerned' && (
        <>
          <path
            d="M 42 38 A 24 24 0 0 1 78 38"
            fill="none"
            stroke="#F59E0B"
            strokeWidth="1.5"
            strokeLinecap="round"
            opacity="0.6"
          >
            <animate
              attributeName="opacity"
              values="0.6;0.2;0.6"
              dur="2s"
              repeatCount="indefinite"
            />
          </path>
        </>
      )}

      {/* ── Celebrating: sparkles ── */}
      {state === 'celebrating' && (
        <>
          <circle className="sparkle" cx="20" cy="20" r="2" fill="#22D3EE" opacity="0" />
          <circle className="sparkle" cx="100" cy="25" r="1.5" fill="#A7F3D0" opacity="0" />
          <circle className="sparkle" cx="15" cy="90" r="1.5" fill="#34D399" opacity="0" />
          <circle className="sparkle" cx="105" cy="85" r="2" fill="#22D3EE" opacity="0" />
          <circle className="sparkle" cx="60" cy="8" r="1.5" fill="#A7F3D0" opacity="0" />
        </>
      )}

      {/* ── Sleeping: Zzz ── */}
      {state === 'sleeping' && (
        <g opacity="0.4">
          <text x="78" y="30" fill="#34D399" fontSize="10" fontFamily="monospace" fontWeight="bold">
            z
            <animate attributeName="opacity" values="0.2;0.6;0.2" dur="3s" repeatCount="indefinite" />
            <animate attributeName="y" values="32;28;32" dur="3s" repeatCount="indefinite" />
          </text>
          <text x="88" y="20" fill="#6EE7B7" fontSize="8" fontFamily="monospace" fontWeight="bold">
            z
            <animate attributeName="opacity" values="0.1;0.5;0.1" dur="3s" begin="0.5s" repeatCount="indefinite" />
            <animate attributeName="y" values="22;18;22" dur="3s" begin="0.5s" repeatCount="indefinite" />
          </text>
          <text x="95" y="12" fill="#A7F3D0" fontSize="6" fontFamily="monospace" fontWeight="bold">
            z
            <animate attributeName="opacity" values="0;0.4;0" dur="3s" begin="1s" repeatCount="indefinite" />
            <animate attributeName="y" values="14;10;14" dur="3s" begin="1s" repeatCount="indefinite" />
          </text>
        </g>
      )}
    </svg>
  );
}