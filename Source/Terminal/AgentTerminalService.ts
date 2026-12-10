/**
 * @module vscode-iteration-mcp/Terminal/AgentTerminalService
 *
 * @file      AgentTerminalService.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { ActionableError } from "../Core/Errors";
import type { ToolCallContext } from "../Core/Validation";
import { type AgentId, TerminalIconDirectory, resolveAgentIdentity } from "./AgentIdentity";
import { OutputBuffer } from "./OutputBuffer";
import { type TerminalProfileShell, readWindowsTerminalProfiles } from "./TerminalProfiles";

/** How long `create` waits for shell integration before reporting it unavailable. */
export const ShellIntegrationTimeoutMs = 10_000;

/** How long `run` waits for a command to finish when no timeout is given. */
export const DefaultRunTimeoutMs = 30_000;

/** Executions kept per terminal; older ones (and their output) are discarded. */
export const MaxExecutionsPerTerminal = 20;

/** After the end event, how long to wait for the output stream to drain. */
const OutputDrainGraceMs = 1_000;

export interface AgentTerminalCreateOptions
{
    /** The MCP client that asked for the terminal; picks the agent name prefix and icon. */
    client?: ToolCallContext["client"];
    cwd?: string;
    /** Name after the agent prefix; defaults to "Terminal <n>". */
    name?: string;
    /** A path-based profile from `terminal.integrated.profiles.windows`. */
    profileName?: string;
}

export interface AgentTerminalSession
{
    agent: AgentId;
    busy: boolean;
    clientName?: string;
    id: string;
    lastExitCode?: number;
    name: string;
    shellIntegration: boolean;
}

export interface AgentTerminalCreateResult extends AgentTerminalSession
{
    created: true;
    profileName?: string;
}

export interface AgentTerminalRunOptions
{
    maxLines?: number;
    timeoutMs?: number;
}

export interface AgentTerminalOutput
{
    command: string;
    completed: boolean;
    executionId: string;
    exitCode?: number;
    lineCount: number;
    output: string;
    terminalId: string;
    truncated: boolean;
}

export interface AgentTerminalCapturedRunResult extends AgentTerminalOutput
{
    outputCaptured: true;
}

/** Without shell integration the command is typed into the shell and nothing is captured. */
export interface AgentTerminalUncapturedRunResult
{
    command: string;
    completed: false;
    outputCaptured: false;
    terminalId: string;
}

export type AgentTerminalRunResult = AgentTerminalCapturedRunResult | AgentTerminalUncapturedRunResult;

export interface AgentTerminalSendResult
{
    name: string;
    pressEnter: boolean;
    terminalId: string;
    textLength: number;
}

export interface AgentTerminalCloseResult
{
    closed: true;
    id: string;
    name: string;
}

/** One command started through shell integration, and the output buffered for it. */
class Execution
{
    readonly buffer = new OutputBuffer();

    completed = false;

    exitCode: number | undefined;

    /** Resolves once the command ended and its output drained, or the terminal closed. */
    readonly settled: Promise<void>;

    private ended = false;

    private drained = false;

    private resolveSettled!: () => void;

    constructor(
        readonly id: string,
        readonly command: string,
        readonly execution: vscode.TerminalShellExecution
    )
    {
        this.settled = new Promise<void>((resolve) =>
        {
            this.resolveSettled = resolve;
        });
    }

    /** Reads the stream into the buffer; call at once after `executeCommand` so no data is missed. */
    startReading(): void
    {
        void (async () =>
        {
            try
            {
                for await (const data of this.execution.read())
                {
                    this.buffer.append(data);
                }
            }
            catch
            {
                // The stream ends with the terminal; whatever was read stays buffered.
            }
            this.drained = true;
            if (this.ended)
            {
                this.settle();
            }
        })();
    }

    end(exitCode: number | undefined): void
    {
        if (this.ended)
        {
            return;
        }
        this.ended = true;
        this.completed = true;
        this.exitCode = exitCode;
        if (this.drained)
        {
            this.settle();
            return;
        }
        setTimeout(() => this.settle(), OutputDrainGraceMs);
    }

    /** The terminal closed: stop waiting, leaving the execution incomplete if it never ended. */
    abandon(): void
    {
        this.settle();
    }

