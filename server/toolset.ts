import type { McpTool } from './services/mcp/protocol.js';
import { createHash } from 'node:crypto';
import { examTools } from './services/mcp/examTools.js';
import { paperTools } from './services/mcp/paperTools.js';
import { platformTools } from './services/mcp/platformTools.js';
import { workflowTools } from './services/mcp/workflowTools.js';
import { visualTools } from './services/mcp/visualTools.js';
import { ecosystemTools } from './services/mcp/ecosystemTools.js';
import { skillTools } from './services/mcp/skillTools.js';
import { notebookTools } from './services/mcp/notebookTools.js';
import { signUploadLink } from './services/exams/uploadLink.js';
import { getFileUrlSecret } from './auth/secrets.js';
import { externalMarking, notebooks, paperView, paperAdjust, paperRebuild, platformDeps, workflowDeps, visualDeps, ecosystemDeps, skillStore, capabilityRequestStore } from './runtime.js';

/** Every tool the AI apps are offered, in one place, so what is served and what is tested are the same list. */
export function buildToolset(issuer: string): McpTool[] {
  const tools: McpTool[] = [
    ...examTools(externalMarking), ...paperTools({ paperView, adjust: paperAdjust, rebuild: paperRebuild }), ...platformTools(platformDeps), ...workflowTools(workflowDeps), ...visualTools(visualDeps), ...ecosystemTools(ecosystemDeps),
    ...notebookTools(notebooks, { uploadLink: (u, n) => { try { return `${issuer}/n/${signUploadLink(u, n, getFileUrlSecret(), Date.now(), undefined, 'notebook')}`; } catch { return null; } }, pageUrl: (n) => `${issuer}/notebooks/${n}` }),
  ];
  // Skills come last: they can call every tool above, but never each other.
  tools.push(...skillTools({ skills: skillStore, requests: capabilityRequestStore, tools: () => tools, toolsetVersion: () => toolsetVersion(tools) }));
  return tools;
}
/** A short fingerprint of the tool list. It changes when tools are added, removed or renamed, so a stale copy in an AI app can be recognised. */
export function toolsetVersion(tools: McpTool[]): string { return createHash('sha256').update(tools.map((t) => t.name).sort().join('|')).digest('hex').slice(0, 10); }
