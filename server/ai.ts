/**
 * Makdive's AI layer: Claude only. One reliability policy for every call (retries only before output, a total deadline,
 * a per-model circuit breaker), a file store for generated files and a file-backed job queue. Nothing here is shared with
 * any other product.
 */
import { FileStore } from './services/ai/files/FileStore.js';
import { FileJobQueue } from './services/ai/jobs/fileJobQueue.js';
import { AnthropicAdapter } from './services/ai/providers/anthropicAdapter.js';
import { ReliableProviderAdapter } from './services/ai/providers/reliableAdapter.js';
import { loadClaudeAgentConfig, DEFAULT_CLAUDE_MODEL } from './services/ai/router/agentProvider.js';
import type { ProviderAdapter } from './services/ai/providers/types.js';
import { getFileUrlSecret } from './auth/secrets.js';
import logger from './utils/logger.js';

const envMs = (name: string, fallback: number) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);

export const fileStore = new FileStore({
  dir: process.env.FILE_STORE_DIR ?? './data/generated',
  secret: getFileUrlSecret(),
  maxFileBytes: (Number(process.env.FILE_STORE_MAX_MB) > 0 ? Number(process.env.FILE_STORE_MAX_MB) : 2048) * 1024 * 1024,
});

export const fileJobQueue = new FileJobQueue({
  storageDir: process.env.JOBS_DIR ?? './data/jobs',
  concurrency: envMs('JOBS_CONCURRENCY', 4),
  maxActivePerUser: envMs('JOBS_MAX_ACTIVE_PER_USER', 5),
  log: (event, data) => logger.info(`[jobs] ${event}`, data),
});

const { config: claude } = loadClaudeAgentConfig();
const model = claude?.model ?? DEFAULT_CLAUDE_MODEL;
const unavailable: ProviderAdapter = { name: 'Claude', async *stream() { throw Object.assign(new Error('Claude is not configured.'), { code: 'AI_UNAVAILABLE' }); } };
const reliability = {
  maxAttempts: envMs('AI_MAX_ATTEMPTS', 3), initialBackoffMs: envMs('AI_INITIAL_BACKOFF_MS', 500), maxBackoffMs: envMs('AI_MAX_BACKOFF_MS', 8_000),
  totalDeadlineMs: envMs('AI_TOTAL_DEADLINE_MS', 45_000), breakerThreshold: envMs('AI_BREAKER_THRESHOLD', 5), breakerCooldownMs: envMs('AI_BREAKER_COOLDOWN_MS', 30_000),
  log: (e: { event: string }) => (e.event === 'provider_retry' ? logger.info('[AI provider]', e) : logger.warn('[AI provider]', e)),
};
const adapterFor = (name: string, effort?: NonNullable<typeof claude>['effort']) => new ReliableProviderAdapter({
  primary: claude ? new AnthropicAdapter({ apiKey: claude.apiKey, name, effort: effort ?? claude.effort, requestTimeoutMs: envMs('CLAUDE_REQUEST_TIMEOUT_MS', 900_000) }) : unavailable,
  ...reliability,
});
const agentAdapter = adapterFor('Claude');
const markingAdapter = adapterFor('Claude (marking)', claude?.markingEffort ?? 'medium');
const readingAdapter = adapterFor('Claude (reading)', claude?.readingEffort ?? 'medium');

export const userChatAvailable = () => Boolean(claude);
export const agentTarget = () => ({ adapter: agentAdapter, model, provider: 'anthropic' as const, fallbackModel: null });
export const markingTarget = () => ({ ...agentTarget(), adapter: markingAdapter, model: claude?.markingModel ?? model });
export const readingTarget = () => ({ ...agentTarget(), adapter: readingAdapter, model: claude?.readingModel ?? model });
export const userAgentTarget = async (_userId: string, _prompt: string) => agentTarget();
