import { md5 } from '@noble/hashes/legacy.js';

import { isRecord } from '../../security/content-validation.ts';
import { MANAGED_SIGN_IN_PERSON } from '../../config/sign-in-group.ts';
import type { ConnectionAccountManagedPolicy } from '../../config/types.ts';
import {
  MANAGED_ARTIFACT_ARGUMENT,
  type ManagedConnectionArtifact,
} from '../artifacts.ts';
import {
  MANAGED_CONNECTOR_CATALOG,
  composioHeader,
  connectorDetail,
  managedAccessLane,
  type ManagedAccessLane,
  type ManagedConnectorHeader,
  type ManagedProviderAvailability,
} from '../catalog/index.ts';
import {
  HUBSPOT_OBJECT_PROPERTIES,
  HUBSPOT_OBJECT_TYPES,
} from '../catalog/hubspot.ts';
import type {
  ManagedConnectionExecutionInput,
  ManagedConnectionExecutionResult,
  ManagedConnectionProvider,
  ManagedConnectionValidationResult,
  ManagedGoogleFileFinder,
  ManagedInvocationMode,
  ManagedPageListing,
} from '../managed.ts';
import {
  ManagedAuthorizationAllocatedError,
  ManagedAuthorizationExpiredError,
  ManagedAuthorityDeniedError,
  ManagedProviderRequestError,
} from '../managed-errors.ts';
import type { FileCreation } from '../google-file-choice.ts';
import type { GoogleFileToolRunner } from './composio/google-file-finder.ts';
import { manifestComposioCapabilities } from './composio/manifest-capabilities.ts';
import type { ComposioManifest } from '../catalog/composio-manifests.ts';
import {
  NotionEdgeCache,
  NotionPageUnavailableError,
  notionDataSourceDatabase,
  notionParent,
  notionScopeGate,
  type NotionParent,
} from './composio/notion-reach.ts';
import { isNotionCapabilityId } from '../catalog/notion.ts';
import {
  pageRoots,
  parseNotionId,
  type NotionId,
  type NotionListedPage,
  type NotionPageListing,
} from '../notion-pages.ts';
import { composioToolkitVersion } from './composio/versions.ts';

interface ComposioSessionLike {
  execute(
    tool: string,
    arguments_: Record<string, unknown>,
    modifiers?: undefined,
    options?: { signal?: AbortSignal },
  ): Promise<{
    data: Record<string, unknown>;
    error?: string | null;
    successful?: boolean;
    logId?: string;
  }>;
}

export interface ComposioAuthConfigLike {
  id: string;
  name: string;
  toolkit: { slug: string };
  status: string;
  authScheme?: string | undefined;
  credentials?: Record<string, unknown> | undefined;
  restrictToFollowingTools?: string[] | undefined;
  isComposioManaged?: boolean | undefined;
  createdAt?: string | undefined;
  toolAccessConfig?: {
    toolsAvailableForExecution?: string[] | undefined;
    toolsForConnectedAccountCreation?: string[] | undefined;
  } | undefined;
}

