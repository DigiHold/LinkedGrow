/**
 * Sending the agent and operations emails.
 *
 * The templates know nothing about who they go to. This file is the only place
 * that pairs a template with a subject and an address, so a subject line is
 * never written twice and the plain-text version is never forgotten.
 */

import { sendEmail, opsRecipient } from "./ses-client";
import { instanceBrandName } from "./brand-name";
import { backgroundAppUrl } from "@/lib/app-url-server";
import {
  type Lead,
  leadsDigestSubject,
  leadsDigestEmailTemplate,
  leadsDigestEmailText,
  verificationSubject,
  verificationEmailTemplate,
  verificationEmailText,
  postFailedSubject,
  postFailedEmailTemplate,
  postFailedEmailText,
  agentStoppedSubject,
  agentStoppedEmailTemplate,
  agentStoppedEmailText,
  replySubject,
  replyEmailTemplate,
  replyEmailText,
  approvalSubject,
  approvalEmailTemplate,
  approvalEmailText,
  firstDaySubject,
  firstDayEmailTemplate,
  firstDayEmailText,
} from "./templates/agent-alert-emails";
import {
  selectorAlertSubject,
  selectorAlertEmailTemplate,
  selectorAlertEmailText,
} from "./templates/ops-emails";
/** Everything here is addressed by first name, and a missing one is common. */
function firstNameOf(name: string | null | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0];
  return first.length > 0 ? first : "there";
}

// --------------------------------------------------------------- agent alerts

export async function sendLeadsDigestEmail(params: {
  to: string;
  name: string | null;
  count: number;
  best: Lead[];
  queuedNext: number;
  agentId: string;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: leadsDigestSubject(params.count),
    html: leadsDigestEmailTemplate({ ...params, firstName, instanceName, app }),
    text: leadsDigestEmailText({ ...params, firstName, app }),
  });
}

export async function sendVerificationNeededEmail(params: {
  to: string;
  name: string | null;
  accountName: string;
  /** Null for an account that publishes posts and runs no agent. */
  agentId: string | null;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: verificationSubject,
    html: verificationEmailTemplate({ ...params, firstName, instanceName, app }),
    text: verificationEmailText({ ...params, firstName, app }),
  });
}

export async function sendPostFailedEmail(params: {
  to: string;
  name: string | null;
  reason: string;
  excerpt: string;
  scheduledFor: string | null;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: postFailedSubject,
    html: postFailedEmailTemplate({ ...params, firstName, instanceName, app }),
    text: postFailedEmailText({ ...params, firstName, app }),
  });
}

export async function sendAgentStoppedEmail(params: {
  to: string;
  name: string | null;
  reason: string;
  retrying: boolean;
  agentId: string;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: agentStoppedSubject,
    html: agentStoppedEmailTemplate({ ...params, firstName, instanceName, app }),
    text: agentStoppedEmailText({ ...params, firstName, app }),
  });
}

export async function sendReplyEmail(params: {
  to: string;
  name: string | null;
  from: string;
  body: string;
  agentContinues: boolean;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: replySubject(params.from),
    html: replyEmailTemplate({ ...params, firstName, instanceName, app }),
    text: replyEmailText({ ...params, firstName, app }),
  });
}

export async function sendApprovalEmail(params: {
  to: string;
  name: string | null;
  agentName: string;
  count: number;
  agentId: string;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: approvalSubject(params.count),
    html: approvalEmailTemplate({ ...params, firstName, instanceName, app }),
    text: approvalEmailText({ ...params, firstName, app }),
  });
}

export async function sendFirstDayEmail(params: {
  to: string;
  name: string | null;
  found: number;
  sources: number;
  perDay: number;
  agentId: string;
}) {
  const firstName = firstNameOf(params.name);
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to: params.to,
    subject: firstDaySubject,
    html: firstDayEmailTemplate({ ...params, firstName, instanceName, app }),
    text: firstDayEmailText({ ...params, firstName, app }),
  });
}

// ------------------------------------------------------------------ operations

/** Comes to us, not to a customer, and still through the same shell. */
export async function sendSelectorAlertEmail(params: {
  windowHours: number;
  published: number;
  failed: number;
  rate: number | null;
  selectorFailures: number;
  agentFailures: number;
  missing: string[];
}) {
  const to = await opsRecipient();
  if (!to) return { success: true, skipped: true as const, messageId: null };
  const instanceName = await instanceBrandName();
  const app = await backgroundAppUrl();
  return sendEmail({
    to,
    subject: selectorAlertSubject,
    html: selectorAlertEmailTemplate({ ...params, instanceName, app }),
    text: selectorAlertEmailText(params),
  });
}
