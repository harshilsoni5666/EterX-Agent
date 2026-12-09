'use client';

import styles from './connections-settings.module.css';
import { ServiceConnectorSettings } from './service-connector-settings';

export function ConnectionsSettings() {
  return <div className={styles.root}>
    <ServiceConnectorSettings />
  </div>;
}
