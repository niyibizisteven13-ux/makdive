import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { OwnedRecord, OwnedRecordStore } from '../storage/ownedRecordStore.js';
import type { McpTool } from './protocol.js';
import { SCOPE_EXAMS_MARK } from './examTools.js';
import { CAPABILITIES } from './capabilities.js';
import { BUILTIN_NAMES, BUILTIN_SKILLS, type ToolCaller } from './workflowSkills.js';

/**
 * Room to grow. When the AI app finds it needs something Makdive has no tool for, it has two safe ways to get it, and neither runs new code on the server:
 *  1. makdive_define_skill: save a NEW NAMED SKILL made of steps that call tools Makdive already has, with parameters. The lecturer (or the AI) can run it again
 *     later with makdive_run_skill. A skill can only call existing tools, as the same signed-in lecturer, with the same checks; it cannot define or run skills,
 *     and a skill that releases or shares results refuses to run without the lecturer's explicit approval.
 *  2. makdive_request_capability: record what is missing and why, so it can be built properly. Nothing is lost.
 */
export interface SkillRecord extends OwnedRecord { name: string; description: string; params: Array<{ name: string; description: string; required: boolean }>; steps: Array<{ label?: string; tool: string; args: Record<string, unknown> }>; needsApproval: boolean; createdBy: 'ai-app'; runs: number; lastRunAt?: string }
export interface RequestRecord extends OwnedRecord { need: string; why: string; example?: string }

const NAME_RE = /^[a-z][a-z0-9_]{2,39}$/; const MAX_STEPS = 20; const BLOCKED = new Set(['makdive_define_skill', 'makdive_run_skill', 'makdive_delete_skill', 'makdive_list_skills', 'makdive_request_capability', 'makdive_get_system_capabilities']);
const APPROVAL_TOOLS = new Set(['makdive_release_results', 'makdive_share_results']);
const TEMPLATE = /\{\{\s*([a-zA-Z0-9_.[\]]+)\s*\}\}/g;

export function resolveTemplate(value: unknown, ctx: { params: Record<string, unknown>; steps: unknown[] }): unknown {
  const lookup = (path: string): unknown => { const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean); let cur: unknown = parts[0] === 'params' ? ctx.params : parts[0] === 'steps' ? ctx.steps : undefined; for (const [i, p] of parts.slice(1).entries()) { if (cur === undefined || cur === null) return undefined; if (parts[0] === 'steps' && i === 0) cur = ctx.steps[Number(p) - 1]; else cur = (cur as Record<string, unknown>)[p]; } return cur; };
  if (typeof value === 'string') { const whole = /^\{\{\s*([a-zA-Z0-9_.[\]]+)\s*\}\}$/.exec(value); if (whole) return lookup(whole[1]); return value.replace(TEMPLATE, (_m, p) => { const v = lookup(p); return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); }); }
  if (Array.isArray(value)) return value.map((v) => resolveTemplate(v, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, resolveTemplate(v, ctx)]));
  return value;
}
const refs = (v: unknown): string[] => (typeof v === 'string' ? [...v.matchAll(TEMPLATE)].map((m) => m[1]) : Array.isArray(v) ? v.flatMap(refs) : v && typeof v === 'object' ? Object.values(v).flatMap(refs) : []);

export interface SkillDeps { skills: OwnedRecordStore<SkillRecord>; requests: OwnedRecordStore<RequestRecord>; tools: () => McpTool[]; toolsetVersion: () => string }

