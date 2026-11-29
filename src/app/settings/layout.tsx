import type { Metadata } from 'next';
import styles from '../../components/layout/settings-panel.module.css';

export const metadata: Metadata = {
  title: 'Settings',
  icons: {
    icon: '/logo.png',
    shortcut: '/logo.png',
    apple: '/logo.png',
  },
};

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return <div className={styles.standaloneShell}>{children}</div>;
}
