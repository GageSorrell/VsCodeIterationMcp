/**
 * @module vscode-iteration-mcp/Test/Unit/SkillSummary.test
 *
 * @file      SkillSummary.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { SkillTargetResult } from "../../Installation/SkillInstaller";
import { installedScopes, installedSkillEntries } from "../../Installation/SkillSummary";

const results: ReadonlyArray<SkillTargetResult> = [
    { agent: "claude-code", path: "a", scope: "project", status: "missing", workspaceFolder: "C:\\one" },
    { agent: "codex", path: "b", scope: "project", status: "modified", workspaceFolder: "C:\\one" },
    { agent: "claude-code", path: "c", scope: "user", status: "installed" },
    { agent: "codex", path: "d", scope: "user", status: "installed" },
    { agent: "claude-code", path: "e", scope: "system", status: "installed" },
    { agent: "codex", scope: "system", status: "unsupported" }
];

test("installedSkillEntries lists only present copies, grouped by agent then scope", () =>
{
    assert.deepEqual(installedSkillEntries(results, false), [
        { agent: "claude-code", agentName: "Claude Code", modified: false, scope: "user", scopeLabel: "User" },
        { agent: "claude-code", agentName: "Claude Code", modified: false, scope: "system", scopeLabel: "System" },
        { agent: "codex", agentName: "Codex", modified: true, scope: "project", scopeLabel: "Project" },
        { agent: "codex", agentName: "Codex", modified: false, scope: "user", scopeLabel: "User" }
    ]);
});

test("installedSkillEntries keeps workspace folders only when asked", () =>
{
    const project = installedSkillEntries(results, true).find((entry) => entry.scope === "project");
    assert.equal(project?.workspaceFolder, "C:\\one");
});

test("installedScopes reports distinct scopes in Project, User, System order", () =>
{
    assert.deepEqual(installedScopes(results, "claude-code"), [ "user", "system" ]);
    assert.deepEqual(installedScopes(results, "codex"), [ "project", "user" ]);
    assert.deepEqual(installedScopes([], "codex"), []);
});
