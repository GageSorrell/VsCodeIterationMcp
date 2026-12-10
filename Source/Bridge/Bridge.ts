/**
 * @module vscode-iteration-mcp/Bridge/Bridge
 *
 * @file      Bridge.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import {
    type JSONRPCMessage,
    type JSONRPCRequest,
    type RequestId,
    isJSONRPCErrorResponse,
    isJSONRPCNotification,
    isJSONRPCRequest,
    isJSONRPCResultResponse
} from "@modelcontextprotocol/sdk/types.js";
import type { Readable, Writable } from "node:stream";
import type { RuntimeRecord, RuntimeRegistry } from "../Runtime/Registry";
import {
    StreamableHTTPClientTransport,
    StreamableHTTPError
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ActionableError, type ActionableErrorDetails } from "../Core/Errors";
import { type DiscoveryCriteria, hasOwner, selectWindow } from "./Discovery";
import { Result } from "effect";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { StructuredResult } from "../Core/Results";
import { toCallToolResult } from "../Mcp/ToolResults";

export interface BridgeOptions
{
    workspace: string;
    requestedPort: number;
    connectTimeoutMs: number;
    registry: RuntimeRegistry;
    input?: Readable;
    output?: Writable;
    log?: (message: string) => void;
    pollIntervalMs?: number;
}

/** Methods that are safe to resend even if the first attempt might have reached the server. */
const ReplaySafeMethods = new Set([
    "initialize",
    "ping",
    "tools/list",
    "resources/list",
    "resources/templates/list",
    "prompts/list"
]);

const BridgeErrorCode = -32000;
const WorkspaceListTool = "workspace_list";
const ChooseWorkspaceAction = "Call workspace_list to find the open windows and pass a folder or " +
    ".code-workspace path in the workspace argument.";

interface PendingInternal
{
    resolve: (message: JSONRPCMessage) => void;
}

/**
 * `session` carries initialize, tools/list, pings and all other client traffic; `routed`
 * connections carry calls that target another window.
 */
type UpstreamKind = "session" | "routed";

/** One HTTP session with one VS Code window. Replaced wholesale when the window restarts. */
class Upstream
{
    readonly pendingInternal: Map<RequestId, PendingInternal> = new Map<RequestId, PendingInternal>();

    /** Negotiated by this connection's own initialize; each window session has its own. */
    protocolVersion: string | undefined;

    constructor(
        readonly kind: UpstreamKind,
        readonly record: RuntimeRecord,
        readonly transport: StreamableHTTPClientTransport
    ) { }
}

/** The window the session connection should use, or why none can be used yet. */
type SessionChoice =
    | { readonly record: RuntimeRecord; readonly ownsDefault: boolean; }
    | { readonly record: undefined; readonly failure: ActionableErrorDetails; };

/**
 * Relays stdio MCP traffic to the owning window's Streamable HTTP endpoint. Endpoints and
 * credentials are resolved from the per-user runtime registry on every (re)connect, so
 * agent configuration only carries the workspace and requested port.
 */
export class StdioBridge
{
    private readonly client: StdioServerTransport;
    /** The session connection. */
    private upstream: Upstream | undefined;
    private connecting: Promise<Upstream> | undefined;
    /** Connections to windows other than the session window, keyed by windowId. */
    private readonly routed: Map<string, Upstream> = new Map<string, Upstream>();
    private readonly routedConnecting: Map<string, Promise<Upstream>> = new Map<string, Promise<Upstream>>();
    /** Whether the latest session window owned the default workspace rather than being a fallback. */
    private sessionOwnsDefault: boolean = false;
    private initializeRequest: JSONRPCRequest | undefined;
    /** Relayed tools/list requests awaiting a response, mapped to whether each asked for the first page. */
    private readonly pendingToolsLists: Map<RequestId, boolean> = new Map<RequestId, boolean>();
    private toolsListChanged: boolean = false;
    private hasConnected: boolean = false;
    private internalIds: number = 0;
    private closed: boolean = false;

    constructor(private readonly options: BridgeOptions)
    {
        this.client = new StdioServerTransport(options.input, options.output);
    }

    async start(): Promise<void>
    {
        this.client.onmessage = (message: JSONRPCMessage) =>
        {
            void this.forward(message, false)
                .catch((error: unknown) => this.log(`Unexpected relay failure: ${errorText(error)}`));
        };
        this.client.onerror = (error: Error) => this.log(`stdio error: ${error.message}`);
        await this.client.start();
    }

