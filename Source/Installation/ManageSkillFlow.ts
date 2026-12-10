/**
 * @module vscode-iteration-mcp/Installation/ManageSkillFlow
 *
 * @file      ManageSkillFlow.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import * as vscode from "vscode";
import { AGENT_ADAPTERS, type SupportedAgent } from "../Agents/AgentAdapters";
import { type InstallScope, type ScopeContext, getDefaultScope, pickOne } from "./ScopeService";
import { type SkillTargetResult, skillPath } from "./SkillInstaller";
import { agentDisplayName, installedScopes, scopeLabel } from "./SkillSummary";

export type ManageSkillDecision =
    | { action: "install"; agent: SupportedAgent; scopeContext: ScopeContext }
    | { action: "uninstall"; agent: SupportedAgent };

interface AgentPickItem extends vscode.QuickPickItem
{
    agent: SupportedAgent;
}

interface ActionPickItem extends vscode.QuickPickItem
{
    action: "back" | "install" | "uninstall";
    scope?: InstallScope;
    unavailableReason?: string;
}

interface RootPickItem extends vscode.QuickPickItem
{
    folder: vscode.WorkspaceFolder;
}

const FlowTitle = "VS Code Iteration MCP: Manage Skill";

/**
 * Runs the Manage Skill decision tree: choose an agent, then either uninstall the skill (when
 * the agent has it at any scope) or choose the scope to install it at. `inspect` is re-read each
 * time the agent list is shown so going back reflects the current state.
 */
export async function chooseManageSkillDecision(
    inspect: () => ReadonlyArray<SkillTargetResult>
): Promise<ManageSkillDecision | undefined>
{
    for (;;)
    {
        const results = inspect();
        const agentResult = await pickOne<AgentPickItem>(
            AGENT_ADAPTERS.map(({ displayName, id }) =>
            {
                const scopes = installedScopes(results, id);
                return {
                    agent: id,
                    description: scopes.length > 0
                        ? `Installed: ${scopes.map(scopeLabel).join(", ")}`
                        : "Not installed",
                    label: displayName
                };
            }),
            {
                placeHolder: "Choose an agent to manage the VS Code Iteration MCP skill for",
                title: FlowTitle
            }
        );
        if (agentResult.kind !== "selected")
        {
            return undefined;
        }
        const agent = agentResult.item.agent;
        const scopes = installedScopes(results, agent);
        const decision = scopes.length > 0
            ? await chooseUninstall(agent, scopes)
            : await chooseInstall(agent);
        if (decision === "back")
        {
            continue;
        }
        return decision;
    }
}

async function chooseUninstall(
    agent: SupportedAgent,
    scopes: ReadonlyArray<InstallScope>
): Promise<ManageSkillDecision | "back" | undefined>
{
    const result = await pickOne<ActionPickItem>(
        [
            {
                action: "uninstall",
                description: `Remove from ${scopes.map(scopeLabel).join(", ")}`,
                label: "Uninstall Skill"
            },
            { action: "back", label: "Go back" }
        ],
        {
            buttons: [ vscode.QuickInputButtons.Back ],
            placeHolder: `The skill is installed for ${agentDisplayName(agent)}`,
            title: `${FlowTitle}: ${agentDisplayName(agent)}`
        }
    );
    if (result.kind === "back" || (result.kind === "selected" && result.item.action === "back"))
    {
        return "back";
    }
    return result.kind === "selected" ? { action: "uninstall", agent } : undefined;
}

async function chooseInstall(agent: SupportedAgent): Promise<ManageSkillDecision | "back" | undefined>
{
    for (;;)
    {
        const roots = (vscode.workspace.workspaceFolders ?? [])
            .filter((folder: vscode.WorkspaceFolder) => folder.uri.scheme === "file");
        const items: Array<ActionPickItem> = [
            installItem("project", roots.length > 0
                ? undefined
                : "Open a local workspace folder first"),
            installItem("user"),
            installItem("system", skillPath(agent, "system") === undefined
                ? `${agentDisplayName(agent)} has no supported System skill destination here`
                : undefined)
        ];
        const result = await pickOne<ActionPickItem>(items, {
            activeIndex: getDefaultScope() === "project" && roots.length > 0 ? 0 : 1,
            buttons: [ vscode.QuickInputButtons.Back ],
            placeHolder: `The skill is not installed for ${agentDisplayName(agent)}`,
            title: `${FlowTitle}: ${agentDisplayName(agent)}`
        });
        if (result.kind !== "selected")
        {
            return result.kind === "back" ? "back" : undefined;
        }
        const { scope, unavailableReason } = result.item;
        if (scope === undefined)
        {
            return undefined;
        }
        if (unavailableReason !== undefined)
        {
            void vscode.window.showInformationMessage(
                `${scopeLabel(scope)} installation is unavailable: ${unavailableReason}.`
            );
            continue;
        }
        if (scope !== "project")
        {
            return { action: "install", agent, scopeContext: { scope } };
        }
        if (roots.length === 1)
        {
            return { action: "install", agent, scopeContext: { scope, workspaceFolder: roots[0] } };
        }
        const rootResult = await pickOne<RootPickItem>(
            roots.map((folder: vscode.WorkspaceFolder) => ({
                description: folder.uri.fsPath,
                folder,
                label: folder.name
            })),
            {
                buttons: [ vscode.QuickInputButtons.Back ],
                placeHolder: "Choose the workspace root for the Project installation",
                title: `${FlowTitle}: ${agentDisplayName(agent)}`
            }
        );
        if (rootResult.kind === "back")
        {
            continue;
        }
        if (rootResult.kind === "cancel")
        {
            return undefined;
        }
        return { action: "install", agent, scopeContext: { scope, workspaceFolder: rootResult.item.folder } };
    }
}

function installItem(scope: InstallScope, unavailableReason?: string): ActionPickItem
{
    return {
        action: "install",
        label: `Install to ${scopeLabel(scope)}`,
        scope,
        ...(unavailableReason === undefined
            ? { description: scopeDescription(scope) }
            : { description: `Unavailable: ${unavailableReason}`, unavailableReason })
    };
}

function scopeDescription(scope: InstallScope): string
{
    switch (scope)
    {
        case "project":
            return "Install into a workspace root";
        case "user":
            return "Install for this user";
        case "system":
            return "Install machine-wide (administrator permissions may be required)";
    }
}
