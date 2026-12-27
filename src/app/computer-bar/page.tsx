import type { Metadata } from 'next';
import { ComputerUseBar } from '../../components/layout/computer-use-bar';

export const metadata: Metadata = {
  title: 'EterX Computer Use',
};

export default function ComputerBarPage() {
  return <ComputerUseBar />;
}
