export const TELEGRAM_API_BASE_URL = "https://api.telegram.org";
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4000;
export const TELEGRAM_MAX_DOWNLOAD_BYTES = 24 * 1024 * 1024;
export const TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS = 25;
const TELEGRAM_REQUEST_TIMEOUT_MS = 30_000;
const TELEGRAM_MAX_API_JSON_BYTES = 4 * 1024 * 1024;

export type TelegramUser = {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
};

export type TelegramChat = {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
};

export type TelegramVoice = {
  file_id: string;
  file_unique_id: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
};

export type TelegramMessage = {
  message_id: number;
  date?: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  voice?: TelegramVoice;
};

export type TelegramCallbackQuery = {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

export type TelegramInlineKeyboardButton = {
  text: string;
  callback_data?: string;
  url?: string;
};

export type TelegramInlineKeyboardMarkup = {
  inline_keyboard: TelegramInlineKeyboardButton[][];
};

export type TelegramBotCommand = {
  command: string;
  description: string;
};

export type TelegramParseMode = "HTML";

export type TelegramLinkPreviewOptions = {
  is_disabled?: boolean;
};

export type TelegramFile = {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
};

type TelegramApiResponse<T> = {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
};

export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly options: {
      statusCode?: number;
      errorCode?: number;
      description?: string;
    } = {},
  ) {
    super(message);
    this.name = "TelegramApiError";
  }

  isNotModified(): boolean {
    return (
      this.options.errorCode === 400 &&
      typeof this.options.description === "string" &&
      this.options.description.toLowerCase().includes("message is not modified")
    );
  }

  isParseEntitiesError(): boolean {
    const isBadRequest = this.options.errorCode === 400 || this.options.statusCode === 400;
    if (!isBadRequest) return false;
    const text =
      typeof this.options.description === "string" ? this.options.description : this.message;
    return text.toLowerCase().includes("can't parse entities");
  }
}

export type TelegramApiClientOptions = {
  botToken: string;
  fetch?: typeof fetch;
  baseUrl?: string;
};

export function sanitizeTelegramError(error: unknown, botToken?: string | null): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Неизвестная ошибка Telegram API";
  const redacted = botToken && botToken.length > 0 ? raw.replaceAll(botToken, "[redacted]") : raw;
  return redacted.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[redacted]");
}

/**
 * Splits a message into plain-text chunks of at most `maxLength` UTF-16 code units,
 * preferring paragraph, line, and word boundaries without relying on Markdown parsing.
 */
