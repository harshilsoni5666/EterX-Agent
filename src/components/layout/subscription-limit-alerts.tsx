'use client';

import { useId, useState } from 'react';
import { Bell, ChevronRight, X } from 'lucide-react';
import { SUBSCRIPTION_PROVIDER_NAMES, type SubscriptionProvider } from '../../lib/native-provider-contract';
import {
  setSubscriptionLimitAlertsEnabled, useSubscriptionLimitAlertsEnabled, useSubscriptionLimitNotices,
  type SubscriptionLimitNotice,
} from '../../lib/subscription-limit-client';
import { ProviderIconAsset } from '../ui/provider-icon';
import settingsPanelStyles from './settings-panel.module.css';
import styles from './subscription-providers.module.css';

const titles = { plan: 'Plan limit reached', request: 'Requests temporarily limited', included: 'Included quota used' };
const resetFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function NoticeDetail({ notice }: { notice: SubscriptionLimitNotice }) {
  return <span className="block break-words text-xs leading-relaxed text-[var(--settings-muted,var(--muted-foreground))]">
    {notice.accountLabel}{notice.window && ' · ' + notice.window}
    {notice.retryAt && <> · {notice.kind === 'included' ? 'Resets' : 'Try after'}{' '}
      <time dateTime={new Date(notice.retryAt).toISOString()}>{resetFormat.format(notice.retryAt)}</time></>}
  </span>;
}

export function SubscriptionLimitSettings({ onManage }: { onManage: (provider: SubscriptionProvider) => void }) {
  const enabled = useSubscriptionLimitAlertsEnabled();
  const notices = useSubscriptionLimitNotices(enabled);
  const helpId = useId();
  return <section data-settings-search-target="subscription-limit-alerts" tabIndex={-1}
    className={styles.section}>
    <div className={`${styles.sectionHeader} ${styles.withIcon}`}>
      <span className={styles.sectionIcon}>
        <Bell size={16} aria-hidden="true" />
      </span>
      <div className={styles.sectionCopy}>
        <h4 className={styles.sectionTitle}>Show subscription limit alerts</h4>
        <p className={styles.sectionDescription} id={helpId}>
          Get an alert when a connected subscription reports a limit. See the reset time when the provider shares it.
        </p>
      </div>
      <button type="button" role="switch" aria-checked={enabled} aria-label="Show subscription limit alerts" aria-describedby={helpId}
        onClick={() => setSubscriptionLimitAlertsEnabled(!enabled)}
        className={settingsPanelStyles.toggle}>
        <span aria-hidden="true" className={settingsPanelStyles.toggleThumb} />
      </button>
    </div>
    {notices.length > 0 && <ul className={`eterx-scrollbar ${styles.list} ${styles.limitList}`} aria-label="Current subscription limits">
      {notices.map(notice => <li key={notice.id} className={styles.row}>
        <ProviderIconAsset provider={notice.provider} className="size-4 shrink-0" />
        <div className={styles.sectionCopy}>
          <p className={styles.rowTitle}>{SUBSCRIPTION_PROVIDER_NAMES[notice.provider]} · {titles[notice.kind]}</p>
          <NoticeDetail notice={notice} />
        </div>
        <button type="button" aria-label={`Manage ${SUBSCRIPTION_PROVIDER_NAMES[notice.provider]} accounts`} onClick={() => onManage(notice.provider)}
          className={styles.button}>
          Accounts<ChevronRight size={13} aria-hidden="true" />
        </button>
      </li>)}
    </ul>}
  </section>;
}

export function SubscriptionLimitAlert({ visible, onManage }: { visible: boolean; onManage: (provider: SubscriptionProvider) => void }) {
  const enabled = useSubscriptionLimitAlertsEnabled();
  const notices = useSubscriptionLimitNotices(enabled && visible);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const notice = notices.find(item => !dismissed.includes(item.id));
  if (!notice) return null;
  const dismiss = () => setDismissed(previous => [...previous, notice.id].slice(-120));
  return <aside aria-label="Subscription limit alert" data-settings-floating="true"
    className="pointer-events-auto w-full shrink-0 rounded-xl border border-[var(--settings-border-strong,var(--border))] bg-[var(--settings-menu,var(--input-bg))] p-3.5 text-[var(--settings-text,var(--foreground))] shadow-lg [-webkit-app-region:no-drag]">
    <div className="flex items-start gap-2.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-[var(--settings-border,var(--border))] bg-[var(--settings-control,var(--muted))] text-[var(--settings-text,var(--foreground))]">
        <ProviderIconAsset provider={notice.provider} className="size-[19px]" />
      </span>
      <div className="min-w-0 flex-1 pt-0.5" role="status" aria-live="polite" aria-atomic="true">
        <p className="text-[13px] font-semibold">{SUBSCRIPTION_PROVIDER_NAMES[notice.provider]} · {titles[notice.kind]}</p>
        <NoticeDetail notice={notice} />
      </div>
      <button type="button" aria-label="Dismiss subscription limit alert" onClick={dismiss}
        className="grid size-7 shrink-0 place-items-center rounded-md text-[var(--settings-muted,var(--muted-foreground))] hover:bg-[var(--settings-surface-hover,var(--muted))] hover:text-[var(--settings-text,var(--foreground))] focus-visible:outline-1">
        <X size={15} aria-hidden="true" />
      </button>
    </div>
    <button type="button" onClick={() => { dismiss(); onManage(notice.provider); }}
      className="ml-[46px] mt-2.5 inline-flex items-center gap-1 rounded-md border border-[var(--settings-border-strong,var(--border))] bg-[var(--settings-control,transparent)] px-2.5 py-1.5 text-xs font-medium text-[var(--settings-text,var(--foreground))] hover:bg-[var(--settings-surface-hover,var(--muted))] focus-visible:outline-1">
      Manage subscription<ChevronRight size={13} aria-hidden="true" />
    </button>
  </aside>;
}
