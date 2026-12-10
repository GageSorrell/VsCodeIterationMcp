/**
 * @module vscode-iteration-mcp/Test/Unit/TerminalProfiles.test
 *
 * @file      TerminalProfiles.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
    isRecord,
    readWindowsTerminalProfiles,
    resolveProfileShell,
    resolveTerminalProfiles
} from "../../Terminal/TerminalProfiles";

const noFiles = { env: {}, exists: (): boolean => false };

test("isRecord accepts plain objects only", () =>
{
    assert.equal(isRecord({}), true);
    assert.equal(isRecord([]), false);
    assert.equal(isRecord(null), false);
    assert.equal(isRecord("text"), false);
});

test("profile names are sorted and the default is marked and included even if unconfigured", () =>
{
    const result = resolveTerminalProfiles(
        { Zsh: { path: "zsh" }, Bash: { path: "bash" } },
        "PowerShell",
        noFiles
    );
    assert.equal(result.defaultProfile, "PowerShell");
    assert.deepEqual(result.profiles.map(({ isDefault, name }) => ({ isDefault, name })), [
        { isDefault: false, name: "Bash" },
        { isDefault: true, name: "PowerShell" },
        { isDefault: false, name: "Zsh" }
    ]);
    assert.equal(result.profiles[1].shell, undefined);
});

test("invalid configuration and blank defaults produce no profiles", () =>
{
    assert.deepEqual(resolveTerminalProfiles(undefined, undefined), { defaultProfile: undefined, profiles: [] });
    assert.deepEqual(resolveTerminalProfiles([ "x" ], "  "), { defaultProfile: undefined, profiles: [] });
});

test("readWindowsTerminalProfiles reads the windows profile settings", () =>
{
    const values: Record<string, unknown> = {
        "defaultProfile.windows": "Cmd",
        "profiles.windows": { Cmd: { args: [ "/k", "echo hi" ], path: "C:\\Windows\\System32\\cmd.exe" } }
    };
    const result = readWindowsTerminalProfiles({ get: (section) => values[section] }, noFiles);
    assert.deepEqual(result, {
        defaultProfile: "Cmd",
        profiles: [ {
            isDefault: true,
            name: "Cmd",
            shell: { args: [ "/k", "echo hi" ], path: "C:\\Windows\\System32\\cmd.exe" }
        } ]
    });
});

test("disabled, source-based, and path-less profiles are listed without a shell", () =>
{
    const result = resolveTerminalProfiles(
        { "Command Prompt": null, PowerShell: { icon: "terminal-powershell", source: "PowerShell" }, Empty: { path: "" } },
        undefined,
        noFiles
    );
    assert.deepEqual(result.profiles.map((profile) => [ profile.name, profile.shell ]), [
        [ "Command Prompt", undefined ],
        [ "Empty", undefined ],
        [ "PowerShell", undefined ]
    ]);
});

test("a path list resolves to the first existing candidate, or the first when none exist", () =>
{
    const entry = { path: [ "C:\\missing\\bash.exe", "C:\\Git\\bin\\bash.exe", "D:\\bash.exe" ] };
    assert.equal(resolveProfileShell(entry, { env: {}, exists: (path) => path.startsWith("C:\\Git") || path.startsWith("D:") })?.path, "C:\\Git\\bin\\bash.exe");
    assert.equal(resolveProfileShell(entry, noFiles)?.path, "C:\\missing\\bash.exe");
});

test("env variables in path and args are substituted case-insensitively", () =>
{
    const shell = resolveProfileShell(
        { args: "-NoLogo -File ${env:USERPROFILE}\\init.ps1", path: "${env:windir}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
        { env: { USERPROFILE: "C:\\Users\\me", WINDIR: "C:\\Windows" }, exists: () => true }
    );
    assert.deepEqual(shell, {
        args: "-NoLogo -File C:\\Users\\me\\init.ps1",
        path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
    });
    assert.equal(resolveProfileShell({ path: "${env:UNSET}\\sh.exe" }, noFiles)?.path, "\\sh.exe");
});

test("env keeps string and null values and drops others; invalid args are ignored", () =>
{
    const shell = resolveProfileShell(
        { args: [ "-l", 3 ], env: { DROP: 1, KEEP: "yes", UNSET: null }, path: "bash" },
        noFiles
    );
    assert.deepEqual(shell, { env: { KEEP: "yes", UNSET: null }, path: "bash" });
});