    async close(): Promise<void>
    {
        if (this.closed)
        {
            return;
        }
        this.closed = true;
        const upstreams = [ this.upstream, ...this.routed.values() ]
            .filter((upstream: Upstream | undefined): upstream is Upstream => upstream !== undefined);
        this.upstream = undefined;
        this.routed.clear();
        await Promise.all(upstreams.map(async (upstream: Upstream) =>
        {
            await upstream.transport.terminateSession().catch(() => undefined);
            await upstream.transport.close().catch(() => undefined);
        }));
        await this.client.close();
    }

    private async forward(message: JSONRPCMessage, isRetry: boolean): Promise<void>
    {
        if (isJSONRPCRequest(message) && message.method === "tools/call")
        {
            await this.forwardToolCall(message);
            return;
        }

        if (isJSONRPCRequest(message) && message.method === "tools/list")
        {
            this.pendingToolsLists.set(message.id, message.params?.cursor === undefined);
        }

        const isInitialize = isJSONRPCRequest(message) && message.method === "initialize";
        if (isInitialize && !isRetry)
        {
            // A client (re)initialize always starts fresh upstream sessions.
            this.initializeRequest = message;
            this.dropUpstream(this.upstream);
            for (const upstream of [ ...this.routed.values() ])
            {
                this.dropUpstream(upstream);
            }
        }

        let upstream: Upstream;
        try
        {
            upstream = await this.ensureUpstream(!isInitialize);
        }
        catch (error: unknown)
        {
            await this.failRequest(message, errorText(error));
            return;
        }

        await this.sendUpstream(message, upstream, isRetry ? undefined : () => this.forward(message, true));
    }

    private async sendUpstream(
        message: JSONRPCMessage,
        upstream: Upstream,
        retry?: () => Promise<void>
    ): Promise<void>
    {
        try
        {
            await upstream.transport.send(message);
        }
        catch (error: unknown)
        {
            this.dropUpstream(upstream);
            if (retry && (isNotAccepted(error) || isReplaySafe(message)))
            {
                this.log(`Connection to VS Code was lost (${errorText(error)}); reconnecting.`);
                await retry();
                return;
            }
            await this.failRequest(message, isNotAccepted(error)
                ? `VS Code Iteration MCP rejected the request: ${errorText(error)}`
                : "The connection to VS Code was lost while the request was in progress; " +
                `it may or may not have completed. (${errorText(error)})`);
        }
    }

    private async forwardToolCall(message: JSONRPCRequest): Promise<void>
    {
        if (message.params?.name === WorkspaceListTool)
        {
            const records = this.options.registry.list();
            const selected = selectWindow(records, this.options);
            const defaultWindowId = Result.isSuccess(selected) ? selected.success.windowId : undefined;
            await this.sendToolResult(message, Result.succeed({
                defaultWorkspace: this.options.workspace,
                windows: records.map((record: RuntimeRecord) => ({
                    extensionVersion: record.extensionVersion,
                    isDefault: record.windowId === defaultWindowId,
                    port: record.port,
                    windowId: record.windowId,
                    workspaceFile: record.workspaceFile ?? null,
                    workspaceFolders: record.workspaceFolders
                }))
            }));
            return;
        }

        const { workspace, ...args } = (message.params?.arguments ?? {}) as Record<string, unknown>;
        if (workspace === undefined)
        {
            await this.routeToolCall(message, this.options, true, false);
            return;
        }
        if (typeof workspace !== "string" || workspace.trim().length === 0)
        {
            await this.sendToolResult(message, Result.fail({
                action: ChooseWorkspaceAction,
                code: "INVALID_ARGUMENT",
                message: "The workspace argument must be a non-empty path string."
            }));
            return;
        }

        await this.routeToolCall(
            { ...message, params: { ...message.params, arguments: args } },
            { requestedPort: 0, workspace },
            false,
            false
        );
    }