export interface ComposioClientLike {
  authConfigs?: {
    list(
      query?: {
        cursor?: string;
        isComposioManaged?: boolean;
        limit?: number;
        search?: string;
        showDisabled?: boolean;
        toolkit?: string;
      },
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{
      items: ComposioAuthConfigLike[];
      nextCursor: string | null;
      totalPages: number;
    }>;
    create(
      toolkit: string,
      options: {
        type: 'use_composio_managed_auth';
        name: string;
      } | {
        type: 'use_custom_auth';
        name: string;
        authScheme: 'API_KEY';
        credentials: Record<string, never>;
      },
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{
      id: string;
      authScheme: string;
      isComposioManaged: boolean;
      toolkit: string;
    }>;
    get?(
      id: string,
      requestOptions?: { signal?: AbortSignal },
    ): Promise<ComposioAuthConfigLike>;
  };
  connectedAccounts?: {
    link(
      userId: string,
      authConfigId: string,
      options?: { callbackUrl?: string; allowMultiple?: boolean },
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{ id: string; redirectUrl?: string | null }>;
    get?(
      id: string,
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{
      id: string;
      status: string;
      isDisabled: boolean;
      toolkit: { slug: string };
    }>;
  };
  sessions: {
    create(
      userId: string,
      config: Record<string, unknown>,
      requestOptions?: { signal?: AbortSignal },
    ): Promise<ComposioSessionLike>;
  };
  tools?: {
    execute(
      tool: string,
      input: {
        userId: string;
        connectedAccountId: string;
        version: string;
        arguments: Record<string, unknown>;
      },
      options?: { signal?: AbortSignal },
    ): Promise<{
      data: Record<string, unknown>;
      error?: string | null | undefined;
      successful?: boolean | undefined;
      logId?: string | undefined;
    }>;
  };
}

export interface ComposioConnectedAccount {
  id: string;
  status: string;
  isDisabled: boolean;
  toolkit: string;
  /** Deprecated by Composio and may be omitted from list responses. */
  userId?: string;
}

export type ComposioManagedAuthConfigIds = Readonly<Record<
  string,
  Readonly<Partial<Record<ManagedAccessLane, string | undefined>>> | undefined
>>;

export function isComposioAuthConfigId(value: string | undefined): value is string {
  return Boolean(value && /^ac_[A-Za-z0-9_-]{1,200}$/.test(value));
}

interface ComposioManagedConnectionProviderOptions {
  apiKey?: string;
  authConfigIds?: ComposioManagedAuthConfigIds;
  googleAdsAccessLevel?: string;
  googleAdsPermissibleUse?: string;
  youtubeGeneralDailyQuota?: string;
  youtubeSearchDailyLimit?: string;
  youtubeUploadDailyLimit?: string;
  youtubeQuotaAuditApproved?: string;
  createClient?: (input: { apiKey: string }) => Promise<ComposioClientLike>;
  revokeAccount?: (input: {
    apiKey: string;
    accountRef: string;
    signal: AbortSignal;
  }) => Promise<void>;
  getConnectedAccount?: (input: {
    apiKey: string;
    accountRef: string;
    principalRef: string;
    signal: AbortSignal;
  }) => Promise<ComposioConnectedAccount>;
}

/** Whether a capability's calls apply, as in Slack, or check, as in a practice run (ManagedInvocationMode). */
export interface ComposioCallContext {
  mode: ManagedInvocationMode;
}

export interface ComposioCapability {
  toolkit: string;
  tool: string;
  /** In a check, a write's arguments ask the service to check the change and make none. */
  arguments(input: Record<string, unknown>, context?: ComposioCallContext): Record<string, unknown>;
  sanitize(
    data: Record<string, unknown>,
    input: Record<string, unknown>,
  ): Record<string, unknown>;
  beforeDispatch?(
    input: Record<string, unknown>,
    read: (tool: string, arguments_: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): Promise<void>;
  /**
   * A capability that makes several calls runs here instead of one dispatch of `tool`, with the
   * input `arguments` accepted. It makes at most one write, and in a check sends it as one.
   */
  run?(
    input: Record<string, unknown>,
    calls: ComposioCalls,
    context: ComposioCallContext,
  ): Promise<{ data: Record<string, unknown>; logId?: string }>;
}

export interface ComposioAnswer {
  data: Record<string, unknown>;
  error?: string | null | undefined;
  successful?: boolean | undefined;
  logId?: string | undefined;
}

export interface ComposioCalls {
  /** A read. Before the write it rechecks authority like every call before dispatch; after it, it is a readback. A refused read throws. */
  read(tool: string, arguments_: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The capability's write. From here a timeout or 5xx is ambiguous. Returns Composio's whole answer, refused or not. */
  write(tool: string, arguments_: Record<string, unknown>): Promise<ComposioAnswer>;
  /** The failure the provider reports for a refused answer when nothing more specific reads from it. */
  refused(answer: ComposioAnswer): Promise<ManagedProviderRequestError>;
}

/**
 * The fixed, content-free messages a remote revocation fails with, so a
 * caller can classify the failure without reading anything else from it.
 */
export const COMPOSIO_REVOKE_FAILED = 'Composio managed connection could not be revoked';
export const COMPOSIO_KEY_MISSING = 'COMPOSIO_API_KEY is not configured';

const COMPOSIO_CAPABILITIES: Readonly<Record<string, ComposioCapability>> = {
  'gmail.profile.read': {
    toolkit: 'gmail',
    tool: 'GMAIL_GET_PROFILE',
    arguments: () => ({ user_id: 'me' }),
    sanitize: identityResult,
  },
  'gmail.messages.search': {
    toolkit: 'gmail',
    tool: 'GMAIL_FETCH_EMAILS',
    arguments: (input) => ({
      user_id: 'me',
      query: requiredString(input.query, 'query', 2_000),
      max_results: boundedInteger(input.maxResults, 1, 10, 5),
      include_payload: input.includeBody === true,
    }),
    sanitize: (data, input) => input.includeBody === true ? data : projectGmailSearchMetadata(data),
  },
  'gmail.drafts.create': {
    toolkit: 'gmail',
    tool: 'GMAIL_CREATE_EMAIL_DRAFT',
    arguments: (input) => ({
      recipient_email: requiredString(input.recipientEmail, 'recipientEmail', 1_000),
      subject: requiredContentString(input.subject, 'subject', 2_000),
      body: requiredContentString(input.body, 'body', 100_000),
      is_html: input.isHtml === true,
    }),
    sanitize: identityResult,
  },
  'gmail.messages.send': {
    toolkit: 'gmail',
    tool: 'GMAIL_SEND_EMAIL',
    arguments: (input) => ({
      user_id: 'me',
      recipient_email: optionalString(input.recipientEmail, 'recipientEmail', 1_000),
      extra_recipients: optionalStringArray(input.extraRecipients, 'extraRecipients', 50, 1_000),
      cc: optionalStringArray(input.cc, 'cc', 50, 1_000),
      bcc: optionalStringArray(input.bcc, 'bcc', 50, 1_000),
      subject: optionalContentString(input.subject, 'subject', 2_000),
      body: optionalContentString(input.body, 'body', 100_000),
      is_html: input.isHtml === true,
    }),
    sanitize: identityResult,
  },
  'calendar.calendars.list': {
    toolkit: 'googlecalendar',
    tool: 'GOOGLECALENDAR_LIST_CALENDARS',
    arguments: (input) => ({
      max_results: boundedInteger(input.maxResults, 1, 250, 100),
      page_token: optionalString(input.pageToken, 'pageToken', 2_000),
    }),
    sanitize: identityResult,
  },
  'calendar.events.list': {
    toolkit: 'googlecalendar',
    tool: 'GOOGLECALENDAR_EVENTS_LIST',
    arguments: (input) => ({
      calendarId: optionalString(input.calendarId, 'calendarId', 1_000) ?? 'primary',
      q: optionalString(input.query, 'query', 2_000),
      timeMin: optionalString(input.timeMin, 'timeMin', 128),
      timeMax: optionalString(input.timeMax, 'timeMax', 128),
      timeZone: optionalString(input.timeZone, 'timeZone', 128),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
      maxResults: boundedInteger(input.maxResults, 1, 250, 50),
      singleEvents: input.singleEvents !== false,
      orderBy: input.singleEvents === false ? undefined : 'startTime',
      showDeleted: input.showDeleted === true,
    }),
    sanitize: identityResult,
  },
  'calendar.events.create': {
    toolkit: 'googlecalendar',
    tool: 'GOOGLECALENDAR_CREATE_EVENT',
    arguments: (input) => ({
      calendar_id: optionalString(input.calendarId, 'calendarId', 1_000) ?? 'primary',
      summary: optionalContentString(input.summary, 'summary', 2_000),
      description: optionalContentString(input.description, 'description', 20_000),
      location: optionalContentString(input.location, 'location', 2_000),
      start_datetime: requiredString(input.startDateTime, 'startDateTime', 128),
      end_datetime: optionalString(input.endDateTime, 'endDateTime', 128),
      timezone: optionalString(input.timeZone, 'timeZone', 128),
      attendees: optionalStringArray(input.attendees, 'attendees', 100, 1_000),
      send_updates: optionalEnum(input.sendUpdates, 'sendUpdates', ['all', 'externalOnly', 'none']),
      create_meeting_room: input.createMeetingRoom === true,
    }),
    sanitize: identityResult,
  },
  'calendar.events.update': {
    toolkit: 'googlecalendar',
    tool: 'GOOGLECALENDAR_PATCH_EVENT',
    arguments: (input) => ({
      calendar_id: optionalString(input.calendarId, 'calendarId', 1_000) ?? 'primary',
      event_id: requiredString(input.eventId, 'eventId', 1_000),
      summary: optionalContentString(input.summary, 'summary', 2_000),
      description: optionalContentString(input.description, 'description', 20_000),
      location: optionalContentString(input.location, 'location', 2_000),
      start_time: optionalString(input.startDateTime, 'startDateTime', 128),
      end_time: optionalString(input.endDateTime, 'endDateTime', 128),
      timezone: optionalString(input.timeZone, 'timeZone', 128),
      attendees: optionalStringArray(input.attendees, 'attendees', 100, 1_000),
      send_updates: optionalEnum(input.sendUpdates, 'sendUpdates', ['all', 'externalOnly', 'none']),
    }),
    sanitize: identityResult,
  },
  'calendar.events.delete': {
    toolkit: 'googlecalendar',
    tool: 'GOOGLECALENDAR_DELETE_EVENT',
    arguments: (input) => ({
      calendar_id: optionalString(input.calendarId, 'calendarId', 1_000) ?? 'primary',
      event_id: requiredString(input.eventId, 'eventId', 1_000),
      send_updates: optionalEnum(input.sendUpdates, 'sendUpdates', ['all', 'externalOnly', 'none']),
    }),
    sanitize: identityResult,
  },
  'drive.files.search': {
    toolkit: 'googledrive',
    tool: 'GOOGLEDRIVE_FIND_FILE',
    arguments: (input) => ({
      q: optionalString(input.query, 'query', 2_000),
      folder_id: optionalString(input.folderId, 'folderId', 1_000),
      pageSize: boundedInteger(input.pageSize, 1, 100, 25),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
      corpora: optionalEnum(input.corpora, 'corpora', ['user', 'drive', 'domain', 'allDrives']) ?? 'allDrives',
      driveId: optionalString(input.driveId, 'driveId', 1_000),
    }),
    sanitize: identityResult,
  },
  'drive.files.metadata': {
    toolkit: 'googledrive',
    tool: 'GOOGLEDRIVE_GET_FILE_METADATA',
    arguments: (input) => ({
      fileId: requiredString(input.fileId, 'fileId', 1_000),
      fields: 'id,name,mimeType,size,createdTime,modifiedTime,parents,owners,webViewLink,webContentLink,trashed,starred',
      supportsAllDrives: true,
    }),
    sanitize: identityResult,
  },
  'drive.files.read': {
    toolkit: 'googledrive',
    tool: 'GOOGLEDRIVE_PARSE_FILE',
    arguments: (input) => ({
      file_id: requiredString(input.fileId, 'fileId', 1_000),
      mime_type: optionalString(input.mimeType, 'mimeType', 256),
    }),
    sanitize: identityResult,
  },
  'drive.files.create': {
    toolkit: 'googledrive',
    tool: 'GOOGLEDRIVE_CREATE_FILE_FROM_TEXT',
    arguments: (input) => ({
      file_name: requiredString(input.fileName, 'fileName', 1_000),
      text_content: requiredContentString(input.textContent, 'textContent', 100_000),
      mime_type: optionalString(input.mimeType, 'mimeType', 256) ?? 'text/plain',
    }),
    sanitize: identityResult,
  },
  'sheets.spreadsheets.search': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_SEARCH_SPREADSHEETS',
    arguments: (input) => ({
      query: optionalString(input.query, 'query', 2_000),
      page_token: optionalString(input.pageToken, 'pageToken', 2_000),
      max_results: boundedInteger(input.maxResults, 1, 100, 10),
      search_type: 'both',
      include_trashed: false,
      include_shared_drives: true,
      order_by: 'modifiedTime desc',
    }),
    sanitize: projectWorkspaceSearch,
  },
  'sheets.spreadsheets.metadata': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_GET_SPREADSHEET_INFO',
    arguments: (input) => ({
      spreadsheet_id: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      fields: 'spreadsheetId,properties(title,locale,timeZone),sheets(properties(sheetId,title,index,sheetType,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)))',
      include_grid_data: false,
    }),
    sanitize: projectSpreadsheetMetadata,
  },
  'sheets.values.get': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_VALUES_GET',
    arguments: (input) => ({
      spreadsheet_id: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      range: requiredString(input.range, 'range', 1_000),
      start_row: optionalInteger(input.startRow, 1, 1_000_000),
      end_row: optionalInteger(input.endRow, 1, 1_000_000),
      major_dimension: optionalEnum(input.majorDimension, 'majorDimension', ['ROWS', 'COLUMNS']),
      value_render_option: optionalEnum(input.valueRenderOption, 'valueRenderOption', [
        'FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA',
      ]) ?? 'FORMATTED_VALUE',
      date_time_render_option: 'FORMATTED_STRING',
    }),
    sanitize: identityResult,
  },
  'sheets.tables.query': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW',
    arguments: (input) => ({
      spreadsheet_id: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      query: requiredString(input.query, 'query', 2_000),
      range: optionalString(input.range, 'range', 1_000),
      case_sensitive: input.caseSensitive === true,
      normalize_whitespace: true,
      value_render_option: 'FORMATTED_VALUE',
      date_time_render_option: 'FORMATTED_STRING',
    }),
    sanitize: identityResult,
  },
  'sheets.spreadsheets.create': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_CREATE_GOOGLE_SHEET1',
    arguments: (input) => ({
      title: requiredString(input.title, 'title', 2_000),
      folder_id: optionalString(input.folderId, 'folderId', 1_000),
    }),
    sanitize: projectCreatedArtifact,
  },
  'sheets.values.update': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_VALUES_UPDATE',
    arguments: (input) => ({
      spreadsheet_id: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      range: requiredString(input.range, 'range', 1_000),
      values: requiredCellMatrix(input.values),
      major_dimension: optionalEnum(input.majorDimension, 'majorDimension', ['ROWS', 'COLUMNS']) ?? 'ROWS',
      value_input_option: optionalEnum(input.valueInputOption, 'valueInputOption', ['RAW', 'USER_ENTERED']) ?? 'USER_ENTERED',
      auto_expand_sheet: true,
      include_values_in_response: false,
    }),
    sanitize: identityResult,
  },
  'sheets.values.append': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND',
    arguments: (input) => ({
      spreadsheetId: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      range: requiredString(input.range, 'range', 1_000),
      values: requiredCellMatrix(input.values),
      majorDimension: 'ROWS',
      insertDataOption: 'INSERT_ROWS',
      valueInputOption: optionalEnum(input.valueInputOption, 'valueInputOption', ['RAW', 'USER_ENTERED']) ?? 'USER_ENTERED',
      includeValuesInResponse: false,
    }),
    sanitize: identityResult,
  },
  'sheets.rows.upsert': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_UPSERT_ROWS',
    arguments: (input) => ({
      spreadsheetId: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      sheetName: requiredContentString(input.sheetName, 'sheetName', 500),
      headers: requiredStringArray(input.headers, 'headers', 100, 2_000),
      rows: requiredCellMatrix(input.rows),
      keyColumn: requiredString(input.keyColumn, 'keyColumn', 2_000),
      tableStart: optionalString(input.tableStart, 'tableStart', 32) ?? 'A1',
      strictMode: true,
    }),
    sanitize: identityResult,
  },
  'sheets.sheets.add': {
    toolkit: 'googlesheets',
    tool: 'GOOGLESHEETS_ADD_SHEET',
    arguments: (input) => ({
      spreadsheet_id: requiredString(input.spreadsheetId, 'spreadsheetId', 1_000),
      title: requiredString(input.title, 'title', 2_000),
      properties: {
        sheetType: 'GRID',
        gridProperties: {
          rowCount: boundedInteger(input.rowCount, 1, 100_000, 100),
          columnCount: boundedInteger(input.columnCount, 1, 18_278, 26),
          frozenRowCount: boundedInteger(input.frozenRowCount, 0, 100_000, 0),
          frozenColumnCount: boundedInteger(input.frozenColumnCount, 0, 18_278, 0),
          hideGridlines: input.hideGridlines === true,
        },
      },
      force_unique: input.forceUnique !== false,
    }),
    sanitize: identityResult,
  },
  'docs.documents.search': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_SEARCH_DOCUMENTS',
    arguments: (input) => ({
      query: optionalString(input.query, 'query', 2_000),
      page_token: optionalString(input.pageToken, 'pageToken', 2_000),
      max_results: boundedInteger(input.maxResults, 1, 100, 10),
      response_detail: 'minimal',
      include_trashed: false,
      include_shared_drives: true,
      order_by: 'modifiedTime desc',
    }),
    sanitize: projectWorkspaceSearch,
  },
  'docs.documents.get': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_GET_DOCUMENT_BY_ID',
    arguments: (input) => ({
      id: requiredString(input.documentId, 'documentId', 1_000),
      includeTabsContent: input.includeTabs === true,
    }),
    sanitize: projectDocumentStructure,
  },
  'docs.documents.text': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT',
    arguments: (input) => ({
      document_id: requiredString(input.documentId, 'documentId', 1_000),
      include_tabs_content: input.includeTabs === true,
      include_tables: input.includeTables !== false,
      include_headers: input.includeHeaders === true,
      include_footers: input.includeFooters === true,
      include_footnotes: input.includeFootnotes === true,
    }),
    sanitize: identityResult,
  },
  'docs.documents.export_pdf': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_EXPORT_DOCUMENT_AS_PDF',
    arguments: (input) => ({
      file_id: requiredString(input.documentId, 'documentId', 1_000),
      filename: optionalString(input.filename, 'filename', 240),
    }),
    sanitize: projectExportArtifact,
  },
  'docs.documents.create': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_CREATE_DOCUMENT',
    arguments: (input) => ({
      title: requiredString(input.title, 'title', 2_000),
      text: optionalContentString(input.text, 'text', 100_000),
    }),
    sanitize: projectCreatedArtifact,
  },
  'docs.documents.create_markdown': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN',
    arguments: (input) => ({
      title: requiredString(input.title, 'title', 2_000),
      markdown_text: requiredContentString(input.markdown, 'markdown', 100_000),
    }),
    sanitize: projectCreatedArtifact,
  },
  'docs.documents.insert_text': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_INSERT_TEXT_ACTION',
    arguments: (input) => ({
      document_id: requiredString(input.documentId, 'documentId', 1_000),
      text_to_insert: requiredContentString(input.text, 'text', 100_000),
      append_to_end: input.appendToEnd === true,
      insertion_index: optionalInteger(input.insertionIndex, 1, 10_000_000),
      tab_id: optionalString(input.tabId, 'tabId', 1_000),
    }),
    sanitize: identityResult,
  },
  'docs.documents.update_markdown': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN',
    arguments: (input) => ({
      id: requiredString(input.documentId, 'documentId', 1_000),
      markdown: requiredContentString(input.markdown, 'markdown', 100_000),
      tab_id: optionalString(input.tabId, 'tabId', 1_000),
    }),
    sanitize: identityResult,
  },
  'docs.documents.update_section_markdown': {
    toolkit: 'googledocs',
    tool: 'GOOGLEDOCS_UPDATE_DOCUMENT_SECTION_MARKDOWN',
    arguments: (input) => ({
      document_id: requiredString(input.documentId, 'documentId', 1_000),
      markdown_text: requiredContentString(input.markdown, 'markdown', 100_000),
      start_index: optionalInteger(input.startIndex, 1, 10_000_000),
      end_index: optionalInteger(input.endIndex, 2, 10_000_001),
      tab_id: optionalString(input.tabId, 'tabId', 1_000),
    }),
    sanitize: identityResult,
  },
  'slides.presentations.get': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_PRESENTATIONS_GET',
    arguments: (input) => ({
      presentationId: requiredString(input.presentationId, 'presentationId', 1_000),
      fields: 'presentationId,title,locale,revisionId,pageSize,slides(objectId,pageType,pageElements(objectId,title,description,shape(shapeType,text)))',
    }),
    sanitize: projectPresentation,
  },
  'slides.pages.get': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_PRESENTATIONS_PAGES_GET',
    arguments: (input) => ({
      presentationId: requiredString(input.presentationId, 'presentationId', 1_000),
      pageObjectId: requiredString(input.pageObjectId, 'pageObjectId', 1_000),
    }),
    sanitize: projectPresentationPage,
  },
  'slides.pages.thumbnail': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_GET_PAGE_THUMBNAIL2',
    arguments: (input) => ({
      presentationId: requiredString(input.presentationId, 'presentationId', 1_000),
      pageObjectId: requiredString(input.pageObjectId, 'pageObjectId', 1_000),
      'thumbnailProperties.mimeType': 'PNG',
      'thumbnailProperties.thumbnailSize': optionalEnum(input.size, 'size', [
        'SMALL', 'MEDIUM', 'LARGE',
      ]) ?? 'MEDIUM',
    }),
    sanitize: projectExportArtifact,
  },
  'slides.presentations.create': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_CREATE_PRESENTATION',
    arguments: (input) => ({
      title: requiredString(input.title, 'title', 2_000),
      locale: optionalString(input.locale, 'locale', 35),
    }),
    sanitize: projectCreatedArtifact,
  },
  'slides.presentations.create_markdown': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_CREATE_SLIDES_MARKDOWN',
    arguments: (input) => ({
      title: requiredString(input.title, 'title', 2_000),
      markdown_text: requiredContentString(input.markdown, 'markdown', 100_000),
    }),
    sanitize: projectCreatedArtifact,
  },
  'slides.presentations.copy_template': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_PRESENTATIONS_COPY_FROM_TEMPLATE',
    arguments: (input) => ({
      template_presentation_id: requiredString(
        input.templatePresentationId, 'templatePresentationId', 1_000,
      ),
      new_title: requiredString(input.title, 'title', 2_000),
      parent_folder_id: optionalString(input.parentFolderId, 'parentFolderId', 1_000),
    }),
    sanitize: projectCreatedArtifact,
  },
  'slides.presentations.batch_update': {
    toolkit: 'googleslides',
    tool: 'GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE',
    arguments: (input) => ({
      presentationId: requiredString(input.presentationId, 'presentationId', 1_000),
      requests: slidesRequests(input.operations),
      writeControl: input.requiredRevisionId === undefined ? undefined : {
        requiredRevisionId: requiredString(
          input.requiredRevisionId, 'requiredRevisionId', 1_000,
        ),
      },
    }),
    sanitize: identityResult,
  },
  'search_console.sites.get': {
    toolkit: 'google_search_console',
    tool: 'GOOGLE_SEARCH_CONSOLE_GET_SITE',
    arguments: (input) => ({
      site_url: requiredString(input.siteUrl, 'siteUrl', 2_000),
    }),
    sanitize: identityResult,
  },
  'search_console.sitemaps.list': {
    toolkit: 'google_search_console',
    tool: 'GOOGLE_SEARCH_CONSOLE_LIST_SITEMAPS',
    arguments: (input) => ({
      site_url: requiredString(input.siteUrl, 'siteUrl', 2_000),
      sitemap_index: optionalString(input.sitemapIndex, 'sitemapIndex', 2_000),
    }),
    sanitize: identityResult,
  },
  'search_console.sitemaps.get': {
    toolkit: 'google_search_console',
    tool: 'GOOGLE_SEARCH_CONSOLE_GET_SITEMAP',
    arguments: (input) => ({
      site_url: requiredString(input.siteUrl, 'siteUrl', 2_000),
      feedpath: requiredString(input.feedpath, 'feedpath', 2_000),
    }),
    sanitize: identityResult,
  },
  'search_console.urls.inspect': {
    toolkit: 'google_search_console',
    tool: 'GOOGLE_SEARCH_CONSOLE_INSPECT_URL',
    arguments: (input) => ({
      site_url: requiredString(input.siteUrl, 'siteUrl', 2_000),
      inspection_url: requiredString(input.inspectionUrl, 'inspectionUrl', 2_000),
      language_code: optionalString(input.languageCode, 'languageCode', 35),
    }),
    sanitize: identityResult,
  },
  'search_console.analytics.query': {
    toolkit: 'google_search_console',
    tool: 'GOOGLE_SEARCH_CONSOLE_SEARCH_ANALYTICS_QUERY',
    arguments: (input) => ({
      site_url: requiredString(input.siteUrl, 'siteUrl', 2_000),
      start_date: requiredString(input.startDate, 'startDate', 10),
      end_date: requiredString(input.endDate, 'endDate', 10),
      dimensions: optionalStringArray(input.dimensions, 'dimensions', 5, 32),
      search_type: optionalEnum(input.searchType, 'searchType', [
        'web', 'image', 'video', 'news', 'discover', 'googleNews',
      ]) ?? 'web',
      data_state: optionalEnum(input.dataState, 'dataState', ['final', 'all']) ?? 'final',
      row_limit: boundedInteger(input.rowLimit, 1, 1_000, 100),
      start_row: boundedInteger(input.startRow, 0, 25_000, 0),
    }),
    sanitize: identityResult,
  },
  'analytics.properties.get': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_GET_PROPERTY',
    arguments: (input) => ({
      name: requiredString(input.property, 'property', 1_000),
    }),
    sanitize: identityResult,
  },
  'analytics.metadata.get': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_GET_METADATA',
    arguments: (input) => ({
      name: `${requiredString(input.property, 'property', 1_000)}/metadata`,
    }),
    sanitize: identityResult,
  },
  'analytics.quotas.get': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_GET_PROPERTY_QUOTAS_SNAPSHOT',
    arguments: (input) => ({
      property: requiredString(input.property, 'property', 1_000),
    }),
    sanitize: identityResult,
  },
  'analytics.reports.run': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_RUN_REPORT',
    arguments: (input) => ({
      property: requiredString(input.property, 'property', 1_000),
      dateRanges: [analyticsDateRange(input)],
      dimensions: analyticsNamedFields(input.dimensions, 'dimensions', 9),
      metrics: analyticsNamedFields(input.metrics, 'metrics', 10, true),
      limit: boundedInteger(input.limit, 1, 1_000, 100),
      offset: boundedInteger(input.offset, 0, 100_000, 0),
      keepEmptyRows: input.keepEmptyRows === true,
      returnPropertyQuota: input.returnPropertyQuota === true,
    }),
    sanitize: identityResult,
  },
  'analytics.reports.realtime': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_RUN_REALTIME_REPORT',
    arguments: (input) => ({
      property: requiredString(input.property, 'property', 1_000),
      dimensions: analyticsNamedFields(input.dimensions, 'dimensions', 4),
      metrics: analyticsNamedFields(input.metrics, 'metrics', 4, true),
      limit: boundedInteger(input.limit, 1, 1_000, 100),
      returnPropertyQuota: input.returnPropertyQuota === true,
    }),
    sanitize: identityResult,
  },
  'analytics.reports.pivot': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_RUN_PIVOT_REPORT',
    arguments: (input) => analyticsPivotArguments(input),
    sanitize: identityResult,
  },
  'analytics.reports.funnel': {
    toolkit: 'google_analytics',
    tool: 'GOOGLE_ANALYTICS_RUN_FUNNEL_REPORT',
    arguments: (input) => analyticsFunnelArguments(input),
    sanitize: identityResult,
  },
  'hubspot.account.get': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_GET_ACCOUNT_INFO',
    arguments: () => ({}),
    sanitize: projectHubSpotAccount,
  },
  'hubspot.objects.search': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_SEARCH_CRM_OBJECTS_BY_CRITERIA',
    arguments: hubSpotSearchArguments,
    sanitize: (data, input) => projectHubSpotPage(
      data,
      hubSpotObjectType(input.objectType),
      input.properties,
    ),
  },
  'hubspot.objects.get': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_READ_CRM_OBJECT_BY_ID',
    arguments: (input) => {
      const objectType = hubSpotObjectType(input.objectType);
      return {
        objectType,
        objectId: requiredString(input.objectId, 'objectId', 256),
        archived: false,
        properties: hubSpotReadProperties(objectType, input.properties),
        associations: hubSpotAssociationObjectTypes(input.associations, 'associations'),
      };
    },
    sanitize: (data, input) => projectHubSpotRecord(
      data,
      hubSpotObjectType(input.objectType),
      input.properties,
    ),
  },
  'hubspot.owners.list': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_RETRIEVE_PAGE_OF_CRM_OWNERS',
    arguments: (input) => ({
      email: optionalString(input.email, 'email', 320),
      after: optionalString(input.after, 'after', 256),
      limit: boundedInteger(input.limit, 1, 100, 100),
      archived: false,
    }),
    sanitize: projectHubSpotOwners,
  },
  'hubspot.pipelines.list': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_RETRIEVE_ALL_PIPELINES_FOR_SPECIFIED_OBJECT_TYPE',
    arguments: (input) => ({
      objectType: requiredHubSpotPipelineType(input.objectType),
    }),
    sanitize: projectHubSpotPipelines,
  },
  'hubspot.associations.list': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_LIST_OBJECT_ASSOCIATIONS',
    arguments: (input) => ({
      objectType: requiredHubSpotAssociationType(input.objectType, 'objectType'),
      objectId: requiredString(input.objectId, 'objectId', 256),
      toObjectType: requiredHubSpotAssociationType(input.toObjectType, 'toObjectType'),
      after: optionalString(input.after, 'after', 256),
      limit: boundedInteger(input.limit, 1, 500, 100),
    }),
    sanitize: projectHubSpotAssociations,
  },
  'hubspot.association_types.list': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_LIST_ASSOCIATION_TYPES',
    arguments: (input) => ({
      fromObjectType: requiredHubSpotAssociationType(input.fromObjectType, 'fromObjectType'),
      toObjectType: requiredHubSpotAssociationType(input.toObjectType, 'toObjectType'),
    }),
    sanitize: projectHubSpotAssociationTypes,
  },
  'hubspot.contacts.create': hubSpotCreateCapability('contacts', {
    email: 'email', firstName: 'firstname', lastName: 'lastname', phone: 'phone',
    mobilePhone: 'mobilephone', jobTitle: 'jobtitle', companyName: 'company',
    website: 'website', lifecycleStage: 'lifecyclestage', leadStatus: 'hs_lead_status',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.contacts.update': hubSpotUpdateCapability('contacts', {
    email: 'email', firstName: 'firstname', lastName: 'lastname', phone: 'phone',
    mobilePhone: 'mobilephone', jobTitle: 'jobtitle', companyName: 'company',
    website: 'website', lifecycleStage: 'lifecyclestage', leadStatus: 'hs_lead_status',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.companies.create': hubSpotCreateCapability('companies', {
    name: 'name', domain: 'domain', phone: 'phone', city: 'city', state: 'state',
    country: 'country', industry: 'industry', employeeCount: 'numberofemployees',
    annualRevenue: 'annualrevenue', lifecycleStage: 'lifecyclestage',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.companies.update': hubSpotUpdateCapability('companies', {
    name: 'name', domain: 'domain', phone: 'phone', city: 'city', state: 'state',
    country: 'country', industry: 'industry', employeeCount: 'numberofemployees',
    annualRevenue: 'annualrevenue', lifecycleStage: 'lifecyclestage',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.deals.create': hubSpotCreateCapability('deals', {
    name: 'dealname', amount: 'amount', stageId: 'dealstage', pipelineId: 'pipeline',
    closeDate: 'closedate', dealType: 'dealtype', description: 'description',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.deals.update': hubSpotUpdateCapability('deals', {
    name: 'dealname', amount: 'amount', stageId: 'dealstage', pipelineId: 'pipeline',
    closeDate: 'closedate', dealType: 'dealtype', description: 'description',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.tickets.create': hubSpotCreateCapability('tickets', {
    subject: 'subject', content: 'content', pipelineId: 'hs_pipeline',
    stageId: 'hs_pipeline_stage', priority: 'hs_ticket_priority',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.tickets.update': hubSpotUpdateCapability('tickets', {
    subject: 'subject', content: 'content', pipelineId: 'hs_pipeline',
    stageId: 'hs_pipeline_stage', priority: 'hs_ticket_priority',
    ownerId: 'hubspot_owner_id',
  }),
  'hubspot.notes.create': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_CREATE_NOTE',
    arguments: (input) => ({
      hs_note_body: requiredContentString(input.body, 'body', 65_536),
      hs_timestamp: requiredString(input.timestamp, 'timestamp', 128),
      hubspot_owner_id: optionalString(input.ownerId, 'ownerId', 256),
    }),
    sanitize: (data) => projectHubSpotRecord(data, 'notes'),
  },
  'hubspot.tasks.create': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_CREATE_TASK',
    arguments: (input) => ({
      hs_task_subject: requiredString(input.subject, 'subject', 2_000),
      hs_task_body: optionalContentString(input.body, 'body', 65_536),
      hs_timestamp: requiredString(input.dueAt, 'dueAt', 128),
      hs_task_type: optionalEnum(input.type, 'type', ['CALL', 'EMAIL', 'TODO']) ?? 'TODO',
      hs_task_status: optionalEnum(input.status, 'status', ['NOT_STARTED', 'COMPLETED']) ?? 'NOT_STARTED',
      hs_task_priority: optionalEnum(input.priority, 'priority', ['LOW', 'MEDIUM', 'HIGH', 'NONE']) ?? 'NONE',
      hubspot_owner_id: optionalString(input.ownerId, 'ownerId', 256),
    }),
    sanitize: (data) => projectHubSpotRecord(data, 'tasks'),
  },
  'hubspot.meetings.create': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_CREATE_MEETING',
    arguments: (input) => ({
      hs_timestamp: requiredString(input.startsAt, 'startsAt', 128),
      hs_meeting_title: requiredString(input.title, 'title', 2_000),
      hs_meeting_body: optionalContentString(input.body, 'body', 65_536),
      hs_meeting_start_time: requiredString(input.startsAt, 'startsAt', 128),
      hs_meeting_end_time: optionalString(input.endsAt, 'endsAt', 128),
      hs_meeting_outcome: optionalEnum(input.outcome, 'outcome', [
        'SCHEDULED', 'COMPLETED', 'RESCHEDULED', 'NO_SHOW', 'CANCELED',
      ]) ?? 'SCHEDULED',
      hs_meeting_location: optionalString(input.location, 'location', 2_000),
      hubspot_owner_id: optionalString(input.ownerId, 'ownerId', 256),
    }),
    sanitize: (data) => projectHubSpotRecord(data, 'meetings'),
  },
  'hubspot.associations.create': {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_CREATE_OBJECT_ASSOCIATION',
    arguments: (input) => ({
      objectType: requiredHubSpotAssociationType(input.objectType, 'objectType'),
      objectId: requiredString(input.objectId, 'objectId', 256),
      toObjectType: requiredHubSpotAssociationType(input.toObjectType, 'toObjectType'),
      toObjectId: requiredString(input.toObjectId, 'toObjectId', 256),
      labels: [{
        associationCategory: requiredHubSpotAssociationCategory(input.associationCategory),
        associationTypeId: boundedInteger(input.associationTypeId, 1, 2_147_483_647, 1),
      }],
    }),
    sanitize: projectHubSpotAssociations,
  },
  'gong.workspaces.list': {
    toolkit: 'gong',
    tool: 'GONG_LIST_ALL_COMPANY_WORKSPACES_V2_WORKSPACES',
    arguments: () => ({}),
    sanitize: (data, input) => projectGongWorkspaces(
      data,
      requiredString(input.workspaceId, 'workspaceId', 256),
      requiredString(input.workspaceHandle, 'workspaceHandle', 128),
    ),
  },
  'gong.users.list': {
    toolkit: 'gong',
    tool: 'GONG_LIST_ALL_USERS_V2_USERS',
    arguments: (input) => ({
      cursor: optionalString(input.cursor, 'cursor', 2_000),
      includeAvatars: false,
    }),
    sanitize: projectGongUsers,
  },
  'gong.calls.list': {
    toolkit: 'gong',
    tool: 'GONG_RETRIEVE_CALL_DATA_BY_DATE_RANGE_V2_CALLS',
    arguments: (input) => ({
      workspaceId: requiredString(input.workspaceId, 'workspaceId', 256),
      fromDateTime: requiredString(input.fromDateTime, 'fromDateTime', 128),
      toDateTime: requiredString(input.toDateTime, 'toDateTime', 128),
      cursor: optionalString(input.cursor, 'cursor', 2_000),
    }),
    sanitize: (data, input) => projectGongCalls(
      data, requiredString(input.workspaceId, 'workspaceId', 256), false,
    ),
  },
  'gong.calls.get': {
    toolkit: 'gong',
    tool: 'GONG_GET_CALL_BY_ID',
    arguments: (input) => ({
      call_id: requiredGongId(input.callId, 'callId'),
    }),
    sanitize: (data, input) => projectGongCall(
      data, requiredString(input.workspaceId, 'workspaceId', 256), true,
    ),
  },
  'gong.transcripts.get': {
    toolkit: 'gong',
    tool: 'GONG_GET_CALL_TRANSCRIPT',
    arguments: (input) => ({
      cursor: optionalString(input.cursor, 'cursor', 2_000),
      filter: {
        callIds: [requiredGongId(input.callId, 'callId')],
        workspaceId: requiredString(input.workspaceId, 'workspaceId', 256),
      },
    }),
    sanitize: projectGongTranscript,
  },
  'gong.interactions.stats': {
    toolkit: 'gong',
    tool: 'GONG_GET_INTERACTION_STATISTICS',
    arguments: (input) => ({
      cursor: optionalString(input.cursor, 'cursor', 2_000),
      filter: {
        fromDate: requiredString(input.fromDate, 'fromDate', 10),
        toDate: requiredString(input.toDate, 'toDate', 10),
        userIds: optionalGongIds(input.userIds, 'userIds', 100),
      },
    }),
    sanitize: projectGongMetricPage,
  },
  'gong.coaching.metrics': {
    toolkit: 'gong',
    tool: 'GONG_LIST_ALL_COACHING_METRICS_V2_COACHING',
    arguments: (input) => ({
      workspace__id: requiredString(input.workspaceId, 'workspaceId', 256),
      manager__id: requiredGongId(input.managerId, 'managerId'),
      from: requiredString(input.fromDateTime, 'fromDateTime', 128),
      to: requiredString(input.toDateTime, 'toDateTime', 128),
    }),
    sanitize: projectGongMetricPage,
  },
  'gong.scorecards.list': {
    toolkit: 'gong',
    tool: 'GONG_LIST_SCORECARDS',
    arguments: () => ({}),
    sanitize: projectGongMetricPage,
  },
  'gong.scorecards.activity': {
    toolkit: 'gong',
    tool: 'GONG_CREATE_ACTIVITY_SCORECARDS_REPORT',
    arguments: (input) => ({
      cursor: optionalString(input.cursor, 'cursor', 2_000),
      filter__callFromDate: requiredString(input.callFromDate, 'callFromDate', 10),
      filter__callToDate: requiredString(input.callToDate, 'callToDate', 10),
      filter__reviewMethod: optionalEnum(input.reviewMethod, 'reviewMethod', [
        'AUTOMATIC', 'BOTH', 'MANUAL',
      ]) ?? 'BOTH',
      filter__scorecardIds: optionalGongIds(input.scorecardIds, 'scorecardIds', 50),
      filter__reviewedUserIds: optionalGongIds(
        input.reviewedUserIds, 'reviewedUserIds', 50,
      ),
    }),
    sanitize: projectGongMetricPage,
  },
  'gong.tasks.list': {
    toolkit: 'gong',
    tool: 'GONG_LIST_TASKS',
    arguments: (input) => ({
      cursor: optionalString(input.cursor, 'cursor', 2_000),
      filter: {
        workspaceId: requiredString(input.workspaceId, 'workspaceId', 256),
        userId: requiredGongId(input.userId, 'userId'),
        status: requiredEnumArray(input.status, 'status', ['OPEN', 'DONE', 'DISMISSED'], 3),
        taskAction: requiredEnumArray(input.actions, 'actions', [
          'CALL', 'EMAIL', 'LINKEDIN_MESSAGE', 'LINKEDIN_CONNECT',
          'LINKEDIN_INTERACT', 'CUSTOM',
        ], 6),
        types: optionalEnumArray(input.types, 'types', ['FLOW', 'ONE_OFF'], 2) ?? [],
      },
    }),
    sanitize: projectGongMetricPage,
  },
  'gong.trackers.list': {
    toolkit: 'gong',
    tool: 'GONG_RETRIEVE_TRACKER_DETAILS_V2_SETTINGS_TRACKERS',
    arguments: (input) => ({
      workspaceId: requiredString(input.workspaceId, 'workspaceId', 256),
    }),
    sanitize: projectGongMetricPage,
  },
  'gong.call_outcomes.list': {
    toolkit: 'gong',
    tool: 'GONG_LIST_CALL_OUTCOMES',
    arguments: () => ({}),
    sanitize: projectGongMetricPage,
  },
  'ads.customers.get': googleAdsReportCapability('customer'),
  'ads.campaigns.get': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_GET_CAMPAIGN_BY_ID',
    arguments: (input) => ({
      id: requiredGoogleAdsId(input.campaignId, 'campaignId'),
      customer_id: requiredGoogleAdsId(input.customerId, 'customerId'),
    }),
    sanitize: projectGoogleAdsResult,
  },
  'ads.campaigns.report': googleAdsReportCapability('campaign'),
  'ads.ad_groups.report': googleAdsReportCapability('ad_group'),
  'ads.ads.report': googleAdsReportCapability('ad_group_ad'),
  'ads.keywords.report': googleAdsReportCapability('keyword_view'),
  'ads.budgets.report': googleAdsReportCapability('campaign_budget'),
  'ads.campaigns.create_paused': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_CAMPAIGNS',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      const start = optionalString(input.startDate, 'startDate', 10);
      const end = optionalString(input.endDate, 'endDate', 10);
      return googleAdsMutationArguments(customerId, [{
        operation_type: 'create',
        create: {
          name: requiredString(input.name, 'name', 128),
          status: 'paused',
          advertising_channel_type: 'search',
          campaign_budget: googleAdsResourceName(
            customerId, 'campaignBudgets', input.campaignBudgetId, 'campaignBudgetId',
          ),
          manual_cpc: {},
          contains_eu_political_advertising: input.containsEuPoliticalAdvertising === true
            ? 'CONTAINS_EU_POLITICAL_ADVERTISING'
            : 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
          ...(start ? { start_date_time: `${start} 00:00:00` } : {}),
          ...(end ? { end_date_time: `${end} 23:59:59` } : {}),
        },
      }], context);
    },
    sanitize: projectGoogleAdsMutation,
  },
  'ads.campaigns.rename': googleAdsCampaignUpdate('name'),
  'ads.campaigns.pause': googleAdsCampaignUpdate('status', 'paused'),
  'ads.campaigns.enable': googleAdsCampaignUpdate('status', 'enabled'),
  'ads.budgets.create': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS',
    arguments: (input, context) => {
      requiredCurrencyCode(input.currencyCode);
      return googleAdsMutationArguments(
        requiredGoogleAdsId(input.customerId, 'customerId'),
        [{ create: {
          name: requiredString(input.name, 'name', 128),
          amount_micros: requiredGoogleAdsAmount(input.amountMicros),
          delivery_method: 'STANDARD',
          period: 'DAILY',
          explicitly_shared: false,
        } }],
        context,
      );
    },
    sanitize: projectGoogleAdsMutation,
  },
  'ads.budgets.update_amount': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS',
    arguments: (input, context) => {
      requiredCurrencyCode(input.currencyCode);
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      return googleAdsMutationArguments(customerId, [{
        update: {
          resource_name: googleAdsResourceName(
            customerId, 'campaignBudgets', input.campaignBudgetId, 'campaignBudgetId',
          ),
          amount_micros: requiredGoogleAdsAmount(input.amountMicros),
        },
        update_mask: 'amount_micros',
      }], context);
    },
    sanitize: projectGoogleAdsMutation,
  },
  'ads.ad_groups.create_paused': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_AD_GROUPS',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      return googleAdsMutationArguments(customerId, [{ create: {
        name: requiredString(input.name, 'name', 128),
        status: 'PAUSED',
        type: 'SEARCH_STANDARD',
        campaign: googleAdsResourceName(
          customerId, 'campaigns', input.campaignId, 'campaignId',
        ),
      } }], context);
    },
    sanitize: projectGoogleAdsMutation,
  },
  'ads.ad_groups.rename': googleAdsAdGroupUpdate('name'),
  'ads.ad_groups.pause': googleAdsAdGroupUpdate('status', 'PAUSED'),
  'ads.ad_groups.enable': googleAdsAdGroupUpdate('status', 'ENABLED'),
  'ads.keywords.create_paused': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_AD_GROUP_CRITERIA',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      return googleAdsMutationArguments(customerId, [{ create: {
        ad_group: googleAdsResourceName(
          customerId, 'adGroups', input.adGroupId, 'adGroupId',
        ),
        status: 'PAUSED',
        negative: input.negative === true,
        keyword: {
          text: requiredString(input.text, 'text', 80),
          match_type: requiredEnum(input.matchType, 'matchType', ['EXACT', 'PHRASE', 'BROAD']),
        },
        ...(input.cpcBidMicros === undefined
          ? {}
          : { cpc_bid_micros: requiredGoogleAdsAmount(input.cpcBidMicros) }),
      } }], context);
    },
    sanitize: projectGoogleAdsMutation,
  },
  'ads.keywords.pause': googleAdsKeywordUpdate('PAUSED'),
  'ads.keywords.enable': googleAdsKeywordUpdate('ENABLED'),
  'ads.ads.create_paused': {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_AD_GROUP_ADS',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      return googleAdsMutationArguments(customerId, [{ create: {
        ad_group: googleAdsResourceName(
          customerId, 'adGroups', input.adGroupId, 'adGroupId',
        ),
        status: 'PAUSED',
        ad: {
          final_urls: requiredUrlArray(input.finalUrls, 'finalUrls', 3),
          responsive_search_ad: {
            headlines: googleAdsTextAssets(input.headlines, 'headlines', 15, 30),
            descriptions: googleAdsTextAssets(input.descriptions, 'descriptions', 4, 90),
          },
        },
      } }], context);
    },
    sanitize: projectGoogleAdsMutation,
  },
  'ads.ads.pause': googleAdsAdUpdate('PAUSED'),
  'ads.ads.enable': googleAdsAdUpdate('ENABLED'),
  'youtube.channels.get': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_CHANNELS',
    arguments: (input) => ({
      id: requiredString(input.channelId, 'channelId', 128),
      part: 'id,snippet,statistics,contentDetails,status',
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.activities.list': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_GET_CHANNEL_ACTIVITIES',
    arguments: (input) => ({
      channelId: requiredString(input.channelId, 'channelId', 128),
      part: 'id,snippet,contentDetails',
      maxResults: boundedInteger(input.maxResults, 1, 50, 25),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
      publishedAfter: optionalString(input.publishedAfter, 'publishedAfter', 128),
      publishedBefore: optionalString(input.publishedBefore, 'publishedBefore', 128),
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.videos.list': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_CHANNEL_VIDEOS',
    arguments: (input) => ({
      channelId: requiredString(input.channelId, 'channelId', 128),
      part: 'id,snippet,contentDetails,status,statistics',
      maxResults: boundedInteger(input.maxResults, 1, 50, 25),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.videos.get': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_GET_VIDEO_DETAILS_BATCH',
    arguments: (input) => ({
      id: requiredStringArray(input.videoIds, 'videoIds', 50, 128),
      parts: ['id', 'snippet', 'contentDetails', 'status', 'statistics'],
    }),
    sanitize: (data, input) => projectSelectedYouTubeVideos(
      data, requiredString(input.channelId, 'channelId', 128),
    ),
  },
  'youtube.captions.list': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_CAPTION_TRACK',
    arguments: (input) => ({
      video_id: requiredString(input.videoId, 'videoId', 128),
      part: 'id,snippet',
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.comments.list_replies': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_COMMENTS',
    arguments: (input) => ({
      parentId: requiredString(input.parentId, 'parentId', 128),
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.playlists.list': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_USER_PLAYLISTS',
    arguments: (input) => ({
      part: 'id,snippet,contentDetails,status',
      maxResults: boundedInteger(input.maxResults, 1, 50, 25),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
    }),
    sanitize: (data, input) => projectSelectedYouTubePlaylists(
      data, requiredString(input.channelId, 'channelId', 128),
    ),
  },
  'youtube.playlist_items.list': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_PLAYLIST_ITEMS',
    arguments: (input) => ({
      playlistId: requiredString(input.playlistId, 'playlistId', 128),
      part: 'id,snippet,contentDetails,status',
      maxResults: boundedInteger(input.maxResults, 1, 50, 25),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.search.public': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_SEARCH_YOU_TUBE',
    arguments: (input) => ({
      q: requiredString(input.query, 'query', 500),
      type: optionalEnum(input.type, 'type', ['channel', 'playlist', 'video']) ?? 'video',
      order: optionalEnum(input.order, 'order', [
        'date', 'rating', 'relevance', 'title', 'videoCount', 'viewCount',
      ]) ?? 'relevance',
      maxResults: boundedInteger(input.maxResults, 1, 25, 10),
      pageToken: optionalString(input.pageToken, 'pageToken', 2_000),
      publishedAfter: optionalString(input.publishedAfter, 'publishedAfter', 128),
      publishedBefore: optionalString(input.publishedBefore, 'publishedBefore', 128),
    }),
    sanitize: projectYouTubeResult,
  },
  'youtube.playlists.create': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_CREATE_PLAYLIST',
    arguments: (input) => ({
      title: requiredContentString(input.title, 'title', 100),
      description: optionalContentString(input.description, 'description', 5_000),
      privacyStatus: requiredEnum(input.privacyStatus, 'privacyStatus', [
        'private', 'unlisted', 'public',
      ]),
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.playlists.update': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_UPDATE_PLAYLIST',
    arguments: (input) => ({
      id: requiredString(input.playlistId, 'playlistId', 128),
      snippet: {
        title: requiredContentString(input.title, 'title', 100),
        description: optionalContentString(input.description, 'description', 5_000),
      },
      status: { privacyStatus: requiredEnum(input.privacyStatus, 'privacyStatus', [
        'private', 'unlisted', 'public',
      ]) },
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.playlist_items.add': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_ADD_VIDEO_TO_PLAYLIST',
    arguments: (input) => ({
      videoId: requiredString(input.videoId, 'videoId', 128),
      playlistId: requiredString(input.playlistId, 'playlistId', 128),
      position: input.position === undefined
        ? undefined
        : boundedInteger(input.position, 0, 5_000, 0),
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.comments.create': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_POST_COMMENT',
    arguments: (input) => ({
      videoId: requiredString(input.videoId, 'videoId', 128),
      channelId: requiredString(input.channelId, 'channelId', 128),
      textOriginal: requiredContentString(input.text, 'text', 10_000),
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.comments.reply': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_CREATE_COMMENT_REPLY',
    arguments: (input) => ({
      parentId: requiredString(input.parentId, 'parentId', 128),
      textOriginal: requiredContentString(input.text, 'text', 10_000),
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.videos.upload': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_UPLOAD_VIDEO',
    arguments: (input) => ({
      title: requiredContentString(input.title, 'title', 100),
      description: optionalContentString(input.description, 'description', 5_000),
      categoryId: optionalString(input.categoryId, 'categoryId', 3) ?? '22',
      privacyStatus: requiredEnum(input.privacyStatus, 'privacyStatus', [
        'private', 'unlisted', 'public',
      ]),
      tags: optionalStringArray(input.tags, 'tags', 30, 500) ?? [],
      videoFilePath: requiredStagedComposioFile(input[MANAGED_ARTIFACT_ARGUMENT]),
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.videos.update': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_UPDATE_VIDEO',
    arguments: (input) => ({
      video_id: requiredString(input.videoId, 'videoId', 128),
      title: optionalContentString(input.title, 'title', 100),
      description: optionalContentString(input.description, 'description', 5_000),
      category_id: optionalString(input.categoryId, 'categoryId', 3),
      privacy_status: optionalEnum(input.privacyStatus, 'privacyStatus', [
        'private', 'unlisted', 'public',
      ]),
      tags: optionalStringArray(input.tags, 'tags', 30, 500),
    }),
    sanitize: projectYouTubeMutation,
  },
  'youtube.thumbnails.set': {
    toolkit: 'youtube',
    tool: 'YOUTUBE_UPDATE_THUMBNAIL',
    arguments: (input) => ({
      videoId: requiredString(input.videoId, 'videoId', 128),
      thumbnailUrl: requiredPublicHttpsUrl(input.thumbnailUrl, 'thumbnailUrl'),
    }),
    sanitize: projectYouTubeMutation,
  },
  'notion.content.search': {
    toolkit: 'notion',
    tool: 'NOTION_FETCH_DATA',
    arguments: (input) => ({
      query: optionalString(input.query, 'query', 2_000),
      fetch_type: optionalEnum(input.type, 'type', ['all', 'pages', 'databases']) ?? 'all',
      page_size: boundedInteger(input.pageSize, 1, 100, 25),
      start_cursor: optionalString(input.startCursor, 'startCursor', 2_000),
    }),
    sanitize: projectNotionSearch,
  },
  'notion.pages.get': {
    toolkit: 'notion',
    tool: 'NOTION_RETRIEVE_PAGE',
    arguments: (input) => ({
      page_id: requiredString(input.pageId, 'pageId', 1_000),
    }),
    sanitize: identityResult,
  },
  'notion.pages.markdown': {
    toolkit: 'notion',
    tool: 'NOTION_GET_PAGE_MARKDOWN',
    arguments: (input) => ({
      page_id: requiredString(input.pageId, 'pageId', 1_000),
      include_transcript: input.includeTranscript === true,
    }),
    sanitize: identityResult,
  },
  'notion.databases.get': {
    toolkit: 'notion',
    tool: 'NOTION_FETCH_DATABASE',
    arguments: (input) => ({
      database_id: requiredString(input.databaseId, 'databaseId', 1_000),
    }),
    sanitize: identityResult,
  },
  'notion.databases.query': {
    toolkit: 'notion',
    tool: 'NOTION_QUERY_DATABASE',
    arguments: (input) => ({
      database_id: requiredString(input.databaseId, 'databaseId', 1_000),
      sorts: notionSorts(input.sorts),
      page_size: boundedInteger(input.pageSize, 1, 100, 50),
      start_cursor: optionalString(input.startCursor, 'startCursor', 2_000),
    }),
    sanitize: identityResult,
  },
  'notion.data_sources.query': {
    toolkit: 'notion',
    tool: 'NOTION_QUERY_DATA_SOURCE',
    arguments: (input) => ({
      data_source_id: requiredString(input.dataSourceId, 'dataSourceId', 1_000),
      page_size: boundedInteger(input.pageSize, 1, 100, 50),
      start_cursor: optionalString(input.startCursor, 'startCursor', 2_000),
      filter_properties: optionalStringArray(input.propertyIds, 'propertyIds', 100, 1_000),
    }),
    sanitize: identityResult,
  },
  'notion.pages.create': {
    toolkit: 'notion',
    tool: 'NOTION_CREATE_NOTION_PAGE',
    arguments: (input) => ({
      parent_id: requiredString(input.parentId, 'parentId', 1_000),
      title: requiredString(input.title, 'title', 2_000),
      markdown: optionalContentString(input.markdown, 'markdown', 100_000),
    }),
    sanitize: projectCreatedArtifact,
  },
  'notion.pages.update_properties': {
    toolkit: 'notion',
    tool: 'NOTION_UPDATE_ROW_DATABASE',
    arguments: (input) => ({
      row_id: requiredString(input.pageId, 'pageId', 1_000),
      delete_row: false,
      properties: notionProperties(input.properties),
    }),
    sanitize: projectCreatedArtifact,
  },
  'notion.pages.append_blocks': {
    toolkit: 'notion',
    tool: 'NOTION_ADD_MULTIPLE_PAGE_CONTENT',
    arguments: (input) => ({
      parent_block_id: requiredString(input.parentBlockId, 'parentBlockId', 1_000),
      after: optionalString(input.afterBlockId, 'afterBlockId', 1_000),
      content_blocks: notionContentBlocks(input.blocks),
    }),
    sanitize: identityResult,
  },
};

const manifestCapabilities = new WeakMap<ComposioManifest, Readonly<Record<string, ComposioCapability>>>();

/**
 * A capability's Composio call: one written here, or one compiled from its
 * toolkit's manifest, which loads on the toolkit's first use.
 */
async function composioCapability(id: string): Promise<ComposioCapability | undefined> {
  const written = COMPOSIO_CAPABILITIES[id];
  if (written) return written;
  if (id === 'ads.budgets.changes') {
    return (await import('./composio/google-ads-changes.ts')).GOOGLE_ADS_BUDGET_CHANGES;
  }
  if (id.startsWith('ads.promotions.')) {
    return (await import('./composio/google-ads-promotions.ts')).GOOGLE_ADS_PROMOTION_CAPABILITIES[id];
  }
  const toolkit = MANAGED_CONNECTOR_CATALOG.capability(id)?.connectorToolkit;
  const manifest = toolkit ? (await connectorDetail(toolkit)?.load())?.manifest : undefined;
  if (!manifest) return undefined;
  let compiled = manifestCapabilities.get(manifest);
  if (!compiled) {
    compiled = manifestComposioCapabilities([manifest]);
    manifestCapabilities.set(manifest, compiled);
  }
  return compiled[id];
}

/** A write tool a check may dispatch: the service validates the change and applies none. */
interface ComposioCheckTool {
  /** The toolkit version at which a check was measured to change nothing; any other pin sends no check. */
  measuredAt: string;
  /** Whether these arguments make the call a check. */
  sends(arguments_: Record<string, unknown>): boolean;
  /** Whether an accepted answer shows that nothing was applied. */
  appliedNothing(data: Record<string, unknown>): boolean;
}

/**
 * Measured on 2026-12-14 at googleads 20261211_00 (Google Ads API v26): every
 * Google Ads write Chickpea sends passed validate_only and answered with no
 * results, a single mutation as `results: []` and a batch as
 * `mutate_operation_responses: []`.
 */
const GOOGLE_ADS_VALIDATE_ONLY: ComposioCheckTool = {
  measuredAt: '20261211_00',
  sends: (arguments_) => arguments_.validate_only === true && arguments_.partial_failure === false,
  appliedNothing: (data) => {
    const levels = [data, isRecord(data.data) ? data.data : {}];
    const lists = levels.flatMap((level) => GOOGLE_ADS_RESULT_LISTS.map((key) => level[key]));
    // Positive evidence: an empty result list where Google puts one, and no level reporting a result or a failure.
    return lists.some((value) => Array.isArray(value) && value.length === 0) &&
      lists.every((value) => value === undefined || Array.isArray(value) && value.length === 0) &&
      levels.every((level) => [level.successful_count, level.successfulCount].every((count) => count === undefined || count === 0) &&
        !reportsPartialFailure(level.partial_failure_error) && !reportsPartialFailure(level.partialFailureError));
  },
};

/** Where Google Ads lists what a mutation made: one entry per applied operation. */
const GOOGLE_ADS_RESULT_LISTS = ['results', 'mutate_operation_responses', 'mutateOperationResponses'] as const;

/** The write tools a check may dispatch, by Composio tool. A Map, so no inherited property answers for a tool. */
const COMPOSIO_CHECK_TOOLS: ReadonlyMap<string, ComposioCheckTool> = new Map([
  'GOOGLEADS_MUTATE_CAMPAIGNS', 'GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS', 'GOOGLEADS_MUTATE_AD_GROUPS',
  'GOOGLEADS_MUTATE_AD_GROUP_CRITERIA', 'GOOGLEADS_MUTATE_AD_GROUP_ADS', 'GOOGLEADS_BATCH_MUTATE',
].map((tool) => [tool, GOOGLE_ADS_VALIDATE_ONLY]));

const toolkitReadTools = new Map<string, Promise<ReadonlySet<string>>>();

/** The tools of a toolkit's read capabilities that none of its writes dispatches. */
function readToolsOf(toolkit: string): Promise<ReadonlySet<string>> {
  let tools = toolkitReadTools.get(toolkit);
  if (!tools) {
    const loading = Promise.all((MANAGED_CONNECTOR_CATALOG.connector(toolkit)?.capabilities ?? [])
      .map(async ({ id, effect }) => ({ effect, tool: (await composioCapability(id))?.tool })))
      .then((capabilities) => {
        const writes = new Set(capabilities.flatMap(({ effect, tool }) => effect !== 'read' && tool ? [tool] : []));
        return new Set(capabilities.flatMap(({ effect, tool }) => effect === 'read' && tool && !writes.has(tool) ? [tool] : []));
      });
    void loading.catch(() => toolkitReadTools.delete(toolkit));
    toolkitReadTools.set(toolkit, tools = loading);
  }
  return tools;
}

/** Admits one call of a write's check, and returns the check whose answer it must verify; undefined for a read. */
type CheckGate = (tool: string, arguments_: unknown) => ComposioCheckTool | undefined;

/**
 * Every call a write's check makes passes here before it leaves: a read tool
 * of its toolkit, or a COMPOSIO_CHECK_TOOLS call whose arguments make it a
 * check, at the toolkit version it was measured on. Anything else is refused
 * with nothing sent, so a capability that forgets its check, a lookup that
 * reaches a write tool, or a pin no one measured fails closed.
 */
async function checkGate(toolkit: string): Promise<CheckGate> {
  const reads = await readToolsOf(toolkit);
  const version = requireToolkitVersion(toolkit);
  return (tool, arguments_) => {
    if (reads.has(tool)) return undefined;
    const check = COMPOSIO_CHECK_TOOLS.get(tool);
    if (check && check.measuredAt !== version) {
      throw new ManagedProviderRequestError('validation_failed',
        'Chickpea has not confirmed that this service\'s checks change nothing at its current version, so it sent nothing',
        { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false, definiteFailure: true });
    }
    if (check && isRecord(arguments_) && check.sends(arguments_)) return check;
    throw new ManagedProviderRequestError('validation_failed',
      'A practice run only checks this change, and this call would make it, so Chickpea sent nothing',
      { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false, definiteFailure: true });
  };
}

/**
 * A check's answer, unless the service accepted it without showing that
 * nothing applied: then the change may have applied. Only an answer marked
 * failed is a refusal; one that carries an error is checked like any other.
 */
function checkedAnswer<T extends ComposioAnswer>(check: ComposioCheckTool | undefined, answer: T): T {
  if (check && answer.successful !== false && !check.appliedNothing(isRecord(answer.data) ? answer.data : {})) {
    throw new ManagedProviderRequestError('ambiguous',
      'The service answered this check as if it had made the change, so it may have. Read the current state before trying again.',
      { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: true });
  }
  return answer;
}

/** What a single-call write's check answers the Agent with in place of the service's result. */
function checkedResult(toolkit: string, arguments_: Record<string, unknown>): Record<string, unknown> {
  const service = MANAGED_CONNECTOR_CATALOG.connector(toolkit)?.label ?? 'The service';
  const operations = Array.isArray(arguments_.operations) ? arguments_.operations : [];
  const creates = operations.some((operation) => isRecord(operation) && operation.create !== undefined);
  return {
    status: 'checked',
    applied: false,
    operations: operations.length || 1,
    message: `${service} checked ${operations.length > 1 ? 'these changes and would accept them' : 'this change and would accept it'}. ` +
      `Nothing was changed, because this is a practice run.${creates ? ' Nothing was created, so there is no new ID.' : ''}`,
  };
}

/** Every manifest write, and these written here, may have completed when it times out. */
function ambiguousWrite(capability: string): boolean {
  if (AMBIGUOUS_WRITE_CAPABILITIES.has(capability)) return true;
  const header = MANAGED_CONNECTOR_CATALOG.capability(capability);
  return header?.accessLane === 'write' && composioHeader(header.connectorToolkit) !== undefined;
}

const AMBIGUOUS_WRITE_CAPABILITIES = new Set([
  'gmail.drafts.create',
  'gmail.messages.send',
  'calendar.events.create',
  'calendar.events.update',
  'calendar.events.delete',
  'drive.files.create',
  'sheets.spreadsheets.create',
  'sheets.values.update',
  'sheets.values.append',
  'sheets.rows.upsert',
  'sheets.sheets.add',
  'docs.documents.create',
  'docs.documents.create_markdown',
  'docs.documents.insert_text',
  'docs.documents.update_markdown',
  'docs.documents.update_section_markdown',
  'slides.presentations.create',
  'slides.presentations.create_markdown',
  'slides.presentations.copy_template',
  'slides.presentations.batch_update',
  'notion.pages.create',
  'notion.pages.update_properties',
  'notion.pages.append_blocks',
  'hubspot.contacts.create',
  'hubspot.contacts.update',
  'hubspot.companies.create',
  'hubspot.companies.update',
  'hubspot.deals.create',
  'hubspot.deals.update',
  'hubspot.tickets.create',
  'hubspot.tickets.update',
  'hubspot.notes.create',
  'hubspot.tasks.create',
  'hubspot.meetings.create',
  'hubspot.associations.create',
  'ads.campaigns.create_paused',
  'ads.campaigns.rename',
  'ads.campaigns.pause',
  'ads.campaigns.enable',
  'ads.budgets.create',
  'ads.budgets.update_amount',
  'ads.ad_groups.create_paused',
  'ads.ad_groups.rename',
  'ads.ad_groups.pause',
  'ads.ad_groups.enable',
  'ads.keywords.create_paused',
  'ads.keywords.pause',
  'ads.keywords.enable',
  'ads.ads.create_paused',
  'ads.ads.pause',
  'ads.ads.enable',
  'ads.promotions.schedule',
  'ads.promotions.unschedule',
  'youtube.playlists.create',
  'youtube.playlists.update',
  'youtube.playlist_items.add',
  'youtube.comments.create',
  'youtube.comments.reply',
  'youtube.videos.upload',
  'youtube.videos.update',
  'youtube.thumbnails.set',
]);

const YOUTUBE_WRITE_CAPABILITIES = new Set([
  'youtube.playlists.create',
  'youtube.playlists.update',
  'youtube.playlist_items.add',
  'youtube.comments.create',
  'youtube.comments.reply',
  'youtube.videos.upload',
  'youtube.videos.update',
  'youtube.thumbnails.set',
]);

let warnedMissingAccountOwner = false;
let missingAccountOwnerWarningSink: typeof console.warn | undefined;

function definiteManagedValidationFailure(
  message: string,
  providerToolCallCount = 0,
): ManagedProviderRequestError {
  return new ManagedProviderRequestError('validation_failed', message, {
    remoteCallCount: 1 + providerToolCallCount,
    providerToolCallCount,
    capabilityToolDispatched: false,
    definiteFailure: true,
  });
}

export class ComposioManagedConnectionProvider implements ManagedConnectionProvider {
  readonly id = 'composio';
  private clientPromise: Promise<ComposioClientLike> | undefined;
  private readonly notionEdges = new NotionEdgeCache();

  constructor(private readonly options: ComposioManagedConnectionProviderOptions) {}

  availability(input: {
    toolkit: string;
    accessLane: ManagedAccessLane;
  }): ManagedProviderAvailability {
    const missingConfiguration: ManagedProviderAvailability['missingConfiguration'] = [];
    if (!this.options.apiKey?.trim()) missingConfiguration.push('api_key_missing');
    if (!this.authConfigId(input.toolkit, input.accessLane)) {
      missingConfiguration.push('auth_config_missing');
    }
    if (input.toolkit === 'googleads' && !this.googleAdsLaneIsAvailable(input.accessLane)) {
      missingConfiguration.push('provider_prerequisite_missing');
    }
    if (input.toolkit === 'youtube' && !this.youtubeQuotaIsProductionReady()) {
      missingConfiguration.push('provider_prerequisite_missing');
    }
    return {
      status: missingConfiguration.length === 0 ? 'ready' : 'missing_configuration',
      missingConfiguration,
    };
  }

  async authorize(input: {
    principalRef: string;
    toolkit: string;
    allowedCapabilities: readonly string[];
    accessLane?: ManagedAccessLane;
    returnUrl?: string;
    signal?: AbortSignal;
  }): Promise<{ authorizationUrl: URL; authorizationRef: string }> {
    const apiKey = this.requireApiKey();
    const connector = requireToolkit(input.toolkit);
    const signal = boundedSignal(input.signal);
    let allocatedAuthorizationRef: string | undefined;
    try {
      const supportedCapabilities = new Set(connector.capabilities.map(({ id }) => id));
      if (input.allowedCapabilities.length === 0 ||
          input.allowedCapabilities.some((capability) => !supportedCapabilities.has(capability))) {
        throw new Error('authorization capabilities are invalid');
      }
      // A requested lane may widen the capabilities' own lane, never narrow it.
      const access = input.accessLane === 'write'
        ? 'write'
        : managedAccessLane(connector, input.allowedCapabilities);
      const authConfigId = this.authConfigId(connector.toolkit, access);
      if (!authConfigId) {
        throw new Error('managed auth config is unavailable');
      }
      const { connectedAccounts } = await this.client(apiKey);
      if (!connectedAccounts) throw new Error('authorization is unavailable');
      // A retry after a lost response leaves the account that attempt allocated unfinished:
      // no one holds its link, so it gets no credentials, and its link expires.
      const request = await retryComposioWrite(() => connectedAccounts.link(
        input.principalRef,
        authConfigId,
        {
          // Reconnects and multiple Google accounts intentionally allocate a
          // fresh remote account. Runtime sessions still pin one exact account
          // reference, so this does not make tool execution ambiguous.
          allowMultiple: true,
          ...(input.returnUrl ? { callbackUrl: input.returnUrl } : {}),
        },
        { signal },
      ), signal);
      if (/^[A-Za-z0-9_.:@-]{1,256}$/.test(request.id)) {
        allocatedAuthorizationRef = request.id;
      }
      if (!request.redirectUrl || !allocatedAuthorizationRef) {
        throw new Error('authorization request is invalid');
      }
      return {
        authorizationUrl: requireHttpsUrl(request.redirectUrl, 'authorization URL'),
        authorizationRef: allocatedAuthorizationRef,
      };
    } catch (error) {
      const httpStatus = safeHttpStatus(error);
      console.error(JSON.stringify({
        event: 'chickpea.managed_connection.authorization_start_failed',
        adapterId: 'composio',
        toolkit: connector.toolkit,
        errorName: safeErrorName(error),
        ...(httpStatus ? { httpStatus } : {}),
      }));
      // Preserve the only safe handle to the newly allocated Composio account.
      // The route records and deletes it before abandoning local attempt state.
      if (allocatedAuthorizationRef) {
        throw new ManagedAuthorizationAllocatedError(allocatedAuthorizationRef);
      }
      throw new Error('Composio managed authorization could not be started');
    }
  }

  async pollAuthorization(input: {
    authorizationRef: string;
    principalRef: string;
    toolkit: string;
    signal?: AbortSignal;
  }): Promise<ManagedAuthorizationPollResult> {
    if (!/^[A-Za-z0-9_.:@-]{1,256}$/.test(input.authorizationRef) ||
        !/^[A-Za-z0-9_.:@-]{1,256}$/.test(input.principalRef)) {
      throw new Error('Composio managed authorization could not be inspected');
    }
    const connector = requireToolkit(input.toolkit);
    return this.inspectAuthorization({
      authorizationRef: input.authorizationRef,
      principalRef: input.principalRef,
      toolkit: connector.toolkit,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async discoverResources(input: {
    policy: ConnectionAccountManagedPolicy;
    resourceKey: string;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{
    resources: Array<{ providerRef: string; label: string }>;
    nextCursor?: string;
  }> {
    const apiKey = this.requireApiKey();
    await this.validateCapabilities(input.policy);
    const connector = requireToolkit(input.policy.toolkit);
    if (!connector.resources?.some(({ key }) => key === input.resourceKey)) {
      throw new Error('Managed resource key is unsupported');
    }
    const signal = boundedSignal(input.signal);
    try {
      const client = await this.client(apiKey);
      if (input.policy.toolkit === 'google_search_console' && input.resourceKey === 'siteUrls') {
        const cursor = managedResourceCursor(input.cursor);
        if (cursor.providerCursor) throw new Error('Search Console resource cursor is invalid');
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'google_search_console',
          tool: 'GOOGLE_SEARCH_CONSOLE_LIST_SITES',
          arguments: {},
          signal,
        });
        if (result.error) throw new Error('Search Console site discovery failed');
        return managedResourcePage(searchConsoleSites(result.data), cursor);
      }
      if (input.policy.toolkit === 'google_analytics' && input.resourceKey === 'propertyIds') {
        const cursor = managedResourceCursor(input.cursor, true);
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'google_analytics',
          tool: 'GOOGLE_ANALYTICS_LIST_ACCOUNT_SUMMARIES',
          arguments: {
            pageSize: 200,
            pageToken: cursor.providerCursor,
          },
          signal,
        });
        if (result.error) throw new Error('Analytics property discovery failed');
        const page = analyticsProperties(result.data);
        return managedResourcePage(page.resources, cursor, page.nextCursor);
      }
      if (input.policy.toolkit === 'gong' && input.resourceKey === 'workspaceIds') {
        const cursor = managedResourceCursor(input.cursor);
        if (cursor.providerCursor) throw new Error('Gong workspace cursor is invalid');
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'gong',
          tool: 'GONG_LIST_ALL_COMPANY_WORKSPACES_V2_WORKSPACES',
          arguments: {},
          signal,
        });
        if (result.error) throw new Error('Gong workspace discovery failed');
        return managedResourcePage(gongWorkspaces(result.data), cursor);
      }
      if (input.policy.toolkit === 'googleads' && input.resourceKey === 'customerIds') {
        const page = await discoverGoogleAdsClientResources(
          client,
          input.policy,
          signal,
          input.cursor,
        );
        if (page.resources.length === 0 && !page.nextCursor) {
          throw new Error('Google Ads client customer discovery returned no accounts');
        }
        return page;
      }
      if (input.policy.toolkit === 'youtube' && input.resourceKey === 'channelIds') {
        const cursor = managedResourceCursor(input.cursor);
        if (cursor.providerCursor) throw new Error('YouTube channel cursor is invalid');
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'youtube',
          tool: 'YOUTUBE_LIST_CHANNELS',
          arguments: {
            mine: true,
            part: 'id,snippet,statistics,contentDetails,status',
            maxResults: 50,
          },
          signal,
        });
        if (result.error) throw new Error('YouTube channel discovery failed');
        const resources = youtubeChannels(result.data);
        if (resources.length === 0) throw new Error('YouTube channel discovery returned no channels');
        return managedResourcePage(resources, cursor);
      }
      throw new Error('Managed resource discovery is unsupported');
    } catch {
      throw new Error('Composio managed resource discovery failed');
    }
  }

  async validate(input: {
    policy: ConnectionAccountManagedPolicy;
    signal?: AbortSignal;
  }): Promise<ManagedConnectionValidationResult | void> {
    const apiKey = this.requireApiKey();
    await this.validateCapabilities(input.policy);
    const signal = boundedSignal(input.signal);
    try {
      const account = await (
        this.options.getConnectedAccount ?? getComposioConnectedAccount
      )({
        apiKey,
        accountRef: input.policy.accountRef,
        principalRef: input.policy.principalRef,
        signal,
      });
      this.observeMissingAccountOwner(account);
      if (
        account.id !== input.policy.accountRef ||
        (account.userId !== undefined && account.userId !== input.policy.principalRef) ||
        account.status !== 'ACTIVE' ||
        account.isDisabled ||
        account.toolkit.toLowerCase() !== input.policy.toolkit.toLowerCase()
      ) {
        throw new ManagedAuthorizationExpiredError({
          remoteCallCount: 1,
          providerToolCallCount: 0,
          capabilityToolDispatched: false,
          definiteFailure: true,
        });
      }
      const capability = await composioCapability(input.policy.allowedCapabilities[0] ?? '');
      if (!capability) {
        throw definiteManagedValidationFailure('connection has no supported capabilities');
      }
      try {
        requireToolkitVersion(capability.toolkit);
      } catch {
        throw definiteManagedValidationFailure('Composio toolkit version is not pinned');
      }
      if (input.policy.toolkit === 'hubspot') {
        const client = await this.client(apiKey);
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'hubspot',
          tool: 'HUBSPOT_GET_ACCOUNT_INFO',
          arguments: {},
          signal,
        });
        const portal = result.error ? {} : projectHubSpotAccount(result.data);
        if (typeof portal.portalId !== 'string') {
          throw definiteManagedValidationFailure(
            'HubSpot portal identity verification failed',
            1,
          );
        }
      }
      if (input.policy.toolkit === 'gong') {
        const client = await this.client(apiKey);
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'gong',
          tool: 'GONG_LIST_ALL_COMPANY_WORKSPACES_V2_WORKSPACES',
          arguments: {},
          signal,
        });
        const accessible = result.error ? [] : gongWorkspaces(result.data);
        if (accessible.length === 0) {
          throw definiteManagedValidationFailure('Gong workspace verification failed', 1);
        }
        const accessibleIds = new Set(accessible.map(({ providerRef }) => providerRef));
        const selected = input.policy.resourceConstraints?.workspaceIds ?? [];
        if (selected.some(({ providerRef }) => !accessibleIds.has(providerRef))) {
          throw definiteManagedValidationFailure('Gong workspace is no longer accessible', 1);
        }
      }
      if (input.policy.toolkit === 'googleads') {
        const client = await this.client(apiKey);
        const selected = input.policy.resourceConstraints?.customerIds ?? [];
        await validateGoogleAdsSelectedCustomers(client, input.policy, selected, signal);
      }
      if (input.policy.toolkit === 'youtube') {
        const client = await this.client(apiKey);
        const result = await executeComposioTool(client, input.policy, {
          toolkit: 'youtube',
          tool: 'YOUTUBE_LIST_CHANNELS',
          arguments: {
            mine: true,
            part: 'id,snippet,statistics,contentDetails,status',
            maxResults: 50,
          },
          signal,
        });
        const accessible = result.error ? [] : youtubeChannels(result.data);
        const accessibleIds = new Set(accessible.map(({ providerRef }) => providerRef));
        const selected = input.policy.resourceConstraints?.channelIds ?? [];
        if (accessible.length === 0 ||
            selected.some(({ providerRef }) => !accessibleIds.has(providerRef))) {
          throw definiteManagedValidationFailure(
            'Selected YouTube channel is no longer accessible',
            1,
          );
        }
      }
      const manifest = composioHeader(input.policy.toolkit);
      if (manifest) {
        const validation = (await composioCapability(manifest.validationCapability))!;
        const client = await this.client(apiKey);
        const result = await executeComposioTool(client, input.policy, {
          toolkit: validation.toolkit,
          tool: validation.tool,
          arguments: { ...manifest.validationArguments },
          signal,
        });
        if (result.error) {
          throw definiteManagedValidationFailure(`${manifest.label} account verification failed`, 1);
        }
      }
      if (input.policy.toolkit === 'notion') {
        const client = await this.client(apiKey);
        // About-me goes first so that the listing's calls cannot spend Notion's rate limit before it.
        const person = await notionSignInPerson(client, input.policy, signal);
        if (person.status === 'failed') {
          throw definiteManagedValidationFailure('Notion sign-in could not be checked', 1);
        }
        const pages = await listNotionPages(notionReader(client, input.policy, signal));
        if (!pages) {
          throw definiteManagedValidationFailure('Notion grant verification failed', 1);
        }
        const { roots, complete } = pageRoots(pages);
        return {
          grantSummary: {
            items: roots.slice(0, 20).map(({ id, kind, label }) => ({ id, type: kind, label })),
            truncated: roots.length > 20 || !complete,
          },
          ...(person.status === 'named' ? { person: person.person } : {}),
          pages,
        };
      }
    } catch (error) {
      if (error instanceof ManagedAuthorizationExpiredError ||
          error instanceof ManagedProviderRequestError) throw error;
      throw new ManagedProviderRequestError(
        'provider_unavailable',
        'Composio managed connection health could not be verified',
        {
          remoteCallCount: 1,
          providerToolCallCount: 0,
          capabilityToolDispatched: false,
        },
      );
    }
  }

  async listPages(input: {
    policy: ConnectionAccountManagedPolicy;
    signal?: AbortSignal;
  }): Promise<ManagedPageListing> {
    if (input.policy.toolkit !== 'notion') throw new Error('Only Notion lists pages');
    const apiKey = this.requireApiKey();
    await this.validateCapabilities(input.policy);
    const client = await this.client(apiKey);
    const pages = await listNotionPages(notionReader(client, input.policy, boundedSignal(input.signal)));
    if (!pages) {
      throw new ManagedProviderRequestError('provider_unavailable', 'Notion pages could not be listed', {
        remoteCallCount: 1, providerToolCallCount: 1, capabilityToolDispatched: false,
      });
    }
    return pages;
  }

  readonly googleFiles: ManagedGoogleFileFinder = {
    canSearch: async (toolkit) => (await import('./composio/google-file-finder.ts')).canSearchGoogleFiles(toolkit),
    search: async ({ policy, query, signal }) => {
      const { searchGoogleFiles } = await import('./composio/google-file-finder.ts');
      return searchGoogleFiles(await this.googleFileTools(policy, signal), policy.toolkit, query);
    },
    describe: async ({ policy, file, signal }) => {
      const { describeGoogleFile } = await import('./composio/google-file-finder.ts');
      return describeGoogleFile(await this.googleFileTools(policy, signal), policy.toolkit, file);
    },
  };

  private async googleFileTools(
    policy: ConnectionAccountManagedPolicy,
    signal?: AbortSignal,
  ): Promise<GoogleFileToolRunner> {
    const apiKey = this.requireApiKey();
    await this.validateCapabilities(policy);
    const client = await this.client(apiKey);
    const bounded = boundedSignal(signal);
    return async (id, input, overrides) => {
      const capability = await composioCapability(id);
      if (!capability || capability.toolkit !== policy.toolkit) {
        throw new Error('Composio capability is not supported by this managed connection');
      }
      const result = await executeComposioTool(client, policy, {
        toolkit: capability.toolkit,
        tool: capability.tool,
        arguments: { ...capability.arguments(input), ...overrides },
        signal: bounded,
      });
      if (!result.error) return { data: result.data, failed: false };
      const providerStatus = reportedProviderStatus(result.data);
      return { data: result.data, failed: true, error: result.error, ...(providerStatus ? { providerStatus } : {}) };
    };
  }

  async execute(input: ManagedConnectionExecutionInput): Promise<ManagedConnectionExecutionResult> {
    try {
      const result = await this.executeCapability(input);
      recordExecution(input.policy, input.capability, input.mode, result.logId);
      return result;
    } catch (error) {
      recordExecutionFailure(input.policy, input.capability, error);
      throw error;
    }
  }

  private async executeCapability(
    input: ManagedConnectionExecutionInput,
  ): Promise<ManagedConnectionExecutionResult> {
    let apiKey: string;
    try {
      apiKey = this.requireApiKey();
    } catch {
      throw new ManagedProviderRequestError(
        'provider_unavailable',
        'Composio managed connections are not configured',
        { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false },
      );
    }
    const capability = await composioCapability(input.capability);
    if (!capability || capability.toolkit !== input.policy.toolkit) {
      throw new ManagedProviderRequestError(
        'validation_failed',
        'Composio capability is not supported by this managed connection',
        { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false },
      );
    }
    const context: ComposioCallContext = { mode: input.mode };
    // A write in a check, whose every call checkGate admits. A read's calls, its lookups included, run as in Slack.
    const checking = context.mode === 'check' && MANAGED_CONNECTOR_CATALOG.capability(input.capability)?.effect !== 'read';
    let executionArguments: Record<string, unknown>;
    let toolArguments: Record<string, unknown> | undefined;
    let providerVersion: string;
    let signal: AbortSignal;
    let created: ((data: Record<string, unknown>) => FileCreation) | undefined;
    let googleFileGate: typeof import('./composio/google-file-gate.ts') | undefined;
    const { reach } = input.policy;
    try {
      await this.validateCapabilities(input.policy);
      // Local shape errors are actionable and must not be disguised as
      // provider failures or trigger a connected-account status probe.
      executionArguments = injectManagedResourceArguments(
        requireToolkit(input.policy.toolkit),
        input.policy,
        input.arguments,
      );
      switch (reach?.kind) {
        case undefined:
        case 'notionPages':
          break;
        case 'googleFiles': {
          googleFileGate = await import('./composio/google-file-gate.ts');
          const decision = googleFileGate.decideGoogleFileCall(input.capability, reach, executionArguments);
          if (decision.kind === 'answer') {
            return {
              data: capability.sanitize(decision.data, executionArguments),
              providerTool: capability.tool,
              providerVersion: requireToolkitVersion(capability.toolkit),
              remoteCallCount: 0,
              providerToolCallCount: 0,
            };
          }
          executionArguments = decision.arguments;
          created = decision.created;
          break;
        }
        default:
          throw unroutedReach(reach);
      }
      validateManagedResourceMetadata(input.policy, input.capability, executionArguments);
      toolArguments = input.capability === 'youtube.videos.upload'
        ? undefined
        : capability.arguments(executionArguments, context);
      providerVersion = requireToolkitVersion(capability.toolkit);
      signal = boundedSignal(input.signal);
    } catch (error) {
      if (error instanceof ManagedProviderRequestError) throw error;
      throw new ManagedProviderRequestError(
        'validation_failed',
        error instanceof Error ? error.message : 'Managed connection request is invalid',
        {
          providerTool: capability.tool,
          remoteCallCount: 0,
          providerToolCallCount: 0,
          capabilityToolDispatched: false,
          ...(googleFileGate && error instanceof googleFileGate.GoogleFileRefusal ? { definiteFailure: true } : {}),
        },
      );
    }
    let remoteCallCount = 0;
    let providerToolCallCount = 0;
    let capabilityToolDispatched = false;
    let dispatchingCapability = false;
    // A check applies nothing, so one that timed out changed nothing either.
    const ambiguous = context.mode !== 'check' && ambiguousWrite(input.capability);
    try {
      const rawClient = await this.client(apiKey);
      const admit = checking ? await checkGate(capability.toolkit) : undefined;
      const beforeCall = async (toolCall: boolean): Promise<void> => {
        // Readback after an accepted write must finish even if authority changed.
        if (!capabilityToolDispatched) await input.revalidateAuthority?.();
        remoteCallCount += 1;
        if (toolCall) providerToolCallCount += 1;
      };
      const client: ComposioClientLike = {
        ...rawClient,
        ...(rawClient.tools ? { tools: { execute: async (...args: Parameters<NonNullable<ComposioClientLike['tools']>['execute']>) => {
          const check = admit?.(args[0], args[1].arguments);
          await beforeCall(true);
          if (dispatchingCapability) capabilityToolDispatched = true;
          return checkedAnswer(check, await rawClient.tools!.execute(...args));
        } } } : {}),
        sessions: { create: async (...args) => {
          await beforeCall(false);
          const session = await rawClient.sessions.create(...args);
          return { execute: async (...executionArgs) => {
            const check = admit?.(executionArgs[0], executionArgs[1]);
            await beforeCall(true);
            if (dispatchingCapability) capabilityToolDispatched = true;
            return checkedAnswer(check, await session.execute(...executionArgs));
          } };
        } },
      };
      // Staging sends a file before any gated call, so a check refuses an upload before anything leaves.
      if (checking && input.capability === 'youtube.videos.upload') {
        throw new ManagedProviderRequestError('validation_failed', 'A practice run cannot upload a file, so Chickpea sent nothing',
          { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false, definiteFailure: true });
      }
      // Validate the exact publishing identity before staging customer bytes
      // into Composio. Ambiguous Brand-channel credentials must fail without
      // the artifact leaving Chickpea's invocation sandbox.
      if (capability.toolkit === 'youtube') {
        await validateYouTubeExecutionTarget(
          client,
          input.policy,
          input.capability,
          executionArguments,
          signal,
        );
      }
      if (input.capability === 'youtube.videos.upload') {
        const artifact = requireManagedArtifact(executionArguments[MANAGED_ARTIFACT_ARGUMENT]);
        const staged = await stageComposioFile({
          apiKey,
          artifact,
          beforeCall: () => beforeCall(false),
          tool: capability.tool,
          toolkit: capability.toolkit,
          signal,
        });
        toolArguments = capability.arguments({
          ...executionArguments,
          [MANAGED_ARTIFACT_ARGUMENT]: staged,
        }, context);
      }
      if (!toolArguments) throw new Error('Composio capability arguments are unavailable');
      let notionGate: ReturnType<typeof notionScopeGate> | undefined;
      switch (reach?.kind) {
        case undefined:
        case 'googleFiles':
          break;
        case 'notionPages':
          if (!isNotionCapabilityId(input.capability)) throw new NotionPageUnavailableError();
          notionGate = notionScopeGate({
            capability: input.capability,
            scope: reach,
            accountRef: input.policy.accountRef,
            cache: this.notionEdges,
            lookup: async (tool, arguments_) => {
              // The client rechecks authority only until the capability dispatches; a read's
              // after-check and search filter still owe each lookup that recheck.
              if (capabilityToolDispatched) await input.revalidateAuthority?.();
              const result = await executeComposioTool(client, input.policy, {
                toolkit: 'notion', version: providerVersion, tool, arguments: arguments_, signal,
              });
              if (result.error) return undefined;
              return isRecord(result.data.data) ? result.data.data : result.data;
            },
          });
          toolArguments = await notionGate.before(toolArguments);
          break;
        default:
          throw unroutedReach(reach);
      }
      try {
        await capability.beforeDispatch?.(toolArguments, async (tool, arguments_) => {
          const result = await executeComposioTool(client, input.policy, {
            toolkit: capability.toolkit, version: providerVersion, tool, arguments: arguments_, signal,
          });
          if (result.error) throw new Error('lookup failed');
          return result.data;
        });
      } catch (error) {
        throw new ManagedProviderRequestError('validation_failed',
          error instanceof Error ? error.message : 'Managed connection precondition failed',
          {
            providerTool: capability.tool,
            providerVersion,
            remoteCallCount,
            providerToolCallCount,
            capabilityToolDispatched: false,
            definiteFailure: true,
          },
        );
      }
      if (capability.run) {
        const refused = async (answer: ComposioAnswer) => {
          const providerStatus = reportedProviderStatus(answer.data);
          return new ManagedProviderRequestError(
            'provider_unavailable',
            reportedFailureMessage(providerStatus, await reportedFailureReason(answer.error, apiKey)),
            {
              providerTool: capability.tool,
              providerVersion,
              remoteCallCount,
              providerToolCallCount,
              capabilityToolDispatched,
              definiteFailure: true,
              ...(providerStatus === undefined ? {} : { providerStatus }),
              ...(answer.logId ? { providerLogId: answer.logId } : {}),
            },
          );
        };
        const call = (tool: string, arguments_: Record<string, unknown>) => executeComposioTool(client, input.policy, {
          toolkit: capability.toolkit, version: providerVersion, tool, arguments: arguments_, signal,
        });
        const ran = await capability.run(executionArguments, {
          read: async (tool, arguments_) => {
            const answer = await call(tool, arguments_);
            if (answer.successful === false || answer.error) throw await refused(answer);
            return answer.data;
          },
          write: (tool, arguments_) => {
            dispatchingCapability = true;
            return call(tool, arguments_);
          },
          refused,
        }, context).catch((error: unknown) => {
          if (error instanceof ManagedProviderRequestError) {
            error.metadata.providerTool ??= capability.tool;
            error.metadata.providerVersion ??= providerVersion;
          }
          throw error;
        });
        return {
          data: ran.data,
          ...(ran.logId ? { logId: ran.logId } : {}),
          providerTool: capability.tool,
          providerVersion,
          remoteCallCount,
          providerToolCallCount,
        };
      }
      dispatchingCapability = true;
      let result: {
        data: Record<string, unknown>;
        error?: string | null | undefined;
        successful?: boolean | undefined;
        logId?: string | undefined;
      };
      // A scoped read that fails, by its answer or by an error, says nothing about whether the
      // page exists or is shared. An abort, a rate limit and a denied authority recheck keep theirs.
      try {
        if (client.tools) {
          result = await client.tools.execute(capability.tool, {
            userId: input.policy.principalRef,
            connectedAccountId: input.policy.accountRef,
            version: providerVersion,
            arguments: toolArguments,
          }, { signal });
        } else {
          // Test/compatibility seam for injected clients. Production clients use
          // the version-pinned direct execution path above.
          const session = await client.sessions.create(
            input.policy.principalRef,
            sessionConfig(input.policy, capability.tool),
            { signal },
          );
          result = await session.execute(
            capability.tool,
            toolArguments,
            undefined,
            { signal },
          );
        }
      } catch (error) {
        if (notionGate?.checksAfterRead && !signal.aborted && safeHttpStatus(error) !== 429 &&
            !(error instanceof ManagedAuthorityDeniedError)) {
          throw new NotionPageUnavailableError();
        }
        throw error;
      }
      if (notionGate?.checksAfterRead && (result.successful === false || result.error)) {
        throw new NotionPageUnavailableError();
      }
      if (result.successful === false) {
        const providerStatus = reportedProviderStatus(result.data);
        throw new ManagedProviderRequestError(
          'provider_unavailable',
          reportedFailureMessage(providerStatus, await reportedFailureReason(result.error, apiKey)),
          {
            providerTool: capability.tool,
            providerVersion,
            remoteCallCount,
            providerToolCallCount,
            capabilityToolDispatched,
            definiteFailure: true,
            ...(providerStatus === undefined ? {} : { providerStatus }),
            ...(result.logId ? { providerLogId: result.logId } : {}),
          },
        );
      }
      if (result.error) throw new Error('remote execution failed');
      if (checking) {
        return {
          data: checkedResult(capability.toolkit, toolArguments),
          ...(result.logId ? { logId: result.logId } : {}),
          providerTool: capability.tool,
          providerVersion,
          remoteCallCount,
          providerToolCallCount,
        };
      }
      let sanitizedData: Record<string, unknown>;
      try {
        sanitizedData = capability.sanitize(
          notionGate ? await notionGate.after(result.data) : result.data,
          executionArguments,
        );
      } catch (error) {
        if (error instanceof ManagedProviderRequestError) {
          error.metadata.providerTool ??= capability.tool;
          error.metadata.providerVersion ??= providerVersion;
          if (result.logId) error.metadata.providerLogId ??= result.logId;
        }
        throw error;
      }
      if (capability.toolkit === 'youtube' && YOUTUBE_WRITE_CAPABILITIES.has(input.capability)) {
        const verification = await verifyYouTubeWrite({
          client,
          policy: input.policy,
          capability: input.capability,
          input: executionArguments,
          mutation: result.data,
          signal,
        });
        if (!verification.verified) {
          throw new ManagedProviderRequestError(
            'ambiguous',
            'YouTube accepted the write but Chickpea could not verify the remote resource; do not retry automatically',
            {
              providerTool: verification.providerTool ?? capability.tool,
              providerVersion,
              remoteCallCount,
              providerToolCallCount,
              capabilityToolDispatched,
              ...(result.logId ? { providerLogId: result.logId } : {}),
            },
          );
        }
        sanitizedData = {
          ...sanitizedData,
          verification: {
            verified: true,
            resourceId: verification.resourceId,
            providerTool: verification.providerTool,
            result: verification.data,
          },
        };
      }
      const quotaRemaining = capability.toolkit === 'google_analytics'
        ? analyticsQuotaRemaining(result.data)
        : undefined;
      return {
        data: sanitizedData,
        ...(result.logId ? { logId: result.logId } : {}),
        providerTool: capability.tool,
        providerVersion,
        remoteCallCount,
        providerToolCallCount,
        ...(quotaRemaining === undefined ? {} : { rateLimitRemaining: quotaRemaining }),
        ...(created ? { fileCreation: created(result.data) } : {}),
      };
    } catch (error) {
      if (error instanceof NotionPageUnavailableError) {
        throw new ManagedProviderRequestError('validation_failed', error.message, {
          providerTool: capability.tool, providerVersion, remoteCallCount,
          providerToolCallCount, capabilityToolDispatched, definiteFailure: true,
        });
      }
      if (error instanceof ManagedAuthorityDeniedError) {
        throw new ManagedProviderRequestError('validation_failed', error.message, {
          providerTool: capability.tool, providerVersion, remoteCallCount,
          providerToolCallCount, capabilityToolDispatched: false, definiteFailure: true,
        });
      }
      if (error instanceof ManagedProviderRequestError) {
        error.metadata.remoteCallCount = remoteCallCount;
        error.metadata.providerToolCallCount = providerToolCallCount;
        if (error.code === 'provider_unavailable' &&
            error.metadata.capabilityToolDispatched === true &&
            error.metadata.definiteFailure !== true &&
            ambiguous) {
          throw ambiguousManagedWriteFailure(
            capability.tool,
            providerVersion,
            error.metadata,
          );
        }
        throw error;
      }
      if (signal.aborted && capabilityToolDispatched && ambiguous) {
        throw new ManagedProviderRequestError('ambiguous',
          'Composio managed write timed out and may have completed; verify before retrying',
          {
            providerTool: capability.tool,
            providerVersion,
            remoteCallCount,
            providerToolCallCount,
            capabilityToolDispatched,
          },
        );
      }
      if (error instanceof ManagedAuthorizationExpiredError) throw error;
      const httpStatus = safeHttpStatus(error);
      const rateLimitRemaining = safeHeaderInteger(error, 'x-ratelimit-remaining');
      const retryAfterMs = safeRetryAfterMs(error);
      if (httpStatus === 429) {
        throw new ManagedProviderRequestError('throttled',
          'Composio rate limit reached; retry after the provider delay',
          {
            providerTool: capability.tool,
            providerVersion,
            remoteCallCount,
            providerToolCallCount,
            capabilityToolDispatched,
            httpStatus,
            ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          },
        );
      }
      if (capabilityToolDispatched && ambiguous &&
          (httpStatus === undefined || httpStatus >= 500)) {
        throw ambiguousManagedWriteFailure(capability.tool, providerVersion, {
          remoteCallCount,
          providerToolCallCount,
          capabilityToolDispatched,
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
        });
      }
      if (httpStatus !== undefined && httpStatus >= 500) {
        throw new ManagedProviderRequestError('provider_unavailable',
          'Composio managed connection request failed',
          {
            providerTool: capability.tool,
            providerVersion,
            remoteCallCount,
            providerToolCallCount,
            capabilityToolDispatched,
            httpStatus,
            ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
          },
        );
      }
      remoteCallCount += 1;
      if (!signal.aborted && await this.authorizationUnavailable(apiKey, input.policy, signal)) {
        throw new ManagedAuthorizationExpiredError({
          providerTool: capability.tool,
          providerVersion,
          remoteCallCount,
          providerToolCallCount,
          capabilityToolDispatched,
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
        });
      }
      throw new ManagedProviderRequestError('provider_unavailable',
        'Composio managed connection request failed',
        {
          providerTool: capability.tool,
          providerVersion,
          remoteCallCount,
          providerToolCallCount,
          capabilityToolDispatched,
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
        },
      );
    }
  }

  quotaBudget(input: {
    toolkit: string;
    bucket: string;
  }): { limit: number; timeZone: 'America/Los_Angeles' } | undefined {
    if (input.toolkit !== 'youtube' || !this.youtubeQuotaIsProductionReady()) return undefined;
    const defaults = {
      general_units: 10_000,
      search_calls: 100,
      video_insert_calls: 100,
    } as const;
    const configured = input.bucket === 'general_units'
      ? this.options.youtubeGeneralDailyQuota
      : input.bucket === 'search_calls'
      ? this.options.youtubeSearchDailyLimit
      : input.bucket === 'video_insert_calls'
      ? this.options.youtubeUploadDailyLimit
      : undefined;
    const fallback = defaults[input.bucket as keyof typeof defaults];
    if (!fallback) return undefined;
    return {
      limit: quotaLimit(configured, fallback)!,
      timeZone: 'America/Los_Angeles',
    };
  }

  async revoke(input: {
    policy: ConnectionAccountManagedPolicy;
    signal?: AbortSignal;
  }): Promise<void> {
    await this.cleanupRemoteAccount({
      accountRef: input.policy.accountRef,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async cleanupRemoteAccount(input: {
    accountRef: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const apiKey = this.requireApiKey();
    const signal = boundedSignal(input.signal);
    try {
      await (this.options.revokeAccount ?? revokeComposioAccount)({
        apiKey,
        accountRef: input.accountRef,
        signal,
      });
    } catch {
      throw new Error(COMPOSIO_REVOKE_FAILED);
    }
  }

  private async validateCapabilities(policy: ConnectionAccountManagedPolicy): Promise<void> {
    for (const capabilityName of policy.allowedCapabilities) {
      const capability = await composioCapability(capabilityName);
      if (!capability || capability.toolkit !== policy.toolkit) {
        throw new Error('Composio capability is not supported by this managed connection');
      }
    }
  }

  private requireApiKey(): string {
    const apiKey = this.options.apiKey?.trim();
    if (!apiKey) throw new Error(COMPOSIO_KEY_MISSING);
    return apiKey;
  }

  private async authorizationUnavailable(
    apiKey: string,
    policy: ConnectionAccountManagedPolicy,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      const account = await (
        this.options.getConnectedAccount ?? getComposioConnectedAccount
      )({
        apiKey,
        accountRef: policy.accountRef,
        principalRef: policy.principalRef,
        signal,
      });
      this.observeMissingAccountOwner(account);
      return account.id !== policy.accountRef ||
        (account.userId !== undefined && account.userId !== policy.principalRef) ||
        account.status !== 'ACTIVE' ||
        account.isDisabled ||
        account.toolkit.toLowerCase() !== policy.toolkit.toLowerCase();
    } catch (error) {
      if (error instanceof ManagedAuthorizationExpiredError) return true;
      // A failed status check may be a transient Composio outage or a bad
      // project key. Do not mislabel the user's Google grant in that case.
      return false;
    }
  }

  private authConfigId(
    toolkit: string,
    access: ManagedAccessLane,
  ): string | undefined {
    const value = this.options.authConfigIds?.[toolkit]?.[access]?.trim();
    return isComposioAuthConfigId(value) ? value : undefined;
  }

  private googleAdsLaneIsAvailable(accessLane: ManagedAccessLane): boolean {
    const accessLevel = this.options.googleAdsAccessLevel?.trim().toLowerCase();
    const permissibleUse = this.options.googleAdsPermissibleUse?.trim().toLowerCase();
    // Standard auth configs use Composio's managed Google Ads app, so there is
    // no operator-owned developer-token tier for Chickpea to assert. Explorer
    // also covers every operation in Chickpea's curated surface; Google blocks
    // its restricted account, user, planning, and billing methods upstream and
    // Chickpea does not expose those methods in the first place.
    if (!accessLevel && !permissibleUse) return true;
    if (accessLevel === 'explorer') return true;
    if (!['basic', 'standard'].includes(accessLevel ?? '')) return false;
    return accessLane === 'read'
      ? ['reporting', 'ad_management'].includes(permissibleUse ?? '')
      : permissibleUse === 'ad_management';
  }

  private youtubeQuotaIsProductionReady(): boolean {
    const defaults = [10_000, 100, 100] as const;
    const limits = [
      quotaLimit(this.options.youtubeGeneralDailyQuota, defaults[0]),
      quotaLimit(this.options.youtubeSearchDailyLimit, defaults[1]),
      quotaLimit(this.options.youtubeUploadDailyLimit, defaults[2]),
    ];
    if (limits.some((limit) => limit === undefined)) return false;
    const raised = limits.some((limit, index) => limit! > defaults[index]!);
    return !raised || this.options.youtubeQuotaAuditApproved?.trim().toLowerCase() === 'true';
  }

  private client(apiKey: string): Promise<ComposioClientLike> {
    // Default provider registries are request-scoped. Sharing construction only
    // within this instance avoids carrying SDK I/O across Worker requests.
    if (!this.clientPromise) {
      const createClient = this.options.createClient ?? createComposioClient;
      const attempt = Promise.resolve().then(() => createClient({ apiKey }));
      this.clientPromise = attempt;
      void attempt.catch(() => {
        if (this.clientPromise === attempt) this.clientPromise = undefined;
      });
    }
    return this.clientPromise;
  }

  private observeMissingAccountOwner(account: ComposioConnectedAccount): void {
    if (account.userId !== undefined ||
        warnedMissingAccountOwner && missingAccountOwnerWarningSink === console.warn) return;
    warnedMissingAccountOwner = true;
    missingAccountOwnerWarningSink = console.warn;
    console.warn(JSON.stringify({
      event: 'chickpea.managed_connection.account_owner_unavailable',
      adapterId: 'composio',
      toolkit: account.toolkit,
    }));
  }

  private async inspectAuthorization(input: {
    authorizationRef: string;
    principalRef: string;
    toolkit: string;
    signal?: AbortSignal;
  }): Promise<ManagedAuthorizationPollResult> {
    let account: ComposioConnectedAccount;
    try {
      account = await (
        this.options.getConnectedAccount ?? getComposioConnectedAccount
      )({
        apiKey: this.requireApiKey(),
        accountRef: input.authorizationRef,
        principalRef: input.principalRef,
        signal: boundedSignal(input.signal),
      });
    } catch (error) {
      if (error instanceof ManagedAuthorizationExpiredError) {
        return { status: 'terminal', reason: 'expired' };
      }
      if (error instanceof ManagedProviderRequestError) throw error;
      throw new ManagedProviderRequestError(
        'provider_unavailable',
        'Composio managed authorization could not be inspected',
        {
          remoteCallCount: 1,
          providerToolCallCount: 0,
          capabilityToolDispatched: false,
          definiteFailure: false,
        },
      );
    }
    this.observeMissingAccountOwner(account);
    if (account.id !== input.authorizationRef || account.toolkit !== input.toolkit ||
        account.userId !== undefined && account.userId !== input.principalRef) {
      return { status: 'terminal', reason: 'failed' };
    }
    if (account.isDisabled) return { status: 'terminal', reason: 'disabled' };
    const status = account.status.toUpperCase();
    if (status === 'ACTIVE') {
      return {
        status: 'active',
        accountRef: account.id,
        toolkit: account.toolkit,
      };
    }
    if (status === 'INITIALIZING' || status === 'INITIATED') return { status: 'pending' };
    if (status === 'EXPIRED') return { status: 'terminal', reason: 'expired' };
    if (status === 'REVOKED') return { status: 'terminal', reason: 'revoked' };
    if (status === 'INACTIVE') return { status: 'terminal', reason: 'inactive' };
    return { status: 'terminal', reason: 'failed' };
  }
}

export type ManagedAuthorizationPollResult =
  | { status: 'pending' }
  | { status: 'active'; accountRef: string; toolkit: string }
  | {
      status: 'terminal';
      reason: 'disabled' | 'expired' | 'failed' | 'inactive' | 'revoked';
    };

function ambiguousManagedWriteFailure(
  providerTool: string,
  providerVersion: string,
  metadata: ManagedProviderRequestError['metadata'],
): ManagedProviderRequestError {
  const { definiteFailure: _definiteFailure, ...safeMetadata } = metadata;
  return new ManagedProviderRequestError(
    'ambiguous',
    'Composio managed write may have completed; verify the remote state before retrying',
    {
      ...safeMetadata,
      providerTool,
      providerVersion,
      capabilityToolDispatched: true,
    },
  );
}

/** A limit of a kind this adapter does not route is refused; adding a kind fails to compile until it is routed. */
function unroutedReach(_reach: never): ManagedProviderRequestError {
  return new ManagedProviderRequestError('validation_failed', 'This connection has a limit Chickpea cannot apply', {
    remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false, definiteFailure: true,
  });
}

async function executeComposioTool(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  input: {
    toolkit: string;
    version?: string;
    tool: string;
    arguments: Record<string, unknown>;
    signal: AbortSignal;
  },
): Promise<{
  data: Record<string, unknown>;
  error?: string | null | undefined;
  successful?: boolean | undefined;
  logId?: string | undefined;
}> {
  const version = input.version ?? requireToolkitVersion(input.toolkit);
  let result: {
    data: Record<string, unknown>;
    error?: string | null | undefined;
    successful?: boolean | undefined;
    logId?: string | undefined;
  };
  if (client.tools) {
    result = await client.tools.execute(input.tool, {
      userId: policy.principalRef,
      connectedAccountId: policy.accountRef,
      version,
      arguments: input.arguments,
    }, { signal: input.signal });
  } else {
    const session = await client.sessions.create(
      policy.principalRef,
      sessionConfig(policy, input.tool),
      { signal: input.signal },
    );
    result = await session.execute(input.tool, input.arguments, undefined, { signal: input.signal });
  }
  return result.successful === false && !result.error
    ? { ...result, error: 'remote execution failed' }
    : result;
}

async function validateYouTubeExecutionTarget(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  capability: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ remoteCallCount: number; providerToolCallCount: number }> {
  const channelId = requiredString(input.channelId, 'channelId', 128);
  if ([
    'youtube.captions.list',
    'youtube.comments.create',
    'youtube.videos.update',
    'youtube.thumbnails.set',
  ].includes(capability)) {
    const result = await executeComposioTool(client, policy, {
      toolkit: 'youtube',
      tool: 'YOUTUBE_GET_VIDEO_DETAILS_BATCH',
      arguments: {
        id: [requiredString(input.videoId, 'videoId', 128)],
        parts: ['id', 'snippet'],
      },
      signal,
    });
    if (result.error || !youtubeVideosBelongToChannel(result.data, channelId)) {
      throw youtubeTargetValidationError(
        'YouTube video is not owned by the selected channel',
        client,
        1,
        'YOUTUBE_GET_VIDEO_DETAILS_BATCH',
      );
    }
    if (capability === 'youtube.captions.list') {
      return composioAuxiliaryCallCounts(client, 1);
    }
    const actor = await validateUnambiguousYouTubeActor(client, policy, channelId, signal);
    return addAuxiliaryCallCounts(composioAuxiliaryCallCounts(client, 1), actor);
  }
  if ([
    'youtube.playlists.update',
    'youtube.playlist_items.add',
    'youtube.playlist_items.list',
  ].includes(capability)) {
    const playlistId = requiredString(input.playlistId, 'playlistId', 128);
    let pageToken: string | undefined;
    let calls = 0;
    for (let page = 0; page < 10; page += 1) {
      const result = await executeComposioTool(client, policy, {
        toolkit: 'youtube',
        tool: 'YOUTUBE_LIST_USER_PLAYLISTS',
        arguments: {
          part: 'id,snippet',
          maxResults: 50,
          ...(pageToken ? { pageToken } : {}),
        },
        signal,
      });
      calls += 1;
      if (result.error) break;
      if (youtubePlaylistBelongsToChannel(result.data, playlistId, channelId)) {
        const ownership = composioAuxiliaryCallCounts(client, calls);
        if (capability === 'youtube.playlist_items.list') return ownership;
        const actor = await validateUnambiguousYouTubeActor(
          client, policy, channelId, signal,
        );
        return addAuxiliaryCallCounts(ownership, actor);
      }
      const next = youtubeNextPageToken(result.data);
      if (!next || next === pageToken) break;
      pageToken = next;
    }
    throw youtubeTargetValidationError(
      'YouTube playlist is not owned by the selected channel',
      client,
      calls,
      'YOUTUBE_LIST_USER_PLAYLISTS',
    );
  }
  if ([
    'youtube.playlists.create',
    'youtube.comments.reply',
    'youtube.videos.upload',
  ].includes(capability)) {
    return validateUnambiguousYouTubeActor(client, policy, channelId, signal);
  }
  return { remoteCallCount: 0, providerToolCallCount: 0 };
}

async function validateUnambiguousYouTubeActor(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  channelId: string,
  signal: AbortSignal,
): Promise<{ remoteCallCount: number; providerToolCallCount: number }> {
  const result = await executeComposioTool(client, policy, {
    toolkit: 'youtube',
    tool: 'YOUTUBE_LIST_CHANNELS',
    arguments: {
      mine: true,
      part: 'id,snippet',
      maxResults: 50,
    },
    signal,
  });
  const channels = result.error ? [] : youtubeChannels(result.data);
  if (channels.length !== 1 || channels[0]?.providerRef !== channelId) {
    throw youtubeTargetValidationError(
      'YouTube write identity is ambiguous; reconnect the exact Brand channel account',
      client,
      1,
      'YOUTUBE_LIST_CHANNELS',
    );
  }
  return composioAuxiliaryCallCounts(client, 1);
}

function youtubeTargetValidationError(
  message: string,
  client: ComposioClientLike,
  calls: number,
  providerTool: string,
): ManagedProviderRequestError {
  const counts = composioAuxiliaryCallCounts(client, calls);
  return new ManagedProviderRequestError('validation_failed', message, {
    providerTool,
    providerVersion: requireToolkitVersion('youtube'),
    ...counts,
    capabilityToolDispatched: false,
  });
}

function composioAuxiliaryCallCounts(
  client: ComposioClientLike,
  providerToolCallCount: number,
): { remoteCallCount: number; providerToolCallCount: number } {
  return {
    remoteCallCount: providerToolCallCount * (client.tools ? 1 : 2),
    providerToolCallCount,
  };
}

function addAuxiliaryCallCounts(
  left: { remoteCallCount: number; providerToolCallCount: number },
  right: { remoteCallCount: number; providerToolCallCount: number },
): { remoteCallCount: number; providerToolCallCount: number } {
  return {
    remoteCallCount: left.remoteCallCount + right.remoteCallCount,
    providerToolCallCount: left.providerToolCallCount + right.providerToolCallCount,
  };
}

interface YouTubeWriteVerification {
  verified: boolean;
  resourceId?: string;
  providerTool?: string;
  data?: Record<string, unknown>;
  remoteCallCount: number;
  providerToolCallCount: number;
}

async function verifyYouTubeWrite(input: {
  client: ComposioClientLike;
  policy: ConnectionAccountManagedPolicy;
  capability: string;
  input: Record<string, unknown>;
  mutation: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<YouTubeWriteVerification> {
  const counts = { remoteCallCount: 0, providerToolCallCount: 0 };
  const execute = async (
    tool: string,
    arguments_: Record<string, unknown>,
  ): Promise<{ data: Record<string, unknown>; error?: string | null | undefined } | undefined> => {
    const callCounts = composioAuxiliaryCallCounts(input.client, 1);
    counts.remoteCallCount += callCounts.remoteCallCount;
    counts.providerToolCallCount += callCounts.providerToolCallCount;
    try {
      return await executeComposioTool(input.client, input.policy, {
        toolkit: 'youtube', tool, arguments: arguments_, signal: input.signal,
      });
    } catch {
      return undefined;
    }
  };
  const base = (providerTool: string, resourceId?: string) => ({
    ...counts,
    providerTool,
    ...(resourceId ? { resourceId } : {}),
  });
  const channelId = requiredString(input.input.channelId, 'channelId', 128);

  if ([
    'youtube.videos.upload',
    'youtube.videos.update',
    'youtube.thumbnails.set',
  ].includes(input.capability)) {
    const providerTool = 'YOUTUBE_GET_VIDEO_DETAILS_BATCH';
    const resourceId = input.capability === 'youtube.videos.upload'
      ? youtubeMutationResourceId(input.mutation)
      : requiredString(input.input.videoId, 'videoId', 128);
    if (!resourceId) return { verified: false, ...base(providerTool) };
    const result = await execute(providerTool, {
      id: [resourceId],
      parts: ['id', 'snippet', 'status'],
    });
    const verified = Boolean(
      result && !result.error && youtubeVideosBelongToChannel(result.data, channelId),
    );
    return {
      verified,
      ...base(providerTool, resourceId),
      ...(verified && result ? { data: projectYouTubeResult(result.data) } : {}),
    };
  }

  if (['youtube.playlists.create', 'youtube.playlists.update'].includes(input.capability)) {
    const providerTool = 'YOUTUBE_LIST_USER_PLAYLISTS';
    const resourceId = input.capability === 'youtube.playlists.create'
      ? youtubeMutationResourceId(input.mutation)
      : requiredString(input.input.playlistId, 'playlistId', 128);
    if (!resourceId) return { verified: false, ...base(providerTool) };
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await execute(providerTool, {
        part: 'id,snippet,status',
        maxResults: 50,
        ...(pageToken ? { pageToken } : {}),
      });
      if (!result || result.error) break;
      if (youtubePlaylistBelongsToChannel(result.data, resourceId, channelId)) {
        return {
          verified: true,
          ...base(providerTool, resourceId),
          data: projectYouTubeResult(result.data),
        };
      }
      const next = youtubeNextPageToken(result.data);
      if (!next || next === pageToken) break;
      pageToken = next;
    }
    return { verified: false, ...base(providerTool, resourceId) };
  }

  if (input.capability === 'youtube.playlist_items.add') {
    const providerTool = 'YOUTUBE_LIST_PLAYLIST_ITEMS';
    const playlistId = requiredString(input.input.playlistId, 'playlistId', 128);
    const videoId = requiredString(input.input.videoId, 'videoId', 128);
    const result = await execute(providerTool, {
      playlistId,
      videoId,
      part: 'id,snippet,contentDetails,status',
      maxResults: 50,
    });
    const verified = Boolean(
      result && !result.error && youtubePlaylistContainsVideo(result.data, playlistId, videoId),
    );
    return {
      verified,
      ...base(providerTool, youtubeMutationResourceId(input.mutation)),
      ...(verified && result ? { data: projectYouTubeResult(result.data) } : {}),
    };
  }

  if (['youtube.comments.create', 'youtube.comments.reply'].includes(input.capability)) {
    const providerTool = 'YOUTUBE_LIST_COMMENTS';
    const resourceId = youtubeMutationResourceId(input.mutation);
    if (!resourceId) return { verified: false, ...base(providerTool) };
    const result = await execute(providerTool, {
      id: resourceId,
      part: 'id,snippet',
      textFormat: 'plainText',
    });
    const verified = Boolean(
      result && !result.error && youtubeItems(result.data)
        .some((item) => youtubeResourceId(item) === resourceId),
    );
    return {
      verified,
      ...base(providerTool, resourceId),
      ...(verified && result ? { data: projectYouTubeResult(result.data) } : {}),
    };
  }

  return { verified: false, ...counts };
}

async function stageComposioFile(input: {
  beforeCall: () => Promise<void>;
  apiKey: string;
  artifact: ManagedConnectionArtifact;
  tool: string;
  toolkit: string;
  signal: AbortSignal;
}): Promise<{ name: string; mimetype: string; s3key: string }> {
  const digest = [...md5(input.artifact.bytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  await input.beforeCall();
  const request = await fetch('https://backend.composio.dev/api/v3.1/files/upload/request', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': input.apiKey,
    },
    body: JSON.stringify({
      filename: input.artifact.name,
      mimetype: input.artifact.mimeType,
      md5: digest,
      tool_slug: input.tool,
      toolkit_slug: input.toolkit,
    }),
    signal: input.signal,
  });
  if (!request.ok) throw httpError('Composio file staging request failed', request);
  const body: unknown = await request.json();
  if (!isRecord(body)) throw new Error('Composio file staging response was invalid');
  const key = body.key;
  const signedUrl = body.new_presigned_url;
  const metadata = body.metadata;
  if (typeof key !== 'string' || !key.trim() || key.length > 2_000 ||
      typeof signedUrl !== 'string' || !isRecord(metadata) ||
      !['s3', 'azure_blob_storage'].includes(String(metadata.storage_backend))) {
    throw new Error('Composio file staging response was invalid');
  }
  const uploadUrl = approvedComposioUploadUrl(signedUrl);
  const headers: Record<string, string> = { 'content-type': input.artifact.mimeType };
  if (metadata.storage_backend === 'azure_blob_storage') headers['x-ms-blob-type'] = 'BlockBlob';
  const bytes = new Uint8Array(input.artifact.bytes.byteLength);
  bytes.set(input.artifact.bytes);
  await input.beforeCall();
  const upload = await fetch(uploadUrl, {
    method: 'PUT',
    headers,
    body: bytes,
    signal: input.signal,
  });
  if (!upload.ok) throw httpError('Composio file staging upload failed', upload);
  return { name: input.artifact.name, mimetype: input.artifact.mimeType, s3key: key };
}

function requireManagedArtifact(value: unknown): ManagedConnectionArtifact {
  if (!isRecord(value) || typeof value.name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,255}$/.test(value.name) ||
      typeof value.mimeType !== 'string' ||
      !['video/mp4', 'video/webm', 'video/quicktime'].includes(value.mimeType) ||
      !(value.bytes instanceof Uint8Array) || value.bytes.byteLength < 12 ||
      value.bytes.byteLength > 8 * 1024 * 1024 ||
      typeof value.workspaceId !== 'string' || !value.workspaceId ||
      typeof value.agentId !== 'string' || !value.agentId ||
      value.retention !== 'invocation') {
    throw new Error('Managed connection artifact is invalid');
  }
  return value as unknown as ManagedConnectionArtifact;
}

function requiredStagedComposioFile(value: unknown): {
  name: string; mimetype: string; s3key: string;
} {
  if (!isRecord(value) || typeof value.name !== 'string' ||
      typeof value.mimetype !== 'string' || typeof value.s3key !== 'string' ||
      !value.name || value.name.length > 256 || !value.mimetype || value.mimetype.length > 128 ||
      !value.s3key || value.s3key.length > 2_000) {
    throw new Error('Staged Composio file is invalid');
  }
  return { name: value.name, mimetype: value.mimetype, s3key: value.s3key };
}

function approvedComposioUploadUrl(value: string): URL {
  const url = requireHttpsUrl(value, 'Composio upload URL');
  const host = url.hostname.toLowerCase();
  if (!(host === 'storage.composio.dev' || host.endsWith('.composio.dev') ||
        host.endsWith('.amazonaws.com') || host.endsWith('.blob.core.windows.net'))) {
    throw new Error('Composio upload URL host is not approved');
  }
  return url;
}

function httpError(message: string, response: Response): Error {
  return Object.assign(new Error(message), { status: response.status, headers: response.headers });
}

async function discoverGoogleAdsClientResources(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  signal: AbortSignal,
  cursorValue?: string,
): Promise<{
  resources: Array<{ providerRef: string; label: string; currencyCode?: string }>;
  nextCursor?: string;
}> {
  const rootsResult = await executeComposioTool(client, policy, {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_LIST_ACCESSIBLE_CUSTOMERS',
    arguments: {},
    signal,
  });
  if (rootsResult.error) throw new Error('Google Ads accessible customer discovery failed');
  // Accessible-customer ordering is not a provider cursor contract. Sort it
  // and bind our cursor to the complete set so reordering is harmless while
  // additions/removals fail closed instead of silently skipping a customer.
  const rootIds = googleAdsAccessibleCustomerIds(rootsResult.data).sort();
  if (rootIds.length > 2_000) {
    console.warn(JSON.stringify({
      event: 'chickpea.managed_connection.google_ads_root_limit_exceeded',
      adapterId: 'composio',
      toolkit: 'googleads',
    }));
    throw new Error('Google Ads accessible customer root limit exceeded');
  }
  const cursor = parseGoogleAdsDiscoveryCursor(cursorValue);
  const rootsVersion = googleAdsRootSetVersion(rootIds);
  if (cursor && cursor.rootsVersion !== rootsVersion) {
    throw new Error('Google Ads customer cursor is stale');
  }
  const requiresCurrency = policy.allowedCapabilities.some((capability) =>
    capability === 'ads.budgets.create' || capability === 'ads.budgets.update_amount'
  );
  let rootIndex = cursor
    ? rootIds.indexOf(cursor.rootId)
    : 0;
  if (rootIndex < 0) throw new Error('Google Ads customer cursor is stale');
  let pageToken = cursor?.pageToken;
  let offset = cursor?.offset ?? 0;
  let rootIsManager = cursor?.managerRoot === true || Boolean(pageToken) || offset > 0;
  const resources: Array<{ providerRef: string; label: string; currencyCode?: string }> = [];
  const seen = new Set<string>();
  let providerCalls = 1;
  const nextPage = (): {
    resources: Array<{ providerRef: string; label: string; currencyCode?: string }>;
    nextCursor?: string;
  } => {
    const rootId = rootIds[rootIndex];
    return {
      resources,
      ...(rootId ? {
        nextCursor: serializeGoogleAdsDiscoveryCursor({
          rootId,
          rootsVersion,
          offset,
          ...(pageToken ? { pageToken } : {}),
          ...(rootIsManager ? { managerRoot: true as const } : {}),
        }),
      } : {}),
    };
  };
  while (rootIndex < rootIds.length) {
    if (providerCalls >= 25) return nextPage();
    const rootId = rootIds[rootIndex]!;
    if (!rootIsManager) {
      const identityResult = await executeComposioTool(client, policy, {
        toolkit: 'googleads',
        tool: 'GOOGLEADS_SEARCH_STREAM_GAQL',
        arguments: {
          customer_id: rootId,
          query: 'SELECT customer.id, customer.descriptive_name, customer.currency_code, ' +
            'customer.time_zone, customer.manager, customer.status, customer.test_account ' +
            'FROM customer LIMIT 1',
          summary_row_setting: 'NO_SUMMARY_ROW',
        },
        signal,
      });
      providerCalls += 1;
      if (identityResult.error) {
        if (!googleAdsCustomerRefused(identityResult.error)) {
          throw new Error('Google Ads customer identity discovery failed');
        }
        console.warn(JSON.stringify({
          event: 'chickpea.managed_connection.google_ads_customer_refused',
          adapterId: 'composio',
          toolkit: 'googleads',
        }));
        rootIndex += 1;
        continue;
      }
      const identities = googleAdsCustomerResources(identityResult.data);
      const root = identities.find(({ providerRef }) => providerRef === rootId) ?? identities[0];
      if (root && !root.manager) {
        if (pageToken || offset !== 0) throw new Error('Google Ads customer cursor is invalid');
        if (!seen.has(root.providerRef) && (!requiresCurrency || root.currencyCode)) {
          seen.add(root.providerRef);
          resources.push({
            providerRef: root.providerRef,
            label: root.label,
            ...(root.currencyCode ? { currencyCode: root.currencyCode } : {}),
          });
        }
        rootIndex += 1;
        pageToken = undefined;
        offset = 0;
        rootIsManager = false;
        if (resources.length >= MANAGED_RESOURCE_PAGE_SIZE) return nextPage();
        continue;
      }
      rootIsManager = true;
    }
    if (providerCalls >= 25) return nextPage();
    const childrenResult = await executeComposioTool(client, policy, {
      toolkit: 'googleads',
      tool: 'GOOGLEADS_LIST_SUB_ACCOUNTS',
      arguments: {
        customer_id: rootId,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
      signal,
    });
    providerCalls += 1;
    if (childrenResult.error) throw new Error('Google Ads client customer discovery failed');
    const children = googleAdsCustomerResources(childrenResult.data)
      .filter(({ manager }) => !manager);
    if (offset > children.length) throw new Error('Google Ads customer cursor is invalid');
    let consumed = 0;
    for (const child of children.slice(offset)) {
      consumed += 1;
      if (!seen.has(child.providerRef) && (!requiresCurrency || child.currencyCode)) {
        seen.add(child.providerRef);
        resources.push({
          providerRef: child.providerRef,
          label: child.label,
          ...(child.currencyCode ? { currencyCode: child.currencyCode } : {}),
        });
      }
      if (resources.length >= MANAGED_RESOURCE_PAGE_SIZE) {
        offset += consumed;
        return nextPage();
      }
    }
    const next = googleAdsNextPageToken(childrenResult.data);
    if (next && next !== pageToken) {
      pageToken = next;
      offset = 0;
    } else {
      rootIndex += 1;
      pageToken = undefined;
      offset = 0;
      rootIsManager = false;
    }
  }
  return { resources };
}

interface GoogleAdsDiscoveryCursor {
  rootId: string;
  rootsVersion: string;
  pageToken?: string;
  offset: number;
  managerRoot?: true;
}

function parseGoogleAdsDiscoveryCursor(value: string | undefined): GoogleAdsDiscoveryCursor | undefined {
  if (!value) return undefined;
  if (!value.startsWith('ga:') || value.length > 2_000) {
    throw new Error('Google Ads customer cursor is invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(value.slice(3)));
  } catch {
    throw new Error('Google Ads customer cursor is invalid');
  }
  if (!isRecord(parsed) || !/^\d{1,20}$/.test(String(parsed.rootId ?? '')) ||
      !/^[a-f0-9]{32}$/.test(String(parsed.rootsVersion ?? '')) ||
      !Number.isInteger(parsed.offset) || Number(parsed.offset) < 0 || Number(parsed.offset) > 2_000 ||
      parsed.pageToken !== undefined && (
        typeof parsed.pageToken !== 'string' || !parsed.pageToken || parsed.pageToken.length > 1_000
      ) || parsed.managerRoot !== undefined && parsed.managerRoot !== true) {
    throw new Error('Google Ads customer cursor is invalid');
  }
  return {
    rootId: String(parsed.rootId),
    rootsVersion: String(parsed.rootsVersion),
    offset: Number(parsed.offset),
    ...(typeof parsed.pageToken === 'string' ? { pageToken: parsed.pageToken } : {}),
    ...(parsed.managerRoot === true ? { managerRoot: true as const } : {}),
  };
}

function serializeGoogleAdsDiscoveryCursor(cursor: GoogleAdsDiscoveryCursor): string {
  return `ga:${encodeURIComponent(JSON.stringify(cursor))}`;
}

function googleAdsRootSetVersion(rootIds: readonly string[]): string {
  return [...md5(new TextEncoder().encode(rootIds.join('\n')))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function validateGoogleAdsSelectedCustomers(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  selected: Array<{ providerRef: string; currencyCode?: string }>,
  signal: AbortSignal,
): Promise<void> {
  const requiresCurrency = policy.allowedCapabilities.some((capability) =>
    capability === 'ads.budgets.create' || capability === 'ads.budgets.update_amount'
  );
  for (let offset = 0; offset < selected.length; offset += 8) {
    await Promise.all(selected.slice(offset, offset + 8).map(async (selection) => {
      const { providerRef } = selection;
      const result = await executeComposioTool(client, policy, {
        toolkit: 'googleads',
        tool: 'GOOGLEADS_SEARCH_STREAM_GAQL',
        arguments: {
          customer_id: providerRef,
          query: 'SELECT customer.id, customer.descriptive_name, customer.currency_code, ' +
            'customer.time_zone, customer.manager, customer.status, customer.test_account ' +
            'FROM customer LIMIT 1',
          summary_row_setting: 'NO_SUMMARY_ROW',
        },
        signal,
      });
      const customer = result.error
        ? undefined
        : googleAdsCustomerResources(result.data)
          .find((candidate) => candidate.providerRef === providerRef && !candidate.manager);
      if (!customer || requiresCurrency && (
        !selection.currencyCode || customer.currencyCode !== selection.currencyCode
      )) {
        throw definiteManagedValidationFailure(
          'Google Ads client customer is no longer accessible',
          1,
        );
      }
    }));
  }
}

// Google can list a customer as accessible and still refuse to open it, for
// example one reached only through a manager or a cancelled account. Other
// authorization errors, such as an unapproved developer token, still fail.
function googleAdsCustomerRefused(error: string): boolean {
  return /"authorizationError"\s*:\s*"(?:USER_PERMISSION_DENIED|CUSTOMER_NOT_ENABLED)"/.test(error);
}

function googleAdsAccessibleCustomerIds(data: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  collectGoogleAdsCustomerIds(data, ids, 0);
  return [...ids];
}

function collectGoogleAdsCustomerIds(
  value: unknown,
  ids: Set<string>,
  depth: number,
): void {
  if (depth > 5 || ids.size >= 2_001) return;
  if (typeof value === 'string') {
    const match = /^(?:customers\/)?(\d{1,20})$/.exec(value.trim());
    if (match?.[1]) ids.add(match[1]);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectGoogleAdsCustomerIds(entry, ids, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (/resource.?names?|customers?|customer.?ids?/i.test(key)) {
      collectGoogleAdsCustomerIds(entry, ids, depth + 1);
    } else if (depth < 2 && (key === 'data' || key === 'results' || key === 'items')) {
      collectGoogleAdsCustomerIds(entry, ids, depth + 1);
    }
  }
}

function googleAdsCustomerResources(data: Record<string, unknown>): Array<{
  providerRef: string;
  label: string;
  manager: boolean;
  currencyCode?: string;
}> {
  const records: Record<string, unknown>[] = [];
  collectGoogleAdsCustomerRecords(data, records, 0);
  const seen = new Set<string>();
  return records.flatMap((record) => {
    const rawId = firstString(record, [
      'id', 'customerId', 'customer_id', 'clientCustomer', 'client_customer',
      'resourceName', 'resource_name',
    ]);
    const match = rawId && /(?:^|customers\/)(\d{1,20})$/.exec(rawId.replaceAll('-', ''));
    const providerRef = match?.[1];
    if (!providerRef || seen.has(providerRef)) return [];
    seen.add(providerRef);
    const name = firstString(record, ['descriptiveName', 'descriptive_name', 'name']);
    const rawCurrency = firstString(record, ['currencyCode', 'currency_code']);
    const currencyCode = rawCurrency && /^[A-Z]{3}$/.test(rawCurrency)
      ? rawCurrency
      : undefined;
    const status = firstString(record, ['status']);
    const manager = record.manager === true || record.isManager === true || record.is_manager === true;
    const test = record.testAccount === true || record.test_account === true;
    const parts = [name || `Google Ads ${providerRef}`, providerRef];
    if (currencyCode) parts.push(currencyCode);
    if (status && /^[A-Z_]{2,40}$/i.test(status)) parts.push(status.toUpperCase());
    if (test) parts.push('TEST');
    return [{
      providerRef,
      label: parts.join(' · ').slice(0, 240),
      manager,
      ...(currencyCode ? { currencyCode } : {}),
    }];
  });
}

function collectGoogleAdsCustomerRecords(
  value: unknown,
  records: Record<string, unknown>[],
  depth: number,
): void {
  if (depth > 6 || records.length >= 2_001) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectGoogleAdsCustomerRecords(entry, records, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  const customer = firstRecord(value, ['customer', 'customerClient', 'customer_client']);
  if (customer) records.push(customer);
  if (firstString(value, [
    'customerId', 'customer_id', 'clientCustomer', 'client_customer',
    'resourceName', 'resource_name',
  ])) records.push(value);
  for (const key of ['data', 'results', 'items', 'customers', 'customerClients', 'customer_clients']) {
    if (key in value) collectGoogleAdsCustomerRecords(value[key], records, depth + 1);
  }
}

function googleAdsNextPageToken(data: Record<string, unknown>): string | undefined {
  const source = isRecord(data.data) ? data.data : data;
  const token = firstString(source, ['nextPageToken', 'next_page_token', 'nextCursor']);
  return token && token.length <= 2_000 ? token : undefined;
}

/** Every Composio SDK client Chickpea builds, so each sends only the project key it is given. */
export async function newComposioSdk(apiKey: string) {
  const { Composio } = await import('@composio/core');
  return new Composio({
    apiKey,
    // Null stops the SDK reading COMPOSIO_USER_API_KEY and COMPOSIO_ORG_API_KEY from the
    // environment and choosing one of them over the project key per operation.
    userApiKey: null,
    orgApiKey: null,
    allowTracking: false,
    // Otherwise every client fetches npm's latest version and logs an upgrade notice.
    disableVersionCheck: true,
    sensitiveFileUploadProtection: true,
  });
}

const COMPOSIO_WRITE_RETRIES = 2;
const COMPOSIO_WRITE_MAX_RETRY_AFTER_MS = 2_000;

/**
 * The SDK sends a POST once. This sends a Composio write again after a transient failure, at
 * most twice, as the SDK's 0.17.0 client did. It retries after no response, a 5xx, or a 429
 * whose Retry-After is at most two seconds. A longer Retry-After fails at once, so a person
 * starting a sign-in does not wait on it. `write` learns when it is a retry, so it can first
 * read back what the lost attempt may have created.
 */
export async function retryComposioWrite<T>(
  write: (retry: boolean) => Promise<T>,
  signal?: AbortSignal,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = abortableDelay,
): Promise<T> {
  for (let retries = 0; ; retries += 1) {
    try {
      return await write(retries > 0);
    } catch (error) {
      const delayMs = retries < COMPOSIO_WRITE_RETRIES && !signal?.aborted
        ? composioWriteRetryDelayMs(error, retries)
        : undefined;
      if (delayMs === undefined) throw error;
      await sleep(delayMs, signal);
      if (signal?.aborted) throw error;
    }
  }
}

function composioWriteRetryDelayMs(error: unknown, retries: number): number | undefined {
  const backoffMs = 500 * 2 ** retries;
  const status = safeHttpStatus(error);
  if (status === 429) {
    if (safeHeader(error, 'retry-after') === undefined) return backoffMs;
    const retryAfterMs = safeRetryAfterMs(error);
    return retryAfterMs !== undefined && retryAfterMs <= COMPOSIO_WRITE_MAX_RETRY_AFTER_MS
      ? retryAfterMs
      : undefined;
  }
  if (status !== undefined) return status >= 500 ? backoffMs : undefined;
  return composioConnectionFailed(error) ? backoffMs : undefined;
}

/**
 * The Composio client's error for a request that got no response. Its timeout subclass is not
 * one: the write ran for a minute and may have landed.
 */
function composioConnectionFailed(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error && !visited.has(current); depth += 1) {
    visited.add(current);
    if (current.constructor.name === 'APIConnectionError') return true;
    current = current.cause;
  }
  return false;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function createComposioClient(
  input: { apiKey: string },
): Promise<ComposioClientLike> {
  const client = await newComposioSdk(input.apiKey);
  return {
    authConfigs: {
      list: (query, requestOptions) => client.authConfigs.list(query, requestOptions),
      create: (toolkit, options, requestOptions) =>
        client.authConfigs.create(toolkit, options, requestOptions),
      get: (id, requestOptions) => client.authConfigs.get(id, requestOptions),
    },
    connectedAccounts: {
      link: (userId, authConfigId, options, requestOptions) =>
        client.connectedAccounts.link(userId, authConfigId, options, requestOptions),
      get: (id, requestOptions) => client.connectedAccounts.get(id, requestOptions),
    },
    sessions: {
      create: (userId, config, requestOptions) =>
        client.sessions.create(userId, config, requestOptions),
    },
    tools: {
      execute: (tool, body, requestOptions) => client.tools.execute(
        tool,
        body,
        requestOptions,
      ),
    },
  };
}

async function getComposioConnectedAccount(input: {
  apiKey: string;
  accountRef: string;
  principalRef: string;
  signal: AbortSignal;
}): Promise<ComposioConnectedAccount> {
  let remoteCallCount = 0;
  const requestAccounts = async (filterByPrincipal: boolean): Promise<unknown[]> => {
    const url = new URL('https://backend.composio.dev/api/v3.1/connected_accounts');
    url.searchParams.append('connected_account_ids', input.accountRef);
    if (filterByPrincipal) url.searchParams.append('user_ids', input.principalRef);
    url.searchParams.set('limit', '1');
    const response = await fetch(url, {
      headers: { 'x-api-key': input.apiKey },
      signal: input.signal,
    });
    remoteCallCount += 1;
    if (!response.ok) {
      throw new ManagedProviderRequestError(
        'provider_unavailable',
        'Composio connected account health could not be checked',
        {
          remoteCallCount,
          providerToolCallCount: 0,
          capabilityToolDispatched: false,
          httpStatus: response.status,
          definiteFailure: false,
        },
      );
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.items)) {
      throw new Error('Composio connected account response was invalid');
    }
    return body.items;
  };

  const filtered = await requestAccounts(true);
  let account = filtered.find((item) => isRecord(item) && item.id === input.accountRef);
  const matchedPrincipalFilter = account !== undefined;
  if (account === undefined) {
    const unfiltered = await requestAccounts(false);
    account = unfiltered.find((item) => isRecord(item) && item.id === input.accountRef);
  }
  if (account === undefined) {
    throw new ManagedAuthorizationExpiredError({
      remoteCallCount,
      providerToolCallCount: 0,
      capabilityToolDispatched: false,
      definiteFailure: true,
    });
  }
  if (!matchedPrincipalFilter && isRecord(account) && account.user_id === undefined) {
    console.error(JSON.stringify({
      event: 'chickpea.managed_connection.account_owner_verification_unavailable',
      adapterId: 'composio',
    }));
    throw new ManagedProviderRequestError(
      'provider_unavailable',
      'Composio connected account ownership could not be verified',
      {
        remoteCallCount,
        providerToolCallCount: 0,
        capabilityToolDispatched: false,
        definiteFailure: false,
      },
    );
  }
  if (
    !isRecord(account) ||
    typeof account.id !== 'string' ||
    typeof account.status !== 'string' ||
    typeof account.is_disabled !== 'boolean' ||
    ('user_id' in account && typeof account.user_id !== 'string') ||
    !isRecord(account.toolkit) ||
    typeof account.toolkit.slug !== 'string' ||
    !/^[A-Za-z0-9_.:@-]{1,256}$/.test(account.id) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(account.toolkit.slug)
  ) {
    throw new Error('Composio connected account response was invalid');
  }
  return {
    id: account.id,
    status: account.status,
    isDisabled: account.is_disabled,
    toolkit: account.toolkit.slug.toLowerCase(),
    ...(typeof account.user_id === 'string' ? { userId: account.user_id } : {}),
  };
}

/**
 * Inspect one exact connected account through the ownership-filtered REST API.
 * Reconciliation shares this path with runtime validation so it never relies
 * on SDK response fields that omit the remote account owner.
 */
export async function inspectComposioConnectedAccount(input: {
  apiKey: string;
  accountRef: string;
  principalRef: string;
  toolkit: string;
  signal: AbortSignal;
}): Promise<'match' | 'missing' | 'mismatch' | 'transient'> {
  let account: ComposioConnectedAccount;
  try {
    account = await getComposioConnectedAccount(input);
  } catch (error) {
    if (error instanceof ManagedAuthorizationExpiredError) return 'missing';
    return 'transient';
  }
  if (account.id !== input.accountRef || account.toolkit !== input.toolkit.toLowerCase() ||
      account.userId !== undefined && account.userId !== input.principalRef) {
    return 'mismatch';
  }
  if (account.isDisabled) return 'missing';
  const status = account.status.toUpperCase();
  if (status === 'ACTIVE') return 'match';
  if (status === 'INITIALIZING' || status === 'INITIATED') return 'transient';
  return 'missing';
}

async function revokeComposioAccount(input: {
  apiKey: string;
  accountRef: string;
  signal: AbortSignal;
}): Promise<void> {
  const accountId = encodeURIComponent(input.accountRef);
  // Delete only this Composio account. Google revocation is grant-wide for a
  // user/OAuth-client pair: a live canary proved that revoke_on_delete=true on
  // one duplicate Calendar account immediately invalidates its sibling. Since
  // Composio does not expose a stable non-secret upstream identity for every
  // Google toolkit, Chickpea cannot decide whether a sibling shares the grant.
  const response = await fetch(
    `https://backend.composio.dev/api/v3.1/connected_accounts/${accountId}?revoke_on_delete=false`,
    {
      method: 'DELETE',
      headers: { 'x-api-key': input.apiKey },
      signal: input.signal,
    },
  );
  if (response.status === 404) return;
  if (response.ok) {
    const body: unknown = await response.json();
    if (!isRecord(body) || body.success !== true) {
      throw new Error('Composio connected account cleanup response was invalid');
    }
    console.info(JSON.stringify({
      event: 'chickpea.managed_connection.remote_account_deleted',
      adapterId: 'composio',
      accountRef: input.accountRef,
    }));
    return;
  }
  throw new Error(`Composio connected account cleanup failed with HTTP ${response.status}`);
}

function sessionConfig(
  policy: ConnectionAccountManagedPolicy,
  tool: string,
): Record<string, unknown> {
  return {
    toolkits: [policy.toolkit],
    tools: { [policy.toolkit]: { enable: [tool] } },
    connectedAccounts: { [policy.toolkit]: policy.accountRef },
    manageConnections: false,
    sessionPreset: 'direct_tools',
    sandbox: { enable: false },
  };
}

function boundedSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(60_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,80}$/.test(name) ? name : 'UnknownError';
}

function safeHttpStatus(error: unknown): number | undefined {
  const visited = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 8 && isRecord(current) && !visited.has(current); depth += 1) {
    visited.add(current);
    for (const value of [current.status, current.statusCode]) {
      if (Number.isInteger(value) && Number(value) >= 400 && Number(value) <= 599) {
        return Number(value);
      }
    }
    current = current.cause;
  }
  return undefined;
}

function safeHeaderInteger(error: unknown, name: string): number | undefined {
  const value = safeHeader(error, name);
  if (!value || !/^\d{1,12}$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function safeRetryAfterMs(error: unknown): number | undefined {
  const seconds = safeHeaderInteger(error, 'retry-after');
  return seconds === undefined ? undefined : Math.min(seconds * 1_000, 86_400_000);
}

function safeHeader(error: unknown, name: string): string | undefined {
  const visited = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 8 && isRecord(current) && !visited.has(current); depth += 1) {
    visited.add(current);
    const headers = current.headers;
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    if (isRecord(headers)) {
      const value = headers[name] ?? headers[name.toLowerCase()];
      if (typeof value === 'string' && value.length <= 128) return value;
    }
    current = current.cause;
  }
  return undefined;
}

function requiredString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(`${name} is required`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) throw new Error(`${name} is invalid`);
  return normalized;
}

function analyticsDateRange(input: Record<string, unknown>): Record<string, string> {
  return {
    startDate: requiredString(input.startDate, 'startDate', 10),
    endDate: requiredString(input.endDate, 'endDate', 10),
  };
}

function analyticsNamedFields(
  value: unknown,
  name: string,
  maxItems: number,
  required = false,
): Array<{ name: string }> | undefined {
  if (value === undefined && !required) return undefined;
  const values = requiredStringArray(value, name, maxItems, 128);
  return values.map((field) => ({ name: field }));
}

function analyticsPivotArguments(input: Record<string, unknown>): Record<string, unknown> {
  const rowDimensions = requiredStringArray(input.rowDimensions, 'rowDimensions', 3, 128);
  const columnDimensions = input.columnDimensions === undefined
    ? []
    : requiredStringArray(input.columnDimensions, 'columnDimensions', 2, 128);
  const dimensions = [...rowDimensions, ...columnDimensions];
  const pivots: Record<string, unknown>[] = [{
    fieldNames: rowDimensions,
    limit: boundedInteger(input.rowLimit, 1, 1_000, 100),
    offset: boundedInteger(input.offset, 0, 100_000, 0),
  }];
  if (columnDimensions.length > 0) {
    pivots.push({
      fieldNames: columnDimensions,
      limit: boundedInteger(input.columnLimit, 1, 100, 20),
    });
  }
  return {
    property: requiredString(input.property, 'property', 1_000),
    dateRanges: [analyticsDateRange(input)],
    dimensions: dimensions.map((name) => ({ name })),
    metrics: analyticsNamedFields(input.metrics, 'metrics', 5, true),
    pivots,
    returnPropertyQuota: input.returnPropertyQuota === true,
  };
}

function analyticsFunnelArguments(input: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(input.steps) || input.steps.length < 2 || input.steps.length > 10) {
    throw new Error('steps are invalid');
  }
  const steps = input.steps.map((step) => {
    if (!isRecord(step)) throw new Error('funnel step is invalid');
    return {
      name: requiredString(step.name, 'step name', 80),
      isDirectlyFollowedBy: false,
      filterExpression: {
        funnelEventFilter: {
          eventName: requiredString(step.eventName, 'eventName', 40),
        },
      },
    };
  });
  const breakdown = optionalString(input.breakdownDimension, 'breakdownDimension', 128);
  return {
    property: requiredString(input.property, 'property', 1_000),
    dateRanges: [analyticsDateRange(input)],
    funnel: { isOpenFunnel: input.openFunnel === true, steps },
    ...(breakdown ? { funnelBreakdown: { breakdownDimension: { name: breakdown } } } : {}),
    limit: boundedInteger(input.limit, 1, 1_000, 100),
    returnPropertyQuota: input.returnPropertyQuota === true,
  };
}

function analyticsQuotaRemaining(data: Record<string, unknown>): number | undefined {
  const quota = isRecord(data.propertyQuota)
    ? data.propertyQuota
    : isRecord(data.property_quota) ? data.property_quota : undefined;
  if (!quota) return undefined;
  const remaining: number[] = [];
  for (const value of Object.values(quota)) {
    if (!isRecord(value)) continue;
    const candidate = value.remaining;
    if (Number.isInteger(candidate) && Number(candidate) >= 0) remaining.push(Number(candidate));
  }
  return remaining.length ? Math.min(...remaining) : undefined;
}

type HubSpotObjectType = keyof typeof HUBSPOT_OBJECT_PROPERTIES;

function hubSpotCreateCapability(
  objectType: HubSpotObjectType,
  fields: Readonly<Record<string, string>>,
): ComposioCapability {
  return {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_CREATE_CRM_OBJECT_WITH_PROPERTIES',
    arguments: (input) => ({
      objectType,
      properties: hubSpotWriteProperties(input, fields, false),
      associations: [],
    }),
    sanitize: (data) => projectHubSpotRecord(data, objectType),
  };
}

function hubSpotUpdateCapability(
  objectType: HubSpotObjectType,
  fields: Readonly<Record<string, string>>,
): ComposioCapability {
  return {
    toolkit: 'hubspot',
    tool: 'HUBSPOT_PARTIALLY_UPDATE_CRM_OBJECT_BY_ID',
    arguments: (input) => ({
      objectType,
      objectId: requiredString(input.objectId, 'objectId', 256),
      properties: hubSpotWriteProperties(input, fields, true),
    }),
    sanitize: (data) => projectHubSpotRecord(data, objectType),
  };
}

function hubSpotSearchArguments(input: Record<string, unknown>): Record<string, unknown> {
  const objectType = hubSpotObjectType(input.objectType);
  let filterGroups: Array<{ filters: Array<Record<string, string>> }> | undefined;
  if (input.filters !== undefined) {
    if (!Array.isArray(input.filters) || input.filters.length > 6) {
      throw new Error('filters are invalid');
    }
    filterGroups = [{
      filters: input.filters.map((filter) => {
        if (!isRecord(filter)) throw new Error('filter is invalid');
        const propertyName = hubSpotReadProperty(objectType, filter.property);
        const operator = optionalEnum(filter.operator, 'operator', [
          'EQ', 'NEQ', 'LT', 'LTE', 'GT', 'GTE', 'CONTAINS_TOKEN',
          'NOT_CONTAINS_TOKEN', 'HAS_PROPERTY', 'NOT_HAS_PROPERTY',
        ]);
        if (!operator) throw new Error('filter operator is invalid');
        const value = optionalString(filter.value, 'filter value', 2_000);
        const valueFree = operator === 'HAS_PROPERTY' || operator === 'NOT_HAS_PROPERTY';
        if (valueFree !== (value === undefined)) throw new Error('filter value is invalid');
        return { propertyName, operator, ...(value ? { value } : {}) };
      }),
    }];
  }
  let sorts: Array<{ propertyName: string; direction: string }> | undefined;
  if (input.sort !== undefined) {
    if (!isRecord(input.sort)) throw new Error('sort is invalid');
    const propertyName = hubSpotReadProperty(objectType, input.sort.property);
    const direction = optionalEnum(input.sort.direction, 'direction', ['ascending', 'descending']);
    if (!direction) throw new Error('sort direction is invalid');
    sorts = [{ propertyName, direction: direction === 'ascending' ? 'ASCENDING' : 'DESCENDING' }];
  }
  const after = optionalString(input.after, 'after', 4);
  if (after && (!/^\d{1,4}$/.test(after) || Number(after) >= 10_000)) {
    throw new Error('after is invalid');
  }
  return {
    objectType,
    query: optionalString(input.query, 'query', 2_000),
    filterGroups,
    sorts,
    properties: hubSpotReadProperties(objectType, input.properties),
    after,
    limit: boundedInteger(input.limit, 1, 100, 25),
  };
}

function hubSpotObjectType(value: unknown): HubSpotObjectType {
  if (typeof value !== 'string' || !HUBSPOT_OBJECT_TYPES.includes(value as HubSpotObjectType)) {
    throw new Error('HubSpot object type is invalid');
  }
  return value as HubSpotObjectType;
}

function requiredHubSpotAssociationType(value: unknown, name: string): string {
  const normalized = requiredString(value, name, 32);
  if (!['contacts', 'companies', 'deals', 'tickets'].includes(normalized)) {
    throw new Error(`${name} is invalid`);
  }
  return normalized;
}

function requiredHubSpotPipelineType(value: unknown): string {
  const normalized = requiredString(value, 'objectType', 32);
  if (normalized !== 'deals' && normalized !== 'tickets') {
    throw new Error('objectType is invalid');
  }
  return normalized;
}

function requiredHubSpotAssociationCategory(value: unknown): string {
  const category = optionalEnum(value, 'associationCategory', [
    'HUBSPOT_DEFINED', 'USER_DEFINED', 'INTEGRATOR_DEFINED',
  ]);
  if (!category) throw new Error('associationCategory is invalid');
  return category;
}

function hubSpotAssociationObjectTypes(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 4) throw new Error(`${name} is invalid`);
  return value.map((entry) => requiredHubSpotAssociationType(entry, name));
}

function hubSpotReadProperties(
  objectType: HubSpotObjectType,
  value: unknown,
): string[] {
  if (value === undefined) return [...HUBSPOT_OBJECT_PROPERTIES[objectType]];
  if (!Array.isArray(value) || value.length > 20 || value.length < 1) {
    throw new Error('properties are invalid');
  }
  return value.map((entry) => hubSpotReadProperty(objectType, entry));
}

function hubSpotReadProperty(objectType: HubSpotObjectType, value: unknown): string {
  const property = requiredString(value, 'property', 128);
  if (!HUBSPOT_OBJECT_PROPERTIES[objectType].includes(property)) {
    throw new Error('HubSpot property is not allowlisted');
  }
  return property;
}

function hubSpotWriteProperties(
  input: Record<string, unknown>,
  fields: Readonly<Record<string, string>>,
  allowObjectId: boolean,
): Record<string, string> {
  const allowedInput = new Set([
    ...Object.keys(fields),
    ...(allowObjectId ? ['objectId'] : []),
  ]);
  if (Object.keys(input).some((key) => !allowedInput.has(key))) {
    throw new Error('HubSpot capability arguments are invalid');
  }
  const properties: Record<string, string> = {};
  for (const [localName, providerName] of Object.entries(fields)) {
    const value = input[localName];
    if (value === undefined) continue;
    if (typeof value === 'string') {
      if (!value.trim() || value.length > 65_536) throw new Error(`${localName} is invalid`);
      properties[providerName] = value;
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      properties[providerName] = String(value);
      continue;
    }
    throw new Error(`${localName} is invalid`);
  }
  if (Object.keys(properties).length === 0) throw new Error('HubSpot properties are required');
  return properties;
}

function projectHubSpotAccount(data: Record<string, unknown>): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const hubId = source.hubId ?? source.hub_id ?? source.portalId ?? source.portal_id;
  const portalId = typeof hubId === 'string' && /^\d{1,32}$/.test(hubId)
    ? hubId
    : Number.isSafeInteger(hubId) && Number(hubId) > 0 ? String(hubId) : undefined;
  const email = firstString(source, ['email', 'userEmail', 'user_email']);
  const userId = source.userId ?? source.user_id;
  return {
    ...(portalId ? { portalId } : {}),
    ...(email && email.length <= 320 ? { email } : {}),
    ...(typeof userId === 'string' && userId.length <= 256 || Number.isSafeInteger(userId)
      ? { userId: String(userId) }
      : {}),
  };
}

function projectHubSpotPage(
  data: Record<string, unknown>,
  objectType: HubSpotObjectType,
  requestedProperties?: unknown,
): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const results = firstArray(source, ['results', 'items'])
    .flatMap((entry) => isRecord(entry)
      ? [projectHubSpotRecord(entry, objectType, requestedProperties)]
      : []);
  const paging = isRecord(source.paging) ? source.paging : undefined;
  const next = paging && isRecord(paging.next) ? paging.next : undefined;
  const nextCursor = next ? firstString(next, ['after', 'cursor']) : undefined;
  const total = Number.isSafeInteger(source.total) && Number(source.total) >= 0
    ? Number(source.total)
    : undefined;
  return {
    objectType,
    results,
    ...(nextCursor && nextCursor.length <= 256 ? { nextCursor } : {}),
    ...(total === undefined ? {} : { total }),
  };
}

function projectHubSpotRecord(
  data: Record<string, unknown>,
  objectType: HubSpotObjectType,
  requestedProperties?: unknown,
): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const propertiesSource = isRecord(source.properties) ? source.properties : {};
  const properties: Record<string, string | number | boolean | null> = {};
  const projectedProperties = requestedProperties === undefined
    ? HUBSPOT_OBJECT_PROPERTIES[objectType]
    : hubSpotReadProperties(objectType, requestedProperties);
  for (const name of projectedProperties) {
    const value = propertiesSource[name];
    if (value === null || typeof value === 'boolean' ||
        typeof value === 'number' && Number.isFinite(value) ||
        typeof value === 'string' && value.length <= 65_536) {
      properties[name] = value;
    }
  }
  const id = firstString(source, ['id', 'objectId', 'object_id']);
  const createdAt = firstString(source, ['createdAt', 'created_at']);
  const updatedAt = firstString(source, ['updatedAt', 'updated_at']);
  return {
    objectType,
    ...(id && id.length <= 256 ? { id } : {}),
    ...(hubSpotDisplayName(objectType, properties) ? {
      displayName: hubSpotDisplayName(objectType, properties),
    } : {}),
    properties,
    ...(createdAt && createdAt.length <= 128 ? { createdAt } : {}),
    ...(updatedAt && updatedAt.length <= 128 ? { updatedAt } : {}),
    ...(typeof source.archived === 'boolean' ? { archived: source.archived } : {}),
  };
}

function hubSpotDisplayName(
  objectType: HubSpotObjectType,
  properties: Record<string, string | number | boolean | null>,
): string | undefined {
  const text = (name: string) => typeof properties[name] === 'string'
    ? String(properties[name]).trim()
    : '';
  const candidate = objectType === 'contacts'
    ? [text('firstname'), text('lastname')].filter(Boolean).join(' ') || text('email')
    : objectType === 'companies' ? text('name') || text('domain')
    : objectType === 'deals' ? text('dealname')
    : objectType === 'tickets' ? text('subject')
    : objectType === 'notes' ? text('hs_note_body').slice(0, 160)
    : objectType === 'tasks' ? text('hs_task_subject')
    : objectType === 'meetings' ? text('hs_meeting_title')
    : text('hs_call_title');
  return candidate ? candidate.slice(0, 240) : undefined;
}

function projectHubSpotOwners(data: Record<string, unknown>): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const results = firstArray(source, ['results', 'items']).flatMap((owner) => {
    if (!isRecord(owner)) return [];
    const id = firstString(owner, ['id', 'ownerId', 'owner_id']);
    if (!id || id.length > 256) return [];
    const firstName = firstString(owner, ['firstName', 'first_name']);
    const lastName = firstString(owner, ['lastName', 'last_name']);
    const email = firstString(owner, ['email']);
    const userId = owner.userId ?? owner.user_id;
    return [{
      id,
      ...(firstName && firstName.length <= 240 ? { firstName } : {}),
      ...(lastName && lastName.length <= 240 ? { lastName } : {}),
      ...(email && email.length <= 320 ? { email } : {}),
      ...(typeof userId === 'string' && userId.length <= 256 || Number.isSafeInteger(userId)
        ? { userId: String(userId) }
        : {}),
      ...(typeof owner.archived === 'boolean' ? { archived: owner.archived } : {}),
    }];
  });
  return { results, ...hubSpotPaging(source) };
}

function projectHubSpotPipelines(data: Record<string, unknown>): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const results = firstArray(source, ['results', 'items']).flatMap((pipeline) => {
    if (!isRecord(pipeline)) return [];
    const id = firstString(pipeline, ['id']);
    const label = firstString(pipeline, ['label', 'name']);
    if (!id || !label || id.length > 256 || label.length > 240) return [];
    const stages = firstArray(pipeline, ['stages']).flatMap((stage) => {
      if (!isRecord(stage)) return [];
      const stageId = firstString(stage, ['id']);
      const stageLabel = firstString(stage, ['label', 'name']);
      if (!stageId || !stageLabel || stageId.length > 256 || stageLabel.length > 240) return [];
      return [{
        id: stageId,
        label: stageLabel,
        ...(Number.isInteger(stage.displayOrder) ? { displayOrder: Number(stage.displayOrder) } : {}),
        ...(typeof stage.archived === 'boolean' ? { archived: stage.archived } : {}),
      }];
    });
    return [{
      id,
      label,
      stages,
      ...(Number.isInteger(pipeline.displayOrder)
        ? { displayOrder: Number(pipeline.displayOrder) }
        : {}),
      ...(typeof pipeline.archived === 'boolean' ? { archived: pipeline.archived } : {}),
    }];
  });
  return { results };
}

function projectHubSpotAssociations(data: Record<string, unknown>): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const results = firstArray(source, ['results', 'items', 'associations']).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const id = firstString(entry, ['id', 'toObjectId', 'to_object_id']);
    if (!id || id.length > 256) return [];
    return [{ id }];
  });
  return { results, ...hubSpotPaging(source) };
}

function projectHubSpotAssociationTypes(data: Record<string, unknown>): Record<string, unknown> {
  const source = hubSpotPayload(data);
  const results = firstArray(source, ['results', 'items', 'labels']).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const rawTypeId = entry.typeId ?? entry.associationTypeId ?? entry.type_id;
    const typeId = Number.isSafeInteger(rawTypeId) && Number(rawTypeId) > 0
      ? Number(rawTypeId)
      : undefined;
    const category = firstString(entry, ['category', 'associationCategory']);
    const label = firstString(entry, ['label', 'name']);
    if (!typeId || !category || ![
      'HUBSPOT_DEFINED', 'USER_DEFINED', 'INTEGRATOR_DEFINED',
    ].includes(category)) return [];
    return [{ typeId, category, ...(label && label.length <= 240 ? { label } : {}) }];
  });
  return { results };
}

function hubSpotPaging(source: Record<string, unknown>): Record<string, string> {
  const paging = isRecord(source.paging) ? source.paging : undefined;
  const next = paging && isRecord(paging.next) ? paging.next : undefined;
  const nextCursor = next ? firstString(next, ['after', 'cursor']) : undefined;
  return nextCursor && nextCursor.length <= 256 ? { nextCursor } : {};
}

function hubSpotPayload(data: Record<string, unknown>): Record<string, unknown> {
  return isRecord(data.data) ? data.data : data;
}

function gongWorkspaces(data: Record<string, unknown>): Array<{
  providerRef: string;
  label: string;
}> {
  const source = gongPayload(data);
  const entries = firstArray(source, ['workspaces', 'records', 'results', 'items']);
  const seen = new Set<string>();
  return entries.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const providerRef = firstString(entry, ['id', 'workspaceId', 'workspace_id']);
    const name = firstString(entry, ['name', 'workspaceName', 'workspace_name']);
    if (!providerRef || !/^\d{1,20}$/.test(providerRef) || seen.has(providerRef)) return [];
    seen.add(providerRef);
    return [{ providerRef, label: (name || `Gong workspace ${providerRef}`).slice(0, 240) }];
  });
}

function projectGongWorkspaces(
  data: Record<string, unknown>,
  selectedWorkspaceId: string,
  workspaceHandle: string,
): Record<string, unknown> {
  const workspace = gongWorkspaces(data).find(({ providerRef }) =>
    providerRef === selectedWorkspaceId);
  if (!workspace) throw new Error('Selected Gong workspace is no longer accessible');
  return { workspaces: [{ handle: workspaceHandle, label: workspace.label }] };
}

function projectGongUsers(data: Record<string, unknown>): Record<string, unknown> {
  const source = gongPayload(data);
  const users = firstArray(source, ['users', 'records', 'results', 'items']).slice(0, 100)
    .flatMap((user) => {
      if (!isRecord(user)) return [];
      const id = firstString(user, ['id', 'userId', 'user_id']);
      if (!id || !/^\d{1,20}$/.test(id)) return [];
      const firstName = firstString(user, ['firstName', 'first_name']);
      const lastName = firstString(user, ['lastName', 'last_name']);
      const email = firstString(user, ['email']);
      const title = firstString(user, ['title', 'jobTitle', 'job_title']);
      return [{
        id,
        ...(firstName && firstName.length <= 240 ? { firstName } : {}),
        ...(lastName && lastName.length <= 240 ? { lastName } : {}),
        ...(email && email.length <= 320 ? { email } : {}),
        ...(title && title.length <= 240 ? { title } : {}),
        ...(typeof user.active === 'boolean' ? { active: user.active } : {}),
      }];
    });
  return { users, ...gongPaging(source) };
}

function projectGongCalls(
  data: Record<string, unknown>,
  selectedWorkspaceId: string,
  requireWorkspace: boolean,
): Record<string, unknown> {
  const source = gongPayload(data);
  const calls = firstArray(source, ['calls', 'records', 'results', 'items']).slice(0, 100)
    .flatMap((call) => {
      if (!isRecord(call)) return [];
      try {
        return [projectGongCall(call, selectedWorkspaceId, requireWorkspace)];
      } catch {
        return [];
      }
    });
  return { calls, ...gongPaging(source) };
}

function projectGongCall(
  data: Record<string, unknown>,
  selectedWorkspaceId: string,
  requireWorkspace: boolean,
): Record<string, unknown> {
  const payload = gongPayload(data);
  const source = firstRecord(payload, ['call', 'record', 'result']) ?? payload;
  const id = firstString(source, ['id', 'callId', 'call_id']);
  if (!id || !/^\d{1,20}$/.test(id)) throw new Error('Gong call response is invalid');
  const workspaceId = firstString(source, ['workspaceId', 'workspace_id']);
  if (workspaceId && workspaceId !== selectedWorkspaceId || requireWorkspace && !workspaceId) {
    throw new Error('Gong call does not belong to the selected workspace');
  }
  const title = firstString(source, ['title', 'name']);
  const startedAt = firstString(source, ['started', 'startedAt', 'started_at', 'scheduled']);
  const endedAt = firstString(source, ['ended', 'endedAt', 'ended_at']);
  const direction = firstString(source, ['direction']);
  const system = firstString(source, ['system', 'media']);
  const duration = source.duration ?? source.durationMs ?? source.duration_ms;
  return {
    id,
    ...(title && title.length <= 2_000 ? { title } : {}),
    ...(startedAt && startedAt.length <= 128 ? { startedAt } : {}),
    ...(endedAt && endedAt.length <= 128 ? { endedAt } : {}),
    ...(direction && direction.length <= 80 ? { direction } : {}),
    ...(system && system.length <= 120 ? { system } : {}),
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0
      ? { duration }
      : {}),
  };
}

function projectGongTranscript(
  data: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const source = gongPayload(data);
  const callId = requiredGongId(input.callId, 'callId');
  const maxSegments = boundedInteger(input.maxSegments, 1, 100, 50);
  const maxCharacters = boundedInteger(input.maxCharacters, 1_000, 100_000, 50_000);
  const transcriptRoots = firstArray(source, [
    'callTranscripts', 'call_transcripts', 'transcripts', 'records', 'results',
  ]);
  const matching = transcriptRoots.find((entry) => isRecord(entry) &&
    firstString(entry, ['callId', 'call_id', 'id']) === callId);
  const root: unknown = matching ?? (transcriptRoots.length === 1 ? transcriptRoots[0] : source);
  const rawSegments: Array<Record<string, unknown>> = [];
  collectGongTranscriptSegments(root, rawSegments, 0, 1_000);
  const segments: Array<Record<string, unknown>> = [];
  let characters = 0;
  let truncated = false;
  for (const raw of rawSegments) {
    if (segments.length >= maxSegments || characters >= maxCharacters) {
      truncated = true;
      break;
    }
    const text = firstString(raw, ['text', 'sentence', 'content']);
    if (!text) continue;
    const remaining = maxCharacters - characters;
    const safeText = text.slice(0, Math.min(remaining, 4_000));
    if (safeText.length < text.length) truncated = true;
    characters += safeText.length;
    const speakerId = firstString(raw, ['speakerId', 'speaker_id']);
    const speakerName = firstString(raw, ['speakerName', 'speaker_name', 'speaker']);
    const start = raw.start ?? raw.startTime ?? raw.start_time;
    const end = raw.end ?? raw.endTime ?? raw.end_time;
    segments.push({
      text: safeText,
      ...(speakerId && speakerId.length <= 256 ? { speakerId } : {}),
      ...(speakerName && speakerName.length <= 240 ? { speakerName } : {}),
      ...(typeof start === 'number' && Number.isFinite(start) ? { start } : {}),
      ...(typeof end === 'number' && Number.isFinite(end) ? { end } : {}),
    });
  }
  if (rawSegments.length > segments.length) truncated = true;
  return {
    callId,
    segments,
    characterCount: characters,
    truncated,
    ...gongPaging(source),
  };
}

function collectGongTranscriptSegments(
  value: unknown,
  output: Array<Record<string, unknown>>,
  depth: number,
  maximum: number,
): void {
  if (depth > 5 || output.length >= maximum) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectGongTranscriptSegments(entry, output, depth + 1, maximum);
    return;
  }
  if (!isRecord(value)) return;
  if (firstString(value, ['text', 'sentence', 'content'])) {
    output.push(value);
    return;
  }
  for (const key of ['transcript', 'segments', 'sentences', 'monologues', 'content']) {
    if (key in value) collectGongTranscriptSegments(value[key], output, depth + 1, maximum);
  }
}

function projectGongMetricPage(data: Record<string, unknown>): Record<string, unknown> {
  const source = gongPayload(data);
  const entries = firstArray(source, [
    'records', 'results', 'items', 'metrics', 'scorecards', 'activityScorecards',
    'tasks', 'trackers', 'callOutcomes', 'call_outcomes',
  ]).slice(0, 100);
  return {
    items: entries.flatMap((entry) => {
      const projected = projectGongSafeValue(entry, 0);
      return isRecord(projected) ? [projected] : [];
    }),
    ...gongPaging(source),
  };
}

function projectGongSafeValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.slice(0, 4_000);
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((entry) => projectGongSafeValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 40)) {
    if (/password|secret|api.?key|access.?token|refresh.?token/i.test(key)) continue;
    const safe = projectGongSafeValue(entry, depth + 1);
    if (safe !== undefined) projected[key] = safe;
  }
  return projected;
}

