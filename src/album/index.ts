// Проверка комплектности готового PDF-альбома (этап 470, P2). Точка входа модуля.
export { checkAlbum } from "./check.ts";
export { extractPdfText } from "./pdf.ts";
export { sheetChecklist } from "./checklist.ts";
export { renderAlbumCheckMarkdown } from "./report.ts";
export type * from "./types.ts";
export type { PdfPageText, PdfText } from "./pdf.ts";
export type { SheetApplicability } from "./types.ts";
