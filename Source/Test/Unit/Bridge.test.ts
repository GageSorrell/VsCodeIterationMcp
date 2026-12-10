/**
 * @module vscode-iteration-mcp/Test/Unit/Bridge.test
 *
 * @file      Bridge.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type RuntimePaths, getRuntimePaths } from "../../Runtime/RuntimePaths";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpTransportHost } from "../../Mcp/Transport";
import { RuntimeRegistry } from "../../Runtime/Registry";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { createTestTools } from "../../Mcp/TestTools";
import { installLauncher } from "../../Runtime/LauncherInstaller";
import { parseBridgeArguments } from "../../Bridge/Main";
import test from "node:test";
import { withWorkspaceRouting } from "../../Bridge/Bridge";

const repoRoot = path.resolve(__dirname, "..", "..", "..");

interface FakeWindow
{
    host: McpTransportHost;
    stop(): Promise<void>;
}

/** Simulates one VS Code window: a listener plus its runtime registry record. */
async function startWindow(
    registry: RuntimeRegistry,
    windowId: string,
    folders: Array<string>,
    requestedPort = 0
): Promise<FakeWindow>
{
    const host = new McpTransportHost({ tools: createTestTools(windowId) });
    const status = await host.start(requestedPort);
    assert.equal(status.state, "running", status.message);
    const connection = host.getConnection()!;
    registry.write({
        endpoint: connection.endpoint,
        extensionVersion: "test",
        pid: process.pid,
        port: connection.port,
        requestedPort,
        schema: 1,
        startedAt: new Date().toISOString(),
        token: connection.token,
        windowId,
        workspaceFolders: folders
    });
    return {
        host,
        async stop(): Promise<void>
        {
            registry.remove(windowId);
            await host.stop();
        }
    };
}

async function connectBridge(paths: RuntimePaths, args: Array<string>): Promise<Client>
{
    const client = new Client({ name: "bridge-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
        args: [ paths.launcherPath, ...args ],
        command: process.execPath,
        env: { ...process.env, VSCODE_ITERATION_MCP_HOME: paths.home } as Record<string, string>,
        stderr: "pipe"
    }));
    return client;
}

async function echoWindow(client: Client): Promise<string>
{
    return echoWindowIn(client, undefined);
}

