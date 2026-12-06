import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { CoreClient, commandEnvelope, formatConnectorError } from "@owl/plugin-sdk";
import {
  routeInboundMessage,
  answerDecisionButton,
  connectorText,
  type OutboundFile,
  parseDecisionButtonId,
  FileConnectorStateStore,
  asRecord,
  buildAdvisorReplyText,
  deliverFilesToChannel,
  deliverNotification,
  dispatchCoreEvent,
  refreshBoundChannels,
  routeAdvisorOrigin,
  sendOutboundFiles,
  type OwlLanguage,
  type UploadFailure,
  fetchPendingDecisions,
  parseChannelIds,
  reportNotificationFailure,
  type OutboundFileResult,
  type PendingDecision,
} from "@owl/plugin-sdk/shared";
import type { ChannelAdmin, OwlEvent } from "@owl/plugin-sdk";
import { createSlackChannelAdmin } from "./channel-admin.js";
import type { SlackConfig, SlackMessage } from "./types.js";
import { sendNotification, shouldNotify, updateNotification } from "./notifications.js";
import { downloadFile } from "./files.js";
import { postSlackMessage } from "./posting.js";
import { markdownToMrkdwn } from "./markdown.js";

const USER_MESSAGE_SUBTYPES: ReadonlySet<string> = new Set(["file_share", "thread_broadcast"]);

/**
 * False when Slack did not get the receipt. Why only a log and no Owner notice:
 * the event is already here and is handled anyway, so nothing is lost.
 */
async function acknowledge(ack: () => Promise<void>): Promise<boolean> {
  try {
    await ack();
    return true;
  } catch (error) {
    console.warn("[slack] Could not acknowledge a Slack event; handling it anyway:", error);
    return false;
  }
}

export class SlackConnector {
  private readonly config: SlackConfig;
  private readonly conversationChannelIds: readonly string[];
  private readonly notificationChannelIds: readonly string[];
  private boundChannelIds: ReadonlySet<string> = new Set();
  private readonly web: WebClient;
  private readonly socket: SocketModeClient;
  private readonly core: CoreClient;
  private readonly threadChannels = new Map<string, string>();
  /** Messages and button presses handled although their ack failed, so Slack's redelivery is not handled again. */
  private readonly unackedDeliveries = new Set<string>();
  private stopped = false;

  constructor(config: SlackConfig) {
    this.config = config;
    this.conversationChannelIds = parseChannelIds(config.conversationChannelId);
    this.notificationChannelIds = parseChannelIds(config.notificationChannelId);
    this.web = new WebClient(config.botToken);
    this.socket = new SocketModeClient({ appToken: config.appToken });
    this.core = new CoreClient({
      core_api_base: config.coreApiBase,
      core_ws_url: config.coreWsUrl,
      plugin_name: "slack",
      api_token: config.apiToken,
      account_id: config.accountId,
      state_store: config.stateFile ? new FileConnectorStateStore(config.stateFile) : undefined,
    });
  }