export function splitTelegramText(text: string, maxLength = TELEGRAM_MAX_MESSAGE_LENGTH): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  const limit = Math.max(1, Math.min(4096, Math.floor(maxLength)));
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > limit) {
    let splitAt = -1;
    const minSearch = Math.floor(limit * 0.4);

    const paragraphIdx = remaining.lastIndexOf("\n\n", limit);
    if (paragraphIdx >= minSearch) {
      splitAt = paragraphIdx;
    } else {
      const lineIdx = remaining.lastIndexOf("\n", limit);
      if (lineIdx >= minSearch) {
        splitAt = lineIdx;
      } else {
        const spaceIdx = remaining.lastIndexOf(" ", limit);
        if (spaceIdx >= minSearch) {
          splitAt = spaceIdx;
        }
      }
    }

    if (splitAt <= 0) {
      splitAt = limit;
      // Avoid cutting through a UTF-16 surrogate pair.
      const prevCode = remaining.charCodeAt(splitAt - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff && splitAt > 1) {
        splitAt -= 1;
      }
    }

    const head = remaining.slice(0, splitAt).trimEnd();
    if (head.length > 0) chunks.push(head);
    remaining = remaining.slice(splitAt).replace(/^[\n ]+/, "");
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new TelegramApiError(
        `Файл превышает ограничение ${Math.floor(maxBytes / (1024 * 1024))} МБ`,
      );
    }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new TelegramApiError(
        `Файл превышает ограничение ${Math.floor(maxBytes / (1024 * 1024))} МБ`,
      );
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new TelegramApiError(
          `Файл превышает ограничение ${Math.floor(maxBytes / (1024 * 1024))} МБ`,
        );
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class TelegramApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly botToken: string;

  constructor(options: TelegramApiClientOptions) {
    this.botToken = options.botToken;
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, "");
  }

  private async call<T>(
    method: string,
    body?: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? TELEGRAM_REQUEST_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const url = `${this.baseUrl}/bot${this.botToken}/${method}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (timeout.aborted) {
        throw new TelegramApiError(`Превышено время ожидания Telegram API (${method})`);
      }
      throw new TelegramApiError(
        `Сетевая ошибка Telegram API (${method}): ${sanitizeTelegramError(error, this.botToken)}`,
      );
    }

    let payload: TelegramApiResponse<T>;
    try {
      const bytes = await readBoundedBytes(response, TELEGRAM_MAX_API_JSON_BYTES);
      payload = JSON.parse(bytes.toString("utf8")) as TelegramApiResponse<T>;
    } catch (error) {
      if (error instanceof TelegramApiError) throw error;
      if (!response.ok) {
        throw new TelegramApiError(`Telegram API вернул HTTP ${response.status} (${method})`, {
          statusCode: response.status,
        });
      }
      throw new TelegramApiError(`Некорректный JSON-ответ Telegram API (${method})`, {
        statusCode: response.status,
      });
    }

    if (!response.ok || !payload || payload.ok !== true) {
      const description =
        typeof payload?.description === "string" && payload.description.trim()
          ? sanitizeTelegramError(payload.description.trim(), this.botToken)
          : `HTTP ${response.status}`;
      throw new TelegramApiError(`Telegram API (${method}): ${description}`, {
        statusCode: response.status,
        errorCode: typeof payload?.error_code === "number" ? payload.error_code : response.status,
        description,
      });
    }

    return payload.result as T;
  }

  getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return this.call<TelegramUser>("getMe", undefined, { signal });
  }

  getUpdates(
    options: {
      offset?: number;
      timeout?: number;
      allowedUpdates?: string[];
      signal?: AbortSignal;
    } = {},
  ): Promise<TelegramUpdate[]> {
    const pollTimeout = options.timeout ?? TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS;
    return this.call<TelegramUpdate[]>(
      "getUpdates",
      {
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
        timeout: pollTimeout,
        allowed_updates: options.allowedUpdates ?? ["message", "callback_query"],
      },
      {
        signal: options.signal,
        timeoutMs: Math.max(10_000, (pollTimeout + 15) * 1000),
      },
    );
  }

  sendMessage(
    params: {
      chat_id: string | number;
      text: string;
      parse_mode?: TelegramParseMode;
      link_preview_options?: TelegramLinkPreviewOptions;
      reply_markup?: TelegramInlineKeyboardMarkup;
      reply_to_message_id?: number;
      disable_web_page_preview?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("sendMessage", params, { signal });
  }

  editMessageText(
    params: {
      chat_id: string | number;
      message_id: number;
      text: string;
      parse_mode?: TelegramParseMode;
      link_preview_options?: TelegramLinkPreviewOptions;
      reply_markup?: TelegramInlineKeyboardMarkup;
      disable_web_page_preview?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<TelegramMessage | boolean> {
    return this.call<TelegramMessage | boolean>("editMessageText", params, { signal });
  }

  answerCallbackQuery(
    params: {
      callback_query_id: string;
      text?: string;
      show_alert?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.call<boolean>("answerCallbackQuery", params, { signal });
  }

  sendChatAction(
    params: {
      chat_id: string | number;
      action: "typing" | "upload_voice" | "record_voice";
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.call<boolean>("sendChatAction", params, { signal });
  }

  setMyCommands(commands: TelegramBotCommand[], signal?: AbortSignal): Promise<boolean> {
    return this.call<boolean>("setMyCommands", { commands }, { signal });
  }

  getFile(fileId: string, signal?: AbortSignal): Promise<TelegramFile> {
    return this.call<TelegramFile>("getFile", { file_id: fileId }, { signal });
  }

  async downloadFile(filePath: string, signal?: AbortSignal): Promise<Buffer> {
    const cleanPath = filePath.replace(/^\/+/, "");
    if (!cleanPath || cleanPath.includes("..")) {
      throw new TelegramApiError("Некорректный путь файла Telegram");
    }
    const timeout = AbortSignal.timeout(60_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const encodedPath = cleanPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const url = `${this.baseUrl}/file/bot${this.botToken}/${encodedPath}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) {
        throw new TelegramApiError("Превышено время ожидания загрузки файла Telegram");
      }
      throw new TelegramApiError(
        `Не удалось скачать файл Telegram: ${sanitizeTelegramError(error, this.botToken)}`,
      );
    }

    if (!response.ok) {
      throw new TelegramApiError(`Не удалось скачать файл Telegram (HTTP ${response.status})`, {
        statusCode: response.status,
      });
    }

    return readBoundedBytes(response, TELEGRAM_MAX_DOWNLOAD_BYTES);
  }
}
