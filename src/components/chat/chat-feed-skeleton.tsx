'use client';

/**
 * Quiet conversation placeholder shown inside the open chat feed while an
 * existing thread's transcript is hydrating. Keeps layout proportions subtle
 * and unobtrusive so real messages replace it without jarring shifts.
 */
export function ChatFeedLoadingSkeleton({
  isCompressed = false,
  label = 'Loading conversation…',
}: {
  isCompressed?: boolean;
  label?: string;
}) {
  return (
    <div
      className={`eterx-chat-feed-content eterx-chat-skeleton w-full mx-auto pb-4 relative ${
        isCompressed ? 'max-w-[460px] pt-14' : 'max-w-[var(--eterx-reference-composer-max)] pt-16'
      }`}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={label}
    >
      <span className="sr-only">{label}</span>

      <div className="eterx-chat-skeleton-turn" aria-hidden="true">
        <div className="eterx-chat-skeleton-user-row">
          <span
            className="eterx-chat-skeleton-block eterx-chat-skeleton-bubble"
            style={{ width: isCompressed ? '62%' : 'min(256px, 50%)', height: isCompressed ? '36px' : '38px' }}
          />
        </div>
        <div className="eterx-chat-skeleton-assistant-row">
          <span
            className="eterx-chat-skeleton-block eterx-chat-skeleton-chip"
            style={{ width: isCompressed ? '96px' : '110px', height: '10px' }}
          />
          <div className="eterx-chat-skeleton-lines">
            <span className="eterx-chat-skeleton-block eterx-chat-skeleton-line" style={{ width: isCompressed ? '84%' : '80%' }} />
            <span className="eterx-chat-skeleton-block eterx-chat-skeleton-line" style={{ width: isCompressed ? '68%' : '65%' }} />
            <span className="eterx-chat-skeleton-block eterx-chat-skeleton-line" style={{ width: isCompressed ? '44%' : '42%' }} />
          </div>
        </div>
      </div>

      <div className="eterx-chat-skeleton-turn eterx-chat-skeleton-turn-trailing" aria-hidden="true">
        <div className="eterx-chat-skeleton-user-row">
          <span
            className="eterx-chat-skeleton-block eterx-chat-skeleton-bubble"
            style={{ width: isCompressed ? '48%' : 'min(182px, 36%)', height: isCompressed ? '32px' : '34px' }}
          />
        </div>
        <div className="eterx-chat-skeleton-assistant-row">
          <div className="eterx-chat-skeleton-lines">
            <span className="eterx-chat-skeleton-block eterx-chat-skeleton-line" style={{ width: isCompressed ? '72%' : '71%' }} />
            <span className="eterx-chat-skeleton-block eterx-chat-skeleton-line" style={{ width: isCompressed ? '48%' : '47%' }} />
          </div>
        </div>
      </div>
    </div>
  );
}