  async start(): Promise<void> {
    this.socket.on("message", async ({ event, body, ack }) => {
      try {
        const acked = await acknowledge(ack);
        const message = event as (SlackMessage & {
          subtype?: string;
          bot_id?: string;
          bot_profile?: unknown;
        }) | undefined;
        // Slack may omit `subtype` on some bot-authored channel events. Never
        // feed app/bot messages back into Owl, or outbound notifications loop.
        // A user's file upload arrives as `file_share` and a thread reply also
        // sent to the channel as `thread_broadcast`; every other subtype is an
        // edit, deletion or system message.
        if (!message || (message.subtype && !USER_MESSAGE_SUBTYPES.has(message.subtype))
          || message.bot_id || message.bot_profile || !message.user) return;
        if (!this.isConversationChannel(message.channel) && !this.decisionForThread(message)) return;
        const key = `${message.channel}:${message.ts}`;
        if (this.isRedelivery(key, acked)) return;
        await this.handleMessage(message).catch((error) => {
          this.unackedDeliveries.delete(key);
          return this.reportMessageError(message.channel, error);
        });
      } catch (error) {
        await this.reportEventError(error);
      }
    });

    this.socket.on("interactive", async ({ body, ack }) => {
      try {
        const acked = await acknowledge(ack);
        if (!isSlackBlockActionsPayload(body)) return;
        // trigger_id names one press: a redelivery repeats it, a second click does not.
        const key = body.trigger_id;
        if (key && this.isRedelivery(key, acked)) return;
        if (!await this.handleInteraction(body) && key) this.unackedDeliveries.delete(key);
      } catch (error) {
        await this.reportEventError(error);
      }
    });

    // Load the bound channels before the first message can arrive; until then
    // the channel filter would drop them (Slack acks first, so no redelivery).
    await this.refreshBindings();
    // Connect to Slack first: a bad token/app config fails here, before any
    // Core resource (WebSocket, persisted cursor) is touched.
    await this.socket.start();
    console.log("[slack] Connected via Socket Mode");

    // Core emits no work.failed: Work failures arrive as work-scoped system.alert
    // events (or as a Decision), which notifications.ts renders as failures.
    try {
      await this.core.subscribeEvents(
        ["advisor.responded", "advisor.channel_binding_changed", "decision.opened", "decision.resolved", "decision.cancelled", "work.completed", "work.cancelled", "work.paused", "work.reopened", "provider.paused", "provider.resumed", "system.alert"],
        (event) => this.handleCoreEvent(event).catch((error) => this.reportEventError(error)),
      );
    } catch (error) {
      // Subscribing failed after Slack already connected: tear the Slack
      // connection back down rather than leaving it live with no Core events flowing.
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.socket.disconnect();
    this.core.close();
    console.log("[slack] Disconnected");
  }

  /** True when this delivery was already handled after a failed ack. Remembers it while Slack may still redeliver. */
  private isRedelivery(key: string, acked: boolean): boolean {
    const handled = this.unackedDeliveries.has(key);
    if (acked) this.unackedDeliveries.delete(key);
    else this.unackedDeliveries.add(key);
    return handled;
  }

  private async handleMessage(message: SlackMessage): Promise<void> {
    const threaded = message.thread_ts ? { thread_ts: message.thread_ts } : {};
    const post = async (text: string, extra: { thread_ts?: string } = {}): Promise<void> => {
      await postSlackMessage(this.web, { channel: message.channel, ...extra, text });
    };
    await routeInboundMessage(this.core, {
      source: "slack",
      fetchPendingDecisions: () => this.fetchPendingDecisions(),
      accountId: this.config.accountId,
      statusKeywords: this.config.statusKeywords,
      message: { ...message, replyToDecisionId: this.decisionForThread(message) },
      messageId: message.ts,
      reply: (text) => post(text, threaded),
      notice: (text) => post(text),
      // Group by channel so an attachment uploaded ahead of its message still lands in the same conversation.
      conversationHint: { work_id: null, dm_ref: message.channel, thread_ref: null },
      tempDirPrefix: "owl-slack-upload-",
      download: async (file, dir) => {
        if (this.config.maxFileSize !== undefined && file.size > this.config.maxFileSize) {
          throw new Error(`${file.size} bytes exceeds maxFileSize ${this.config.maxFileSize}`);
        }
        return downloadFile(this.config.botToken, file, dir, this.config.maxFileSize);
      },
      // One failing file must not stop the other files or the message text, so each is reported to the channel.
      onFileError: async (file, error, language) => {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[slack] Could not import ${file.name}: ${reason}`);
        const checkScope = !file.url_private_download || /: (401|403)$/u.test(reason);
        const t = connectorText(language);
        await post(t.fileFailed(file.name, reason, checkScope)).catch(() => undefined);
      },
      // Advisor context lives in the owner-scoped session, so every conversation is grouped channel-wide; thread_id keeps the reply destination.
      sendInbound: async (text, attachmentIds, statusReply) => {
        if (statusReply === undefined && message.thread_ts) this.threadChannels.set(message.thread_ts, message.channel);
        await this.sendSlackInboundMessage(message, text, attachmentIds, statusReply);
      },
    });
  }

  /**
   * Sends exactly one /inbound/messages call for a Slack message, optionally
   * carrying attachment_ids from a batch of uploadAttachment() calls made
   * for the same message (file_upload case).
   */
  private async sendSlackInboundMessage(message: SlackMessage, text: string, attachmentIds: readonly string[], statusReply?: string): Promise<void> {
    const threadTs = message.thread_ts;
    const envelope = commandEnvelope({
      provider: "slack",
      account_id: this.config.accountId,
      external_message_id: message.ts,
      user_id: message.user,
      channel_id: message.channel,
      thread_id: threadTs ?? null,
      received_at: slackTimestampToIso(message.ts),
      text,
      conversation_hint: {
        work_id: null,
        dm_ref: message.channel,
        thread_ref: null,
      },
      attachment_ids: attachmentIds,
      ...(statusReply === undefined ? {} : { status_reply: statusReply }),
    }, `slack:message:${this.config.accountId}:${message.ts}`);
    await this.core.request("/inbound/messages", {
      method: "POST",
      body: envelope.payload,
      headers: {
        "X-Request-Id": String(envelope.request_id),
        "Idempotency-Key": String(envelope.idempotency_key),
      },
    });
  }

  /** False when the press failed and was reported, so a redelivery may try it again. */
  private async handleInteraction(body: unknown): Promise<boolean> {
    const payload = body as {
      actions?: Array<{ action_id: string; value: string }>;
      user?: { id: string };
      channel?: { id: string };
      message?: { ts: string };
    };
    if (!payload.actions?.length) return true;
    const interactionChannelId = payload.channel?.id;
    if (!interactionChannelId
      || (!this.conversationChannelIds.includes(interactionChannelId)
        && !this.notificationChannelIds.includes(interactionChannelId))) return true;

    try {
      const action = payload.actions[0];
      const target = parseDecisionButtonId(action.action_id);
      if (!target) return true;
      const answered = await answerDecisionButton(this.core, { source: "slack", target, fetchPendingDecisions: () => this.fetchPendingDecisions(), messageId: payload.message?.ts ?? null });
      if (answered.gone) throw new Error(answered.text);
      if (payload.channel) {
        await postSlackMessage(this.web, { channel: payload.channel.id, text: answered.text });
      }
      return true;
    } catch (error) {
      await this.reportMessageError(payload.channel?.id, error);
      return false;
    }
  }

  /** Channel create / rename / describe with the bot token's WebClient; the HTTP API reaches it through ConnectorManager. */
  channelAdmin(): ChannelAdmin {
    return createSlackChannelAdmin(this.web);
  }

  private isConversationChannel(channelId: string): boolean {
    return this.conversationChannelIds.includes(channelId) || this.boundChannelIds.has(channelId);
  }

  private async refreshBindings(): Promise<void> {
    this.boundChannelIds = await refreshBoundChannels(this.core, "slack", this.boundChannelIds);
  }

  private handleCoreEvent(event: OwlEvent): Promise<void> {
    return dispatchCoreEvent(event, {
      refreshBindings: () => this.refreshBindings(),
      advisorResponse: (advisorEvent) => this.handleAdvisorResponse(advisorEvent),
      shouldNotify,
      notify: (notifyEvent) => deliverNotification(this.core, notifyEvent, {
        update: (posted, language) => updateNotification(this.web, posted, notifyEvent, language),
        send: (language, remember) => sendNotification(this.web, notifyEvent, this.notificationChannelIds.map((channelId) => ({ channelId })), {
          language,
          onPosted: ({ channelId, ts }) => remember(channelId, ts),
        }),
        fail: (error) => this.reportNotificationFailure(notifyEvent, error),
      }),
    });
  }

  /** Decision whose notification thread this message replies in, if known. */
  private decisionForThread(message: SlackMessage): string | null {
    if (!message.thread_ts || message.thread_ts === message.ts) return null;
    for (const [decisionId, ref] of this.core.listDecisionMessages()) {
      if (ref.channel_id === message.channel && ref.message_ref === message.thread_ts) return decisionId;
    }
    return null;
  }

  private reportNotificationFailure(event: OwlEvent, error: unknown): Promise<void> {
    return reportNotificationFailure(this.core, event, error, { tag: "slack", label: "Slack" }, this.conversationChannelIds,
      async (channelId, text) => { await postSlackMessage(this.web, { channel: channelId, text }); });
  }

  private async handleAdvisorResponse(event: OwlEvent): Promise<void> {
    if (!await routeAdvisorOrigin(event, "slack", (channelId) => this.deliverToChannel(event, channelId))) return;
    const origin = asRecord(event.payload.origin);
    const threadTs = typeof origin?.ref === "string" ? origin.ref : undefined;
    const channel = resolveSlackAdvisorChannel(event, [...this.conversationChannelIds, ...this.boundChannelIds], this.threadChannels, threadTs);
    if (!channel) {
      throw new Error("Could not determine the Slack channel for the Advisor reply.");
    }
    try {
      const text = await buildAdvisorReplyText(this.core, event, (files, language) => this.uploadOutboundFiles(channel, threadTs, files, language));
      await postSlackMessage(this.web, {
        channel,
        // Reply in the same thread the operator messaged from, if any; a
        // channel-scoped conversation does not imply a thread.
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text,
      });
    } catch (error) {
      await this.reportMessageError(channel, error);
    }
  }

  private deliverToChannel(event: OwlEvent, channelId: string): Promise<void> {
    return deliverFilesToChannel(this.core, event, {
      resolveChannel: async () => {
        if (!this.isConversationChannel(channelId)) await this.refreshBindings();
        return this.isConversationChannel(channelId) ? channelId : null;
      },
      notAllowedMessage: `Slack のチャンネル ${channelId} は Connector の配送先に入っていません。`,
      upload: (channel, files, language) => this.uploadOutboundFiles(channel, undefined, files, language),
      onError: (error) => this.reportMessageError(channelId, error),
    });
  }

  private uploadOutboundFiles(
    channel: string,
    threadTs: string | undefined,
    files: readonly OutboundFile[],
    language: OwlLanguage,
  ): Promise<{ lines: string[]; results: OutboundFileResult[] }> {
    return sendOutboundFiles(files, language, {
      label: "Slack",
      send: async (file, bytes) => {
        const upload = {
          channel_id: channel,
          file: bytes,
          filename: file.name,
          ...(file.comment ? { initial_comment: markdownToMrkdwn(file.comment) } : {}),
        };
        // The SDK types thread_ts as required once present, so the two shapes are separate calls.
        await (threadTs ? this.web.filesUploadV2({ ...upload, thread_ts: threadTs }) : this.web.filesUploadV2(upload));
      },
      classifyError: classifySlackUploadError,
      hint: slackSendHint,
    });
  }

  /** Instance seam over the shared reader so tests can stub the open Decisions. */
  private fetchPendingDecisions(): Promise<PendingDecision[]> {
    return fetchPendingDecisions(this.core);
  }

  private async reportMessageError(channelId: string | undefined, error: unknown): Promise<void> {
    const message = formatConnectorError("Slack", error, await this.core.language());
    console.error(`[slack] Message processing failed: ${formatConnectorError("Slack", error, "en")}`, error);
    if (!channelId) return;
    await postSlackMessage(this.web, {
      channel: channelId,
      text: `⚠ ${message}`,
    }).catch((postError) => console.error("[slack] Could not post the failure message:", postError));
  }

  private async reportEventError(error: unknown): Promise<void> {
    const message = formatConnectorError("Slack", error, await this.core.language());
    console.error(`[slack] Event processing failed: ${formatConnectorError("Slack", error, "en")}`, error);
    // Event failures have no guaranteed source thread. Use the configured
    // conversation channels only as a visible diagnostic destination; a
    // failed post is logged and never retried as another provider.
    for (const channelId of this.conversationChannelIds) {
      await postSlackMessage(this.web, { channel: channelId, text: `⚠ ${message}` }).catch((postError) =>
        console.error(`[slack] Could not post event failure to ${channelId}:`, postError));
    }
  }
}

/**
 * Resolve the Advisor destination without requiring this connector's in-memory
 * thread map. New events carry origin.channel_id persisted by Core; the older
 * payload/channel and map fallbacks keep compatible events working while still
 * enforcing the configured conversation channel boundary.
 */
export function resolveSlackAdvisorChannel(
  event: OwlEvent,
  conversationChannelIds: readonly string[] | string,
  threadChannels: ReadonlyMap<string, string> = new Map(),
  threadTs = advisorThreadRef(event),
): string | null {
  const origin = asRecord(event.payload.origin);
  if (origin?.channel !== "slack") return null;
  const channel = typeof origin.channel_id === "string"
    ? origin.channel_id
    : typeof event.payload.channel_id === "string"
      ? event.payload.channel_id
      : typeof event.payload.channel === "string"
        ? event.payload.channel
        : threadTs ? threadChannels.get(threadTs) : undefined;
  const allowedChannels = typeof conversationChannelIds === "string"
    ? parseChannelIds(conversationChannelIds)
    : conversationChannelIds;
  return channel && allowedChannels.includes(channel) ? channel : null;
}

/** Socket Mode emits all interactive envelopes under the `interactive` event. */
export function isSlackBlockActionsPayload(value: unknown): value is {
  readonly type: "block_actions";
  readonly actions: readonly { readonly action_id: string; readonly value: string }[];
  readonly trigger_id?: string;
} {
  const payload = asRecord(value);
  return payload?.type === "block_actions" && Array.isArray(payload.actions);
}

function advisorThreadRef(event: OwlEvent): string | undefined {
  const origin = asRecord(event.payload.origin);
  return typeof origin?.ref === "string" ? origin.ref : undefined;
}

/** Failed only when Slack plainly refused the upload (nothing was posted); a dropped connection or an unrecognised error may have gone through. */
export function classifySlackUploadError(error: unknown): UploadFailure {
  const wrapper = asRecord(error);
  const code = wrapper && Object.hasOwn(wrapper, "code") ? wrapper.code : undefined;
  const data = wrapper && Object.hasOwn(wrapper, "data") ? asRecord(wrapper.data) : null;
  const failed = (upload: "upload_rejected" | "upload_rate_limited", platformError: string | null): UploadFailure =>
    ({ outcome: "failed", code: upload, platform_error: platformError });
  if (code === "slack_webapi_platform_error") {
    const name = data && typeof data.error === "string" ? data.error.slice(0, 100) : null;
    return name === "ratelimited" ? failed("upload_rate_limited", name) : failed("upload_rejected", name);
  }
  if (code === "slack_webapi_rate_limited_error") return failed("upload_rate_limited", null);
  if (code === "slack_webapi_file_upload_invalid_args_error" || code === "slack_webapi_file_upload_read_file_data_error") return failed("upload_rejected", code);
  if (code === "slack_webapi_http_error") {
    const status = wrapper && typeof wrapper.statusCode === "number" ? wrapper.statusCode : 0;
    if (status >= 400 && status < 500) return failed("upload_rejected", `http_${status}`);
  }
  return { outcome: "unknown", code: "upload_unknown", platform_error: null };
}

function slackSendHint(error: unknown, t: ReturnType<typeof connectorText>): string {
  const wrapper = asRecord(error);
  const data = wrapper && Object.hasOwn(wrapper, "data") ? asRecord(wrapper.data) : null;
  return data && Object.hasOwn(data, "error") && data.error === "missing_scope" ? t.fileSendHint.slackScope : "";
}

function slackTimestampToIso(value: string): string {
  const seconds = Number.parseFloat(value);
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString();
}
