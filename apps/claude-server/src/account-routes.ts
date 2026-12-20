import type { FastifyInstance } from "fastify";
import type { ClaudeProxyInput, CreateClaudeLoginRequest } from "@codexnest/protocol";
import type { ClaudeAccounts } from "./accounts.js";
import { AppError, record } from "./types.js";
import { testClaudeProxy } from "./proxy.js";

export async function registerAccountRoutes(
  app: FastifyInstance,
  accounts: ClaudeAccounts,
): Promise<void> {
  const prefix = "/api/v1/settings/claude";
  app.get(prefix, () => accounts.status());
  app.patch(prefix, async (request) => {
    const body = record(request.body);
    if (body.warmLimits !== undefined) {
      if (typeof body.warmLimits !== "boolean")
        throw new AppError("invalid_request", "warmLimits must be a boolean");
      if (body.autoSwitch === undefined) return accounts.setWarmLimits(body.warmLimits);
      await accounts.setWarmLimits(body.warmLimits);
    }
    if (typeof body.autoSwitch !== "boolean")
      throw new AppError("invalid_request", "autoSwitch must be a boolean");
    return accounts.setAutoSwitch(body.autoSwitch);
  });
  app.post(`${prefix}/refresh`, async (request) => {
    const body = request.body === undefined ? {} : record(request.body);
    if (body.accountId !== undefined && typeof body.accountId !== "string")
      throw new AppError("invalid_request", "accountId must be text");
    return accounts.refresh(body.accountId as string | undefined);
  });
  app.patch<{ Params: { id: string } }>(`${prefix}/accounts/:id`, async (request) => {
    const body = record(request.body);
    if (
      Object.keys(body).some((key) => key !== "proxy" && key !== "reserve") ||
      (body.proxy === undefined && body.reserve === undefined)
    )
      throw new AppError("invalid_request", "Expected proxy and/or reserve");
    if (body.reserve !== undefined && typeof body.reserve !== "boolean")
      throw new AppError("invalid_request", "reserve must be a boolean");
    const proxy = body.proxy !== undefined ? (record(body.proxy) as ClaudeProxyInput) : undefined;
    const reserve = body.reserve as boolean | undefined;
    let status;
    if (proxy !== undefined) status = await accounts.updateProxy(request.params.id, proxy);
    if (reserve !== undefined) status = await accounts.setReserve(request.params.id, reserve);
    return status!;
  });
  app.delete<{ Params: { id: string } }>(`${prefix}/accounts/:id`, (request) =>
    accounts.remove(request.params.id),
  );
  app.post<{ Params: { id: string } }>(`${prefix}/accounts/:id/select`, (request) =>
    accounts.select(request.params.id),
  );
  app.post(`${prefix}/proxy/test`, (request) => {
    const body = record(request.body);
    return testClaudeProxy(record(body.proxy) as ClaudeProxyInput);
  });
  app.post(`${prefix}/logins`, (request) => {
    const body = record(request.body);
    if (body.accountId !== undefined && typeof body.accountId !== "string")
      throw new AppError("invalid_request", "accountId must be text");
    return accounts.startLogin({
      ...(body.proxy !== undefined ? { proxy: record(body.proxy) as ClaudeProxyInput } : {}),
      ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
    } as CreateClaudeLoginRequest);
  });
  app.get<{ Params: { id: string } }>(`${prefix}/logins/:id`, (request) =>
    accounts.login(request.params.id),
  );
  app.delete<{ Params: { id: string } }>(`${prefix}/logins/:id`, (request) =>
    accounts.cancelLogin(request.params.id),
  );
  app.post<{ Params: { id: string } }>(`${prefix}/logins/:id/code`, (request) => {
    const body = record(request.body);
    if (typeof body.code !== "string") throw new AppError("invalid_request", "code must be text");
    return accounts.submitCode(request.params.id, body.code);
  });
}
