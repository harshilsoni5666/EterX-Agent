'use client';

function SkeletonLine({ width, height = 11, radius = 6 }: { width: string; height?: number; radius?: number }) {
  return (
    <span
      className="eterx-dev-skeleton-bar"
      aria-hidden="true"
      style={{ width, height: `${height}px`, borderRadius: `${radius}px` }}
    />
  );
}

export function DevelopmentContextSkeleton({
  label = 'Opening workspace…',
  kind = 'pull',
}: {
  label?: string;
  kind?: 'pull' | 'issue';
}) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-page" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      <div className="eterx-dev-skeleton-account">
        <SkeletonLine width="24px" height={24} radius={999} />
        <SkeletonLine width="128px" height={12} />
        <SkeletonLine width="74px" height={20} radius={999} />
        <span className="eterx-dev-skeleton-spacer" />
        <SkeletonLine width="26px" height={26} radius={7} />
      </div>
      <div className="eterx-dev-skeleton-split">
        <div className="eterx-dev-skeleton-pane">
          <div className="eterx-dev-skeleton-controls">
            <SkeletonLine width="100%" height={34} radius={9} />
            <SkeletonLine width="32px" height={32} radius={8} />
            <SkeletonLine width="64px" height={32} radius={8} />
          </div>
          <div className="eterx-dev-skeleton-pills">
            <SkeletonLine width="54px" height={26} radius={8} />
            <SkeletonLine width="62px" height={26} radius={8} />
            <SkeletonLine width="46px" height={26} radius={8} />
          </div>
          <WorkItemListSkeleton count={6} bare />
        </div>
        <div className="eterx-dev-skeleton-detail-pane">
          <WorkItemDetailSkeleton kind={kind} bare />
        </div>
      </div>
    </div>
  );
}

export function TrackerChoicesSkeleton({ label = 'Loading projects…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-choices" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      <SkeletonLine width="104px" height={28} radius={999} />
      <SkeletonLine width="126px" height={28} radius={999} />
      <SkeletonLine width="94px" height={28} radius={999} />
      <SkeletonLine width="118px" height={28} radius={999} />
    </div>
  );
}

export function DevelopmentPageSkeleton({ label = 'Loading repository workspace…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-page" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      <div className="eterx-dev-skeleton-split">
        <div className="eterx-dev-skeleton-pane">
          <div className="eterx-dev-skeleton-controls">
            <SkeletonLine width="100%" height={34} radius={9} />
            <SkeletonLine width="32px" height={32} radius={8} />
            <SkeletonLine width="64px" height={32} radius={8} />
          </div>
          <div className="eterx-dev-skeleton-pills">
            <SkeletonLine width="56px" height={26} radius={8} />
            <SkeletonLine width="64px" height={26} radius={8} />
            <SkeletonLine width="48px" height={26} radius={8} />
          </div>
          <WorkItemListSkeleton count={6} bare />
        </div>
        <div className="eterx-dev-skeleton-detail-pane">
          <WorkItemDetailSkeleton kind="pull" bare />
        </div>
      </div>
    </div>
  );
}

export function WorkItemListSkeleton({
  label = 'Loading items…',
  count = 6,
  bare = false,
}: {
  label?: string;
  count?: number;
  bare?: boolean;
}) {
  const rows = Array.from({ length: count }, (_, index) => {
    const titleWidth = ['76%', '62%', '84%', '69%', '79%', '58%'][index % 6];
    const metaWidth = ['44%', '52%', '38%', '48%', '41%', '56%'][index % 6];
    return (
      <div className="eterx-dev-skeleton-row" key={index}>
        <SkeletonLine width="16px" height={16} radius={999} />
        <div className="eterx-dev-skeleton-row-copy">
          <SkeletonLine width={titleWidth} height={12} />
          <SkeletonLine width={metaWidth} height={9} />
        </div>
        <SkeletonLine width="54px" height={20} radius={999} />
      </div>
    );
  });

  if (bare) {
    return <div className="eterx-dev-skeleton-list">{rows}</div>;
  }

  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-list" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      {rows}
    </div>
  );
}