/** Calls test_echo, optionally routed to another workspace, and returns the handling window. */
async function echoWindowIn(client: Client, workspace: string | undefined): Promise<string>
{
    const args: Record<string, unknown> = workspace === undefined
        ? { message: "ping" }
        : { message: "ping", workspace };
    const result = await client.callTool({ arguments: args, name: "test_echo" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const { data } = result.structuredContent as { data: { client?: unknown; message: string; windowId: string } };
    assert.deepEqual(data.client, { name: "bridge-test", version: "1.0.0" });
    assert.equal(data.message, "ping");
    return data.windowId;
}

/** Calls test_echo expecting a tool error, and returns its wire error. */
async function echoError(client: Client, workspace: string | undefined): Promise<{ action?: string; code: string; message: string }>
{
    const args: Record<string, unknown> = workspace === undefined
        ? { message: "ping" }
        : { message: "ping", workspace };
    const result = await client.callTool({ arguments: args, name: "test_echo" });
    assert.equal(result.isError, true, JSON.stringify(result));
    const wire = result.structuredContent as { error: { action?: string; code: string; message: string }; ok: boolean };
    assert.equal(wire.ok, false);
    return wire.error;
}

function setup(t: { after(fn: () => unknown): void }): { paths: RuntimePaths; registry: RuntimeRegistry; root: string }
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vim-bridge-"));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const paths = getRuntimePaths(path.join(root, "home"));
    installLauncher(paths, repoRoot, "test");
    fs.mkdirSync(path.join(root, "alpha"));
    fs.mkdirSync(path.join(root, "beta"));
    return { paths, registry: new RuntimeRegistry(paths.windowsDir), root };
}

test("bridge arguments default to the working directory and automatic port", () =>
{
    assert.deepEqual(parseBridgeArguments([], "E:\\cwd"), {
        connectTimeoutMs: 20_000,
        requestedPort: 0,
        verbose: false,
        workspace: "E:\\cwd"
    });
    assert.equal(parseBridgeArguments([ "--port", "4100", "--workspace", "E:\\w" ]).requestedPort, 4100);
    assert.throws(() => parseBridgeArguments([ "--port", "70000" ]));
    assert.throws(() => parseBridgeArguments([ "--bogus" ]));
});

test("the stable launcher is self-contained and points at the bundled bridge", (t) =>
{
    const { paths } = setup(t);
    const launcher = fs.readFileSync(paths.launcherPath, "utf8");
    assert.ok(!launcher.includes("sourceMappingURL"));
    assert.deepEqual([ ...launcher.matchAll(/require\("([^"]+)"\)/g) ].map((match) => match[1]).sort(), [ "node:fs", "node:os", "node:path" ]);
    const pointer = JSON.parse(fs.readFileSync(paths.bridgePointerPath, "utf8")) as { bridgePath: string };
    assert.equal(pointer.bridgePath, path.join(repoRoot, "dist", "bridge", "main.js"));
});

test("a stdio client reaches the owning window and reconnects after restarts without crossing workspaces", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const windows: Array<FakeWindow> = [];
    t.after(async () => Promise.all(windows.map((window) => window.stop())));

    windows.push(await startWindow(registry, "alpha-1", [ alphaDir ]));
    windows.push(await startWindow(registry, "beta-1", [ path.join(root, "beta") ]));

    const client = await connectBridge(paths, [ "--workspace", alphaDir, "--connect-timeout", "5000" ]);
    t.after(() => client.close());
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [ "test_echo", "workspace_list" ]);
    assert.equal(await echoWindow(client), "alpha-1");

    // Restart: new token and new automatic port.
    await windows[0].stop();
    windows[0] = await startWindow(registry, "alpha-2", [ alphaDir ]);
    assert.equal(await echoWindow(client), "alpha-2");

    // Reload: the window disappears briefly; the bridge waits instead of routing to beta.
    await windows[0].stop();
    const reloaded = new Promise<void>((resolve) =>
    {
        setTimeout(() =>
        {
            void startWindow(registry, "alpha-3", [ alphaDir ]).then((window) =>
            {
                windows[0] = window;
                resolve();
            });
        }, 600);
    });
    assert.equal(await echoWindow(client), "alpha-3");
    await reloaded;
});

test("a fixed requested port that the owning window does not use fails clearly", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const window = await startWindow(registry, "alpha", [ alphaDir ]);
    t.after(() => window.stop());

    const unusedPort = window.host.getConnection()!.port === 1 ? 2 : 1;
    await assert.rejects(
        connectBridge(paths, [ "--workspace", alphaDir, "--port", String(unusedPort), "--connect-timeout", "300" ]),
        new RegExp(`requests port ${unusedPort}`)
    );
});

test("ambiguous discovery fails immediately and names the candidates", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const first = await startWindow(registry, "alpha-a", [ alphaDir ]);
    const second = await startWindow(registry, "alpha-b", [ alphaDir ]);
    t.after(async () =>
    {
        await first.stop();
        await second.stop();
    });

    const started = Date.now();
    await assert.rejects(
        connectBridge(paths, [ "--workspace", alphaDir, "--connect-timeout", "10000" ]),
        /More than one VS Code window/
    );
    assert.ok(Date.now() - started < 5000, "ambiguity is not retried until the timeout");
});

test("a bridge whose default workspace is not open connects through another open window", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const beta = await startWindow(registry, "beta-1", [ path.join(root, "beta") ]);
    t.after(() => beta.stop());

    const started = Date.now();
    const client = await connectBridge(paths, [ "--workspace", path.join(root, "alpha"), "--connect-timeout", "10000" ]);
    t.after(() => client.close());
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [ "test_echo", "workspace_list" ]);
    assert.ok(Date.now() - started < 5000, "the fallback does not wait for the connect timeout");
});

