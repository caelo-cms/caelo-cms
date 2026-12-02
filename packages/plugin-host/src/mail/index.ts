// SPDX-License-Identifier: MPL-2.0

/**
 * The mail framework of the plugin host (epic #1893 part C,
 * docs/dev/mail.md): the one renderer, signed mail links and the
 * transports, for the admin and the gateway alike. Re-exported from
 * `index.ts` and `gateway.ts`; nothing here loads plugin code.
 */

export {
  type DeclaredMailContext,
  type DeclaredMailPlan,
  lookupKey,
  lookupKeyString,
  mailsOnInsert,
  mailsOnOperation,
  type NamedMail,
  operationRunsBlock,
  planDeclaredMail,
  type ResolvedRecipient,
  releasedMailContext,
  replyToAddress,
  rowFieldValue,
  visitorAddress,
} from "./declared.js";
export {
  isMailLinkTarget,
  type MailEnvironment,
  type MailLinkScope,
  mailLinkUrl,
  refuseUnsignedMailLink,
  SIGNED_MAIL_LINK_TOKEN_RE,
  signMailLinkToken,
  verifyMailLinkToken,
} from "./link.js";
export {
  deliverableAddress,
  mailRecipientHash,
  normaliseMailAddress,
} from "./recipients.js";
export {
  checkMailFrame,
  escapeMailHtml,
  MAIL_FRAME_CONTENT_PLACEHOLDER,
  MAIL_FRAME_PLACEHOLDERS,
  MAX_SHOWN_VISITOR_VALUE,
  type MailRenderInput,
  type MailRenderResult,
  type MailRenderValues,
  NEUTRAL_MAIL_FRAME,
  renderMail,
  VISITOR_INPUT_MARKER,
  visitorEntries,
} from "./render.js";
export {
  deliverPlannedMail,
  effectiveTemplate,
  type MailDesign,
  type MailLedger,
  type MailLedgerEntry,
  type MailLedgerKind,
  type MailPlugin,
  type MailReservation,
  type MailSendDeps,
  type MailSendExtras,
  renderPlanned,
} from "./send.js";
export {
  type MailTemplateOwner,
  type MailTemplateWrite,
  mailTemplateRowId,
  readMailTemplateOverrides,
  writeMailTemplates,
} from "./templates-store.js";
export {
  buildEmailTransport,
  type EmailConfigRow,
  emailDeliveryProblem,
  SES_NOT_IMPLEMENTED,
} from "./transports/index.js";
export { describeSmtpFailure, senderDomainOf } from "./transports/smtp.js";
export {
  checkSmtpConfig,
  isLoopbackHost,
  type SmtpConfig,
  type SmtpConfigCheck,
  smtpConfigSchema,
  smtpProposalConfigSchema,
} from "./transports/smtp-config.js";