    private async routeToolCall(
        message: JSONRPCRequest,
        criteria: DiscoveryCriteria,
        usesDefault: boolean,
        isRetry: boolean
    ): Promise<void>
    {
        // An established default window can disappear briefly during an extension reload.
        const waitForWindow = isRetry || (usesDefault && this.sessionOwnsDefault);
        const deadline = Date.now() + (waitForWindow ? this.options.connectTimeoutMs : 0);
        while (!this.closed)
        {
            const records = this.options.registry.list();
            this.pruneRouted(records);
            const result = selectWindow(records, criteria);
            if (Result.isSuccess(result))
            {
                let upstream: Upstream | undefined;
                try
                {
                    upstream = await this.upstreamFor(result.success);
                }
                catch (error: unknown)
                {
                    if (!isNotAccepted(error) || Date.now() >= deadline)
                    {
                        await this.failRequest(message, errorText(error));
                        return;
                    }
                }

                if (upstream)
                {
                    await this.sendUpstream(message, upstream, isRetry
                        ? undefined
                        : () => this.routeToolCall(message, criteria, usesDefault, true));
                    return;
                }
            }
            else
            {
                const missingDefault = usesDefault && !hasOwner(records, criteria.workspace);
                if (result.failure.code !== "NOT_FOUND" || (!isRetry && !missingDefault) || Date.now() >= deadline)
                {
                    await this.sendToolResult(message, Result.fail(missingDefault ? {
                        action: ChooseWorkspaceAction,
                        code: "INVALID_ARGUMENT",
                        message: `No VS Code window owns the default workspace '${criteria.workspace}'.`
                    } : {
                        ...result.failure,
                        action: result.failure.action ?? ChooseWorkspaceAction
                    }));
                    return;
                }
            }
            await delay(Math.max(0, Math.min(this.options.pollIntervalMs ?? 250, deadline - Date.now())));
        }
    }

    private async sendToolResult<A>(message: JSONRPCRequest, result: StructuredResult<A>): Promise<void>
    {
        await this.client.send({ id: message.id, jsonrpc: "2.0", result: toCallToolResult(result) });
    }

    private ensureUpstream(replayInitialize: boolean): Promise<Upstream>
    {
        if (this.upstream)
        {
            return Promise.resolve(this.upstream);
        }
        if (!this.connecting)
        {
            this.connecting = this.connect(replayInitialize).finally(() =>
            {
                this.connecting = undefined;
            });
        }
        return this.connecting;
    }

    private async connect(replayInitialize: boolean): Promise<Upstream>
    {
        const pollIntervalMs = this.options.pollIntervalMs ?? 250;
        const deadline = Date.now() + this.options.connectTimeoutMs;
        for (;;)
        {
            const choice = this.chooseSessionWindow(Date.now() >= deadline);
            if (choice.record)
            {
                const upstream = this.createUpstream("session", choice.record);
                try
                {
                    if (replayInitialize && this.initializeRequest)
                    {
                        await this.replayInitialize(upstream);
                    }
                    const reconnected = this.hasConnected;
                    this.hasConnected = true;
                    this.sessionOwnsDefault = choice.ownsDefault;
                    this.upstream = upstream;
                    if (reconnected && this.toolsListChanged)
                    {
                        // Tools may differ after an extension reload or upgrade.
                        await this.client.send({
                            jsonrpc: "2.0",
                            method: "notifications/tools/list_changed"
                        });
                    }
                    return upstream;
                }
                catch (error: unknown)
                {
                    await upstream.transport.close().catch(() => undefined);
                    if (!isNotAccepted(error) || Date.now() >= deadline)
                    {
                        throw error;
                    }
                    // The window is restarting; its registry entry will be replaced shortly.
                }
            }
            else if (Date.now() >= deadline)
            {
                throw new ActionableError(choice.failure);
            }
            await delay(pollIntervalMs);
        }
    }

    /**
     * Prefers the window that owns the default workspace. When no window owns it, any open
     * window serves the session, since every window exposes the same tools. Ambiguity and a
     * port mismatch on the default still fail. After a session on the default window is lost,
     * the bridge waits for that workspace (it is usually reloading) until the deadline before
     * falling back, so a reload never silently moves the session to another workspace.
     *
     * @throws {ActionableError} When more than one window owns the default workspace.
     */
    private chooseSessionWindow(pastDeadline: boolean): SessionChoice
    {
        const records = this.options.registry.list();
        const result = selectWindow(records, {
            requestedPort: this.options.requestedPort,
            workspace: this.options.workspace
        });
        if (Result.isSuccess(result))
        {
            return { ownsDefault: true, record: result.success };
        }
        if (result.failure.code === "AMBIGUOUS")
        {
            throw new ActionableError(result.failure);
        }

        const fallback: RuntimeRecord | undefined = records[0];
        if (
            fallback !== undefined &&
            !hasOwner(records, this.options.workspace) &&
            (!this.sessionOwnsDefault || pastDeadline)
        )
        {
            const folders = fallback.workspaceFolders.join(", ") || "(no folders)";
            this.log(`No VS Code window contains '${this.options.workspace}'; ` +
                `using the window for ${folders} as the session window.`);
            return { ownsDefault: false, record: fallback };
        }
        return { failure: result.failure, record: undefined };
    }