export function skillTools(d: SkillDeps): McpTool[] {
  const meta = { 'openai/toolInvocation/invoking': 'Working…', 'openai/toolInvocation/invoked': 'Done' };
  const defineIn = z.object({ name: z.string().regex(NAME_RE).describe('lower_case_with_underscores, 3 to 40 characters'), description: z.string().min(10).max(400).describe('What it does and when to use it'), params: z.array(z.object({ name: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,30}$/), description: z.string().max(200), required: z.boolean().optional() })).max(10).optional(), steps: z.array(z.object({ label: z.string().max(80).optional(), tool: z.string().max(80), args: z.record(z.string(), z.unknown()).optional().describe('Arguments for the tool. A value like "{{params.examId}}" is filled in when the skill runs; "{{steps.1.someField}}" uses a field from the result of step 1.') })).min(1).max(MAX_STEPS), replace: z.boolean().optional() });
  const define: McpTool = { name: 'makdive_define_skill', title: 'Create a new skill', scope: SCOPE_EXAMS_MARK, readOnly: false, input: defineIn, meta,
    description: 'Use this when you need a capability Makdive has no single tool for but that can be done by chaining tools it HAS (for example "check a script, then show its paper"). Save it as a named skill with parameters and steps; it then appears in makdive_list_skills and runs with makdive_run_skill. Steps can only call existing tools (see makdive_get_system_capabilities), never skills. A skill that releases or shares results will refuse to run unless the lecturer approved that run. If the need cannot be met by chaining tools, call makdive_request_capability instead.',
    async run(a, who) {
      const v = a as z.infer<typeof defineIn>; if (BUILTIN_NAMES.has(v.name)) return { saved: false, problems: [`${v.name} is a built-in skill and cannot be replaced. Choose another name.`] }; const all = new Map(d.tools().map((t) => [t.name, t])); const problems: string[] = [];
      const params = (v.params ?? []).map((p) => ({ name: p.name, description: p.description, required: p.required ?? true })); const known = new Set(params.map((p) => p.name));
      v.steps.forEach((s, i) => { if (BLOCKED.has(s.tool)) problems.push(`Step ${i + 1}: a skill cannot call ${s.tool}.`); else if (!all.has(s.tool)) problems.push(`Step ${i + 1}: there is no tool called ${s.tool}.`); for (const r of refs(s.args ?? {})) { const [root, idx] = r.split('.'); if (root === 'params' && !known.has(idx)) problems.push(`Step ${i + 1}: {{${r}}} is not a declared parameter.`); else if (root === 'steps' && !(Number(idx) >= 1 && Number(idx) < i + 1)) problems.push(`Step ${i + 1}: {{${r}}} must refer to an EARLIER step.`); else if (root !== 'params' && root !== 'steps') problems.push(`Step ${i + 1}: {{${r}}} must start with params or steps.`); } });
      if (problems.length) return { saved: false, problems };
      const mine = await d.skills.list(who.userId, 200); const clash = mine.find((s) => s.name === v.name); if (clash && !v.replace) return { saved: false, problems: [`You already have a skill called ${v.name}. Pass replace: true to change it.`] }; if (mine.length >= 60 && !clash) return { saved: false, problems: ['You have 60 skills already. Delete one first.'] };
      const steps = v.steps.map((s) => ({ ...(s.label ? { label: s.label } : {}), tool: s.tool, args: (s.args ?? {}) as Record<string, unknown> })); const needsApproval = steps.some((s) => APPROVAL_TOOLS.has(s.tool) || all.get(s.tool)?.destructive);
      const id = clash?.id ?? randomUUID(); await d.skills.put(id, who.userId, { name: v.name, description: v.description, params, steps, needsApproval, createdBy: 'ai-app', runs: clash?.runs ?? 0 } as Omit<SkillRecord, keyof OwnedRecord>);
      return { saved: true, name: v.name, steps: steps.length, needsLecturerApprovalToRun: needsApproval, runWith: `makdive_run_skill { name: "${v.name}", params: { ${params.map((p) => p.name).join(', ')} } }` };
    } };
  const list: McpTool = { name: 'makdive_list_skills', title: 'List custom skills', scope: SCOPE_EXAMS_MARK, readOnly: true, input: z.object({}), meta, description: 'The custom skills saved for this lecturer: name, what it does, parameters, steps, and whether running it needs the lecturer\'s approval.',
    async run(_a, who) { return { builtIn: BUILTIN_SKILLS.map((s) => ({ name: s.name, description: s.description, params: s.params, needsLecturerApproval: false })), skills: (await d.skills.list(who.userId, 100)).map((s) => ({ name: s.name, description: s.description, params: s.params, steps: s.steps.map((x) => x.label ?? x.tool), needsLecturerApproval: s.needsApproval, runs: s.runs, lastRunAt: s.lastRunAt ?? null })) }; } };
  const runIn = z.object({ name: z.string().regex(NAME_RE), params: z.record(z.string(), z.unknown()).optional(), approved: z.boolean().optional().describe('true only when the lecturer has clearly approved this run (needed when the skill releases or shares results)') });
  const run: McpTool = { name: 'makdive_run_skill', title: 'Run a custom skill', scope: SCOPE_EXAMS_MARK, readOnly: false, destructive: true, input: runIn, meta, description: 'Runs a saved skill: its steps one after the other, as the signed-in lecturer, with every normal check. Stops at the first step that fails and says which. If the skill releases or shares results, you must tell the lecturer what it will do and pass approved: true only after they agree.',
    async run(a, who) {
      const v = a as z.infer<typeof runIn>;
      const builtIn = BUILTIN_SKILLS.find((s) => s.name === v.name);
      if (builtIn) {
        const params = v.params ?? {}; const missing = builtIn.params.filter((p) => p.required && (params[p.name] === undefined || params[p.name] === '')).map((p) => p.name); if (missing.length) return { ran: false, error: `Missing parameters: ${missing.join(', ')}.` };
        const all = new Map(d.tools().map((t) => [t.name, t]));
        const call: ToolCaller = async (name, args) => {
          const tool = all.get(name); if (!tool || BLOCKED.has(name)) throw Object.assign(new Error(`${name} is not available.`), { mcpMessage: `${name} is not available.` });
          const parsed = tool.input.safeParse(args); if (!parsed.success) throw Object.assign(new Error('bad'), { mcpMessage: `${name}: invalid arguments (${parsed.error.issues.slice(0, 2).map((x) => `${x.path.join('.') || 'input'}: ${x.message}`).join('; ')})` });
          const out = await tool.run(parsed.data as never, who);
          if (out && typeof out === 'object' && typeof (out as { error?: unknown }).error === 'string' && Object.keys(out).length <= 3) throw Object.assign(new Error('tool error'), { mcpMessage: String((out as { error: string }).error) });
          if (out && typeof out === 'object' && ('__mcpImage' in out || '__mcpImages' in out)) return null; if (out && typeof out === 'object' && '__mcpWidget' in out) return (out as { __mcpWidget: { structured: unknown } }).__mcpWidget.structured; return out;
        };
        try { return { ran: true, builtIn: true, ...(await builtIn.run(call, params)) }; } catch (e) { return { ran: false, error: (e as { mcpMessage?: string }).mcpMessage ?? 'The skill could not run.' }; }
      }
      const skill = (await d.skills.list(who.userId, 200)).find((s) => s.name === v.name); if (!skill) return { ran: false, error: `No skill called ${v.name}. See makdive_list_skills.` };
      if (skill.needsApproval && v.approved !== true) return { ran: false, needsApproval: true, error: 'This skill releases or shares results. Tell the lecturer exactly what it will do and ask; run it again with approved: true only after they agree.' };
      const params = v.params ?? {}; const missing = skill.params.filter((p) => p.required && (params[p.name] === undefined || params[p.name] === '')).map((p) => p.name); if (missing.length) return { ran: false, error: `Missing parameters: ${missing.join(', ')}.` };
      const all = new Map(d.tools().map((t) => [t.name, t])); const outputs: unknown[] = []; const log: Array<{ step: number; label: string; ok: boolean; result?: unknown; error?: string }> = [];
      for (const [i, s] of skill.steps.entries()) {
        const tool = all.get(s.tool); if (!tool || BLOCKED.has(s.tool)) { log.push({ step: i + 1, label: s.label ?? s.tool, ok: false, error: `${s.tool} is not available.` }); break; }
        const args = resolveTemplate(s.args, { params, steps: outputs }) as Record<string, unknown>; if ((APPROVAL_TOOLS.has(s.tool) || tool.destructive) && 'confirm' in (tool.input as z.ZodObject<z.ZodRawShape>).shape) args.confirm = v.approved === true;
        const parsed = tool.input.safeParse(args); if (!parsed.success) { log.push({ step: i + 1, label: s.label ?? s.tool, ok: false, error: `Invalid arguments: ${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join('.') || 'input'}: ${x.message}`).join('; ')}` }); break; }
        try {
          const out = await tool.run(parsed.data as never, who); let shown: unknown = out; let structured: unknown = out;
          if (out && typeof out === 'object' && ('__mcpImage' in out || '__mcpImages' in out)) { shown = '[an image was produced; run that tool directly to see it]'; structured = null; } else if (out && typeof out === 'object' && '__mcpWidget' in out) { structured = (out as { __mcpWidget: { structured: unknown } }).__mcpWidget.structured; shown = (out as { __mcpWidget: { text: string } }).__mcpWidget.text; }
          outputs.push(structured); const text = JSON.stringify(shown); log.push({ step: i + 1, label: s.label ?? s.tool, ok: true, result: text.length > 1800 ? `${text.slice(0, 1800)}...(shortened)` : shown });
        } catch (e) { const m = (e as { mcpMessage?: string; message?: string }).mcpMessage ?? 'The step did not complete.'; log.push({ step: i + 1, label: s.label ?? s.tool, ok: false, error: m }); break; }
      }
      await d.skills.update(skill.id, who.userId, (r) => { r.runs++; r.lastRunAt = new Date().toISOString(); }).catch(() => undefined);
      const ok = log.length === skill.steps.length && log.every((l) => l.ok); return { ran: ok, name: skill.name, steps: log, ...(ok ? {} : { stoppedAt: log.find((l) => !l.ok)?.step }) };
    } };
  const del: McpTool = { name: 'makdive_delete_skill', title: 'Delete a custom skill', scope: SCOPE_EXAMS_MARK, readOnly: false, input: z.object({ name: z.string().regex(NAME_RE) }), meta, description: 'Deletes one of the lecturer\'s custom skills.',
    async run(a, who) { const n = (a as { name: string }).name; const s = (await d.skills.list(who.userId, 200)).find((x) => x.name === n); if (!s) return { deleted: false, error: `No skill called ${n}.` }; await d.skills.delete(s.id, who.userId); return { deleted: true }; } };
  const reqIn = z.object({ need: z.string().min(10).max(400).describe('What you needed to do and could not'), why: z.string().min(5).max(400).describe('Why it matters to the lecturer'), example: z.string().max(400).optional() });
  const request: McpTool = { name: 'makdive_request_capability', title: 'Ask for a missing capability', scope: SCOPE_EXAMS_MARK, readOnly: false, input: reqIn, meta, description: 'When you need something Makdive cannot do and a custom skill cannot solve it either, record exactly what is missing and why. It is kept so the capability can be built properly; you cannot write server code yourself. Tell the lecturer you have asked for it, and say what you can do meanwhile.',
    async run(a, who) { const v = a as z.infer<typeof reqIn>; const mine = await d.requests.list(who.userId, 300); if (mine.some((r) => r.need.toLowerCase() === v.need.toLowerCase())) return { recorded: false, note: 'That request is already recorded.' }; await d.requests.put(randomUUID(), who.userId, { need: v.need, why: v.why, ...(v.example ? { example: v.example } : {}) } as Omit<RequestRecord, keyof OwnedRecord>); return { recorded: true, totalRequests: mine.length + 1 }; } };
  const caps: McpTool = { name: 'makdive_get_system_capabilities', title: 'What can Makdive do?', scope: SCOPE_EXAMS_MARK, readOnly: true, input: z.object({ group: z.string().max(60).optional().describe('Only one group (with notes), for example Marking. Groups: Examinations, Students and scripts, Scans and images, Marking, Annotation and marked papers, Reports and analytics, Review and approval, Workflow'), onlyMissing: z.boolean().optional() }), meta,
    description: 'The full list of skills an AI examiner needs, each with how it is available: a tool of its own, covered by another tool, automatic (Makdive does it by itself), your own reasoning, or not built. Also the lecturer\'s custom skills and the capabilities that were requested. Call it when you are not sure whether something can be done.',
    async run(a, who) { const v = a as { group?: string; onlyMissing?: boolean }; const have = new Set(d.tools().map((t) => t.name)); const rows = CAPABILITIES.filter((c) => (!v.group || c.group.toLowerCase().includes(v.group.toLowerCase())) && (!v.onlyMissing || c.status === 'not_built')).map((c) => (v.group || v.onlyMissing ? { ...c, toolAvailable: c.tool ? have.has(c.tool) : null } : { n: c.n, skill: c.skill, status: c.status, ...(c.tool ? { tool: c.tool } : {}) }));
      const by: Record<string, number> = {}; for (const c of CAPABILITIES) by[c.status] = (by[c.status] ?? 0) + 1;
      return { toolsetVersion: d.toolsetVersion(), tools: have.size, skills: rows.length, byStatus: by, capabilities: rows, builtInWorkflowSkills: BUILTIN_SKILLS.map((s) => ({ name: s.name, description: s.description })), customSkills: (await d.skills.list(who.userId, 100)).map((s) => ({ name: s.name, description: s.description })), requestedCapabilities: (await d.requests.list(who.userId, 100)).map((r) => ({ need: r.need, why: r.why })), howToGrow: 'Run a ready-made workflow with makdive_run_skill (see builtInWorkflowSkills). Chain existing tools into a new skill with makdive_define_skill; if that is not enough, record it with makdive_request_capability.' }; } };
  return [define, list, run, del, request, caps];
}
