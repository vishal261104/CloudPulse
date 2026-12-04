interface CloudPulseLogoProps {
  size?: 'sm' | 'md' | 'lg';
  showWordmark?: boolean;
  subtitle?: string;
}

const SIZE_MAP = {
  sm: 28,
  md: 34,
  lg: 42,
} as const;

/** CloudPulse brand mark combining a cloud silhouette and continuous pulse wave in deep navy and cyan. */
export function CloudPulseLogo({
  size = 'md',
  showWordmark = true,
  subtitle,
}: CloudPulseLogoProps) {
  const px = SIZE_MAP[size];

  return (
    <div className="inline-flex items-center gap-2.5 select-none">
      <svg
        width={px}
        height={px}
        viewBox="0 0 40 40"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0"
      >
        <defs>
          <linearGradient id="cp-navy-bg" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#0A192F" />
            <stop offset="100%" stopColor="#112A4A" />
          </linearGradient>
          <linearGradient id="cp-cyan-stroke" x1="6" y1="12" x2="34" y2="28" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38BDF8" />
            <stop offset="100%" stopColor="#00E5FF" />
          </linearGradient>
        </defs>
        <rect
          x="1"
          y="1"
          width="38"
          height="38"
          rx="10"
          fill="url(#cp-navy-bg)"
          stroke="#1E3A5F"
          strokeWidth="1.5"
        />
        {/* Cloud silhouette */}
        <path
          d="M11.5 27.5H28.5C31.2614 27.5 33.5 25.2614 33.5 22.5C33.5 19.9562 31.5999 17.8569 29.1426 17.5416C28.4362 13.8168 25.1667 11 21.25 11C17.4601 11 14.2772 13.6355 13.4557 17.1753C13.1449 17.0616 12.8091 17 12.4583 17C9.71993 17 7.5 19.2199 7.5 21.9583C7.5 25.0191 9.29086 27.5 11.5 27.5Z"
          fill="#0F2647"
          stroke="url(#cp-cyan-stroke)"
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        {/* Continuous pulse wave inside the cloud */}
        <path
          d="M9.5 21.5H14L16.3 16.8L19.5 25.2L22.4 18.6L24.4 21.5H31"
          stroke="#00E5FF"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>

      {showWordmark && (
        <div className="leading-tight">
          <span className="text-base font-bold tracking-tight text-white">
            Cloud<span className="text-cyan-400">Pulse</span>
          </span>
          {subtitle && (
            <p className="text-[10px] uppercase tracking-widest text-cyan-400/80">{subtitle}</p>
          )}
        </div>
      )}
    </div>
  );
}
