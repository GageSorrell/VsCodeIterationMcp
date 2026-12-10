/**
 * @module vscode-iteration-mcp/Terminal/AgentIdentity
 *
 * @file      AgentIdentity.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

export type AgentId = "claude-code" | "codex" | "antigravity" | "generic";

/** Classifies the MCP client's self-reported name for terminal presentation. */
export function getAgentId(clientName: string | undefined): AgentId
{
    const name = clientName ?? "";
    // Reported MCP names include claude-code, codex-mcp-client, and antigravity-client.
    if (/claude/iu.test(name))
    {
        return "claude-code";
    }
    if (/codex|openai/iu.test(name))
    {
        return "codex";
    }
    if (/antigravity/iu.test(name))
    {
        return "antigravity";
    }
    return "generic";
}

/** Icon file names, relative to {@link TerminalIconDirectory}, for each theme kind. */
export interface AgentIconFiles
{
    readonly light: string;
    readonly dark: string;
}

export interface AgentIdentity
{
    readonly id: AgentId;
    readonly displayName: string;
    readonly icon: AgentIconFiles;
}

/** Path segments from the extension root to the terminal icons, for `Uri.joinPath`. */
export const TerminalIconDirectory: ReadonlyArray<string> = [ "resources", "terminal-icons" ];

/**
 * The flat stroke color of each icon for each theme kind. The SVG files carry these values;
 * they are listed here so tests can check that each file matches its agent.
 */
export const AgentIconColors: Readonly<Record<AgentId, AgentIconFiles>> = {
    "claude-code": { light: "#D97757", dark: "#D97757" },
    codex: { light: "#6CB6FF", dark: "#6CB6FF" },
    antigravity: { light: "#3186FF", dark: "#3186FF" },
    generic: { light: "#424242", dark: "#C5C5C5" }
};

const Identities: Readonly<Record<AgentId, AgentIdentity>> = {
    "claude-code": {
        id: "claude-code",
        displayName: "Claude Code",
        icon: { light: "claude-code.svg", dark: "claude-code.svg" }
    },
    codex: {
        id: "codex",
        displayName: "Codex",
        icon: { light: "codex.svg", dark: "codex.svg" }
    },
    antigravity: {
        id: "antigravity",
        displayName: "Antigravity",
        icon: { light: "antigravity.svg", dark: "antigravity.svg" }
    },
    generic: {
        id: "generic",
        displayName: "Agent",
        icon: { light: "generic-light.svg", dark: "generic-dark.svg" }
    }
};

/** Every identity {@link resolveAgentIdentity} can return, including the generic fallback. */
export const AgentIdentities: ReadonlyArray<AgentIdentity> = Object.values(Identities);

/**
 * Resolves the agent, its display name, and its icon files for an MCP client name. Brand icons
 * use one file for both themes; the generic icon uses a light/dark pair.
 */
export function resolveAgentIdentity(clientName: string | undefined): AgentIdentity
{
    return Identities[getAgentId(clientName)];
}
