import { getDiffColors, type DiffPalette } from './appearance-preferences';

// Shared by Monaco editable files and diff palette definitions.
export const codePalettes = {
  dark: {
    background: '#111111', foreground: '#F0F0F0', comment: '#929AA6',
    string: '#9AE66E', number: '#78C8FF', keyword: '#FF6B80',
    declaration: '#E7D8FF', type: '#FFD178', function: '#C792FF',
    variable: '#FFB454', property: '#52DAFF', punctuation: '#AAB2BF',
    lineNumber: '#929292', selection: '#3E597B80', surface: '#222222', border: '#363636',
  },
  light: {
    background: '#FFFFFF', foreground: '#24292F', comment: '#68717E',
    string: '#187238', number: '#075DB3', keyword: '#C42B49',
    declaration: '#7536AF', type: '#925300', function: '#7638BF',
    variable: '#914B12', property: '#006C91', punctuation: '#58616E',
    lineNumber: '#69727E', selection: '#BBD7F5', surface: '#F3F4F5', border: '#D9DDE2',
  },
};

export function createMonacoCodeTheme(mode: keyof typeof codePalettes, palette?: DiffPalette) {
  const c = codePalettes[mode];
  const diff = getDiffColors(mode, palette);
  const tokenColors: Record<string, string> = {
    '': c.foreground, comment: c.comment, string: c.string, number: c.number,
    keyword: c.keyword, 'keyword.control': c.keyword, 'keyword.declaration': c.declaration,
    type: c.type, 'type.identifier': c.type, class: c.type, 'class.identifier': c.type,
    function: c.function, 'function.call': c.function, identifier: c.variable,
    variable: c.variable, constant: c.number, operator: c.punctuation, delimiter: c.punctuation,
    tag: c.property, 'attribute.name': c.property, 'attribute.value': c.string, regexp: c.string,
  };
  return {
    base: mode === 'dark' ? 'vs-dark' : 'vs', inherit: true,
    rules: Object.entries(tokenColors).map(([token, color]) => ({ token, foreground: color.slice(1) })),
    colors: {
      'editor.background': c.background, 'editor.foreground': c.foreground,
      'editorLineNumber.foreground': c.lineNumber, 'editorLineNumber.activeForeground': c.foreground,
      'editorGutter.background': c.background, 'editor.selectionBackground': c.selection,
      'editor.inactiveSelectionBackground': c.selection, 'editor.lineHighlightBackground': c.surface,
      'editorCursor.foreground': c.foreground, 'editorIndentGuide.background1': c.border,
      'editorIndentGuide.activeBackground1': c.lineNumber, 'editorOverviewRuler.border': c.border,
      'scrollbarSlider.background': `${c.lineNumber}55`, 'scrollbarSlider.hoverBackground': `${c.lineNumber}88`,
      'scrollbarSlider.activeBackground': `${c.lineNumber}AA`,
      'diffEditor.insertedTextBackground': '#00000000', 'diffEditor.removedTextBackground': '#00000000',
      'diffEditor.insertedTextBorder': '#00000000', 'diffEditor.removedTextBorder': '#00000000',
      'diffEditor.insertedLineBackground': diff.added.line, 'diffEditor.removedLineBackground': diff.removed.line,
      'diffEditorGutter.insertedLineBackground': diff.added.gutter, 'diffEditorGutter.removedLineBackground': diff.removed.gutter,
      'editorGutter.addedBackground': diff.added.text, 'editorGutter.deletedBackground': diff.removed.text,
      'diffEditorOverview.insertedForeground': diff.added.text, 'diffEditorOverview.removedForeground': diff.removed.text,
      'diffEditor.unchangedRegionBackground': c.surface, 'diffEditor.unchangedRegionForeground': c.lineNumber,
    },
  };
}
