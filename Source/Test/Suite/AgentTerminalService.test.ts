/**
 * @module vscode-iteration-mcp/Test/Suite/AgentTerminalService.test
 *
 * @file      AgentTerminalService.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { ActionableError } from "../../Core/Errors";
import { AgentTerminalService } from "../../Terminal/AgentTerminalService";

function errorCode(error: unknown): string | undefined
{
    return error instanceof ActionableError ? error.details.code : undefined;
}

suite("Agent terminal service", () =>
{
    let service: AgentTerminalService;
    let userTerminal: vscode.Terminal;
    let activeChanges = 0;
    let activeSubscription: vscode.Disposable;

    suiteSetup(async () =>
    {
        const extension = vscode.extensions.getExtension("gage-sorrell.vscode-iteration-mcp");
        assert.ok(extension);
        service = new AgentTerminalService(extension.extensionUri);
        userTerminal = vscode.window.createTerminal({ name: "user terminal" });
        userTerminal.show(true);
        const deadline = Date.now() + 5_000;
        while (vscode.window.activeTerminal !== userTerminal && Date.now() < deadline)
        {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(vscode.window.activeTerminal, userTerminal);
        activeSubscription = vscode.window.onDidChangeActiveTerminal(() => activeChanges++);
    });

    suiteTeardown(() =>
    {
        activeSubscription.dispose();
        for (const session of service.list())
        {
            void service.close(session.id);
        }
        service.dispose();
        userTerminal.dispose();
    });

    test("creates, runs, reads, sends, lists, and closes without changing the active terminal", async function ()
    {
        this.timeout(60_000);
        const created = await service.create({
            client: { name: "claude-code", version: "1.0.0" },
            name: "build"
        });
        assert.equal(created.name, "Claude Code: build");
        assert.equal(created.agent, "claude-code");
        assert.equal(created.clientName, "claude-code");
        assert.equal(created.busy, false);
        assert.ok(created.shellIntegration, "the default test shell should report shell integration");

        const terminal = vscode.window.terminals.find((candidate) => candidate.name === created.name);
        assert.ok(terminal);
        assert.equal((terminal.creationOptions as vscode.TerminalOptions).isTransient, true);

        const ok = await service.run(created.id, "echo agent-terminal-ok", { timeoutMs: 20_000 });
        assert.equal(ok.outputCaptured, true);
        assert.ok(ok.outputCaptured);
        assert.equal(ok.completed, true);
        assert.equal(ok.exitCode, 0);
        assert.match(ok.output, /agent-terminal-ok/u);
        assert.equal(ok.output.includes("\u001B"), false);

        const failed = await service.run(created.id, "cmd /c exit 3", { timeoutMs: 20_000 });
        assert.ok(failed.outputCaptured);
        assert.equal(failed.completed, true);
        // PowerShell shell integration reports a failed command as 1, not $LASTEXITCODE.
        assert.ok(failed.exitCode !== undefined && failed.exitCode !== 0);
        assert.equal(service.list().find((session) => session.id === created.id)?.lastExitCode, failed.exitCode);

        await service.close(created.id);
        const second = await service.create({ client: { name: "codex-mcp-client", version: "1" } });
        assert.match(second.name, /^Codex: Terminal \d+$/u);

        const slow = await service.run(second.id, "Start-Sleep -Seconds 30; echo never", { timeoutMs: 500 });
        assert.ok(slow.outputCaptured);
        assert.equal(slow.completed, false);
        assert.equal(service.list().find((session) => session.id === second.id)?.busy, true);
        await assert.rejects(service.run(second.id, "echo blocked"), (error) => errorCode(error) === "NOT_READY");

        await service.sendText(second.id, "\u0003");
        const deadline = Date.now() + 10_000;
        while (!service.read(second.id, slow.executionId).completed && Date.now() < deadline)
        {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(service.read(second.id).completed, true);
        assert.equal(service.read(second.id).executionId, slow.executionId);

        const lines = await service.run(second.id, "1..5 | ForEach-Object { \"line$_\" }", { maxLines: 2, timeoutMs: 20_000 });
        assert.ok(lines.outputCaptured);
        assert.equal(lines.lineCount, 2);
        assert.match(lines.output, /line4\nline5/u);
        assert.equal(service.read(second.id, lines.executionId, 1).output.trim(), "line5");

        assert.throws(() => service.read(second.id, "execution-missing"), (error) => errorCode(error) === "NOT_FOUND");
        assert.deepEqual(service.list().map((session) => session.id), [ second.id ]);

        const closed = await service.close(second.id);
        assert.equal(closed.closed, true);
        assert.deepEqual(service.list(), []);
        assert.throws(() => service.read(second.id), (error) => errorCode(error) === "NOT_FOUND");
        await assert.rejects(service.sendText(second.id, "x"), (error) => errorCode(error) === "NOT_FOUND");

        assert.equal(vscode.window.activeTerminal, userTerminal);
        assert.equal(activeChanges, 0);
    });

    test("rejects an unknown profile name", async () =>
    {
        await assert.rejects(
            service.create({ profileName: "No Such Profile" }),
            (error) => errorCode(error) === "NOT_FOUND"
        );
    });
});
