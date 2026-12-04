type ChatPreviewDetails = {
  'eterx-preview-image': { previewUrl: string; images: string[]; trigger?: HTMLElement };
  'eterx-preview-media': { previewUrl: string; kind: 'video'; fileName?: string };
  'eterx-preview-document': { filePath?: string };
  'eterx-preview-text': ChatTextPreview;
};

export type ChatTextPreview = {
  filePath?: string;
  file?: Partial<Pick<File, 'name' | 'text'>>;
  name?: string;
};

function getPreviewLayout(element: Element) {
  const layoutSelector = '.eterx-conversation-layout';
  // Images in the floating Proxy chat are portaled outside the main layout.
  return element.closest(layoutSelector)
    ?? element.ownerDocument.getElementById('chat-container')?.closest(layoutSelector);
}

export function dispatchChatPreview<Type extends keyof ChatPreviewDetails>(
  source: Element,
  type: Type,
  detail: ChatPreviewDetails[Type],
) {
  getPreviewLayout(source)?.dispatchEvent(new CustomEvent(type, { detail }));
}

export function subscribeChatPreview<Type extends keyof ChatPreviewDetails>(
  element: Element,
  type: Type,
  onPreview: (detail: ChatPreviewDetails[Type]) => void,
) {
  const layout = getPreviewLayout(element);
  const listener = (event: Event) => onPreview((event as CustomEvent<ChatPreviewDetails[Type]>).detail);
  layout?.addEventListener(type, listener);
  return () => layout?.removeEventListener(type, listener);
}
