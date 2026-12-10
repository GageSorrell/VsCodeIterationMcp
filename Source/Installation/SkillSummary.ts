/**
 * @module vscode-iteration-mcp/Installation/SkillSummary
 *
 * @file      SkillSummary.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import { AGENT_ADAPTERS, type AgentAdapter, type SupportedAgent } from "../Agents/AgentAdapters";
import type { InstallScope } from "./ScopeService";
import type { SkillInstallStatus, SkillTargetResult } from "./SkillInstaller";

/** One row of the sidebar's Skill section: an agent that has the skill, and where. */
export interface InstalledSkillEntry
{
    agent: SupportedAgent;
    agentName: string;
    modified: boolean;
    scope: InstallScope;
    scopeLabel: string;
    workspaceFolder?: string;
}

const ScopeOrder: ReadonlyArray<InstallScope> = [ "project", "user", "system" ];

const ScopeLabels: Readonly<Record<InstallScope, string>> = {
    project: "Project",
    system: "System",
    user: "User"
};

export function scopeLabel(scope: InstallScope): string
{
    return ScopeLabels[scope];
}

export function agentDisplayName(agent: SupportedAgent): string
{
    return AGENT_ADAPTERS.find((adapter: AgentAdapter) => adapter.id === agent)?.displayName ?? agent;
}

/** Whether an inspected skill status means a copy of the skill exists at its destination. */
export function isSkillPresent(status: SkillInstallStatus): boolean
{
    return status === "installed" || status === "modified";
}

/** The distinct scopes at which `agent` has the skill, in Project, User, System order. */
export function installedScopes(
    results: ReadonlyArray<SkillTargetResult>,
    agent: SupportedAgent
): ReadonlyArray<InstallScope>
{
    return ScopeOrder.filter((scope: InstallScope) => results.some((result: SkillTargetResult) =>
        result.agent === agent && result.scope === scope && isSkillPresent(result.status)
    ));
}

/**
 * Converts inspection results into the sidebar's installed list, grouped by agent in adapter
 * order and then by scope. Workspace folders are kept only when `showWorkspaceFolder` is set,
 * which disambiguates Project rows in a multi-root window.
 */
export function installedSkillEntries(
    results: ReadonlyArray<SkillTargetResult>,
    showWorkspaceFolder: boolean
): ReadonlyArray<InstalledSkillEntry>
{
    const agentIndex = (agent: SupportedAgent): number =>
        AGENT_ADAPTERS.findIndex((adapter: AgentAdapter) => adapter.id === agent);
    return results
        .filter((result: SkillTargetResult) => isSkillPresent(result.status))
        .map((result: SkillTargetResult): InstalledSkillEntry => ({
            agent: result.agent,
            agentName: agentDisplayName(result.agent),
            modified: result.status === "modified",
            scope: result.scope,
            scopeLabel: scopeLabel(result.scope),
            ...(showWorkspaceFolder && result.workspaceFolder !== undefined
                ? { workspaceFolder: result.workspaceFolder }
                : {})
        }))
        .sort((left: InstalledSkillEntry, right: InstalledSkillEntry) =>
            agentIndex(left.agent) - agentIndex(right.agent)
            || ScopeOrder.indexOf(left.scope) - ScopeOrder.indexOf(right.scope)
        );
}
