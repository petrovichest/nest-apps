import { describe, expect, it } from "vitest";
import {
  isScheduleToolName,
  SCHEDULE_GET_TOOL,
  SCHEDULE_LIST_TOOL,
  SCHEDULE_MEMORY_UPDATE_TOOL,
  SCHEDULE_PROPOSE_CREATE_TOOL,
  SCHEDULE_PROPOSE_DELETE_TOOL,
  SCHEDULE_PROPOSE_UPDATE_TOOL,
  SCHEDULE_SELF_CREATE_TOOL,
  SCHEDULE_SELF_DELETE_TOOL,
  SCHEDULE_SELF_UPDATE_TOOL,
  SCHEDULE_TOOL_NAMES,
  SCHEDULE_TOOLS,
  SCHEDULED_TASK_MAX_DELAY_MINUTES,
  SCHEDULED_TASK_MAX_RUNS,
  SCHEDULED_TASK_MEMORY_MAX_BYTES,
  SCHEDULED_TASK_MIN_DELAY_MINUTES,
} from "./schedules.js";

describe("scheduled tasks protocol", () => {
  it("exports expected limits and all nine agent tool schemas", () => {
    expect(SCHEDULED_TASK_MEMORY_MAX_BYTES).toBe(65_536);
    expect(SCHEDULED_TASK_MAX_RUNS).toBe(50);
    expect(SCHEDULED_TASK_MIN_DELAY_MINUTES).toBe(1);
    expect(SCHEDULED_TASK_MAX_DELAY_MINUTES).toBe(525_600);

    expect(SCHEDULE_TOOL_NAMES).toEqual([
      "schedule_list",
      "schedule_get",
      "schedule_self_create",
      "schedule_self_update",
      "schedule_self_delete",
      "schedule_propose_create",
      "schedule_propose_update",
      "schedule_propose_delete",
      "schedule_memory_update",
    ]);
    expect(SCHEDULE_TOOLS).toHaveLength(9);
    for (const tool of SCHEDULE_TOOLS) {
      expect(isScheduleToolName(tool.name)).toBe(true);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    expect(isScheduleToolName("send_message")).toBe(false);
    expect(isScheduleToolName("unknown")).toBe(false);
    expect(SCHEDULE_LIST_TOOL.name).toBe("schedule_list");
    expect(SCHEDULE_GET_TOOL.inputSchema.required).toEqual(["scheduleId"]);
    expect(SCHEDULE_SELF_CREATE_TOOL.inputSchema.required).toEqual(["name", "prompt", "schedule"]);
    expect(
      SCHEDULE_SELF_CREATE_TOOL.inputSchema.properties.schedule.properties.delayMinutes,
    ).toEqual(expect.objectContaining({ minimum: 1, maximum: 525_600 }));
    expect(SCHEDULE_SELF_UPDATE_TOOL.inputSchema.required).toEqual(["scheduleId"]);
    expect(SCHEDULE_SELF_DELETE_TOOL.inputSchema.required).toEqual(["scheduleId"]);
    expect(SCHEDULE_PROPOSE_CREATE_TOOL.inputSchema.required).toEqual([
      "name",
      "prompt",
      "schedule",
    ]);
    expect(
      SCHEDULE_PROPOSE_CREATE_TOOL.inputSchema.properties.assignee.properties.kind.enum,
    ).toEqual(["session", "worker", "existing_session"]);
    expect(SCHEDULE_PROPOSE_UPDATE_TOOL.inputSchema.required).toEqual(["scheduleId"]);
    expect(SCHEDULE_PROPOSE_DELETE_TOOL.inputSchema.required).toEqual(["scheduleId"]);
    expect(SCHEDULE_MEMORY_UPDATE_TOOL.inputSchema.required).toEqual(["mode", "content"]);
  });
});