test("no owning window fails after the connect timeout", async (t) =>
{
    const { paths, root } = setup(t);
    await assert.rejects(
        connectBridge(paths, [ "--workspace", path.join(root, "alpha"), "--connect-timeout", "300" ]),
        /No VS Code window/
    );
});

test("tools/list adds an optional workspace argument and the workspace_list tool", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const window = await startWindow(registry, "alpha-1", [ alphaDir ]);
    t.after(() => window.stop());

    const client = await connectBridge(paths, [ "--workspace", alphaDir, "--connect-timeout", "5000" ]);
    t.after(() => client.close());
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), [ "test_echo", "workspace_list" ]);

    const echo = tools.find((tool) => tool.name === "test_echo")!;
    const workspace = echo.inputSchema.properties?.workspace as { description: string; type: string } | undefined;
    assert.equal(workspace?.type, "string");
    assert.ok(workspace.description.includes(alphaDir));
    assert.ok(echo.inputSchema.properties?.message, "the tool's own properties are kept");
    assert.ok(!(echo.inputSchema.required ?? []).includes("workspace"), "workspace is optional");
});

test("calls route by workspace and fall back to the default window without one", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const betaDir = path.join(root, "beta");
    const windows: Array<FakeWindow> = [];
    t.after(async () => Promise.all(windows.map((window) => window.stop())));
    windows.push(await startWindow(registry, "alpha-1", [ alphaDir ]));
    windows.push(await startWindow(registry, "beta-1", [ betaDir ]));

    const client = await connectBridge(paths, [ "--workspace", alphaDir, "--connect-timeout", "5000" ]);
    t.after(() => client.close());
    assert.equal(await echoWindowIn(client, undefined), "alpha-1");
    assert.equal(await echoWindowIn(client, betaDir), "beta-1");
    assert.equal(await echoWindowIn(client, path.join(betaDir, "nested", "file.ts")), "beta-1");
    assert.equal(await echoWindowIn(client, undefined), "alpha-1");
    assert.equal(await echoWindowIn(client, alphaDir), "alpha-1");

    // Routed restart: the routed connection follows the window's new endpoint and token.
    await windows[1].stop();
    windows[1] = await startWindow(registry, "beta-2", [ betaDir ]);
    assert.equal(await echoWindowIn(client, betaDir), "beta-2");
    assert.equal(await echoWindowIn(client, undefined), "alpha-1");
});

test("a missing default workspace fails only the calls that rely on it", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const betaDir = path.join(root, "beta");
    const beta = await startWindow(registry, "beta-1", [ betaDir ]);
    t.after(() => beta.stop());

    const client = await connectBridge(paths, [ "--workspace", path.join(root, "alpha"), "--connect-timeout", "5000" ]);
    t.after(() => client.close());

    const started = Date.now();
    const error = await echoError(client, undefined);
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(`${error.message} ${error.action ?? ""}`, /workspace_list/);
    assert.ok(Date.now() - started < 4000, "a default that was never open is not waited for");
    assert.equal(await echoWindowIn(client, betaDir), "beta-1");

    const invalid = await echoError(client, "  ");
    assert.equal(invalid.code, "INVALID_ARGUMENT");
    const missing = await echoError(client, path.join(root, "gamma"));
    assert.equal(missing.code, "NOT_FOUND");
    assert.match(missing.action ?? "", /workspace_list/);
});

