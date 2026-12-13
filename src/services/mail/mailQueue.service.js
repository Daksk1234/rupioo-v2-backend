import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { MailQueue } from "../../models/mailQueue.model.js";
import { encryptBuffer, decryptBuffer } from "./crypto.js";
import { sendCompanyMail } from "./mail.service.js";
import { RecruitmentPortal } from "../../models/recruitmentPortal.js";
import { openQueueContent, invitationStillValid } from "../recruitmentInvitationMail.js";

const queueRoot = () =>
  path.resolve(process.env.MAIL_QUEUE_STORAGE_DIR || "storage/mail-queue");

const safe = (value) => String(value || "").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 160);

const normalizeList = (value) => {
  const list = Array.isArray(value) ? value : String(value || "").split(/[;,]/);
  return list.map((x) => String(x).trim()).filter(Boolean).slice(0, 50);
};

export const saveAttachment = async (database, file) => {
  const buffer = file.buffer || (file.path ? await fs.readFile(file.path) : Buffer.alloc(0));
  const encrypted = encryptBuffer(buffer);
  const folder = path.join(queueRoot(), safe(database));
  await fs.mkdir(folder, { recursive: true });
  const random = crypto.randomBytes(10).toString("hex");
  const encryptedPath = path.join(folder, `${Date.now()}-${random}.rmail`);
  await fs.writeFile(encryptedPath, encrypted, { mode: 0o600 });
  if (file.path) await fs.unlink(file.path).catch(() => {});
  return {
    filename: safe(file.originalname || file.filename || "attachment.bin"),
    mimeType: String(file.mimetype || file.mimeType || "application/octet-stream"),
    encryptedPath,
    size: buffer.length,
  };
};

const loadAttachments = async (items = []) =>
  Promise.all(
    items.map(async (a) => ({
      filename: a.filename,
      mimeType: a.mimeType,
      content: decryptBuffer(await fs.readFile(a.encryptedPath)),
    })),
  );

export const cleanupAttachments = async (items = []) => {
  await Promise.all(
    items.map((a) => fs.unlink(a.encryptedPath).catch(() => {})),
  );
};

const retryDelayMinutes = (attempt) => {
  const schedule = [1, 2, 5, 10, 20, 30, 60, 120, 240, 360, 720, 1440];
  return schedule[Math.min(Math.max(attempt - 1, 0), schedule.length - 1)];
};

export const enqueueMail = async ({
  database,
  requestedBy,
  type,
  to,
  cc,
  bcc,
  subject,
  text,
  html,
  files = [],
  metadata = {},
}) => {
  const attachments = [];
  for (const file of files) {
    attachments.push(await saveAttachment(database, file));
  }

  return MailQueue.create({
    database,
    requestedBy: requestedBy || "",
    type: type || "generic",
    to: normalizeList(to),
    cc: normalizeList(cc),
    bcc: normalizeList(bcc),
    subject,
    text: text || "",
    html: html || "",
    attachments,
    metadata,
    status: "queued",
    nextAttemptAt: new Date(),
  });
};

export const processMailQueueItem = async (queueId) => {
  const row = await MailQueue.findOneAndUpdate(
    {
      _id: queueId,
      status: { $in: ["queued", "retry"] },
    },
    {
      $set: { status: "sending", lastAttemptAt: new Date() },
      $inc: { attemptCount: 1 },
    },
    { new: true },
  );

  if (!row) return null;

  try {
    let content = {text:row.text,html:row.html};
    const invitation = row.metadata?.purpose === "RECRUITMENT_INVITATION" && row.metadata?.styledInvitation === true;
    if (invitation) {
      const a = await RecruitmentPortal.findOne({kind:"APPLICATION",tenantKey:row.database,key:row.metadata.applicantKey}).lean();
      if (!invitationStillValid(a,row.metadata,row.to[0])) {
        row.status = "cancelled"; row.lastError = "Applicant credentials or access changed. Create a new invitation.";
        await row.save();
        await MailQueue.updateOne({_id:row._id},{$unset:{recruitmentContentCipher:1}}).catch(()=>{});
        await cleanupAttachments(row.attachments); return row;
      }
      if (row.metadata.containsPassword) {
        const secretRow = await MailQueue.findById(row._id).select("+recruitmentContentCipher").lean();
        content = openQueueContent(String(row._id),secretRow?.recruitmentContentCipher);
      }
    }
    const attachments = await loadAttachments(row.attachments);
    const result = await sendCompanyMail({
      database: row.database,
      sensitive: !!row.metadata?.containsPassword,
      to: row.to,
      cc: row.cc,
      bcc: row.bcc,
      subject: row.subject,
      text: content.text,
      html: content.html,
      attachments,
    });

    row.status = "sent";
    row.sentAt = new Date();
    row.lastError = "";
    row.provider = result.provider || "";
    row.providerMessageId = result.providerMessageId || "";
    await row.save();
    await MailQueue.updateOne({_id:row._id},{$unset:{recruitmentContentCipher:1}}).catch(()=>{});
    await cleanupAttachments(row.attachments);
    return row;
  } catch (error) {
    const message = String(
      error?.response?.data?.error?.message || error?.message || "Unable to send email",
    ).slice(0, 1000);
    row.lastError = row.metadata?.containsPassword ? "Invitation delivery failed. Check company mailbox configuration." : message;
    if (row.attemptCount >= row.maxAttempts) {
      row.status = "failed";
    } else {
      row.status = "retry";
      row.nextAttemptAt = new Date(
        Date.now() + retryDelayMinutes(row.attemptCount) * 60 * 1000,
      );
    }
    await row.save();
    return row;
  }
};

export const enqueueAndTryMail = async (payload) => {
  const row = await enqueueMail(payload);
  const result = await processMailQueueItem(row._id);
  return result || row;
};

export const retryMailNow = async (queueId, database) => {
  const row = await MailQueue.findOne({ _id: queueId, database });
  if (!row) throw new Error("Email queue item not found");
  if (row.metadata?.styledInvitation && ["sent","cancelled","sending"].includes(row.status)) throw new Error("This invitation cannot be retried. Create a new send request if needed.");
  row.status = "queued";
  row.nextAttemptAt = new Date();
  row.lastError = "";
  await row.save();
  return processMailQueueItem(row._id);
};