type GoogleAdsReportResource =
  | 'customer'
  | 'campaign'
  | 'ad_group'
  | 'ad_group_ad'
  | 'keyword_view'
  | 'campaign_budget';

const GOOGLE_ADS_METRICS = {
  impressions: 'metrics.impressions',
  clicks: 'metrics.clicks',
  costMicros: 'metrics.cost_micros',
  conversions: 'metrics.conversions',
  conversionValue: 'metrics.conversions_value',
  ctr: 'metrics.ctr',
  averageCpc: 'metrics.average_cpc',
  averageCpm: 'metrics.average_cpm',
} as const;

const GOOGLE_ADS_LOSS_SHARES = {
  searchBudgetLostImpressionShare: 'search_budget_lost_impression_share',
  searchRankLostImpressionShare: 'search_rank_lost_impression_share',
} as const;

const GOOGLE_ADS_CAMPAIGN_METRICS = {
  ...GOOGLE_ADS_METRICS,
  searchBudgetLostImpressionShare: 'metrics.search_budget_lost_impression_share',
  searchRankLostImpressionShare: 'metrics.search_rank_lost_impression_share',
} as const;

function googleAdsReportCapability(resource: GoogleAdsReportResource): ComposioCapability {
  return {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_SEARCH_STREAM_GAQL',
    arguments: (input) => ({
      customer_id: requiredGoogleAdsId(input.customerId, 'customerId'),
      query: googleAdsReportQuery(resource, input),
      summary_row_setting: 'NO_SUMMARY_ROW',
    }),
    sanitize: resource === 'campaign' ? projectGoogleAdsCampaignReport : projectGoogleAdsResult,
  };
}

