/**
 * @module vscode-iteration-mcp/Terminal/AgentTerminalTools
 *
 * @file      AgentTerminalTools.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import { Result } from "effect";
import { Schema, type ToolDefinition, defineTool } from "../Core/Validation";
import type { AgentTerminalService } from "./AgentTerminalService";

export const AgentTerminalCreateTool = "agent_terminal_create";
export const AgentTerminalRunTool = "agent_terminal_run";
export const AgentTerminalSendTextTool = "agent_terminal_send_text";
export const AgentTerminalReadTool = "agent_terminal_read";
export const AgentTerminalListTool = "agent_terminal_list";
export const AgentTerminalCloseTool = "agent_terminal_close";

/** Longest `agent_terminal_run` may wait for a command before returning what it has so far. */
export const MaxRunTimeoutMs = 600_000;

/**
 * Kept equal to `DefaultRunTimeoutMs` in AgentTerminalService. Not imported from there, because
 * that module loads `vscode` and these definitions are also exercised by plain Node unit tests.
 */
export const DefaultRunTimeoutMs = 30_000;

/** The service methods the tools call; a narrower type than the class so tests can fake it. */
export type AgentTerminalToolService = Pick<
    AgentTerminalService,
    "close" | "create" | "list" | "read" | "run" | "sendText"
>;

/** Appended to every description so agents leave these tools alone unless asked to use them. */
const BackgroundNote =
    "Runs in the background: it never focuses, shows, or reveals a terminal and leaves the user's selected terminal unchanged. "
    + "Use the agent_terminal_* tools only when instructed to run commands in VS Code terminals instead of your built-in shell.";

const TerminalId = Schema.String.check(Schema.isNonEmpty()).annotate({
    description: "An agent terminal ID from agent_terminal_create or agent_terminal_list."
});

const MaxLines = Schema.Int.check(Schema.isGreaterThan(0)).annotate({
    description: "Return at most this many of the most recent output lines."
});

const TimeoutMs = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MaxRunTimeoutMs)).annotate({
    default: DefaultRunTimeoutMs,
    description: `Milliseconds to wait for the command to finish, at most ${MaxRunTimeoutMs}. `
        + "A command still running then keeps buffering output; read it later with agent_terminal_read."
});

function describe(summary: string): string
{
    return `${summary} ${BackgroundNote}`;
}

export function createAgentTerminalTools(service: AgentTerminalToolService): Array<ToolDefinition>
{
    return [
        defineTool({
            description: describe(
                "Create a terminal owned by the calling agent, named and tinted for that agent, using VS Code's default shell "
                + "or a configured profile that sets a shell path. Reports whether shell integration is available; without it, "
                + "agent_terminal_run cannot capture output."
            ),
            handler: async ({ cwd, name, profileName }, context) => Result.succeed(await service.create({
                ...(context.client === undefined ? {} : { client: context.client }),
                ...(cwd === undefined ? {} : { cwd }),
                ...(name === undefined ? {} : { name }),
                ...(profileName === undefined ? {} : { profileName })
            })),
            input: Schema.Struct({
                cwd: Schema.optional(Schema.String.annotate({ description: "Working directory for the shell." })),
                name: Schema.optional(Schema.String.annotate({
                    description: "Name shown after the agent prefix, such as 'build'. Defaults to 'Terminal <n>'."
                })),
                profileName: Schema.optional(Schema.String.annotate({
                    description: "A profile name from terminal_list_profiles. Omit for the default shell."
                }))
            }),
            name: AgentTerminalCreateTool
        }),
        defineTool({
            description: describe(
                "Run a command in an agent terminal and wait for it to finish or for timeoutMs to pass. Returns an executionId, "
                + "whether it completed, its exit code, and its output. Without shell integration the command is only typed "
                + "into the shell and outputCaptured is false."
            ),
            handler: async ({ command, maxLines, terminalId, timeoutMs }) => Result.succeed(await service.run(terminalId, command, {
                ...(maxLines === undefined ? {} : { maxLines }),
                timeoutMs: timeoutMs ?? DefaultRunTimeoutMs
            })),
            input: Schema.Struct({
                command: Schema.String.check(Schema.isNonEmpty()).annotate({ description: "The command line to run." }),
                maxLines: Schema.optional(MaxLines),
                terminalId: TerminalId,
                timeoutMs: Schema.optional(TimeoutMs)
            }),
            name: AgentTerminalRunTool
        }),
        defineTool({
            description: describe(
                "Send text to an agent terminal, optionally pressing Enter. Use it to answer prompts, or send \"\\u0003\" for Ctrl+C."
            ),
            handler: async ({ pressEnter, terminalId, text }) =>
                Result.succeed(await service.sendText(terminalId, text, pressEnter ?? false)),
            input: Schema.Struct({
                pressEnter: Schema.optional(Schema.Boolean.annotate({ description: "Press Enter after the text. Defaults to false." })),
                terminalId: TerminalId,
                text: Schema.String
            }),
            name: AgentTerminalSendTextTool
        }),
        defineTool({
            description: describe(
                "Read the output buffered for a command run with agent_terminal_run, by executionId or else the latest one, "
                + "including commands that are still running."
            ),
            handler: ({ executionId, maxLines, terminalId }) =>
                Result.succeed(service.read(terminalId, executionId, maxLines)),
            input: Schema.Struct({
                executionId: Schema.optional(Schema.String.annotate({
                    description: "An executionId from agent_terminal_run. Omit for the latest command."
                })),
                maxLines: Schema.optional(MaxLines),
                terminalId: TerminalId
            }),
            name: AgentTerminalReadTool
        }),
        defineTool({
            description: describe(
                "List the open agent terminals this window created, with each one's agent, busy state, and last exit code. "
                + "The user's own terminals are not listed."
            ),
            handler: () => Result.succeed(service.list()),
            input: Schema.Struct({}),
            name: AgentTerminalListTool
        }),
        defineTool({
            description: describe("Close an agent terminal and discard its buffered output."),
            handler: async ({ terminalId }) => Result.succeed(await service.close(terminalId)),
            input: Schema.Struct({ terminalId: TerminalId }),
            name: AgentTerminalCloseTool
        })
    ];
}
