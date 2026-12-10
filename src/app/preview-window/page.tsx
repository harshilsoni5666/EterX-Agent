import { PreviewWindow } from './preview-window';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Browser preview | EterX' };

export default async function BrowserPreviewPage({
  searchParams,
}: {
  searchParams: Promise<{ chatId?: string | string[]; previewId?: string | string[] }>;
}) {
  const params = await searchParams;
  const chatId = typeof params.chatId === 'string' ? params.chatId : '';
  const previewId = typeof params.previewId === 'string' ? params.previewId : '';
  return <PreviewWindow chatId={chatId} previewId={previewId} />;
}