function googleAdsReportQuery(
  resource: GoogleAdsReportResource,
  input: Record<string, unknown>,
): string {
  if (resource === 'customer') {
    return 'SELECT customer.id, customer.descriptive_name, customer.currency_code, ' +
      'customer.time_zone, customer.manager, customer.status, customer.test_account ' +
      'FROM customer LIMIT 1';
  }
  if (resource === 'campaign_budget') {
    const limit = boundedInteger(input.limit, 1, 500, 100);
    return 'SELECT campaign_budget.id, campaign_budget.name, campaign_budget.status, ' +
      'campaign_budget.amount_micros, campaign_budget.total_amount_micros, ' +
      'campaign_budget.delivery_method, campaign_budget.period, campaign_budget.type, ' +
      'campaign_budget.explicitly_shared, campaign_budget.reference_count ' +
      `FROM campaign_budget WHERE campaign_budget.status != 'REMOVED' LIMIT ${limit}`;
  }
  const baseFields: Record<Exclude<GoogleAdsReportResource, 'customer' | 'campaign_budget'>, string[]> = {
    campaign: [
      'campaign.id', 'campaign.name', 'campaign.status',
      'campaign.advertising_channel_type', 'campaign.campaign_budget',
    ],
    ad_group: [
      'campaign.id', 'campaign.name', 'ad_group.id', 'ad_group.name',
      'ad_group.status', 'ad_group.type',
    ],
    ad_group_ad: [
      'campaign.id', 'campaign.name', 'ad_group.id', 'ad_group.name',
      'ad_group_ad.ad.id', 'ad_group_ad.status', 'ad_group_ad.ad.type',
      'ad_group_ad.ad.final_urls',
    ],
    keyword_view: [
      'campaign.id', 'campaign.name', 'ad_group.id', 'ad_group.name',
      'ad_group_criterion.criterion_id', 'ad_group_criterion.status',
      'ad_group_criterion.negative', 'ad_group_criterion.keyword.text',
      'ad_group_criterion.keyword.match_type', 'ad_group_criterion.cpc_bid_micros',
    ],
  };
  const allowedMetrics = Object.keys(
    resource === 'campaign' ? GOOGLE_ADS_CAMPAIGN_METRICS : GOOGLE_ADS_METRICS,
  ) as Array<keyof typeof GOOGLE_ADS_CAMPAIGN_METRICS>;
  const metricKeys = optionalEnumArray(input.metrics, 'metrics', allowedMetrics, 8) ??
    ['impressions', 'clicks', 'costMicros', 'conversions'];
  const orderKey = optionalEnum(input.orderBy, 'orderBy', allowedMetrics);
  if (orderKey && !metricKeys.includes(orderKey)) metricKeys.push(orderKey);
  const metrics = metricKeys.map((key) => GOOGLE_ADS_CAMPAIGN_METRICS[key]);
  const startDate = requiredGoogleAdsDate(input.startDate, 'startDate');
  const endDate = requiredGoogleAdsDate(input.endDate, 'endDate');
  const status = optionalEnum(input.status, 'status', ['ENABLED', 'PAUSED']);
  const statusField = resource === 'campaign'
    ? 'campaign.status'
    : resource === 'ad_group'
    ? 'ad_group.status'
    : resource === 'ad_group_ad'
    ? 'ad_group_ad.status'
    : 'ad_group_criterion.status';
  const orderDirection = optionalEnum(input.orderDirection, 'orderDirection', ['ASC', 'DESC']) ?? 'DESC';
  const limit = boundedInteger(input.limit, 1, 500, 100);
  const campaignIds = optionalGoogleAdsCampaignIds(input.campaignIds);
  if (campaignIds && resource !== 'campaign') throw new Error('campaignIds is invalid');
  if (campaignIds && limit < campaignIds.length) throw new Error('limit is invalid');
  const where = [
    `segments.date BETWEEN '${startDate}' AND '${endDate}'`,
    `${statusField} != 'REMOVED'`,
    ...(status ? [`${statusField} = '${status}'`] : []),
    ...(campaignIds ? [`campaign.id IN (${campaignIds.join(', ')})`] : []),
  ];
  return `SELECT ${[...baseFields[resource], ...metrics].join(', ')} ` +
    `FROM ${resource} WHERE ${where.join(' AND ')} ` +
    `${orderKey ? `ORDER BY ${GOOGLE_ADS_CAMPAIGN_METRICS[orderKey]} ${orderDirection} ` : ''}` +
    `LIMIT ${limit}`;
}

function optionalGoogleAdsCampaignIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 50 ||
      new Set(value).size !== value.length ||
      !value.every((id) => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id))) {
    throw new Error('campaignIds is invalid');
  }
  return value;
}

function googleAdsCampaignUpdate(
  field: 'name' | 'status',
  fixedValue?: string,
): ComposioCapability {
  // Composio googleads 20261211_00 intentionally exposes asymmetric mutate
  // envelopes: campaigns require operation_type and omit update_mask, while
  // ad groups infer both the operation and changed fields from `update`.
  return {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_CAMPAIGNS',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      const value = fixedValue ?? requiredString(input.name, 'name', 128);
      return googleAdsMutationArguments(customerId, [{
        operation_type: 'update',
        update: {
          resource_name: googleAdsResourceName(
            customerId, 'campaigns', input.campaignId, 'campaignId',
          ),
          [field]: value,
        },
      }], context);
    },
    sanitize: projectGoogleAdsMutation,
  };
}

function googleAdsAdGroupUpdate(
  field: 'name' | 'status',
  fixedValue?: string,
): ComposioCapability {
  return {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_AD_GROUPS',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      const value = fixedValue ?? requiredString(input.name, 'name', 128);
      return googleAdsMutationArguments(customerId, [{ update: {
        resource_name: googleAdsResourceName(
          customerId, 'adGroups', input.adGroupId, 'adGroupId',
        ),
        [field]: value,
      } }], context);
    },
    sanitize: projectGoogleAdsMutation,
  };
}

