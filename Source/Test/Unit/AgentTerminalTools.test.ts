/**
 * @module vscode-iteration-mcp/Test/Unit/AgentTerminalTools.test
 *
 * @file      AgentTerminalTools.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Result } from "effect";
import { ActionableError } from "../../Core/Errors";
import type { ToolDefinition } from "../../Core/Validation";
import {
    type AgentTerminalToolService,
    DefaultRunTimeoutMs,
    MaxRunTimeoutMs,
    createAgentTerminalTools
} from "../../Terminal/AgentTerminalTools";

interface Call
{
    args: Array<unknown>;
    method: string;
}

/** Records each call and returns a marker; `close` throws NOT_FOUND to exercise the boundary. */
function fakeService(calls: Array<Call>): AgentTerminalToolService
{
    const record = (method: string) => (...args: Array<unknown>): never =>
    {
        calls.push({ args, method });
        return { method } as never;
    };
    return {
        close: async () =>
        {
            throw new ActionableError({ code: "NOT_FOUND", message: "missing" });
        },
        create: async (...args) => record("create")(...args),
        list: () => [],
        read: record("read"),
        run: async (...args) => record("run")(...args),
        sendText: async (...args) => record("sendText")(...args)
    };
}

function byName(tools: Array<ToolDefinition>, name: string): ToolDefinition
{
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} is defined`);
    return tool;
}

/** The JSON Schema for one property, unwrapping Schema.optional's `anyOf: [T, null]`. */
function property(tool: ToolDefinition, key: string): Record<string, unknown>
{
    const properties = tool.inputSchema["properties"] as Record<string, Record<string, unknown>>;
    const schema = properties[key];
    assert.ok(schema, `${tool.name}.${key} is advertised`);
    const options = schema["anyOf"] as Array<Record<string, unknown>> | undefined;
    return options?.find((option) => option["type"] !== "null") ?? schema;
}

test("defines the six agent_terminal_* tools, each saying it runs in the background and when to use it", () =>
{
    const tools = createAgentTerminalTools(fakeService([]));
    assert.deepEqual(tools.map((tool) => tool.name), [
        "agent_terminal_create",
        "agent_terminal_run",
        "agent_terminal_send_text",
        "agent_terminal_read",
        "agent_terminal_list",
        "agent_terminal_close"
    ]);
    for (const tool of tools)
    {
        assert.equal(tool.inputSchema.type, "object");
        assert.match(tool.description, /never focuses/);
        assert.match(tool.description, /only when instructed to run commands in VS Code terminals/);
    }
});

test("timeoutMs is a positive integer up to 600000 with a 30000 default, and maxLines is a positive integer", () =>
{
    const tools = createAgentTerminalTools(fakeService([]));
    const run = byName(tools, "agent_terminal_run");
    const timeout = property(run, "timeoutMs");
    assert.equal(timeout["type"], "integer");
    assert.equal(timeout["exclusiveMinimum"], 0);
    assert.equal(timeout["maximum"], MaxRunTimeoutMs);
    assert.equal(timeout["default"], DefaultRunTimeoutMs);
    assert.equal(MaxRunTimeoutMs, 600_000);
    assert.equal(DefaultRunTimeoutMs, 30_000);
    const required = (run.inputSchema as { required?: Array<string> }).required ?? [];
    assert.deepEqual([ ...required ].sort(), [ "command", "terminalId" ]);

    for (const name of [ "agent_terminal_run", "agent_terminal_read" ])
    {
        const maxLines = property(byName(tools, name), "maxLines");
        assert.equal(maxLines["type"], "integer");
        assert.equal(maxLines["exclusiveMinimum"], 0);
    }
});

test("invalid input returns INVALID_ARGUMENT without calling the service", async () =>
{
    const calls: Array<Call> = [];
    const tools = createAgentTerminalTools(fakeService(calls));
    const run = byName(tools, "agent_terminal_run");
    const invalid = [
        [ run, { command: "ls", terminalId: "t", timeoutMs: 0 } ],
        [ run, { command: "ls", terminalId: "t", timeoutMs: MaxRunTimeoutMs + 1 } ],
        [ run, { command: "ls", terminalId: "t", timeoutMs: 1.5 } ],
        [ run, { command: "ls", maxLines: 0, terminalId: "t" } ],
        [ run, { command: "", terminalId: "t" } ],
        [ run, { terminalId: "t" } ],
        [ byName(tools, "agent_terminal_read"), { maxLines: -1, terminalId: "t" } ],
        [ byName(tools, "agent_terminal_send_text"), { terminalId: "t" } ],
        [ byName(tools, "agent_terminal_close"), {} ]
    ] as const;
    for (const [ tool, args ] of invalid)
    {
        const result = await tool.call(args, {});
        assert.ok(Result.isFailure(result), `${tool.name} rejects ${JSON.stringify(args)}`);
        assert.equal(result.failure.code, "INVALID_ARGUMENT");
    }
    assert.deepEqual(calls, []);
});

test("handlers pass the caller's client, apply defaults, and surface service errors", async () =>
{
    const calls: Array<Call> = [];
    const tools = createAgentTerminalTools(fakeService(calls));
    const client = { name: "claude-code", version: "2.0.0" };

    await byName(tools, "agent_terminal_create").call({ name: "build" }, { client });
    await byName(tools, "agent_terminal_run").call({ command: "npm test", terminalId: "t" }, {});
    await byName(tools, "agent_terminal_run").call({ command: "ls", maxLines: 5, terminalId: "t", timeoutMs: 600_000 }, {});
    await byName(tools, "agent_terminal_send_text").call({ terminalId: "t", text: "\u0003" }, {});
    await byName(tools, "agent_terminal_read").call({ executionId: "e", terminalId: "t" }, {});
    assert.deepEqual(calls, [
        { args: [ { client, name: "build" } ], method: "create" },
        { args: [ "t", "npm test", { timeoutMs: DefaultRunTimeoutMs } ], method: "run" },
        { args: [ "t", "ls", { maxLines: 5, timeoutMs: 600_000 } ], method: "run" },
        { args: [ "t", "\u0003", false ], method: "sendText" },
        { args: [ "t", "e", undefined ], method: "read" }
    ]);

    assert.deepEqual(await byName(tools, "agent_terminal_list").call({}, {}), Result.succeed([]));
    const missing = await byName(tools, "agent_terminal_close").call({ terminalId: "gone" }, {});
    assert.ok(Result.isFailure(missing) && missing.failure.code === "NOT_FOUND");
});