    snapshot(terminalId: string, maxLines?: number): AgentTerminalOutput
    {
        const { lineCount, text, truncated } = this.buffer.read(maxLines);
        return {
            command: this.command,
            completed: this.completed,
            executionId: this.id,
            ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }),
            lineCount,
            output: text,
            terminalId,
            truncated
        };
    }

    private settle(): void
    {
        this.resolveSettled();
    }
}

interface AgentTerminal
{
    readonly agent: AgentId;
    readonly clientName?: string;
    readonly executions: Array<Execution>;
    readonly id: string;
    lastExitCode?: number;
    /** Tail of this terminal's serialized operations. */
    operation: Promise<unknown>;
    readonly terminal: vscode.Terminal;
}

/**
 * Owns terminals created on behalf of MCP agents. Nothing here calls `show()`, focuses, or
 * reveals a terminal: `createTerminal`, `sendText`, and `executeCommand` leave
 * `window.activeTerminal`, the visible tab, and the panel unchanged (spike hhr.1), and
 * restoring the previous terminal with `show(true)` would reveal a hidden panel.
 */
export class AgentTerminalService implements vscode.Disposable
{
    private readonly terminals = new Map<string, AgentTerminal>();

    private readonly byTerminal = new Map<vscode.Terminal, AgentTerminal>();

    private readonly executions = new Map<vscode.TerminalShellExecution, Execution>();

    private readonly subscriptions: Array<vscode.Disposable> = [];

    private created = 0;

    constructor(private readonly extensionUri: vscode.Uri)
    {
        this.subscriptions.push(
            vscode.window.onDidCloseTerminal((terminal) => this.forget(terminal)),
            vscode.window.onDidEndTerminalShellExecution((event) =>
            {
                const execution = this.executions.get(event.execution);
                if (!execution)
                {
                    return;
                }
                this.executions.delete(event.execution);
                execution.end(event.exitCode);
                const owner = this.byTerminal.get(event.terminal);
                if (owner && event.exitCode !== undefined)
                {
                    owner.lastExitCode = event.exitCode;
                }
            })
        );
    }

    async create(options: AgentTerminalCreateOptions = {}): Promise<AgentTerminalCreateResult>
    {
        const shell = this.resolveProfile(options.profileName);
        const identity = resolveAgentIdentity(options.client?.name);
        this.created += 1;
        const baseName = options.name?.trim() || `Terminal ${this.created}`;
        const iconUri = (file: string): vscode.Uri =>
            vscode.Uri.joinPath(this.extensionUri, ...TerminalIconDirectory, file);

        // Default panel location only: a viewColumn opens a focused editor, and a parent
        // terminal splits into the user's visible group. Never show() the terminal.
        const terminal = vscode.window.createTerminal({
            iconPath: { dark: iconUri(identity.icon.dark), light: iconUri(identity.icon.light) },
            isTransient: true,
            name: `${identity.displayName}: ${baseName}`,
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            ...(shell === undefined
                ? {}
                : {
                    shellPath: shell.path,
                    ...(shell.args === undefined
                        ? {}
                        : { shellArgs: typeof shell.args === "string" ? shell.args : [ ...shell.args ] }),
                    ...(shell.env === undefined ? {} : { env: { ...shell.env } })
                })
        });

        const record: AgentTerminal = {
            agent: identity.id,
            ...(options.client?.name === undefined ? {} : { clientName: options.client.name }),
            executions: [],
            id: `agent-terminal-${randomUUID()}`,
            operation: Promise.resolve(),
            terminal
        };
        this.terminals.set(record.id, record);
        this.byTerminal.set(terminal, record);

        await this.waitForShellIntegration(terminal);
        if (!this.terminals.has(record.id))
        {
            throw new ActionableError({
                action: "Check the cwd and profile, then create the terminal again.",
                code: "NOT_READY",
                message: `Terminal '${terminal.name}' closed while starting.`
            });
        }
        return {
            ...this.describe(record),
            created: true as const,
            ...(options.profileName === undefined ? {} : { profileName: options.profileName })
        };
    }

