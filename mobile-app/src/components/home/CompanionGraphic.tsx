/** A small illustration of the same approval on a computer and a phone. */
export function CompanionGraphic({ offline = false }: { offline?: boolean }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 240 142" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <rect x="19" y="18" width="158" height="98" rx="10" fill="var(--surface)" stroke="var(--control-line-hover)" strokeWidth="2" />
      <path d="M20 39h155" stroke="var(--line)" />
      <circle cx="31" cy="29" r="2.2" fill="var(--accent)" />
      <circle cx="39" cy="29" r="2.2" fill="var(--control-line-hover)" />
      <circle cx="47" cy="29" r="2.2" fill="var(--control-line-hover)" />
      <path d="M9 113h178v3c0 3-5 6-11 6H20c-6 0-11-3-11-6z" fill="var(--surface-3)" stroke="var(--control-line-hover)" strokeWidth="2" />
      <path d="M86 115h24" stroke="var(--control-line-hover)" strokeWidth="3" />
      <g strokeWidth="3">
        <path d="m35 56 5 5-5 5m10 0h7" stroke="var(--accent)" />
        <path d="M65 61h39m-69 17h32m9 0h24M35 90h49" stroke="var(--control-line-hover)" />
        <path d="M121 61h54" stroke={offline ? 'var(--text-3)' : 'var(--accent)'} strokeDasharray="1 7" />
      </g>
      <rect x="166" y="38" width="59" height="96" rx="12" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2.5" />
      <path d="M189 45h13m-14 82h15" stroke="var(--control-line-hover)" strokeWidth="3" />
      <circle cx="195.5" cy="77" r="17" fill={offline ? 'var(--surface-3)' : 'var(--accent-soft)'} />
      {offline ? (
        <path d="M189 75a7 7 0 0 0 10 9m4-4a7 7 0 0 0-10-9m-7-3 19 19" stroke="var(--text-2)" strokeWidth="2.5" />
      ) : (
        <path d="m188 77 5 5 10-11" stroke="var(--accent)" strokeWidth="3" />
      )}
      <path d="M180 104h31m-24 8h17" stroke="var(--control-line-hover)" strokeWidth="3" />
    </svg>
  );
}