    /**
     * Returns the connection for a window, creating and initialising one when first needed.
     * The session window reuses the session connection.
     */
    private upstreamFor(record: RuntimeRecord): Promise<Upstream>
    {
        if (this.upstream?.record.windowId === record.windowId)
        {
            return Promise.resolve(this.upstream);
        }
        const existing = this.routed.get(record.windowId);
        if (existing)
        {
            return Promise.resolve(existing);
        }
        let connecting = this.routedConnecting.get(record.windowId);
        if (!connecting)
        {
            connecting = this.connectRouted(record).finally(() =>
            {
                this.routedConnecting.delete(record.windowId);
            });
            this.routedConnecting.set(record.windowId, connecting);
        }
        return connecting;
    }

    /** Opens a routed connection by replaying the client's own initialize, so clientInfo stays the agent's. */
    private async connectRouted(record: RuntimeRecord): Promise<Upstream>
    {
        if (!this.initializeRequest)
        {
            throw new ActionableError({
                code: "INTERNAL_ERROR",
                message: "The MCP client has not initialized the session yet."
            });
        }
        const upstream = this.createUpstream("routed", record);
        try
        {
            await this.replayInitialize(upstream);
        }
        catch (error: unknown)
        {
            await upstream.transport.close().catch(() => undefined);
            throw error;
        }
        if (this.closed)
        {
            await upstream.transport.terminateSession().catch(() => undefined);
            await upstream.transport.close().catch(() => undefined);
            throw new ActionableError({ code: "INTERNAL_ERROR", message: "The bridge is shutting down." });
        }
        this.routed.set(record.windowId, upstream);
        return upstream;
    }

    /** Closes routed connections whose windows are no longer in the registry. */
    private pruneRouted(records: ReadonlyArray<RuntimeRecord>): void
    {
        const live = new Set(records.map((record: RuntimeRecord) => record.windowId));
        for (const [ windowId, upstream ] of this.routed)
        {
            if (!live.has(windowId))
            {
                this.dropUpstream(upstream);
            }
        }
    }

    private createUpstream(kind: UpstreamKind, record: RuntimeRecord): Upstream
    {
        const transport = new StreamableHTTPClientTransport(new URL(record.endpoint), {
            requestInit: { headers: { Authorization: `Bearer ${record.token}` } }
        });
        const upstream = new Upstream(kind, record, transport);
        transport.onmessage = (message: JSONRPCMessage) => this.onUpstreamMessage(upstream, message);
        transport.onerror = (error: Error) => this.log(`Upstream error: ${error.message}`);
        return upstream;
    }

    private onUpstreamMessage(upstream: Upstream, message: JSONRPCMessage): void
    {
        if ((isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) && message.id !== undefined)
        {
            const internal = upstream.pendingInternal.get(message.id);
            if (internal)
            {
                upstream.pendingInternal.delete(message.id);
                internal.resolve(message);
                return;
            }
            const isFirstToolsPage = this.pendingToolsLists.get(message.id);
            if (isFirstToolsPage !== undefined)
            {
                this.pendingToolsLists.delete(message.id);
                if (isJSONRPCResultResponse(message))
                {
                    message = {
                        ...message,
                        result: withWorkspaceRouting(message.result, this.options.workspace, isFirstToolsPage)
                    };
                }
            }
            else if (
                isJSONRPCResultResponse(message) &&
                upstream.kind === "session" &&
                this.initializeRequest &&
                message.id === this.initializeRequest.id
            )
            {
                this.observeInitializeResult(upstream, message.result);
            }
        }
        // Responses from every connection reach the client: request IDs come from the client, so
        // they are unique across connections. Notifications pass too, except tools/list_changed,
        // which describes the session's tool list. Server-to-client requests do not exist today;
        // relaying one from a routed connection would need its ID remapped, and the client's reply
        // sent back to that connection rather than to the session.
        else if (
            isJSONRPCNotification(message) &&
            message.method === "notifications/tools/list_changed" &&
            upstream !== this.upstream
        )
        {
            return;
        }

        void this.client
            .send(message)
            .catch((error: unknown) => this.log(`Could not write to client: ${errorText(error)}`));
    }

    private observeInitializeResult(upstream: Upstream, result: Record<string, unknown>): void
    {
        if (typeof result.protocolVersion === "string")
        {
            upstream.protocolVersion = result.protocolVersion;
            upstream.transport.setProtocolVersion(result.protocolVersion);
        }
        if (upstream.kind === "session")
        {
            const capabilities = result.capabilities as { tools?: { listChanged?: boolean } } | undefined;
            this.toolsListChanged = capabilities?.tools?.listChanged === true;
        }
    }