    /**
     * Runs a command and waits up to `timeoutMs` for it to finish. A command still running at
     * the timeout keeps buffering; read it later by its execution ID.
     */
    async run(terminalId: string, command: string, options: AgentTerminalRunOptions = {}): Promise<AgentTerminalRunResult>
    {
        const record = this.require(terminalId);
        const started = await this.enqueue(record, async (): Promise<Execution | undefined> =>
        {
            this.assertOpen(record);
            const shellIntegration = record.terminal.shellIntegration;
            if (!shellIntegration)
            {
                record.terminal.sendText(command, true);
                return undefined;
            }
            const running = this.latest(record);
            if (running && !running.completed)
            {
                throw new ActionableError({
                    action: "Wait and read its output, or send Ctrl+C (\\u0003) with agent_terminal_send_text, then retry.",
                    code: "NOT_READY",
                    message: `Terminal '${record.terminal.name}' is still running '${running.command}' (${running.id}).`
                });
            }
            const execution = new Execution(
                `execution-${randomUUID()}`,
                command,
                shellIntegration.executeCommand(command)
            );
            execution.startReading();
            this.executions.set(execution.execution, execution);
            record.executions.push(execution);
            this.trimHistory(record);
            return execution;
        });

        if (!started)
        {
            return { command, completed: false, outputCaptured: false, terminalId };
        }
        await waitAtMost(started.settled, options.timeoutMs ?? DefaultRunTimeoutMs);
        return { ...started.snapshot(terminalId, options.maxLines), outputCaptured: true };
    }

    /** Sends text to this terminal only; send "\u0003" for Ctrl+C. */
    async sendText(terminalId: string, text: string, pressEnter: boolean = false): Promise<AgentTerminalSendResult>
    {
        const record = this.require(terminalId);
        return this.enqueue(record, async () =>
        {
            this.assertOpen(record);
            record.terminal.sendText(text, pressEnter);
            return {
                name: record.terminal.name,
                pressEnter,
                terminalId,
                textLength: text.length
            };
        });
    }

    /**
     * Returns buffered output for an execution, or the latest one, without focusing anything.
     *
     * @throws {ActionableError} NOT_FOUND when the terminal or execution is unknown.
     */
    read(terminalId: string, executionId?: string, maxLines?: number): AgentTerminalOutput
    {
        const record = this.require(terminalId);
        const execution = executionId === undefined
            ? this.latest(record)
            : record.executions.find((candidate) => candidate.id === executionId);
        if (!execution)
        {
            throw new ActionableError({
                action: executionId === undefined
                    ? "Run a command with agent_terminal_run first."
                    : `Use an execution ID from agent_terminal_run; only the last ${MaxExecutionsPerTerminal} are kept.`,
                code: "NOT_FOUND",
                message: executionId === undefined
                    ? `No command output was captured in terminal '${record.terminal.name}'.`
                    : `Execution '${executionId}' was not found in terminal '${record.terminal.name}'.`
            });
        }
        return execution.snapshot(terminalId, maxLines);
    }

    /** Lists only the terminals this service created that are still open. */
    list(): ReadonlyArray<AgentTerminalSession>
    {
        return [ ...this.terminals.values() ].map((record) => this.describe(record));
    }

    async close(terminalId: string): Promise<AgentTerminalCloseResult>
    {
        const record = this.require(terminalId);
        return this.enqueue(record, async () =>
        {
            const name = record.terminal.name;
            this.forget(record.terminal);
            record.terminal.dispose();
            return { closed: true as const, id: terminalId, name };
        });
    }

    /** Stops tracking; the terminals themselves stay open for the user. */
    dispose(): void
    {
        for (const subscription of this.subscriptions)
        {
            subscription.dispose();
        }
        this.subscriptions.length = 0;
        for (const record of this.terminals.values())
        {
            record.executions.forEach((execution) => execution.abandon());
        }
        this.terminals.clear();
        this.byTerminal.clear();
        this.executions.clear();
    }

    private resolveProfile(profileName: string | undefined): TerminalProfileShell | undefined
    {
        if (profileName === undefined)
        {
            return undefined;
        }
        const profile = readWindowsTerminalProfiles(vscode.workspace.getConfiguration("terminal.integrated"))
            .profiles
            .find((candidate) => candidate.name === profileName);
        if (!profile)
        {
            throw new ActionableError({
                action: "Call terminal_list_profiles and use a configured profile name, or omit profileName for the default shell.",
                code: "NOT_FOUND",
                message: `Configured terminal profile '${profileName}' was not found.`
            });
        }
        if (!profile.shell)
        {
            throw new ActionableError({
                action: "Use a profile that sets a path in terminal.integrated.profiles.windows, or omit profileName for the default shell.",
                code: "NOT_SUPPORTED",
                message: `Terminal profile '${profileName}' has no shell path, so it cannot start a background terminal.`
            });
        }
        return profile.shell;
    }