export function WorkItemDetailSkeleton({
  kind = 'pull',
  label = 'Loading details…',
  bare = false,
}: {
  kind?: 'pull' | 'issue';
  label?: string;
  bare?: boolean;
}) {
  const inner = (
    <>
      <div className="eterx-dev-skeleton-pills">
        <SkeletonLine width="58px" height={22} radius={7} />
        <SkeletonLine width="68px" height={22} radius={999} />
        <span className="eterx-dev-skeleton-spacer" />
        <SkeletonLine width="26px" height={26} radius={7} />
        <SkeletonLine width="26px" height={26} radius={7} />
      </div>
      <SkeletonLine width="82%" height={20} radius={7} />
      <SkeletonLine width="46%" height={11} />
      {kind === 'pull' && (
        <div className="eterx-dev-skeleton-pills">
          <SkeletonLine width="110px" height={22} radius={7} />
          <SkeletonLine width="78px" height={22} radius={7} />
          <SkeletonLine width="64px" height={18} radius={6} />
        </div>
      )}
      <div className="eterx-dev-skeleton-pills">
        <SkeletonLine width="98px" height={29} radius={8} />
        <SkeletonLine width="84px" height={29} radius={8} />
        {kind === 'pull' && <SkeletonLine width="76px" height={29} radius={8} />}
        <SkeletonLine width="29px" height={29} radius={8} />
      </div>
      {kind === 'issue' && (
        <div className="eterx-dev-skeleton-pills">
          <SkeletonLine width="48px" height={20} radius={999} />
          <SkeletonLine width="64px" height={20} radius={999} />
          <SkeletonLine width="52px" height={20} radius={999} />
        </div>
      )}
      {kind === 'pull' && (
        <div className="eterx-dev-skeleton-tabs">
          <SkeletonLine width="74px" height={28} radius={8} />
          <SkeletonLine width="64px" height={28} radius={8} />
          <SkeletonLine width="70px" height={28} radius={8} />
          <SkeletonLine width="92px" height={28} radius={8} />
        </div>
      )}
      <div className="eterx-dev-skeleton-card">
        <SkeletonLine width="94%" height={11} />
        <SkeletonLine width="88%" height={11} />
        <SkeletonLine width="72%" height={11} />
        <SkeletonLine width="54%" height={11} />
      </div>
      {kind === 'issue' && (
        <>
          <div className="eterx-dev-skeleton-pills">
            <SkeletonLine width="154px" height={30} radius={9} />
            <SkeletonLine width="68px" height={30} radius={8} />
          </div>
          <div className="eterx-dev-skeleton-pills">
            <SkeletonLine width="16px" height={16} radius={999} />
            <SkeletonLine width="88px" height={13} />
          </div>
          {[0, 1].map(index => (
            <div className="eterx-dev-skeleton-card" key={index}>
              <div className="eterx-dev-skeleton-pills">
                <SkeletonLine width="106px" height={11} />
                <SkeletonLine width="68px" height={10} />
              </div>
              <SkeletonLine width="90%" height={10} />
              <SkeletonLine width={index === 0 ? '68%' : '56%'} height={10} />
            </div>
          ))}
        </>
      )}
    </>
  );

  if (bare) return <>{inner}</>;

  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-detail" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      {inner}
    </div>
  );
}

export function PullDiscussionSkeleton({ label = 'Loading discussion…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-stack" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      {[0, 1, 2].map(index => (
        <div className="eterx-dev-skeleton-card" key={index}>
          <div className="eterx-dev-skeleton-pills">
            <SkeletonLine width="112px" height={11} />
            <SkeletonLine width="72px" height={10} />
          </div>
          <SkeletonLine width="92%" height={10} />
          <SkeletonLine width={index === 1 ? '64%' : '81%'} height={10} />
        </div>
      ))}
    </div>
  );
}