    /**
     * Initialises a connection with the client's own initialize request, re-establishing its
     * session against a restarted or additional window without involving the client.
     */
    private async replayInitialize(upstream: Upstream): Promise<void>
    {
        const request = this.initializeRequest!;
        const id = `vscode-iteration-mcp-bridge-reinitialize-${++this.internalIds}`;
        const response: Promise<JSONRPCMessage> = new Promise<JSONRPCMessage>(
            (resolve: (value: JSONRPCMessage | PromiseLike<JSONRPCMessage>) => void) =>
                upstream.pendingInternal.set(id, { resolve })
        );
        await upstream.transport.send({ ...request, id });
        const message = await response;
        if (!isJSONRPCResultResponse(message))
        {
            const error = isJSONRPCErrorResponse(message) ? message.error.message : "unexpected response";
            throw new ActionableError({
                code: "INTERNAL_ERROR",
                message: `Reinitializing the MCP session failed: ${error}`
            });
        }

        this.observeInitializeResult(upstream, message.result);
        await upstream.transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    }

    private dropUpstream(upstream: Upstream | undefined): void
    {
        if (!upstream)
        {
            return;
        }
        if (this.upstream === upstream)
        {
            this.upstream = undefined;
        }
        if (this.routed.get(upstream.record.windowId) === upstream)
        {
            this.routed.delete(upstream.record.windowId);
        }
        void upstream.transport.close().catch(() => undefined);
    }

    private async failRequest(message: JSONRPCMessage, reason: string): Promise<void>
    {
        if (!isJSONRPCRequest(message))
        {
            this.log(`Dropped message: ${reason}`);
            return;
        }
        this.pendingToolsLists.delete(message.id);
        await this.client.send({
            error: { code: BridgeErrorCode, message: reason },
            id: message.id,
            jsonrpc: "2.0"
        });
    }

    private log(message: string): void
    {
        this.options.log?.(message);
    }
}

/** The tool the bridge answers itself, listing the VS Code windows calls can target. */
const WorkspaceListDefinition: Readonly<Record<string, unknown>> = {
    annotations: { idempotentHint: true, openWorldHint: false, readOnlyHint: true },
    description: "List the VS Code windows this MCP server can reach, with their workspace folders, " +
        "workspace file and whether each is the default target. Pass one of these paths as the " +
        "workspace argument of another tool to run it in that window.",
    inputSchema: { properties: {}, type: "object" },
    name: WorkspaceListTool
};

/**
 * Rewrites a tools/list result for workspace routing: every tool gains an optional `workspace`
 * argument, and the first page also lists `workspace_list`. The input is not modified.
 */
export function withWorkspaceRouting(
    result: Record<string, unknown>,
    defaultWorkspace: string,
    isFirstPage: boolean
): Record<string, unknown>
{
    const workspaceProperty = {
        description: "Absolute path of a folder or .code-workspace file open in VS Code. " +
            `Defaults to ${defaultWorkspace}.`,
        type: "string"
    };
    const tools = (Array.isArray(result.tools) ? result.tools : [])
        .map((tool: unknown): unknown =>
        {
            if (typeof tool !== "object" || tool === null)
            {
                return tool;
            }
            const definition = tool as Record<string, unknown>;
            const inputSchema = isRecord(definition.inputSchema)
                ? definition.inputSchema
                : { type: "object" };
            const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
            return {
                ...definition,
                inputSchema: { ...inputSchema, properties: { ...properties, workspace: workspaceProperty } }
            };
        })
        .filter((tool: unknown) => !isRecord(tool) || tool.name !== WorkspaceListTool);

    return {
        ...result,
        tools: isFirstPage ? [ ...tools, structuredClone(WorkspaceListDefinition) ] : tools
    };
}

function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the server certainly did not process the message, so resending is safe. */
function isNotAccepted(error: unknown): boolean
{
    if (error instanceof StreamableHTTPError)
    {
        return error.code === 401 || error.code === 404;
    }
    const code = (error as { cause?: { code?: string }; code?: string } | undefined)?.cause?.code
    ?? (error as { code?: string } | undefined)?.code;
    return code === "ECONNREFUSED";
}

function isReplaySafe(message: JSONRPCMessage): boolean
{
    return isJSONRPCRequest(message) && ReplaySafeMethods.has(message.method);
}

function errorText(error: unknown): string
{
    if (error instanceof ActionableError)
    {
        return error.details.action ? `${error.message} ${error.details.action}` : error.message;
    }
    return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void>
{
    return new Promise((resolve: (value: void | PromiseLike<void>) => void) => setTimeout(resolve, ms));
}
