/**
 * Every capability of the Google file connectors (Sheets, Docs, Slides and
 * Drive). Their catalogs build only from these ids, and the file gate keeps
 * one rule per id, so a new capability cannot ship without its rule.
 */
export const GOOGLE_FILE_CAPABILITY_IDS = [
  'sheets.spreadsheets.search', 'sheets.spreadsheets.metadata', 'sheets.values.get', 'sheets.tables.query',
  'sheets.spreadsheets.create', 'sheets.values.update', 'sheets.values.append', 'sheets.rows.upsert',
  'sheets.sheets.add',
  'docs.documents.search', 'docs.documents.get', 'docs.documents.text', 'docs.documents.export_pdf',
  'docs.documents.create', 'docs.documents.create_markdown', 'docs.documents.insert_text',
  'docs.documents.update_markdown', 'docs.documents.update_section_markdown',
  'slides.presentations.get', 'slides.pages.get', 'slides.pages.thumbnail', 'slides.presentations.create',
  'slides.presentations.create_markdown', 'slides.presentations.copy_template', 'slides.presentations.batch_update',
  'drive.files.search', 'drive.files.metadata', 'drive.files.read', 'drive.files.create',
] as const;

export type GoogleFileCapabilityId = typeof GOOGLE_FILE_CAPABILITY_IDS[number];

export function isGoogleFileCapabilityId(id: string): id is GoogleFileCapabilityId {
  return (GOOGLE_FILE_CAPABILITY_IDS as readonly string[]).includes(id);
}
