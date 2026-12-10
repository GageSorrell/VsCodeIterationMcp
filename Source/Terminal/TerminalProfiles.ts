/**
 * @module vscode-iteration-mcp/Terminal/TerminalProfiles
 *
 * @file      TerminalProfiles.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import fs from "node:fs";

/** The shell a path-based profile launches, in the shape `createTerminal` accepts. */
export interface TerminalProfileShell
{
    args?: ReadonlyArray<string> | string;
    env?: Readonly<Record<string, string | null>>;
    path: string;
}

export interface ConfiguredTerminalProfile
{
    isDefault: boolean;
    name: string;
    /** Present only for an enabled profile that names a `path`; `source` profiles have none. */
    shell?: TerminalProfileShell;
}

export interface ConfiguredTerminalProfiles
{
    defaultProfile?: string;
    profiles: ReadonlyArray<ConfiguredTerminalProfile>;
}

/** The part of `vscode.WorkspaceConfiguration` the lookup reads; keeps this module free of `vscode`. */
export interface TerminalConfigurationReader
{
    get(section: string): unknown;
}

export interface ProfileResolutionOptions
{
    /** Variables for `${env:NAME}` substitution. Defaults to `process.env`. */
    env?: Readonly<Record<string, string | undefined>>;
    /** Reports whether a candidate shell path exists. Defaults to `fs.existsSync`. */
    exists?: (path: string) => boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads `terminal.integrated.profiles.windows` and `defaultProfile.windows` from the
 * `terminal.integrated` configuration section.
 */
export function readWindowsTerminalProfiles(
    configuration: TerminalConfigurationReader,
    options?: ProfileResolutionOptions
): ConfiguredTerminalProfiles
{
    return resolveTerminalProfiles(
        configuration.get("profiles.windows"),
        configuration.get("defaultProfile.windows"),
        options
    );
}

/**
 * Lists configured profile names, sorted, plus the default profile even if it is only
 * contributed (not configured). Path-based profiles carry the shell they launch.
 */
export function resolveTerminalProfiles(
    configured: unknown,
    defaultValue: unknown,
    options: ProfileResolutionOptions = {}
): ConfiguredTerminalProfiles
{
    const defaultProfile = typeof defaultValue === "string" && defaultValue.trim().length > 0
        ? defaultValue
        : undefined;
    const entries = isRecord(configured) ? configured : {};
    const names = new Set(Object.keys(entries));
    if (defaultProfile)
    {
        names.add(defaultProfile);
    }
    return {
        defaultProfile,
        profiles: [ ...names ].sort((left, right) => left.localeCompare(right)).map((name) =>
        {
            const shell = resolveProfileShell(entries[name], options);
            return {
                isDefault: name === defaultProfile,
                name,
                ...(shell === undefined ? {} : { shell })
            };
        })
    };
}

/**
 * Resolves a profile entry's `path` (a string, or candidates tried in order), `args`,
 * and `env`. Returns undefined for a disabled (null) entry or one without a usable path.
 */
export function resolveProfileShell(
    entry: unknown,
    options: ProfileResolutionOptions = {}
): TerminalProfileShell | undefined
{
    if (!isRecord(entry))
    {
        return undefined;
    }
    const env = options.env ?? process.env;
    const exists = options.exists ?? fs.existsSync;
    const candidates = (Array.isArray(entry.path) ? entry.path : [ entry.path ])
        .filter((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0)
        .map((candidate) => substituteEnvironment(candidate, env));
    if (candidates.length === 0)
    {
        return undefined;
    }

    const args = readArgs(entry.args, env);
    const profileEnv = readEnv(entry.env);
    return {
        path: candidates.find((candidate) => exists(candidate)) ?? candidates[0],
        ...(args === undefined ? {} : { args }),
        ...(profileEnv === undefined ? {} : { env: profileEnv })
    };
}

function readArgs(
    value: unknown,
    env: Readonly<Record<string, string | undefined>>
): ReadonlyArray<string> | string | undefined
{
    if (typeof value === "string")
    {
        return substituteEnvironment(value, env);
    }
    if (Array.isArray(value) && value.every((argument) => typeof argument === "string"))
    {
        return value.map((argument: string) => substituteEnvironment(argument, env));
    }
    return undefined;
}

function readEnv(value: unknown): Record<string, string | null> | undefined
{
    if (!isRecord(value))
    {
        return undefined;
    }
    const result: Record<string, string | null> = {};
    for (const [ key, entry ] of Object.entries(value))
    {
        if (typeof entry === "string" || entry === null)
        {
            result[key] = entry;
        }
    }
    return result;
}

/** Replaces `${env:NAME}` with the variable's value, or an empty string when it is unset. */
function substituteEnvironment(value: string, env: Readonly<Record<string, string | undefined>>): string
{
    return value.replace(/\$\{env:([^}]+)\}/gu, (_match, name: string) => lookupEnvironment(env, name) ?? "");
}

/** Environment names are case-insensitive on Windows, where these profiles apply. */
function lookupEnvironment(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined
{
    if (env[name] !== undefined)
    {
        return env[name];
    }
    const lowered = name.toLowerCase();
    for (const [ key, value ] of Object.entries(env))
    {
        if (key.toLowerCase() === lowered)
        {
            return value;
        }
    }
    return undefined;
}
