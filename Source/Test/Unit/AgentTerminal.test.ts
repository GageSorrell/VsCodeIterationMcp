/**
 *
 *
 * @module vscode-iteration-mcp/Test/Unit/AgentTerminal.test
 *
 * @file      AgentTerminal.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
    AgentIconColors,
    AgentIdentities,
    TerminalIconDirectory,
    resolveAgentIdentity
} from "../../Terminal/AgentIdentity";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const iconDirectory = path.join(repoRoot, ...TerminalIconDirectory);

test("claude-code resolves to Claude Code with its orange icon", () =>
{
    const identity = resolveAgentIdentity("claude-code");
    assert.equal(identity.id, "claude-code");
    assert.equal(identity.displayName, "Claude Code");
    assert.deepEqual(identity.icon, { light: "claude-code.svg", dark: "claude-code.svg" });
});

test("codex-mcp-client resolves to Codex with its light blue icon", () =>
{
    const identity = resolveAgentIdentity("codex-mcp-client");
    assert.equal(identity.id, "codex");
    assert.equal(identity.displayName, "Codex");
    assert.deepEqual(identity.icon, { light: "codex.svg", dark: "codex.svg" });
    assert.equal(resolveAgentIdentity("OpenAI Agents").id, "codex");
});

test("antigravity resolves to Antigravity with its brand icon", () =>
{
    const identity = resolveAgentIdentity("antigravity-client");
    assert.equal(identity.id, "antigravity");
    assert.equal(identity.displayName, "Antigravity");
    assert.deepEqual(identity.icon, { light: "antigravity.svg", dark: "antigravity.svg" });
});

test("matching ignores case and surrounding text", () =>
{
    assert.equal(resolveAgentIdentity("Claude-Code").id, "claude-code");
    assert.equal(resolveAgentIdentity("my-CODEX-wrapper").id, "codex");
    assert.equal(resolveAgentIdentity("Google ANTIGRAVITY IDE").id, "antigravity");
});

test("unknown, empty, and missing names resolve to the generic agent with a light/dark pair", () =>
{
    for (const name of [ "cursor-vscode", "", undefined ])
    {
        const identity = resolveAgentIdentity(name);
        assert.equal(identity.id, "generic");
        assert.equal(identity.displayName, "Agent");
        assert.deepEqual(identity.icon, { light: "generic-light.svg", dark: "generic-dark.svg" });
    }
});

test("every icon file exists and is a 16x16 SVG in its agent's flat color", () =>
{
    for (const identity of AgentIdentities)
    {
        for (const kind of [ "light", "dark" ] as const)
        {
            const svg = fs.readFileSync(path.join(iconDirectory, identity.icon[kind]), "utf8");
            assert.match(svg, /^<svg [^>]*width="16" height="16" viewBox="0 0 16 16"/);
            const colors = new Set([ ...svg.matchAll(/#[0-9A-Fa-f]{6}\b/g) ].map((match) => match[0].toUpperCase()));
            assert.deepEqual([ ...colors ], [ AgentIconColors[identity.id][kind] ], `${identity.icon[kind]} (${kind})`);
        }
    }
});