    private async waitForShellIntegration(terminal: vscode.Terminal): Promise<void>
    {
        if (terminal.shellIntegration)
        {
            return;
        }
        const subscriptions: Array<vscode.Disposable> = [];
        try
        {
            await new Promise<void>((resolve) =>
            {
                const timer = setTimeout(resolve, ShellIntegrationTimeoutMs);
                subscriptions.push(
                    { dispose: () => clearTimeout(timer) },
                    vscode.window.onDidChangeTerminalShellIntegration((event) =>
                    {
                        if (event.terminal === terminal)
                        {
                            resolve();
                        }
                    }),
                    vscode.window.onDidCloseTerminal((closed) =>
                    {
                        if (closed === terminal)
                        {
                            resolve();
                        }
                    })
                );
                // The event may have fired between createTerminal and subscribing.
                if (terminal.shellIntegration)
                {
                    resolve();
                }
            });
        }
        finally
        {
            subscriptions.forEach((subscription) => subscription.dispose());
        }
    }

    private describe(record: AgentTerminal): AgentTerminalSession
    {
        const latest = this.latest(record);
        return {
            agent: record.agent,
            busy: latest !== undefined && !latest.completed,
            ...(record.clientName === undefined ? {} : { clientName: record.clientName }),
            id: record.id,
            ...(record.lastExitCode === undefined ? {} : { lastExitCode: record.lastExitCode }),
            name: record.terminal.name,
            shellIntegration: record.terminal.shellIntegration !== undefined
        };
    }

    private latest(record: AgentTerminal): Execution | undefined
    {
        return record.executions.at(-1);
    }

    private trimHistory(record: AgentTerminal): void
    {
        while (record.executions.length > MaxExecutionsPerTerminal)
        {
            const dropped = record.executions.shift()!;
            this.executions.delete(dropped.execution);
            dropped.abandon();
        }
    }

    private require(terminalId: string): AgentTerminal
    {
        const record = this.terminals.get(terminalId);
        if (!record || !vscode.window.terminals.includes(record.terminal))
        {
            if (record)
            {
                this.forget(record.terminal);
            }
            throw new ActionableError({
                action: "Call agent_terminal_list and use an ID for an open agent terminal, or create one.",
                code: "NOT_FOUND",
                message: `Agent terminal '${terminalId}' was not found or is closed.`
            });
        }
        return record;
    }

    private assertOpen(record: AgentTerminal): void
    {
        if (!this.terminals.has(record.id))
        {
            throw new ActionableError({
                action: "Call agent_terminal_list and use an ID for an open agent terminal, or create one.",
                code: "NOT_FOUND",
                message: `Agent terminal '${record.id}' closed before the operation ran.`
            });
        }
        if (record.terminal.exitStatus !== undefined)
        {
            throw new ActionableError({
                action: "Close this terminal and create a new one.",
                code: "NOT_READY",
                message: `The shell in terminal '${record.terminal.name}' has exited.`
            });
        }
    }

    private forget(terminal: vscode.Terminal): void
    {
        const record = this.byTerminal.get(terminal);
        if (!record)
        {
            return;
        }
        this.byTerminal.delete(terminal);
        this.terminals.delete(record.id);
        for (const execution of record.executions)
        {
            this.executions.delete(execution.execution);
            execution.abandon();
        }
    }

    /** Serializes changes to one terminal; a failed operation does not block the next. */
    private enqueue<A>(record: AgentTerminal, operation: () => Promise<A>): Promise<A>
    {
        const result = record.operation.then(operation, operation);
        record.operation = result.then(() => undefined, () => undefined);
        return result;
    }
}

async function waitAtMost(promise: Promise<void>, timeoutMs: number): Promise<void>
{
    let timer: ReturnType<typeof setTimeout> | undefined;
    try
    {
        await Promise.race([
            promise,
            new Promise<void>((resolve) =>
            {
                timer = setTimeout(resolve, timeoutMs);
            })
        ]);
    }
    finally
    {
        clearTimeout(timer);
    }
}
