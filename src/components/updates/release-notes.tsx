'use client';

import type { DesktopReleaseNotes, DesktopUpdateState } from '../../lib/desktop-updates';

const sectionLabels: Record<DesktopReleaseNotes['sections'][number]['kind'], string> = {
  new: 'New',
  improved: 'Improved',
  fixed: 'Fixed',
  security: 'Security',
};

function ReleaseNotesContent({ notes }: { notes: DesktopReleaseNotes }) {
  return (
    <div className="space-y-6">
      <p className="break-words text-[13px] leading-relaxed [overflow-wrap:anywhere]">
        {notes.summary}
      </p>
      {notes.sections.map(section => (
        <div key={section.kind}>
          <h4 className={`text-[15px] font-semibold leading-5 ${section.kind === 'security' ? '' : 'underline decoration-1 underline-offset-4'}`}>
            {sectionLabels[section.kind]}
          </h4>
          <ul className="mt-3 space-y-4">
            {section.items.map((item, index) => (
              <li key={`${section.kind}-${index}`} className="min-w-0 break-words [overflow-wrap:anywhere]">
                <p className="leading-5 text-[13px] font-semibold">{item.title}</p>
                {item.description && (
                  <p className="mt-1 text-[12.5px] leading-[1.75] text-[color:var(--settings-muted)]">
                    {item.description}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function UpdateWhatsNew({ state }: { state: DesktopUpdateState }) {
  const version = state.availableVersion || state.currentVersion;
  const notes = state.releaseNotes?.version === version ? state.releaseNotes : null;
  const releaseDate = state.availableVersion && state.releaseDate ? new Date(state.releaseDate) : null;
  const dateLabel = releaseDate && Number.isFinite(releaseDate.getTime())
    ? releaseDate.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : null;

  if (!notes) return null;

  return (
    <section className="mt-7 min-w-0 text-left" aria-label="What’s New">
      <header className="mb-4">
        <h3 className="text-[19px] font-semibold leading-tight tracking-[-0.025em]">
          <span className="relative inline-block pb-2">
            What’s New
            <svg
              aria-hidden="true"
              focusable="false"
              viewBox="0 0 120 8"
              preserveAspectRatio="none"
              className="absolute bottom-0 left-0 h-2 w-full overflow-visible text-[color:var(--settings-muted)] opacity-80"
            >
              <path d="M1 5.8 C32 5.5 84 2.1 119 4.7" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
            </svg>
          </span>
        </h3>
        {version !== 'development' && (
          <p className="mt-1.5 text-[12px] leading-relaxed text-[color:var(--settings-muted)] [overflow-wrap:anywhere]">
            EterX {version}{dateLabel ? ` · ${dateLabel}` : ''} · {state.availableVersion ? 'New release' : 'Installed version'}
          </p>
        )}
      </header>
      <ReleaseNotesContent notes={notes} />
    </section>
  );
}
