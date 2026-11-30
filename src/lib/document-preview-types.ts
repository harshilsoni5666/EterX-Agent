export type WordPreviewBlock = { kind: 'paragraph'; text: string; heading?: number; list?: boolean }
  | { kind: 'table'; rows: string[][] };

export type WordReadingPreview = { blocks: WordPreviewBlock[]; truncated: boolean };

export const isPdfFile = (path: string) => /\.pdf$/i.test(path);
export const isWordReadingFile = (path: string) => /\.docx$/i.test(path);
export const isOfficeFile = (path: string) => /\.(docx?|pptx?|xlsx?|od[stp]|rtf|pages|numbers|key)$/i.test(path);
export const supportsDocumentLayout = (path: string) => /\.(docx?|pptx?|xlsx?|od[stp]|rtf)$/i.test(path);
export const isDocumentPreviewFile = (path: string) => isPdfFile(path) || isOfficeFile(path);
