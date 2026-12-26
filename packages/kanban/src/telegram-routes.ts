import type { FastifyInstance, FastifyReply } from "fastify";
import type {
  TelegramBotConfigResponse,
  TelegramBotTestRequest,
  TelegramBotTestResponse,
  UpdateTelegramBotConfigRequest,
} from "@codexnest/protocol";
import { KanbanError } from "./store.js";
import type { TelegramBotService } from "./telegram-service.js";

export function registerTelegramRoutes(app: FastifyInstance, service: TelegramBotService): void {
  const root = "/api/v1/settings/telegram";

  const handle = async <T>(
    reply: FastifyReply,
    operation: () => Promise<T>,
  ): Promise<T | FastifyReply> => {
    reply.header("Cache-Control", "no-store");
    try {
      return await operation();
    } catch (error) {
      if (error instanceof KanbanError) {
        return reply
          .code(error.status)
          .send({ error: { code: error.code, message: error.message } });
      }
      const message = error instanceof Error ? error.message : "Telegram settings operation failed";
      return reply.code(500).send({ error: { code: "internal_error", message } });
    }
  };

  app.get(root, async (_request, reply) =>
    handle(reply, (): Promise<TelegramBotConfigResponse> => service.getConfig()),
  );

  app.patch<{ Body: UpdateTelegramBotConfigRequest }>(root, async (request, reply) =>
    handle(reply, (): Promise<TelegramBotConfigResponse> => service.updateConfig(request.body)),
  );

  app.post<{ Body: TelegramBotTestRequest | undefined }>(`${root}/test`, async (request, reply) =>
    handle(reply, (): Promise<TelegramBotTestResponse> => service.testConfig(request.body)),
  );
}