function googleAdsKeywordUpdate(status: 'PAUSED' | 'ENABLED'): ComposioCapability {
  return {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_AD_GROUP_CRITERIA',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      const adGroupId = requiredGoogleAdsId(input.adGroupId, 'adGroupId');
      const criterionId = requiredGoogleAdsId(input.criterionId, 'criterionId');
      return googleAdsMutationArguments(customerId, [{
        update: {
          resource_name: `customers/${customerId}/adGroupCriteria/${adGroupId}~${criterionId}`,
          status,
        },
        update_mask: 'status',
      }], context);
    },
    sanitize: projectGoogleAdsMutation,
  };
}

function googleAdsAdUpdate(status: 'PAUSED' | 'ENABLED'): ComposioCapability {
  return {
    toolkit: 'googleads',
    tool: 'GOOGLEADS_MUTATE_AD_GROUP_ADS',
    arguments: (input, context) => {
      const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
      const adGroupId = requiredGoogleAdsId(input.adGroupId, 'adGroupId');
      const adId = requiredGoogleAdsId(input.adId, 'adId');
      return googleAdsMutationArguments(customerId, [{
        update: {
          resource_name: `customers/${customerId}/adGroupAds/${adGroupId}~${adId}`,
          status,
        },
        update_mask: 'status',
      }], context);
    },
    sanitize: projectGoogleAdsMutation,
  };
}

