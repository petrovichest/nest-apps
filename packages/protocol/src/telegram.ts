/** Public Telegram bot settings and runtime status; the bot token never leaves the host. */
export type TelegramBotConnectionState = "disabled" | "starting" | "connected" | "error";

export type TelegramBotConfigResponse = {
  enabled: boolean;
  tokenConfigured: boolean;
  chatId: string | null;
  botUsername: string | null;
  status: TelegramBotConnectionState;
  lastError: string | null;
};

export type UpdateTelegramBotConfigRequest = {
  enabled?: boolean;
  /** Non-empty string sets or replaces the token; null clears the stored token; omit to keep existing. */
  botToken?: string | null;
  /** Telegram chat ID (numeric string, positive for private chats or negative for groups); null clears it. */
  chatId?: string | null;
};

export type TelegramBotTestRequest = {
  /** Optional unsaved bot token to verify before saving. */
  botToken?: string | null;
  /** Optional unsaved chat ID to verify before saving. */
  chatId?: string | null;
};

export type TelegramBotTestResponse = {
  ok: boolean;
  botUsername: string | null;
  message: string;
};