test("workspace_list returns every window, marks the default and omits tokens", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const betaDir = path.join(root, "beta");
    const alpha = await startWindow(registry, "alpha-1", [ alphaDir ]);
    const beta = await startWindow(registry, "beta-1", [ betaDir ]);
    t.after(async () =>
    {
        await alpha.stop();
        await beta.stop();
    });

    const client = await connectBridge(paths, [ "--workspace", alphaDir, "--connect-timeout", "5000" ]);
    t.after(() => client.close());
    const result = await client.callTool({ arguments: {}, name: "workspace_list" });
    assert.notEqual(result.isError, true, JSON.stringify(result));

    const { data } = result.structuredContent as {
        data: {
            defaultWorkspace: string;
            windows: Array<{ isDefault: boolean; windowId: string; workspaceFolders: Array<string> }>;
        };
    };
    assert.equal(data.defaultWorkspace, alphaDir);
    const byId = new Map(data.windows.map((window) => [ window.windowId, window ]));
    assert.deepEqual([ ...byId.keys() ].sort(), [ "alpha-1", "beta-1" ]);
    assert.equal(byId.get("alpha-1")!.isDefault, true);
    assert.equal(byId.get("beta-1")!.isDefault, false);
    assert.deepEqual(byId.get("beta-1")!.workspaceFolders, [ betaDir ]);

    const serialised = JSON.stringify(result);
    for (const window of [ alpha, beta ])
    {
        assert.ok(!serialised.includes(window.host.getConnection()!.token), "no window token is exposed");
    }
    assert.ok(!/token/i.test(serialised));
});

test("an explicit workspace owned by two windows is ambiguous", async (t) =>
{
    const { paths, registry, root } = setup(t);
    const alphaDir = path.join(root, "alpha");
    const gammaDir = path.join(root, "gamma");
    fs.mkdirSync(gammaDir);
    const windows = [
        await startWindow(registry, "alpha-1", [ alphaDir ]),
        await startWindow(registry, "gamma-a", [ gammaDir ]),
        await startWindow(registry, "gamma-b", [ gammaDir ])
    ];
    t.after(async () => Promise.all(windows.map((window) => window.stop())));

    const client = await connectBridge(paths, [ "--workspace", alphaDir, "--connect-timeout", "5000" ]);
    t.after(() => client.close());
    const error = await echoError(client, gammaDir);
    assert.equal(error.code, "AMBIGUOUS");
    assert.match(error.message, /More than one VS Code window/);
    assert.match(error.action ?? "", /workspace_list/);
    assert.equal(await echoWindowIn(client, undefined), "alpha-1");
});

test("withWorkspaceRouting adds the workspace property without touching required", () =>
{
    const input = {
        nextCursor: "page-2",
        tools: [
            { inputSchema: { type: "object" }, name: "bare" },
            {
                inputSchema: { properties: { message: { type: "string" } }, required: [ "message" ], type: "object" },
                name: "echo"
            },
            { inputSchema: { type: "object" }, name: "workspace_list" }
        ]
    };
    const snapshot = structuredClone(input);

    const first = withWorkspaceRouting(input, "E:\\default", true) as {
        nextCursor: string;
        tools: Array<{ inputSchema: { properties: Record<string, { description: string; type: string }>; required?: Array<string> }; name: string }>;
    };
    assert.deepEqual(input, snapshot, "the input is not modified");
    assert.equal(first.nextCursor, "page-2");
    assert.deepEqual(first.tools.map((tool) => tool.name), [ "bare", "echo", "workspace_list" ]);

    const [ bare, echo ] = first.tools;
    assert.deepEqual(Object.keys(bare.inputSchema.properties), [ "workspace" ]);
    assert.equal(bare.inputSchema.required, undefined);
    assert.deepEqual(Object.keys(echo.inputSchema.properties), [ "message", "workspace" ]);
    assert.deepEqual(echo.inputSchema.required, [ "message" ]);
    assert.equal(echo.inputSchema.properties.workspace.type, "string");
    assert.ok(echo.inputSchema.properties.workspace.description.includes("E:\\default"));

    const later = withWorkspaceRouting(input, "E:\\default", false) as { tools: Array<{ name: string }> };
    assert.deepEqual(later.tools.map((tool) => tool.name), [ "bare", "echo" ]);
});