/** In a check, Google validates the operations and applies none (validate_only), the call COMPOSIO_CHECK_TOOLS admits. */
function googleAdsMutationArguments(
  customerId: string,
  operations: Record<string, unknown>[],
  context: ComposioCallContext | undefined,
): Record<string, unknown> {
  return {
    customer_id: customerId,
    operations,
    validate_only: context?.mode === 'check',
    partial_failure: false,
  };
}

function googleAdsResourceName(
  customerId: string,
  collection: 'campaigns' | 'campaignBudgets' | 'adGroups',
  value: unknown,
  name: string,
): string {
  return `customers/${customerId}/${collection}/${requiredGoogleAdsId(value, name)}`;
}

export function requiredGoogleAdsId(value: unknown, name: string): string {
  const id = requiredString(value, name, 20).replaceAll('-', '').replaceAll(' ', '');
  if (!/^\d{1,20}$/.test(id)) throw new Error(`${name} is invalid`);
  return id;
}

function requiredGoogleAdsAmount(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 10_000_000_000_000) {
    throw new Error('amountMicros is invalid');
  }
  return Number(value);
}

export function requiredGoogleAdsDate(value: unknown, name: string): string {
  const date = requiredString(value, name, 10);
  const time = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) ||
      new Date(time).toISOString().slice(0, 10) !== date) throw new Error(`${name} is invalid`);
  return date;
}

function requiredCurrencyCode(value: unknown): string {
  const code = requiredString(value, 'currencyCode', 3);
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('currencyCode is invalid');
  return code;
}

function requiredEnum<T extends string>(
  value: unknown,
  name: string,
  values: readonly T[],
): T {
  const candidate = optionalEnum(value, name, values);
  if (!candidate) throw new Error(`${name} is invalid`);
  return candidate;
}

function requiredUrlArray(value: unknown, name: string, maximum: number): string[] {
  const urls = requiredStringArray(value, name, maximum, 2_000);
  for (const entry of urls) {
    const url = new URL(entry);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error(`${name} is invalid`);
    }
  }
  return urls;
}

function googleAdsTextAssets(
  value: unknown,
  name: string,
  maximum: number,
  maxLength: number,
): Array<{ text: string }> {
  return requiredStringArray(value, name, maximum, maxLength).map((text) => ({ text }));
}

function projectGoogleAdsResult(data: Record<string, unknown>): Record<string, unknown> {
  const source = isRecord(data.data) ? data.data : data;
  const projected = projectGoogleAdsSafeValue(source, 0);
  return isRecord(projected) ? projected : { items: [] };
}

function projectGoogleAdsCampaignReport(
  data: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const projected = projectGoogleAdsResult(data);
  const lossShares = (Object.keys(GOOGLE_ADS_LOSS_SHARES) as Array<keyof typeof GOOGLE_ADS_LOSS_SHARES>)
    .filter((key) => (Array.isArray(input.metrics) && input.metrics.includes(key)) || input.orderBy === key);
  const campaignIds = optionalGoogleAdsCampaignIds(input.campaignIds);
  if (!lossShares.length && !campaignIds) return projected;
  const reported = new Set<string>();
  for (const row of googleAdsCampaignRows(projected)) {
    const campaign = row.campaign as Record<string, unknown>;
    if (typeof campaign.id === 'string' || typeof campaign.id === 'number') reported.add(String(campaign.id));
    if (!lossShares.length) continue;
    const metrics = isRecord(row.metrics) ? row.metrics : {};
    row.lossShares = Object.fromEntries(lossShares.map((key) => [
      key, googleAdsLossShare(metrics[key] ?? metrics[GOOGLE_ADS_LOSS_SHARES[key]]),
    ]));
  }
  return campaignIds
    ? { ...projected, campaignsWithoutRows: campaignIds.filter((id) => !reported.has(id)) }
    : projected;
}

function googleAdsCampaignRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(googleAdsCampaignRows);
  if (!isRecord(value)) return [];
  if (isRecord(value.campaign)) return [value];
  return Object.values(value).flatMap(googleAdsCampaignRows);
}

// Google reports a loss share from 0 to 0.9, and anything above 0.9 as exactly 0.9001; a value a
// float conversion moved off 0.9001 still means above 90%.
function googleAdsLossShare(value: unknown):
  | { reading: 'measured'; value: number }
  | { reading: 'above_90_percent' | 'not_reported' } {
  if (typeof value !== 'number') return { reading: 'not_reported' };
  if (value > 0.9 && value <= 1) return { reading: 'above_90_percent' };
  if (value >= 0 && value <= 0.9) return { reading: 'measured', value };
  return { reading: 'not_reported' };
}

function projectGoogleAdsSafeValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.slice(0, 4_000);
  if (depth >= 5) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((entry) => projectGoogleAdsSafeValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 80)) {
    if (/password|secret|api.?key|access.?token|refresh.?token|developer.?token/i.test(key)) {
      continue;
    }
    const safe = projectGoogleAdsSafeValue(entry, depth + 1);
    if (safe !== undefined) projected[key] = safe;
  }
  return projected;
}

function projectGoogleAdsMutation(data: Record<string, unknown>): Record<string, unknown> {
  const failures = [data, isRecord(data.data) ? data.data : {}]
    .flatMap((level) => [level.partial_failure_error, level.partialFailureError])
    .filter(reportsPartialFailure);
  if (failures.length > 0) {
    // Composio calls a partly refused request successful, and the refused operations may sit
    // beside applied ones, so the outcome is unknown rather than failed.
    const codes = [...new Set(failures.flatMap((failure) => isRecord(failure) ? googleAdsErrorCodes(failure) : []))]
      .slice(0, 5);
    throw new ManagedProviderRequestError(
      'ambiguous',
      `Google Ads refused part of this request${codes.length ? ` (${codes.join(', ')})` : ''}; ` +
        'other operations in it may have applied. Read the current state before retrying.',
      { remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: true },
    );
  }
  const projected = projectGoogleAdsResult(data);
  return { successful: data.successful !== false, result: projected };
}

function reportsPartialFailure(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  return !isRecord(value) || Object.keys(value).length > 0;
}

/** Google's error enum values, such as RESOURCE_NOT_FOUND; never its free text, which can echo the request. */
function googleAdsErrorCodes(failure: Record<string, unknown>): string[] {
  const codes = new Set<string>();
  for (const detail of Array.isArray(failure.details) ? failure.details : []) {
    for (const error of isRecord(detail) && Array.isArray(detail.errors) ? detail.errors : []) {
      const code = isRecord(error) ? error.error_code ?? error.errorCode : undefined;
      for (const value of isRecord(code) ? Object.values(code) : []) {
        if (typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value)) codes.add(value);
      }
    }
  }
  return [...codes];
}

function projectYouTubeResult(data: Record<string, unknown>): Record<string, unknown> {
  return projectGoogleAdsResult(data);
}

function projectYouTubeMutation(data: Record<string, unknown>): Record<string, unknown> {
  return { successful: data.successful !== false, result: projectYouTubeResult(data) };
}

function youtubeChannels(data: Record<string, unknown>): Array<{
  providerRef: string;
  label: string;
}> {
  const seen = new Set<string>();
  return youtubeItems(data).flatMap((item) => {
    const providerRef = youtubeResourceId(item);
    if (!providerRef || seen.has(providerRef)) return [];
    const snippet = isRecord(item.snippet) ? item.snippet : {};
    const title = firstString(snippet, ['title', 'customUrl', 'custom_url']);
    seen.add(providerRef);
    return [{
      providerRef,
      label: (title ? `${title} · ${providerRef}` : `YouTube channel ${providerRef}`).slice(0, 240),
    }];
  });
}

function projectSelectedYouTubeVideos(
  data: Record<string, unknown>,
  channelId: string,
): Record<string, unknown> {
  const items = youtubeItems(data);
  if (items.length === 0 || !youtubeVideosBelongToChannel(data, channelId)) {
    throw new Error('YouTube video is not owned by the selected channel');
  }
  return projectYouTubeResult(data);
}

function projectSelectedYouTubePlaylists(
  data: Record<string, unknown>,
  channelId: string,
): Record<string, unknown> {
  const items = youtubeItems(data).filter((item) => youtubeItemChannelId(item) === channelId);
  const projected = projectGoogleAdsSafeValue({
    items,
    ...(youtubeNextPageToken(data) ? { nextPageToken: youtubeNextPageToken(data) } : {}),
  }, 0);
  return isRecord(projected) ? projected : { items: [] };
}

function youtubeVideosBelongToChannel(data: Record<string, unknown>, channelId: string): boolean {
  const items = youtubeItems(data);
  return items.length > 0 && items.every((item) => youtubeItemChannelId(item) === channelId);
}

function youtubePlaylistBelongsToChannel(
  data: Record<string, unknown>,
  playlistId: string,
  channelId: string,
): boolean {
  return youtubeItems(data).some((item) =>
    youtubeResourceId(item) === playlistId && youtubeItemChannelId(item) === channelId);
}

function youtubePlaylistContainsVideo(
  data: Record<string, unknown>,
  playlistId: string,
  videoId: string,
): boolean {
  return youtubeItems(data).some((item) => {
    const snippet = isRecord(item.snippet) ? item.snippet : undefined;
    const contentDetails = isRecord(item.contentDetails) ? item.contentDetails : undefined;
    const resourceId = snippet && isRecord(snippet.resourceId) ? snippet.resourceId : undefined;
    return firstString(snippet ?? {}, ['playlistId', 'playlist_id']) === playlistId &&
      (firstString(resourceId ?? {}, ['videoId', 'video_id']) === videoId ||
        firstString(contentDetails ?? {}, ['videoId', 'video_id']) === videoId);
  });
}

function youtubeItems(data: Record<string, unknown>): Record<string, unknown>[] {
  const source = isRecord(data.data) ? data.data : data;
  return firstArray(source, ['items', 'channels', 'videos', 'playlists', 'results'])
    .flatMap((item) => isRecord(item) ? [item] : []);
}

function youtubeResourceId(item: Record<string, unknown>): string | undefined {
  if (typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.id)) return item.id;
  if (!isRecord(item.id)) return undefined;
  return firstString(item.id, ['channelId', 'videoId', 'playlistId']);
}

function youtubeMutationResourceId(data: Record<string, unknown>): string | undefined {
  const source = isRecord(data.data) ? data.data : data;
  const direct = youtubeResourceId(source);
  if (direct) return direct;
  for (const key of ['item', 'playlist', 'playlistItem', 'video', 'comment', 'resource', 'result']) {
    const nested = source[key];
    if (!isRecord(nested)) continue;
    const value = youtubeResourceId(nested);
    if (value) return value;
  }
  return youtubeItems(source).map(youtubeResourceId).find(Boolean);
}

function youtubeItemChannelId(item: Record<string, unknown>): string | undefined {
  const snippet = isRecord(item.snippet) ? item.snippet : undefined;
  const value = snippet
    ? firstString(snippet, ['channelId', 'channel_id'])
    : firstString(item, ['channelId', 'channel_id']);
  return value && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

function youtubeNextPageToken(data: Record<string, unknown>): string | undefined {
  const source = isRecord(data.data) ? data.data : data;
  const token = firstString(source, ['nextPageToken', 'next_page_token']);
  return token && token.length <= 2_000 ? token : undefined;
}

function gongPaging(source: Record<string, unknown>): Record<string, string> {
  const records = isRecord(source.records) ? source.records : undefined;
  const paging = isRecord(source.paging) ? source.paging : undefined;
  const next = paging && isRecord(paging.next) ? paging.next : undefined;
  const cursor = firstString(source, ['cursor', 'nextCursor', 'next_cursor']) ??
    (records ? firstString(records, ['cursor', 'nextCursor', 'next_cursor']) : undefined) ??
    (next ? firstString(next, ['cursor', 'after']) : undefined);
  return cursor && cursor.length <= 2_000 ? { nextCursor: cursor } : {};
}

function gongPayload(data: Record<string, unknown>): Record<string, unknown> {
  return isRecord(data.data) ? data.data : data;
}

function requiredGongId(value: unknown, name: string): string {
  const id = requiredString(value, name, 20);
  if (!/^\d{1,20}$/.test(id)) throw new Error(`${name} is invalid`);
  return id;
}

function optionalGongIds(value: unknown, name: string, maxItems: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`${name} is invalid`);
  const ids = value.map((entry) => requiredGongId(entry, name));
  return ids.length ? ids : undefined;
}