export function PullDiffSkeleton({ label = 'Loading changed files…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-stack" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      <div className="eterx-dev-skeleton-controls">
        <SkeletonLine width="100%" height={32} radius={9} />
        <SkeletonLine width="94px" height={30} radius={8} />
      </div>
      <div className="eterx-dev-skeleton-patch">
        <div className="eterx-dev-skeleton-patch-head">
          <SkeletonLine width="38%" height={12} />
          <SkeletonLine width="64px" height={12} />
        </div>
        {['78%', '64%', '88%', '52%', '74%', '83%', '49%', '68%', '76%', '57%'].map((width, index) => (
          <div className="eterx-dev-skeleton-patch-line" key={index}>
            <SkeletonLine width="26px" height={9} />
            <SkeletonLine width="26px" height={9} />
            <SkeletonLine width={width} height={10} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function PullChecksSkeleton({ label = 'Loading checks…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-stack" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      <div className="eterx-dev-skeleton-pills">
        <SkeletonLine width="82px" height={20} radius={999} />
        <SkeletonLine width="76px" height={20} radius={999} />
        <span className="eterx-dev-skeleton-spacer" />
        <SkeletonLine width="26px" height={26} radius={7} />
      </div>
      <div className="eterx-dev-skeleton-list">
        {['66%', '78%', '54%', '71%'].map((width, index) => (
          <div className="eterx-dev-skeleton-row" key={index}>
            <SkeletonLine width="16px" height={16} radius={999} />
            <div className="eterx-dev-skeleton-row-copy">
              <SkeletonLine width={width} height={11} />
              <SkeletonLine width="42%" height={9} />
            </div>
            <SkeletonLine width="58px" height={26} radius={7} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function CheckJobsSkeleton({ label = 'Loading jobs…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-list" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      {['58%', '72%', '49%'].map((width, index) => (
        <div className="eterx-dev-skeleton-row" key={index}>
          <SkeletonLine width="14px" height={14} radius={999} />
          <div className="eterx-dev-skeleton-row-copy">
            <SkeletonLine width={width} height={11} />
            <SkeletonLine width="34%" height={9} />
          </div>
          <SkeletonLine width="48px" height={24} radius={7} />
        </div>
      ))}
    </div>
  );
}

export function JobLogSkeleton({ label = 'Loading job log…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-card" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      {['84%', '70%', '91%', '62%', '76%', '53%', '67%'].map((width, index) => (
        <SkeletonLine key={index} width={width} height={10} />
      ))}
    </div>
  );
}

export function PullReviewSkeleton({ label = 'Reviewing the published changes…' }: { label?: string }) {
  return (
    <div className="eterx-dev-skeleton eterx-dev-skeleton-stack" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      <div className="eterx-dev-skeleton-pills">
        <SkeletonLine width="160px" height={12} />
        <SkeletonLine width="74px" height={18} radius={999} />
      </div>
      {[0, 1].map(index => (
        <div className="eterx-dev-skeleton-card" key={index}>
          <div className="eterx-dev-skeleton-pills">
            <SkeletonLine width="56px" height={18} radius={999} />
            <SkeletonLine width="145px" height={11} />
          </div>
          <SkeletonLine width="88%" height={10} />
          <SkeletonLine width={index === 0 ? '68%' : '54%'} height={10} />
        </div>
      ))}
    </div>
  );
}

export function GitPaneSkeleton({
  mode = 'repo',
  label = 'Loading repository…',
}: {
  mode?: 'preferences' | 'repo' | 'diff' | 'list';
  label?: string;
}) {
  if (mode === 'diff') {
    return (
      <div className="eterx-dev-skeleton eterx-dev-skeleton-patch" role="status" aria-busy="true" aria-label={label}>
        <span className="eterx-dev-sr">{label}</span>
        <div className="eterx-dev-skeleton-patch-head">
          <SkeletonLine width="42%" height={11} />
          <SkeletonLine width="54px" height={11} />
        </div>
        {['80%', '62%', '89%', '55%', '73%', '66%'].map((width, index) => (
          <div className="eterx-dev-skeleton-patch-line" key={index}>
            <SkeletonLine width="24px" height={9} />
            <SkeletonLine width={width} height={10} />
          </div>
        ))}
      </div>
    );
  }

  if (mode === 'list') {
    return <WorkItemListSkeleton label={label} count={4} />;
  }

  return (
    <div className="eterx-dev-skeleton eterx-git-skeleton" role="status" aria-busy="true" aria-label={label}>
      <span className="eterx-dev-sr">{label}</span>
      {mode === 'preferences' && (
        <div className="eterx-dev-skeleton-controls">
          <SkeletonLine width="100%" height={30} radius={8} />
          <SkeletonLine width="28px" height={28} radius={7} />
          <SkeletonLine width="28px" height={28} radius={7} />
        </div>
      )}
      <div className="eterx-dev-skeleton-account">
        <SkeletonLine width="14px" height={14} radius={999} />
        <SkeletonLine width="96px" height={12} />
        <span className="eterx-dev-skeleton-spacer" />
        <SkeletonLine width="46px" height={18} radius={6} />
      </div>
      <div className="eterx-dev-skeleton-tabs">
        <SkeletonLine width="58px" height={24} radius={6} />
        <SkeletonLine width="50px" height={24} radius={6} />
        <SkeletonLine width="78px" height={24} radius={6} />
        <SkeletonLine width="62px" height={24} radius={6} />
      </div>
      <WorkItemListSkeleton count={5} bare />
    </div>
  );
}

export function DevelopmentPageFallback({
  status,
}: {
  status: {
    failed: boolean;
    slow: boolean;
    reloading: boolean;
    retry: () => void;
    reload: () => Promise<void>;
  };
}) {
  if (status.failed) {
    return (
      <div className="eterx-dev-fallback eterx-dev-fallback-error" role="alert">
        <div className="eterx-dev-fallback-card">
          <strong>Repository workspace couldn’t open</strong>
          <p>The page download was interrupted. Try again, or reload the app to load the latest version.</p>
          <div className="eterx-dev-actions">
            <button type="button" className="eterx-git-button" onClick={status.retry}>
              Try again
            </button>
            <button
              type="button"
              className="eterx-git-button"
              disabled={status.reloading}
              onClick={() => void status.reload()}
            >
              {status.reloading ? 'Reloading…' : 'Reload app'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="eterx-dev-fallback" role="status" aria-busy="true" aria-label="Loading repository workspace">
      <div className="eterx-dev-fallback-toolbar">
        <SkeletonLine width="154px" height={32} radius={9} />
        <SkeletonLine width="102px" height={30} radius={9} />
        <SkeletonLine width="92px" height={26} radius={999} />
        <SkeletonLine width="28px" height={28} radius={7} />
        <span className="eterx-dev-skeleton-spacer" />
        {status.slow && (
          <button
            type="button"
            className="eterx-git-button"
            disabled={status.reloading}
            onClick={() => void status.reload()}
          >
            {status.reloading ? 'Reloading…' : 'Reload app'}
          </button>
        )}
        <SkeletonLine width="184px" height={30} radius={9} />
      </div>
      <div className="eterx-dev-fallback-surface">
        <DevelopmentPageSkeleton />
      </div>
    </div>
  );
}
