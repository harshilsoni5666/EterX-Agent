'use client';

import { useState } from 'react';
import { ArrowUpRight, Link2, RefreshCw } from 'lucide-react';
import { useConnectorProfiles } from '../../lib/connectors/client';
import { providers } from '../../lib/development/types';
import { CONNECTORS, ConnectorsModal, ConnectorStatus } from './connectors-modal';
import styles from './connections-settings.module.css';

export function ServiceConnectorSettings() {
  const profiles = useConnectorProfiles();
  const [show, setShow] = useState<{ id?: string }>();
  return <section className={styles.section} data-settings-search-target="service-accounts" tabIndex={-1}>
    <div className={styles.heading}>
      <h4>Service accounts</h4>
      <button type="button" className={styles.secondary} onClick={() => setShow({})}><Link2 size={14} />Browse connectors</button>
    </div>
    {profiles.error && <div className={styles.intro} style={{ color: 'var(--settings-danger)' }}><p role="alert">{profiles.error}</p>
      <button type="button" className={styles.secondary} onClick={profiles.refresh}><RefreshCw size={14} aria-hidden="true" />Retry</button></div>}
    <div className={styles.serviceGrid} aria-busy={profiles.loading}>
      {providers.map(id => {
        const connector = CONNECTORS.find(item => item.id === id)!;
        const profile = profiles.connectors[id];
        return <button type="button" className={styles.serviceCard} key={id} onClick={() => setShow({ id })}>
          <span aria-hidden="true" className={styles.serviceLogo}>{connector.logo}</span>
          <span className={styles.serviceBody}><strong>{connector.name}</strong>
            <small>{profile?.identity?.handle || profile?.identity?.name || connector.desc}</small>
            <ConnectorStatus profile={profile} />
          </span><ArrowUpRight className={styles.rowIcon} size={15} />
        </button>;
      })}
    </div>
    {show && <ConnectorsModal open onClose={() => setShow(undefined)} initialConnectorId={show.id} />}
  </section>;
}