function requiredEnumArray<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  maxItems: number,
): T[] {
  const result = optionalEnumArray(value, name, allowed, maxItems);
  if (!result?.length) throw new Error(`${name} is invalid`);
  return result;
}

function optionalEnumArray<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  maxItems: number,
): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`${name} is invalid`);
  const result = value.map((entry) => {
    const candidate = optionalEnum(entry, name, allowed);
    if (!candidate) throw new Error(`${name} is invalid`);
    return candidate;
  });
  return result.length ? result : undefined;
}

function firstRecord(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  for (const key of keys) if (isRecord(source[key])) return source[key] as Record<string, unknown>;
  return undefined;
}

function optionalString(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return requiredString(value, name, maxLength);
}

function requiredContentString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new Error(`${name} is invalid`);
  }
  return value;
}

function optionalContentString(
  value: unknown,
  name: string,
  maxLength: number,
): string | undefined {
  if (value === undefined || value === null ||
      typeof value === 'string' && !value.trim()) return undefined;
  return requiredContentString(value, name, maxLength);
}

function optionalStringArray(
  value: unknown,
  name: string,
  maxItems: number,
  maxItemLength: number,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`${name} is invalid`);
  const normalized = value.map((entry) => requiredString(entry, name, maxItemLength));
  return normalized.length > 0 ? normalized : undefined;
}

function requiredStringArray(
  value: unknown,
  name: string,
  maxItems: number,
  maxItemLength: number,
): string[] {
  const normalized = optionalStringArray(value, name, maxItems, maxItemLength);
  if (!normalized?.length) throw new Error(`${name} is invalid`);
  return normalized;
}

function optionalInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  return boundedInteger(value, minimum, maximum, minimum);
}

function requiredCellMatrix(value: unknown): Array<Array<string | number | boolean | null>> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 500) {
    throw new Error('cell values are invalid');
  }
  const rows = value.map((row) => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 100) {
      throw new Error('cell values are invalid');
    }
    return row.map((cell) => {
      if (cell === null || typeof cell === 'boolean' ||
          typeof cell === 'number' && Number.isFinite(cell) ||
          typeof cell === 'string' && cell.length <= 10_000) return cell;
      throw new Error('cell values are invalid');
    });
  });
  if (JSON.stringify(rows).length > 100_000) throw new Error('cell values are invalid');
  return rows;
}

function notionSorts(value: unknown): Array<{
  property_name: string;
  ascending: boolean;
}> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 10) throw new Error('Notion sorts are invalid');
  return value.map((sort) => {
    if (!isRecord(sort) || typeof sort.ascending !== 'boolean') {
      throw new Error('Notion sort is invalid');
    }
    return {
      property_name: requiredString(sort.propertyName, 'propertyName', 2_000),
      ascending: sort.ascending,
    };
  });
}

function notionProperties(value: unknown): Array<{
  name: string;
  type: string;
  value: string;
}> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100 ||
      JSON.stringify(value).length > 100_000) {
    throw new Error('Notion properties are invalid');
  }
  const allowedTypes = [
    'title', 'rich_text', 'number', 'select', 'multi_select', 'date', 'checkbox',
    'url', 'email', 'phone_number', 'status',
  ] as const;
  return value.map((property) => {
    if (!isRecord(property)) throw new Error('Notion property is invalid');
    const type = optionalEnum(property.type, 'type', allowedTypes);
    if (!type) throw new Error('Notion property type is invalid');
    return {
      name: requiredString(property.name, 'name', 2_000),
      type,
      value: requiredContentString(property.value, 'value', 10_000),
    };
  });
}

function notionContentBlocks(value: unknown): Array<{
  content_block: Record<string, unknown>;
}> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100 ||
      JSON.stringify(value).length > 100_000) {
    throw new Error('Notion content blocks are invalid');
  }
  const textTypes = [
    'paragraph', 'heading_1', 'heading_2', 'heading_3', 'bulleted_list_item',
    'numbered_list_item', 'to_do', 'toggle', 'callout', 'quote',
  ] as const;
  return value.map((block) => {
    if (!isRecord(block)) throw new Error('Notion content block is invalid');
    if (block.type === 'divider') {
      return { content_block: { block_property: 'divider' } };
    }
    const type = optionalEnum(block.type, 'type', textTypes);
    if (!type) throw new Error('Notion content block type is invalid');
    return {
      content_block: {
        block_property: type,
        content: requiredContentString(block.content, 'content', 2_000),
      },
    };
  });
}

function slidesRequests(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 25 ||
      JSON.stringify(value).length > 100_000) {
    throw new Error('slide operations are invalid');
  }
  return value.map((operation) => {
    if (!isRecord(operation) || typeof operation.kind !== 'string') {
      throw new Error('slide operation is invalid');
    }
    if (operation.kind === 'replace_all_text') {
      return {
        replaceAllText: {
          containsText: {
            text: requiredString(operation.findText, 'findText', 2_000),
            matchCase: operation.matchCase === true,
          },
          replaceText: requiredContentString(operation.replaceText, 'replaceText', 20_000),
        },
      };
    }
    if (operation.kind === 'insert_text') {
      return {
        insertText: {
          objectId: requiredString(operation.objectId, 'objectId', 1_000),
          text: requiredContentString(operation.text, 'text', 100_000),
          insertionIndex: optionalInteger(operation.insertionIndex, 0, 10_000_000),
        },
      };
    }
    if (operation.kind === 'create_slide') {
      const layout = optionalEnum(operation.layout, 'layout', [
        'BLANK', 'CAPTION_ONLY', 'MAIN_POINT', 'ONE_COLUMN_TEXT', 'SECTION_HEADER',
        'SECTION_TITLE_AND_DESCRIPTION', 'TITLE', 'TITLE_AND_BODY', 'TITLE_AND_TWO_COLUMNS',
        'TITLE_ONLY', 'BIG_NUMBER',
      ]);
      return {
        createSlide: {
          objectId: optionalString(operation.slideId, 'slideId', 1_000),
          insertionIndex: optionalInteger(operation.insertionIndex, 0, 10_000),
          ...(layout ? { slideLayoutReference: { predefinedLayout: layout } } : {}),
        },
      };
    }
    throw new Error('slide operation is unsupported');
  });
}

function optionalEnum<T extends string>(
  value: unknown,
  name: string,
  values: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !values.includes(value as T)) throw new Error(`${name} is invalid`);
  return value as T;
}

function quotaLimit(value: string | undefined, fallback: number): number | undefined {
  if (value === undefined) return fallback;
  if (!/^\d{1,10}$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 1_000_000_000
    ? parsed
    : undefined;
}

function requireToolkit(value: string): ManagedConnectorHeader {
  const connector = MANAGED_CONNECTOR_CATALOG.connector(value);
  if (!connector) {
    throw new Error('Composio toolkit is unsupported');
  }
  return connector;
}

function injectManagedResourceArguments(
  connector: ManagedConnectorHeader,
  policy: ConnectionAccountManagedPolicy,
  arguments_: Record<string, unknown>,
): Record<string, unknown> {
  if (!connector.resources?.length) return arguments_;
  const output = { ...arguments_ };
  for (const resource of connector.resources) {
    if (resource.providerArgument in output) {
      throw new Error(`${resource.providerArgument} is provider-controlled`);
    }
    const handle = output[resource.localArgument];
    if (typeof handle !== 'string') {
      if (resource.required) throw new Error(`${resource.localArgument} is required`);
      continue;
    }
    const selected = policy.resourceConstraints?.[resource.key]?.find(
      (candidate) => candidate.handle === handle,
    );
    if (!selected) throw new Error('Managed connection resource is not selected');
    output[resource.providerArgument] = selected.providerRef;
  }
  return output;
}

function validateManagedResourceMetadata(
  policy: ConnectionAccountManagedPolicy,
  capability: string,
  input: Record<string, unknown>,
): void {
  if (policy.toolkit !== 'googleads' ||
      !['ads.budgets.create', 'ads.budgets.update_amount'].includes(capability)) return;
  const customerId = requiredGoogleAdsId(input.customerId, 'customerId');
  const currencyCode = requiredCurrencyCode(input.currencyCode);
  const selected = policy.resourceConstraints?.customerIds?.find(
    ({ providerRef }) => providerRef === customerId,
  );
  if (!selected || selected.currencyCode !== currencyCode) {
    throw new Error('currencyCode does not match the selected Google Ads account');
  }
}

const MANAGED_RESOURCE_PAGE_SIZE = 250;
const MANAGED_RESOURCE_CURSOR_PREFIX = 'mr:';

interface ManagedResourceCursor {
  providerCursor?: string;
  offset: number;
}

function managedResourceCursor(
  value: string | undefined,
  acceptLegacyProviderCursor = false,
): ManagedResourceCursor {
  if (!value) return { offset: 0 };
  if (!value.startsWith(MANAGED_RESOURCE_CURSOR_PREFIX)) {
    if (acceptLegacyProviderCursor && value.length <= 2_000) {
      return { providerCursor: value, offset: 0 };
    }
    throw new Error('Managed resource cursor is invalid');
  }
  const match = /^mr:(\d{1,4}):(.*)$/.exec(value);
  if (!match?.[1] || match[2] === undefined) {
    throw new Error('Managed resource cursor is invalid');
  }
  const offset = Number(match[1]);
  const providerCursor = decodeURIComponent(match[2]);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2_000 ||
      offset % MANAGED_RESOURCE_PAGE_SIZE !== 0 || providerCursor.length > 2_000) {
    throw new Error('Managed resource cursor is invalid');
  }
  return { offset, ...(providerCursor ? { providerCursor } : {}) };
}

function managedResourcePage(
  resources: Array<{ providerRef: string; label: string }>,
  cursor: ManagedResourceCursor,
  nextProviderCursor?: string,
): {
  resources: Array<{ providerRef: string; label: string }>;
  nextCursor?: string;
} {
  const page = resources.slice(cursor.offset, cursor.offset + MANAGED_RESOURCE_PAGE_SIZE);
  const nextOffset = cursor.offset + MANAGED_RESOURCE_PAGE_SIZE;
  const nextCursor = nextOffset < resources.length
    ? `${MANAGED_RESOURCE_CURSOR_PREFIX}${nextOffset}:` +
      encodeURIComponent(cursor.providerCursor ?? '')
    : nextProviderCursor
      ? `${MANAGED_RESOURCE_CURSOR_PREFIX}0:${encodeURIComponent(nextProviderCursor)}`
      : undefined;
  return {
    resources: page,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

function searchConsoleSites(data: Record<string, unknown>): Array<{
  providerRef: string;
  label: string;
}> {
  const entries = firstArray(data, ['siteEntry', 'siteEntries', 'sites']);
  const seen = new Set<string>();
  return entries.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const providerRef = firstString(entry, ['siteUrl', 'site_url']);
    if (!providerRef || providerRef.length > 2_000 || seen.has(providerRef)) return [];
    seen.add(providerRef);
    const permission = firstString(entry, ['permissionLevel', 'permission_level']);
    return [{
      providerRef,
      label: (permission ? `${providerRef} (${permission})` : providerRef).slice(0, 240),
    }];
  });
}

function analyticsProperties(data: Record<string, unknown>): {
  resources: Array<{ providerRef: string; label: string }>;
  nextCursor?: string;
} {
  const summaries = firstArray(data, [
    'accountSummaries', 'account_summaries', 'items',
  ]);
  const resources: Array<{ providerRef: string; label: string }> = [];
  const seen = new Set<string>();
  for (const summary of summaries) {
    if (!isRecord(summary)) continue;
    const accountLabel = firstString(summary, ['displayName', 'display_name', 'name']);
    for (const property of firstArray(summary, ['propertySummaries', 'property_summaries', 'properties'])) {
      if (!isRecord(property)) continue;
      const providerRef = firstString(property, ['property', 'name']);
      if (!providerRef || !/^properties\/\d{1,32}$/.test(providerRef) || seen.has(providerRef)) {
        continue;
      }
      seen.add(providerRef);
      const displayName = firstString(property, ['displayName', 'display_name']) ?? providerRef;
      const label = accountLabel && accountLabel !== summary.name
        ? `${displayName} — ${accountLabel}`
        : displayName;
      resources.push({ providerRef, label: label.slice(0, 240) });
    }
  }
  const nextCursor = firstString(data, ['nextPageToken', 'next_page_token', 'nextCursor']);
  return {
    resources,
    ...(nextCursor && nextCursor.length <= 2_000 ? { nextCursor } : {}),
  };
}

function firstArray(source: Record<string, unknown>, keys: readonly string[]): unknown[] {
  for (const key of keys) if (Array.isArray(source[key])) return source[key] as unknown[];
  return [];
}

function firstString(
  source: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function requireToolkitVersion(toolkit: string): string {
  const version = composioToolkitVersion(toolkit);
  if (!version) throw new Error('Composio toolkit version is not pinned');
  return version;
}

function requireHttpsUrl(value: string, name: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${name} is invalid`);
  return url;
}

function requiredPublicHttpsUrl(value: unknown, name: string): string {
  const raw = requiredString(value, name, 2_000);
  const url = requireHttpsUrl(raw, name);
  const host = url.hostname.toLowerCase();
  // Domains may resolve to public IPv6 normally, but literal IPv6 targets are
  // unnecessary for thumbnails and easy to disguise with mapped/private forms.
  const ipv6Literal = host.startsWith('[') && host.endsWith(']');
  if (url.port && url.port !== '443' || ipv6Literal ||
      host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host === '0.0.0.0' ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) {
    throw new Error(`${name} must be a public HTTPS URL`);
  }
  return url.toString();
}

export function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error('numeric capability argument is invalid');
  }
  return Number(value);
}

function identityResult(data: Record<string, unknown>): Record<string, unknown> {
  return data;
}

function projectWorkspaceSearch(data: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of ['next_page_token', 'nextPageToken', 'resultSizeEstimate']) {
    copyPrimitive(data, output, key);
  }
  for (const collection of ['spreadsheets', 'documents', 'files', 'items']) {
    if (!Array.isArray(data[collection])) continue;
    output.items = data[collection].slice(0, 100).flatMap((item) =>
      isRecord(item) ? [projectArtifactSummary(item)] : []);
    break;
  }
  return Object.keys(output).length > 0 ? output : projectCreatedArtifact(data);
}

function projectArtifactSummary(source: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of [
    'id', 'spreadsheetId', 'documentId', 'presentationId', 'name', 'title', 'mimeType',
    'createdTime', 'modifiedTime', 'webViewLink', 'web_view_link', 'display_url', 'starred',
    'trashed', 'shared',
  ]) copyPrimitive(source, output, key);
  return output;
}

function projectCreatedArtifact(data: Record<string, unknown>): Record<string, unknown> {
  const output = projectArtifactSummary(data);
  for (const key of [
    'url', 'uri', 'downloadUrl', 'download_url', 'contentUrl', 'content_url', 'filename',
    'fileName', 'thumbnailUrl', 'contentSize', 'mime_type', 'revisionId',
  ]) copyPrimitive(data, output, key);
  return Object.keys(output).length > 0 ? output : data;
}

function projectExportArtifact(data: Record<string, unknown>): Record<string, unknown> {
  return projectCreatedArtifact(data);
}

function projectSpreadsheetMetadata(data: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  copyPrimitive(data, output, 'spreadsheetId');
  if (isRecord(data.properties)) {
    output.properties = projectKeys(data.properties, ['title', 'locale', 'timeZone']);
  }
  if (Array.isArray(data.sheets)) {
    output.sheets = data.sheets.slice(0, 256).flatMap((sheet) => {
      if (!isRecord(sheet) || !isRecord(sheet.properties)) return [];
      const properties = projectKeys(sheet.properties, [
        'sheetId', 'title', 'index', 'sheetType', 'hidden',
      ]);
      if (isRecord(sheet.properties.gridProperties)) {
        properties.gridProperties = projectKeys(sheet.properties.gridProperties, [
          'rowCount', 'columnCount', 'frozenRowCount', 'frozenColumnCount',
        ]);
      }
      return [{ properties }];
    });
  }
  return Object.keys(output).length > 0 ? output : projectCreatedArtifact(data);
}

function projectDocumentStructure(data: Record<string, unknown>): Record<string, unknown> {
  return data;
}

function projectPresentation(data: Record<string, unknown>): Record<string, unknown> {
  return data;
}

function projectPresentationPage(data: Record<string, unknown>): Record<string, unknown> {
  return data;
}

function projectNotionSearch(data: Record<string, unknown>): Record<string, unknown> {
  const source = isRecord(data.data) ? data.data : data;
  const output: Record<string, unknown> = {};
  for (const key of ['next_cursor', 'has_more', 'type']) copyPrimitive(source, output, key);
  for (const collection of ['results', 'items', 'pages', 'databases']) {
    if (!Array.isArray(source[collection])) continue;
    output.items = source[collection].slice(0, 100).flatMap((item) => {
      if (!isRecord(item)) return [];
      const projected = projectKeys(item, [
        'id', 'object', 'url', 'created_time', 'last_edited_time', 'archived', 'in_trash',
      ]);
      const title = notionTitle(item);
      if (title) projected.title = title;
      return [projected];
    });
    break;
  }
  return output;
}

/**
 * The Notion person who approved this sign-in: Notion keeps one page list per
 * person and workspace. `unnamed` when Notion answers without a user owner,
 * so the caller records the Chickpea member who signed in; `failed` when
 * Notion answers with an error, which fails the sign-in: a person kept from
 * an earlier sign-in could be another Notion account, and the personal and
 * team check would trust it. A call that throws is retried by the sign-in's
 * next poll, as a thrown listing call is.
 */
async function notionSignInPerson(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  signal: AbortSignal,
): Promise<{ status: 'named'; person: string } | { status: 'unnamed' } | { status: 'failed' }> {
  const result = await executeComposioTool(client, policy, {
    toolkit: 'notion',
    tool: 'NOTION_GET_ABOUT_ME',
    arguments: {},
    signal,
  });
  if (result.error) return { status: 'failed' };
  const source = isRecord(result.data.data) ? result.data.data : result.data;
  const bot = isRecord(source.bot) ? source.bot : {};
  const owner = isRecord(bot.owner) ? bot.owner : {};
  const user = isRecord(owner.user) ? owner.user : {};
  if (owner.type !== 'user' || typeof bot.workspace_id !== 'string' || typeof user.id !== 'string') {
    return { status: 'unnamed' };
  }
  const person = `notion:${bot.workspace_id}:${user.id}`;
  return MANAGED_SIGN_IN_PERSON.test(person) ? { status: 'named', person } : { status: 'unnamed' };
}

/** Reads one Notion tool; undefined when the provider reports that the call did not succeed. */
type NotionReader = (
  tool: string,
  arguments_: Record<string, unknown>,
) => Promise<Record<string, unknown> | undefined>;

function notionReader(
  client: ComposioClientLike,
  policy: ConnectionAccountManagedPolicy,
  signal: AbortSignal,
): NotionReader {
  return async (tool, arguments_) => {
    const result = await executeComposioTool(client, policy, {
      toolkit: 'notion', tool, arguments: arguments_, signal,
    });
    if (result.error) return undefined;
    return isRecord(result.data.data) ? result.data.data : result.data;
  };
}

const NOTION_LISTING_PAGES = 20;
const NOTION_LISTING_LOOKUPS = 20;

/**
 * The pages and databases a Notion credential reaches, each with the page or
 * database Notion names as its parent. A data source stands for its
 * database. Undefined when the first listing call fails.
 */
async function listNotionPages(read: NotionReader): Promise<NotionPageListing | undefined> {
  const listed = new Map<NotionId, {
    kind: NotionListedPage['kind'];
    label: string;
    parent: NotionParent | 'unknown';
  }>();
  const dataSources = new Map<NotionId, NotionId>();
  const unparented: NotionId[] = [];
  const record = (
    id: NotionId,
    kind: NotionListedPage['kind'],
    label: string | undefined,
    parent: NotionParent | 'unknown' | 'missing',
  ) => {
    const earlier = listed.get(id);
    if (earlier) {
      // A database first seen through its data source may name its own parent later.
      if (earlier.parent === 'unknown' && parent !== 'unknown' && parent !== 'missing') earlier.parent = parent;
      return;
    }
    if (parent === 'missing') unparented.push(id);
    listed.set(id, {
      kind,
      label: label?.slice(0, 240) || `Untitled Notion ${kind}`,
      parent: parent === 'missing' ? 'unknown' : parent,
    });
  };
  let complete = false;
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < NOTION_LISTING_PAGES; pageNumber += 1) {
    let source: Record<string, unknown> | undefined;
    try {
      source = await read('NOTION_FETCH_DATA', {
        fetch_type: 'all',
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
    } catch (error) {
      if (pageNumber === 0) throw error;
    }
    if (!source) {
      if (pageNumber === 0) return undefined;
      break;
    }
    const results = Array.isArray(source.results) ? source.results : [];
    const items = results.length > 0 ? results : Array.isArray(source.values) ? source.values : [];
    for (const item of items) {
      const id = isRecord(item) ? parseNotionId(item.id) : undefined;
      if (!id || !isRecord(item)) continue;
      const object = item.object ?? item.type;
      if (object === 'data_source') {
        const owner = notionDataSourceDatabase(item);
        if (!owner) continue;
        dataSources.set(id, owner.database);
        record(owner.database, 'database', notionTitle(item), owner.parent ?? 'unknown');
      } else if (object === 'page' || object === 'database') {
        record(id, object, notionTitle(item), item.parent === undefined
          ? 'missing'
          : notionParent(item.parent) ?? 'unknown');
      }
    }
    const next = typeof source.next_cursor === 'string' && source.next_cursor ? source.next_cursor : undefined;
    if (source.has_more !== true || !next) {
      complete = true;
      break;
    }
    cursor = next;
  }
  const stillUnparented = unparented.filter((id) => listed.get(id)!.parent === 'unknown');
  for (const id of stillUnparented.slice(0, NOTION_LISTING_LOOKUPS)) {
    const item = listed.get(id)!;
    try {
      const object = item.kind === 'page'
        ? await read('NOTION_RETRIEVE_PAGE', { page_id: id })
        : await read('NOTION_FETCH_DATABASE', { database_id: id });
      item.parent = notionParent(object?.parent) ?? 'unknown';
    } catch {
      // An unknown parent lists the item as a root: a noisier list, never a wider reach.
    }
  }
  const pages = [...listed].map(([id, { kind, label, parent }]): NotionListedPage => {
    const parentId = parent === 'unknown' || parent.kind === 'workspace' || parent.kind === 'block'
      ? undefined
      : parent.kind === 'data_source' ? dataSources.get(parent.id) : parent.id;
    return { id, kind, label, ...(parentId ? { parent: parentId } : {}) };
  });
  return { pages, complete };
}

function notionTitle(source: Record<string, unknown>): string | undefined {
  if (typeof source.title === 'string' && source.title.trim()) return source.title.trim();
  const direct = richTextTitle(source.title);
  if (direct) return direct;
  if (!isRecord(source.properties)) return undefined;
  for (const property of Object.values(source.properties)) {
    if (!isRecord(property) || property.type !== 'title') continue;
    const title = richTextTitle(property.title);
    if (title) return title;
  }
  return undefined;
}

function richTextTitle(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const title = value.slice(0, 20).flatMap((part) =>
    isRecord(part) && typeof part.plain_text === 'string' ? [part.plain_text] : []).join('');
  return title.trim() ? title.slice(0, 2_000) : undefined;
}

function projectKeys(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of keys) copyPrimitive(source, output, key);
  return output;
}

function copyPrimitive(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  const value = source[key];
  if (typeof value === 'string' || typeof value === 'boolean' ||
      typeof value === 'number' && Number.isFinite(value)) target[key] = value;
}

function projectGmailSearchMetadata(data: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  copyString(data, output, 'nextPageToken');
  copyFiniteNumber(data, output, 'resultSizeEstimate');
  if (Array.isArray(data.messages)) {
    output.messages = data.messages.flatMap((message) => {
      if (!isRecord(message)) return [];
      const projected: Record<string, unknown> = {};
      copyString(message, projected, 'display_url');
      copyStringArray(message, projected, 'labelIds');
      copyString(message, projected, 'messageId');
      copyString(message, projected, 'messageTimestamp');
      copyString(message, projected, 'sender');
      copyString(message, projected, 'subject');
      copyString(message, projected, 'threadId');
      copyString(message, projected, 'to');
      return [projected];
    });
  }
  return output;
}

function copyString(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  if (typeof source[key] === 'string') target[key] = source[key];
}

function copyFiniteNumber(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  if (typeof source[key] === 'number' && Number.isFinite(source[key])) {
    target[key] = source[key];
  }
}

function copyStringArray(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  const value = source[key];
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    target[key] = value;
  }
}

function recordExecution(
  policy: ConnectionAccountManagedPolicy,
  capability: string,
  mode: ManagedInvocationMode,
  logId: string | undefined,
): void {
  console.log(JSON.stringify({
    event: 'chickpea.managed_connection.execute',
    adapterId: policy.adapterId,
    toolkit: policy.toolkit,
    capability,
    ...(mode === 'check' ? { mode } : {}),
    ...(logId ? { providerLogId: logId } : {}),
  }));
}

/** Content-free: never the error's message, the arguments or the result. */
function recordExecutionFailure(
  policy: ConnectionAccountManagedPolicy,
  capability: string,
  error: unknown,
): void {
  const metadata = error instanceof ManagedProviderRequestError ||
      error instanceof ManagedAuthorizationExpiredError
    ? error.metadata
    : undefined;
  console.warn(JSON.stringify({
    event: 'chickpea.managed_connection.execute_failed',
    adapterId: policy.adapterId,
    toolkit: policy.toolkit,
    capability,
    outcome: error instanceof ManagedProviderRequestError
      ? error.code
      : error instanceof ManagedAuthorizationExpiredError ? 'authorization_expired' : 'failed',
    ...(metadata?.capabilityToolDispatched === undefined
      ? {}
      : { dispatched: metadata.capabilityToolDispatched }),
    ...(metadata?.httpStatus === undefined ? {} : { httpStatus: metadata.httpStatus }),
    ...(metadata?.providerStatus === undefined ? {} : { providerStatus: metadata.providerStatus }),
    ...(metadata?.providerLogId ? { providerLogId: metadata.providerLogId } : {}),
  }));
}

function reportedFailureMessage(
  providerStatus: number | undefined,
  reason: string | undefined,
): string {
  const outcome = 'Composio reported that the managed connection request did not succeed' +
    (providerStatus === undefined ? '' : ` (status ${providerStatus})`);
  if (!reason) return outcome;
  return `${outcome}. If the service error points to the request, change the request before ` +
    `retrying. Service error: ${reason}`;
}

/**
 * Composio's own failure text, which can echo the request, so only what reads as language
 * reaches the model. The filter loads on the first reported failure, not at Worker startup.
 */
async function reportedFailureReason(error: unknown, apiKey: string): Promise<string | undefined> {
  if (typeof error !== 'string') return undefined;
  const { serviceErrorText } = await import('../service-error-text.ts');
  return serviceErrorText(error, [apiKey]) || undefined;
}

/** The connected service's HTTP status, when Composio's failed result carries one. */
function reportedProviderStatus(data: unknown): number | undefined {
  if (!isRecord(data)) return undefined;
  for (const value of [data.status_code, data.statusCode, data.status]) {
    if (Number.isInteger(value) && Number(value) >= 400 && Number(value) <= 599) {
      return Number(value);
    }
  }
  return undefined;
}
