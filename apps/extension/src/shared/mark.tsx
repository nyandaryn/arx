/** The Arx mark for pages framed into websites (they avoid @arx/ui to stay small). */
export function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" style={{ flex: 'none' }}>
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path d="M8 25V12l3-2v-3h3v2h4V7h3v3l3 2v13h-6v-5a2 2 0 0 0-4 0v5z" fill="var(--accent-text)" />
    </svg>
  );
}
