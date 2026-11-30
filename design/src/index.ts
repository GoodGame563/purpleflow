// @purple-design/core — движок просмотра .pen: модель документа, раскладка, отрисовка в canvas 2D.
// Без Electron и DOM-интерфейса; всё платформенное — через host.ts.

export type * from './types';
export {
  prepareDocument,
  affectedRoots,
  themedValue,
  qualifyLibrary,
  type Theme,
  collectRequirements,
  normWeight,
  type FontRequirement,
  type Requirements,
  type Reuse,
} from './document';
export { layoutDocument, parseSize, parsePad, type LayoutOptions } from './layout';
export { renderScene, documentBounds, drawNode, hitTest, type Camera, type SceneOptions, type View, type RenderCtx } from './render';
export { pathBounds, svgIconToPaths, type Box } from './geometry';
export { createCanvasMeasurer, noResources, type TextMeasurer, type Resources, type ImageResource } from './host';

import { prepareDocument } from './document';
import type { PenDocument, PenFile } from './types';

/** Разбор текста .pen: JSON → документ с раскрытыми компонентами и переменными (без раскладки). */
export function parsePen(text: string): PenDocument {
  return prepareDocument(JSON.parse(text) as PenFile);
}
export { applyOps, touched, stringifyPen, penFormat, newId, OpError, type DesignOp, type RawNode, type RawPen } from './ops';
export { nodesFromClipboard, figmaToPen, type ClipboardImport } from './clipboard';
export { lintDesign, tokensForLint, rawValues, fixOps, lintMode, type LintIssue, type LintToken, type LintType } from './lint';
export {
  nodeToCode,
  findNode,
  cssVar,
  tokenSet,
  tokensCss,
  tokensTailwind,
  tokensJson,
  type CodeFormat,
  type CodeResult,
  type TokenSet,
} from './codegen';
