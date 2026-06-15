const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const bodyParser = require('body-parser');
const axios = require('axios');
const setupDb = require('./db');
const { initNotifier, getNotifier } = require('./notifier');
const { UsageCache, detectVendor } = require('./usage-cache');
const https = require('https');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);

/** Proxy “magic” model: match is case-insensitive (e.g. llmpylon, LLMPYLON). */
const MAGIC_PROXY_MODEL_LOWER = 'llmpylon';

function isMagicProxyModel(model) {
    return typeof model === 'string' && model.toLowerCase() === MAGIC_PROXY_MODEL_LOWER;
}

function loadPackageInfo() {
    try {
        const pkgPath = path.join(__dirname, '..', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        return {
            name: typeof pkg.name === 'string' ? pkg.name : 'llmpylon',
            version: typeof pkg.version === 'string' ? pkg.version : '0.0.0'
        };
    } catch {
        return { name: 'llmpylon', version: '0.0.0' };
    }
}

const appPackageInfo = loadPackageInfo();

// Axios instance: per-request `timeout` comes from app_settings (see proxy handler)
const axiosInstance = axios.create({
    httpsAgent: new https.Agent({ keepAlive: true }),
    timeout: 0 // disabled at instance level; each upstream call sets timeout explicitly
});
const io = new Server(server, {
    cors: {
        origin: "*",
    }
});

app.use(cors());
app.use(bodyParser.json({ limit: '1000mb' }));
app.use(bodyParser.urlencoded({ limit: '1000mb', extended: true }));

// Request logging middleware
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
    next();
});

let db;

function tokNum(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        if (Number.isFinite(n)) return n;
    }
    return null;
}

function pickFromUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const pt = tokNum(usage.prompt_tokens);
    const ct = tokNum(usage.completion_tokens);
    const tt = tokNum(usage.total_tokens);
    if (pt !== null || ct !== null || tt !== null) {
        const tokensIn = pt ?? 0;
        const tokensOut = ct ?? 0;
        const tokensTotal = tt !== null ? tt : tokensIn + tokensOut;
        return { tokensIn, tokensOut, tokensTotal };
    }
    const it = tokNum(usage.input_tokens);
    const ot = tokNum(usage.output_tokens);
    if (it !== null || ot !== null) {
        const tokensIn = it ?? 0;
        const tokensOut = ot ?? 0;
        return { tokensIn, tokensOut, tokensTotal: tokensIn + tokensOut };
    }
    return null;
}

function usageFromStreamChunk(obj) {
    if (!obj || typeof obj !== 'object') return null;
    let u = pickFromUsage(obj.usage);
    if (!u && obj.message && typeof obj.message === 'object') {
        u = pickFromUsage(obj.message.usage);
    }
    if (!u && obj.delta && typeof obj.delta === 'object') {
        u = pickFromUsage(obj.delta.usage);
    }
    return u;
}

function mergeUsageMax(a, b) {
    if (!b) return a;
    if (!a) return { ...b };
    return {
        tokensIn: Math.max(a.tokensIn, b.tokensIn),
        tokensOut: Math.max(a.tokensOut, b.tokensOut),
        tokensTotal: Math.max(a.tokensTotal, b.tokensTotal)
    };
}

function finalizeUsage(u) {
    if (!u) return { tokensIn: 0, tokensOut: 0, tokensTotal: 0 };
    let { tokensIn, tokensOut, tokensTotal } = u;
    const sum = tokensIn + tokensOut;
    if (tokensTotal < sum) tokensTotal = sum;
    return { tokensIn, tokensOut, tokensTotal };
}

function extractUsage(payload) {
    if (!payload) return { tokensIn: 0, tokensOut: 0, tokensTotal: 0 };

    if (typeof payload === 'object') {
        const u = usageFromStreamChunk(payload) || pickFromUsage(payload.usage);
        return finalizeUsage(u);
    }

    if (typeof payload !== 'string') return { tokensIn: 0, tokensOut: 0, tokensTotal: 0 };

    try {
        const json = JSON.parse(payload);
        if (json && typeof json === 'object') {
            const u = usageFromStreamChunk(json) || pickFromUsage(json.usage);
            return finalizeUsage(u);
        }
    } catch (e) {
    }

    let agg = null;
    const lines = payload.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.replace(/^data:\s*/, '').trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        try {
            const obj = JSON.parse(dataStr);
            const u = usageFromStreamChunk(obj);
            if (u) agg = mergeUsageMax(agg, u);
        } catch (e) {
        }
    }

    return finalizeUsage(agg);
}

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        return xff.split(',')[0].trim();
    }
    if (Array.isArray(xff) && xff.length) {
        return String(xff[0]).split(',')[0].trim();
    }
    const xr = req.headers['x-real-ip'];
    if (typeof xr === 'string' && xr.trim()) return xr.trim();
    return req.socket?.remoteAddress || req.ip || '';
}

function pickOutgoingUserAgent(headers) {
    if (!headers || typeof headers !== 'object') return null;
    const v = headers['User-Agent'] ?? headers['user-agent'];
    return v != null && String(v).trim() ? String(v) : null;
}

const CLIENT_APP_RULES = [
    { name: 'Claude Code (CLI)',   ua: /claude-cli|claude-code|claude\.ai/i },
    { name: 'Claude Code (VS Code)', ua: /vscode.*claude-code|claude-code.*vscode/i },
    { name: 'OpenCode',            ua: /opencode/i },
    { name: 'OpenClaw',            ua: /openclaw/i },
    { name: 'Codex CLI',           ua: /codex-cli|openai-codex/i },
    { name: 'Cline',               ua: /cline/i },
    { name: 'Roo Code',            ua: /roo-code|roocode/i },
    { name: 'Gemini CLI',          ua: /gemini-cli|google-gemini/i },
    { name: 'Qwen Code',           ua: /qwen-code/i },
    { name: 'Cursor',              ua: /cursor/i },
    { name: 'Windsurf',            ua: /windsurf/i },
    { name: 'Trae',                ua: /trae/i },
    { name: 'GitHub Copilot',      ua: /copilot/i },
    { name: 'Aider',               ua: /aider/i },
    { name: 'VS Code',             ua: /vscode/i },
    { name: 'JetBrains',           ua: /intellij|jetbrains|pycharm|webstorm|goland|phpstorm|rubymine|rider|clion|datagrip|android-studio/i },
    { name: '终端工具',            ua: /^curl\//i },
    { name: '终端工具',            ua: /httpie|HTTPie/i },
    { name: '终端工具',            ua: /python-requests|python-httpx|aiohttp/i },
    { name: '终端工具',            ua: /insomnia|postman-runtime|paw/i },
    { name: '浏览器',              ua: /mozilla.*chrome|mozilla.*safari|mozilla.*firefox|mozilla.*edge/i },
    { name: 'LangChain',           ua: /langchain/i },
    { name: 'LlamaIndex',          ua: /llamaindex/i },
    { name: 'Dify',                ua: /dify/i },
    { name: 'Open WebUI',          ua: /open-webui/i },
    { name: 'LobeChat',            ua: /lobechat/i },
    { name: 'NextChat',            ua: /nextchat|chatgpt-next-web/i },
];

function detectClientApp(headers) {
    if (!headers || typeof headers !== 'object') return null;
    const ua = headers['user-agent'] || headers['User-Agent'] || '';
    for (const rule of CLIENT_APP_RULES) {
        if (rule.ua && rule.ua.test(ua)) return rule.name;
    }
    return null;
}

/** Avoid logging raw API keys in stderr when upstream requests fail */
function redactSensitiveHeaders(headers) {
    if (!headers || typeof headers !== 'object') return headers;
    try {
        const plain = typeof headers.toJSON === 'function' ? headers.toJSON() : { ...headers };
        const out = { ...plain };
        for (const k of Object.keys(out)) {
            const kl = String(k).toLowerCase();
            if (kl === 'authorization' || kl === 'x-api-key' || kl === 'cookie' || kl === 'proxy-authorization') {
                out[k] = '[redacted]';
            }
        }
        return out;
    } catch {
        return '[headers: unserializable]';
    }
}

function truncateForErrorLog(data, maxLen = 4000) {
    if (data == null) return data;
    try {
        const s = typeof data === 'string' ? data : JSON.stringify(data);
        if (s.length <= maxLen) return data;
        return `${s.slice(0, maxLen)}…[truncated]`;
    } catch {
        return '[unserializable]';
    }
}

function safeJsonParse(str, defaultVal) {
    try { return JSON.parse(str); } catch { return defaultVal; }
}

const APP_SETTINGS_KEYS = {
    LOG_RETENTION_DAYS: 'log_retention_days',
    STATS_RETENTION_DAYS: 'stats_retention_days',
    UPSTREAM_TIMEOUT_SECONDS: 'upstream_timeout_seconds',
    UPSTREAM_HEADERS_BLOCKLIST: 'upstream_headers_blocklist',
    STREAM_CHUNK_TIMEOUT_SECONDS: 'stream_chunk_timeout_seconds',
    STREAM_RETRY_ENABLED: 'stream_retry_enabled',
    STREAM_MAX_RETRIES: 'stream_max_retries',
    NOTIFICATION_COOLDOWN_SECONDS: 'notification_cooldown_seconds',
    NOTIFICATION_LOG_RETENTION_DAYS: 'notification_log_retention_days',
    NOTIFICATION_TOOL_USE_TIMEOUT_SECONDS: 'notification_tool_use_timeout_seconds',
    NOTIFICATION_MUTE: 'notification_mute',
    ADMIN_TIMEZONE: 'admin_timezone'
};

const UPSTREAM_TIMEOUT_MIN_SEC = 5;
const UPSTREAM_TIMEOUT_MAX_SEC = 86400;
const UPSTREAM_TIMEOUT_DEFAULT_SEC = 360;
const UPSTREAM_HEADERS_BLOCKLIST_DEFAULT = ['host', 'content-length', 'connection', 'accept-encoding'];

async function getUpstreamTimeoutSeconds() {
    const raw = await getAppSettingInt(APP_SETTINGS_KEYS.UPSTREAM_TIMEOUT_SECONDS, UPSTREAM_TIMEOUT_DEFAULT_SEC);
    if (!Number.isFinite(raw) || raw < UPSTREAM_TIMEOUT_MIN_SEC) return UPSTREAM_TIMEOUT_DEFAULT_SEC;
    return Math.min(UPSTREAM_TIMEOUT_MAX_SEC, raw);
}

const STREAM_CHUNK_TIMEOUT_DEFAULT_SEC = 120;
const STREAM_CHUNK_TIMEOUT_MIN_SEC = 10;
const STREAM_CHUNK_TIMEOUT_MAX_SEC = 3600;

async function getStreamChunkTimeoutSeconds() {
    const raw = await getAppSettingInt(APP_SETTINGS_KEYS.STREAM_CHUNK_TIMEOUT_SECONDS, STREAM_CHUNK_TIMEOUT_DEFAULT_SEC);
    if (!Number.isFinite(raw) || raw < STREAM_CHUNK_TIMEOUT_MIN_SEC) return STREAM_CHUNK_TIMEOUT_DEFAULT_SEC;
    return Math.min(STREAM_CHUNK_TIMEOUT_MAX_SEC, raw);
}

async function getStreamRetryConfig() {
    const enabled = await getAppSettingInt(APP_SETTINGS_KEYS.STREAM_RETRY_ENABLED, 1);
    const maxRetries = await getAppSettingInt(APP_SETTINGS_KEYS.STREAM_MAX_RETRIES, 2);
    return {
        enabled: enabled === 1,
        maxRetries: Math.max(0, Math.min(5, maxRetries))
    };
}

const STREAM_RETRYABLE_STATUS = new Set([429, 502, 503, 529]);

async function getAppSettingInt(key, defaultVal) {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', [key]);
    if (row == null || row.value === undefined || row.value === '') return defaultVal;
    const n = parseInt(String(row.value), 10);
    return Number.isFinite(n) && n >= 0 ? n : defaultVal;
}

async function getAppSettingString(key, defaultVal) {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', [key]);
    if (row == null || row.value === undefined || row.value === '') return defaultVal;
    return String(row.value);
}

async function setAppSetting(key, val) {
    await db.run(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, String(val)]
    );
}

async function getUpstreamHeadersBlocklist() {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', [APP_SETTINGS_KEYS.UPSTREAM_HEADERS_BLOCKLIST]);
    if (row == null || row.value === undefined || row.value === '') return UPSTREAM_HEADERS_BLOCKLIST_DEFAULT;
    try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) return parsed;
    } catch (e) {
        console.error('[getUpstreamHeadersBlocklist] parse error:', e);
    }
    return UPSTREAM_HEADERS_BLOCKLIST_DEFAULT;
}

async function getNotificationMute() {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', [APP_SETTINGS_KEYS.NOTIFICATION_MUTE]);
    if (row == null || row.value === undefined || row.value === '') return { enabled: false, start: '00:00', end: '00:00' };
    try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === 'object') {
            return {
                enabled: !!parsed.enabled,
                start: String(parsed.start || '00:00'),
                end: String(parsed.end || '00:00')
            };
        }
    } catch (e) {
        console.error('[getNotificationMute] parse error:', e);
    }
    return { enabled: false, start: '00:00', end: '00:00' };
}

/**
 * Filter client headers based on blocklist, then apply auth override
 * @param {object} clientHeaders - Original request headers
 * @param {string} providerApiKey - Provider API key to use for auth
 * @param {boolean} isStream - Whether this is a streaming request
 * @param {boolean} isAnthropic - Whether the target is Anthropic API
 * @returns {object} Filtered headers for upstream
 */
async function buildUpstreamHeaders(clientHeaders, providerApiKey, isStream, isAnthropic) {
    const blocklist = await getUpstreamHeadersBlocklist();
    const blocklistLower = blocklist.map(h => h.toLowerCase());

    const upstreamHeaders = {};

    for (const [key, value] of Object.entries(clientHeaders)) {
        // Skip blocked headers
        if (blocklistLower.includes(key.toLowerCase())) {
            continue;
        }
        upstreamHeaders[key] = value;
    }

    // Override auth headers with provider's key
    if (isAnthropic) {
        const hasBearer = clientHeaders['authorization']?.toLowerCase().startsWith('bearer');
        const hasXApiKey = !!clientHeaders['x-api-key'];

        if (hasBearer) {
            upstreamHeaders['Authorization'] = `Bearer ${providerApiKey}`;
        }
        if (hasXApiKey) {
            upstreamHeaders['x-api-key'] = providerApiKey;
        }
    } else {
        // OpenAI uses Bearer token
        if (clientHeaders['authorization']) {
            upstreamHeaders['Authorization'] = `Bearer ${providerApiKey}`;
        }
    }

    // Override accept header based on stream mode
    if (isStream) {
        upstreamHeaders['Accept'] = isAnthropic ? 'text/event-stream' : 'text/event-stream';
    } else {
        upstreamHeaders['Accept'] = 'application/json';
    }

    return upstreamHeaders;
}

const rrCounters = {};

function selectKey(keys, clientKeyId, strategy) {
    if (!keys || keys.length === 0) return null;
    if (keys.length === 1) return keys[0];

    if (strategy === 'round-robin') {
        const key = keys[rrCounters.counter % keys.length];
        rrCounters.counter = (rrCounters.counter || 0) + 1;
        return key;
    }

    // sticky: weighted hash on clientKeyId
    const totalWeight = keys.reduce((s, k) => s + Math.max(k.weight || 1, 1), 0);
    let hash = 0;
    const str = String(clientKeyId || 'default');
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    const target = Math.abs(hash) % totalWeight;
    let running = 0;
    for (const key of keys) {
        running += Math.max(key.weight || 1, 1);
        if (target < running) return key;
    }
    return keys[keys.length - 1];
}

async function runRetentionPurge() {
    if (!db) return;
    const logDays = await getAppSettingInt(APP_SETTINGS_KEYS.LOG_RETENTION_DAYS, 0);
    const statsDays = await getAppSettingInt(APP_SETTINGS_KEYS.STATS_RETENTION_DAYS, 0);
    const now = Date.now();
    if (logDays > 0) {
        const cutoff = new Date(now - logDays * 86400000).toISOString();
        const r = await db.run(
            'DELETE FROM conversation_logs WHERE COALESCE(requestAt, createdAt) IS NOT NULL AND COALESCE(requestAt, createdAt) < ?',
            [cutoff]
        );
        if (r.changes > 0) console.log(`[Retention] Removed ${r.changes} conversation_logs (older than ${logDays}d)`);
    }
    if (statsDays > 0) {
        const cutoff = new Date(now - statsDays * 86400000).toISOString();
        const r = await db.run(
            'DELETE FROM stats_events WHERE COALESCE(requestAt, createdAt) IS NOT NULL AND COALESCE(requestAt, createdAt) < ?',
            [cutoff]
        );
        if (r.changes > 0) console.log(`[Retention] Removed ${r.changes} stats_events (older than ${statsDays}d)`);
    }
    const notifLogDays = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_LOG_RETENTION_DAYS, 7);
    if (notifLogDays > 0) {
        const cutoff = new Date(now - notifLogDays * 86400000).toISOString();
        const r = await db.run(
            'DELETE FROM notification_logs WHERE createdAt IS NOT NULL AND createdAt < ?',
            [cutoff]
        );
        if (r.changes > 0) console.log(`[Retention] Removed ${r.changes} notification_logs (older than ${notifLogDays}d)`);
    }
}

function normalizeStatsRange(range) {
    const now = new Date();
    if (!range || range === '30d') return { range: '30d', from: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), to: now };
    if (range === '7d') return { range: '7d', from: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), to: now };
    if (range === '90d') return { range: '90d', from: new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000), to: now };
    if (range === 'all') return { range: 'all', from: null, to: now };
    return { range: '30d', from: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), to: now };
}

function wildcardToRegExp(pattern) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    const regexStr = '^' + escaped.replace(/\*/g, '.*') + '$';
    return new RegExp(regexStr);
}

function applyModelRules(requestedModel, rules) {
    if (!requestedModel) return { matched: false, actualModel: requestedModel, rule: null };
    for (const rule of rules) {
        try {
            const re = wildcardToRegExp(rule.pattern);
            if (re.test(requestedModel)) {
                return { matched: true, actualModel: rule.targetModel, rule };
            }
        } catch (e) {
        }
    }
    return { matched: false, actualModel: requestedModel, rule: null };
}

function isClientProtocolOpenAI(reqUrl) {
    return reqUrl.includes('/chat/completions') || reqUrl.includes('/completions');
}

function isClientProtocolAnthropic(reqUrl) {
    return reqUrl.includes('/messages');
}

function buildTargetUrl(baseUrl, pathSuffix, providerType, needsConvert) {
    let url = baseUrl.replace(/\/+$/, '');
    url = url.replace(/\/v\d+\/(chat\/completions|messages).*$/, '');
    url = url.replace(/\/v\d+$/, '');
    url = url.replace(/\/+$/, '');
    if (needsConvert) {
        if (providerType === 'openai') {
            if (!url.match(/\/v\d+$/) && !url.match(/\/v\d+\/.*$/)) {
                if (!url.endsWith('/v1')) url += '/v1';
            }
            url += '/chat/completions';
        } else if (providerType === 'anthropic') {
            if (!url.match(/\/v\d+$/) && !url.match(/\/v\d+\/.*$/)) {
                if (!url.endsWith('/v1')) url += '/v1';
            }
            url += '/messages';
        }
        return url;
    }
    const isOpenAI = pathSuffix === '/' || pathSuffix === '/chat/completions' || pathSuffix === '/completions';
    const isAnthropic = pathSuffix === '/' || pathSuffix === '/messages';
    if (providerType === 'openai' && isOpenAI) {
        if (!url.match(/\/v\d+$/) && !url.match(/\/v\d+\/.*$/)) {
            if (!url.endsWith('/v1')) url += '/v1';
        }
        url += '/chat/completions';
    } else if (providerType === 'anthropic' && isAnthropic) {
        if (!url.match(/\/v\d+$/) && !url.match(/\/v\d+\/.*$/)) {
            if (!url.endsWith('/v1')) url += '/v1';
        }
        url += '/messages';
    } else {
        url += pathSuffix;
    }
    return url;
}

function convertAnthropicToolsToOpenAI(tools) {
    if (!tools) return undefined;
    return tools.map(t => ({
        type: 'function',
        function: {
            name: t.name || '',
            description: t.description || '',
            parameters: t.input_schema || {}
        }
    }));
}

function convertAnthropicToolChoiceToOpenAI(tc) {
    if (!tc) return undefined;
    if (typeof tc === 'string') return tc;
    if (tc.type === 'auto') return 'auto';
    if (tc.type === 'any') return 'required';
    if (tc.type === 'none') return 'none';
    if (tc.type === 'tool' && tc.name) return { type: 'function', function: { name: tc.name } };
    return undefined;
}

function convertOpenAIToolChoiceToAnthropic(tc) {
    if (!tc) return undefined;
    if (tc === 'auto') return { type: 'auto' };
    if (tc === 'required') return { type: 'any' };
    if (tc === 'none') return { type: 'none' };
    if (typeof tc === 'object' && tc.type === 'function' && tc.function?.name) return { type: 'tool', name: tc.function.name };
    return undefined;
}

function convertOpenAIToolsToAnthropic(tools) {
    if (!tools) return undefined;
    return tools.map(t => ({
        name: t.function?.name || t.name || '',
        description: t.function?.description || t.description || '',
        input_schema: t.function?.parameters || t.input_schema || {}
    }));
}

function convertAnthropicMessagesToOpenAI(messages) {
    if (!messages) return { messages: [] };
    const result = [];
    for (const msg of messages) {
        if (msg.role === 'system') {
            const sysText = typeof msg.content === 'string' ? msg.content
                : (Array.isArray(msg.content) ? msg.content.map(c => c.text || '').join('\n') : '');
            if (sysText) result.push({ role: 'system', content: sysText });
            continue;
        }
        if (msg.role === 'user') {
            if (typeof msg.content === 'string') {
                result.push({ role: 'user', content: msg.content });
            } else if (Array.isArray(msg.content)) {
                let textParts = [];
                let toolResultParts = [];
                for (const block of msg.content) {
                    if (block.type === 'text') textParts.push(block.text);
                    else if (block.type === 'tool_result') {
                        const trText = typeof block.content === 'string' ? block.content
                            : (Array.isArray(block.content) ? block.content.map(c => c.text || '').join('\n') : '');
                        toolResultParts.push({ role: 'tool', tool_call_id: block.tool_use_id, content: trText });
                    }
                }
                result.push(...toolResultParts);
                if (textParts.length) {
                    result.push({ role: 'user', content: textParts.join('\n') });
                }
            }
            continue;
        }
        if (msg.role === 'assistant') {
            const textBlocks = [];
            const toolCalls = [];
            let reasoningContent = null;
            const rawContent = msg.content || [];
            if (typeof rawContent === 'string') {
                textBlocks.push(rawContent);
            } else if (Array.isArray(rawContent)) {
                for (const block of rawContent) {
                    if (block.type === 'text') textBlocks.push(block.text);
                    if (block.type === 'thinking') {
                        reasoningContent = (reasoningContent || '') + (block.thinking || '');
                    }
                    if (block.type === 'tool_use') {
                        toolCalls.push({
                            id: block.id,
                            type: 'function',
                            function: {
                                name: block.name || '',
                                arguments: JSON.stringify(block.input || {})
                            }
                        });
                    }
                }
            }
            const text = textBlocks.join('\n');
            const hasToolCalls = toolCalls.length > 0;
            const entry = { role: 'assistant', content: hasToolCalls ? null : (text || null) };
            if (hasToolCalls) entry.tool_calls = toolCalls;
            if (reasoningContent || hasToolCalls) entry.reasoning_content = reasoningContent || '';
            result.push(entry);
            continue;
        }
    }
    return { messages: result };
}

/*
 * 协议消息序列约束：
 *
 * OpenAI:
 *   system → [user ↔ assistant(tool_calls?) → tool*] ↔ user → ...
 *   关键：assistant 含 tool_calls 时，后续消息必须是 tool
 *
 * Anthropic:
 *   user[text?, tool_result*] → assistant[text?, tool_use*] → ...
 *   关键：user 可同时包含 text 和 tool_result；无独立 tool 角色
 */
function validateOpenAIMessageOrder(messages, logPrefix) {
    if (!messages || !messages.length) return;
    for (let i = 0; i < messages.length - 1; i++) {
        const cur = messages[i], next = messages[i + 1];
        if (cur.role === 'assistant' && cur.tool_calls?.length) {
            if (next.role !== 'tool') {
                console.warn(`${logPrefix || ''} Violation at [${i}]: assistant(tool_calls) followed by ${next.role}, expected tool`);
            }
        }
    }
}

function convertOpenAIMessagesToAnthropic(messages) {
    if (!messages) return { messages: [], system: null };
    const result = [];
    let system = null;
    for (const msg of messages) {
        if (msg.role === 'system') {
            system = system ? system + '\n' + (msg.content || '') : (msg.content || '');
            continue;
        }
        if (msg.role === 'user') {
            if (typeof msg.content === 'string') {
                result.push({ role: 'user', content: [{ type: 'text', text: msg.content }] });
            } else if (Array.isArray(msg.content)) {
                const blocks = [];
                for (const block of msg.content) {
                    if (block.type === 'text') {
                        blocks.push({ type: 'text', text: block.text });
                    } else if (block.type === 'image_url') {
                        const img = block.image_url || {};
                        blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.url || '' } });
                    } else {
                        blocks.push(block);
                    }
                }
                result.push({ role: 'user', content: blocks });
            } else {
                result.push({ role: 'user', content: [{ type: 'text', text: JSON.stringify(msg.content) }] });
            }
            continue;
        }
        if (msg.role === 'assistant') {
            const content = [];
            if (typeof msg.content === 'string') {
                if (msg.content) content.push({ type: 'text', text: msg.content });
            } else if (Array.isArray(msg.content)) {
                for (const block of msg.content) {
                    if (block.type === 'text') {
                        content.push({ type: 'text', text: block.text });
                    } else if (block.type === 'thinking') {
                        content.push({ type: 'thinking', thinking: block.thinking || '' });
                    } else {
                        content.push(block);
                    }
                }
            }
            if (msg.reasoning_content) content.push({ type: 'thinking', thinking: msg.reasoning_content });
            if (msg.tool_calls) {
                for (const tc of msg.tool_calls) {
                    let input = {};
                    try { input = JSON.parse(tc.function?.arguments || '{}'); } catch {}
                    content.push({ type: 'tool_use', id: tc.id, name: tc.function?.name || '', input });
                }
            }
            result.push({ role: 'assistant', content });
            continue;
        }
        if (msg.role === 'tool') {
            result.push({
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: msg.tool_call_id, content: msg.content || '' }]
            });
            continue;
        }
    }
    return { messages: result, system };
}

function convertOpenAIStreamToAnthropic(chunkText, state) {
    const lines = chunkText.split('\n');
    let result = '';
    for (const line of lines) {
        if (line.startsWith('data: ')) {
            const data = line.slice(6).trim();
            if (data === '[DONE]') {
                if (state.thinkingBlockOpen) {
                    result += 'event: content_block_delta\ndata: {"type":"content_block_delta","index":' + (state.blockIndex || 0) + ',"delta":{"type":"signature_delta","signature":"' + (state.messageId || 'msg_unknown') + '"}}\n\n';
                    result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + (state.blockIndex || 0) + '}\n\n';
                    state.thinkingBlockOpen = false;
                    state.blockIndex = (state.blockIndex || 0) + 1;
                }
                if (state.textBlockOpen) {
                    result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + (state.blockIndex || 0) + '}\n\n';
                    state.textBlockOpen = false;
                    state.blockIndex = (state.blockIndex || 0) + 1;
                }
                result += 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
            } else {
                try {
                    const parsed = JSON.parse(data);
                    const choices = parsed.choices || [];
                    for (const choice of choices) {
                        const delta = choice.delta || {};
                        const finishReason = choice.finish_reason;

                        if (!state.hasStarted && (delta.role === 'assistant' || delta.content != null || delta.tool_calls || finishReason)) {
                            state.hasStarted = true;
                            state.blockIndex = 0;
                            state.messageId = parsed.id || 'msg_unknown';
                            result += 'event: message_start\ndata: ' + JSON.stringify({
                                type: 'message_start',
                                message: { id: state.messageId, type: 'message', role: 'assistant', content: [], model: parsed.model || '', stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }
                            }) + '\n\n';
                        }

                        if (delta.tool_calls) {
                            for (const tc of delta.tool_calls) {
                                if (tc.id && tc.function && tc.function.name) {
                                    if (state.inToolCall) {
                                        result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                        state.inToolCall = false;
                                        state.blockIndex++;
                                    }
                                    if (state.thinkingBlockOpen) {
                                        result += 'event: content_block_delta\ndata: {"type":"content_block_delta","index":' + state.blockIndex + ',"delta":{"type":"signature_delta","signature":"' + (state.messageId || 'msg_unknown') + '"}}\n\n';
                                        result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                        state.thinkingBlockOpen = false;
                                        state.blockIndex++;
                                    }
                                    if (state.textBlockOpen) {
                                        result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                        state.textBlockOpen = false;
                                        state.blockIndex++;
                                    }
                                    result += 'event: content_block_start\ndata: ' + JSON.stringify({
                                        type: 'content_block_start',
                                        index: state.blockIndex,
                                        content_block: { type: 'tool_use', id: tc.id, name: tc.function.name, input: {} }
                                    }) + '\n\n';
                                    state.inToolCall = true;
                                }
                                if (tc.function && tc.function.arguments != null && state.inToolCall && tc.function.arguments !== '') {
                                    result += 'event: content_block_delta\ndata: ' + JSON.stringify({
                                        type: 'content_block_delta',
                                        index: state.blockIndex,
                                        delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
                                    }) + '\n\n';
                                }
                            }
                        }

                        if (delta.content != null && delta.content !== '' && !delta.tool_calls) {
                            if (state.thinkingBlockOpen) {
                                result += 'event: content_block_delta\ndata: {"type":"content_block_delta","index":' + state.blockIndex + ',"delta":{"type":"signature_delta","signature":"' + (state.messageId || 'msg_unknown') + '"}}\n\n';
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.thinkingBlockOpen = false;
                                state.blockIndex++;
                            }
                            if (state.inToolCall) {
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.inToolCall = false;
                                state.blockIndex++;
                            }
                            if (!state.textBlockOpen) {
                                result += 'event: content_block_start\ndata: ' + JSON.stringify({
                                    type: 'content_block_start', index: state.blockIndex,
                                    content_block: { type: 'text', text: '' }
                                }) + '\n\n';
                                state.textBlockOpen = true;
                            }
                            if (delta.content) {
                                result += 'event: content_block_delta\ndata: ' + JSON.stringify({
                                    type: 'content_block_delta', index: state.blockIndex,
                                    delta: { type: 'text_delta', text: delta.content }
                                }) + '\n\n';
                            }
                        }

                        if (delta.reasoning_content != null) {
                            if (state.textBlockOpen) {
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.textBlockOpen = false;
                                state.blockIndex++;
                            }
                            if (state.inToolCall) {
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.inToolCall = false;
                                state.blockIndex++;
                            }
                            if (!state.thinkingBlockOpen) {
                                result += 'event: content_block_start\ndata: ' + JSON.stringify({
                                    type: 'content_block_start', index: state.blockIndex,
                                    content_block: { type: 'thinking', thinking: '', signature: '' }
                                }) + '\n\n';
                                state.thinkingBlockOpen = true;
                            }
                            if (delta.reasoning_content) {
                                result += 'event: content_block_delta\ndata: ' + JSON.stringify({
                                    type: 'content_block_delta', index: state.blockIndex,
                                    delta: { type: 'thinking_delta', thinking: delta.reasoning_content }
                                }) + '\n\n';
                            }
                        }

                        if (finishReason) {
                            if (state.inToolCall) {
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.inToolCall = false;
                                state.blockIndex++;
                            }
                            if (state.textBlockOpen) {
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.textBlockOpen = false;
                                state.blockIndex++;
                            }
                            if (state.thinkingBlockOpen) {
                                result += 'event: content_block_delta\ndata: {"type":"content_block_delta","index":' + state.blockIndex + ',"delta":{"type":"signature_delta","signature":"' + (state.messageId || 'msg_unknown') + '"}}\n\n';
                                result += 'event: content_block_stop\ndata: {"type":"content_block_stop","index":' + state.blockIndex + '}\n\n';
                                state.thinkingBlockOpen = false;
                                state.blockIndex++;
                            }
                            const anthropicStopReason = finishReason === 'stop' ? 'end_turn'
                                : finishReason === 'tool_calls' ? 'tool_use'
                                : finishReason === 'length' ? 'max_tokens'
                                : finishReason === 'content_filter' ? 'refusal' : finishReason;
                            result += 'event: message_delta\ndata: ' + JSON.stringify({
                                type: 'message_delta',
                                delta: { stop_reason: anthropicStopReason, stop_sequence: null },
                                usage: { output_tokens: 0 }
                            }) + '\n\n';
                        }
                    }
                } catch (e) {
                    result += line + '\n';
                }
            }
        }
    }
    return result;
}

function convertAnthropicStreamToOpenAI(chunkText, state) {
    const lines = chunkText.split('\n');
    let result = '';
    let currentEvent = '';
    for (const line of lines) {
        if (line.startsWith('event: ')) {
            currentEvent = line.slice(7).trim();
        } else if (line.startsWith('data: ')) {
            const data = line.slice(6).trim();
            if (currentEvent === 'message_start' && data) {
                try {
                    const parsed = JSON.parse(data);
                    const message = parsed.message || {};
                    if (!state.hasStarted) {
                        state.hasStarted = true;
                        result += 'data: ' + JSON.stringify({
                            id: message.id || 'msg_unknown',
                            object: 'chat.completion.chunk',
                            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
                        }) + '\n\n';
                    }
                } catch (e) {
                    result += line + '\n';
                }
            } else if (currentEvent === 'content_block_start' && data) {
                try {
                    const parsed = JSON.parse(data);
                    const cb = parsed.content_block || {};
                    if (cb.type === 'tool_use') {
                        state.toolCallIndex = (state.toolCallIndex || -1) + 1;
                        state.pendingToolCall = { id: cb.id, name: cb.name };
                        result += 'data: ' + JSON.stringify({
                            choices: [{ index: 0, delta: { tool_calls: [{ index: state.toolCallIndex, id: cb.id, type: 'function', function: { name: cb.name, arguments: '' } }] }, finish_reason: null }]
                        }) + '\n\n';
                    }
                } catch (e) { }
            } else if (currentEvent === 'content_block_delta' && data) {
                try {
                    const parsed = JSON.parse(data);
                    const delta = parsed.delta || {};
                    if (delta.type === 'text_delta' && delta.text) {
                        result += 'data: ' + JSON.stringify({
                            choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }]
                        }) + '\n\n';
                    } else if (delta.type === 'thinking_delta' && delta.thinking) {
                        result += 'data: ' + JSON.stringify({
                            choices: [{ index: 0, delta: { reasoning_content: delta.thinking }, finish_reason: null }]
                        }) + '\n\n';
                    } else if (delta.type === 'input_json_delta' && state.pendingToolCall) {
                        result += 'data: ' + JSON.stringify({
                            choices: [{ index: 0, delta: { tool_calls: [{ index: state.toolCallIndex, function: { arguments: delta.partial_json || '' } }] }, finish_reason: null }]
                        }) + '\n\n';
                    }
                } catch (e) {
                    result += line + '\n';
                }
            } else if (currentEvent === 'content_block_stop' && state.pendingToolCall) {
                state.pendingToolCall = null;
            } else if (currentEvent === 'message_delta' && data) {
                try {
                    const parsed = JSON.parse(data);
                    const delta = parsed.delta || {};
                    const stopReason = delta.stop_reason === 'end_turn' ? 'stop'
                        : delta.stop_reason === 'tool_use' ? 'tool_calls'
                        : delta.stop_reason === 'max_tokens' ? 'length'
                        : delta.stop_reason === 'stop_sequence' ? 'stop'
                        : delta.stop_reason === 'refusal' ? 'content_filter'
                        : delta.stop_reason === 'pause_turn' ? null : (delta.stop_reason || null);
                    result += 'data: ' + JSON.stringify({
                        choices: [{ index: 0, delta: {}, finish_reason: stopReason }]
                    }) + '\n\n';
                } catch (e) {
                    result += line + '\n';
                }
            } else if (currentEvent === 'message_stop') {
                result += 'data: [DONE]\n\n';
            }
            currentEvent = '';
        }
    }
    return result;
}

function sha256Hex(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
}

function hashPassword(password, saltHex) {
    return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

function verifyPassword(password, saltHex, expectedHashHex) {
    const actual = Buffer.from(hashPassword(password, saltHex), 'hex');
    const expected = Buffer.from(expectedHashHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
}

async function requireAdminAuth(req, res, next) {
    if (!db) return res.status(503).json({ error: 'DB not ready' });
    const auth = req.headers['authorization'] || '';
    const parts = auth.split(' ');
    const token = parts.length === 2 && parts[0].toLowerCase() === 'bearer' ? parts[1] : '';
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    const tokenHash = sha256Hex(token);
    const nowIso = new Date().toISOString();
    const session = await db.get(
        `
        SELECT s.id as sessionId, u.id as userId, u.username, u.mustChangePassword, u.enabled
        FROM admin_sessions s
        JOIN admin_users u ON s.userId = u.id
        WHERE s.tokenHash = ? AND s.revokedAt IS NULL AND s.expiresAt > ?
        `,
        [tokenHash, nowIso]
    );
    if (!session) return res.status(401).json({ error: 'Unauthorized' });
    if (!session.enabled) return res.status(403).json({ error: 'User disabled' });

    req.adminUser = {
        id: session.userId,
        username: session.username,
        mustChangePassword: session.mustChangePassword ? 1 : 0
    };
    req.adminSessionId = session.sessionId;
    return next();
}

io.use(async (socket, next) => {
    if (!db) return next(new Error('DB not ready'));
    const token = socket.handshake?.auth?.token;
    if (!token) return next(new Error('Unauthorized'));
    const tokenHash = sha256Hex(token);
    const nowIso = new Date().toISOString();
    const session = await db.get(
        `
        SELECT u.id as userId, u.username, u.mustChangePassword, u.enabled
        FROM admin_sessions s
        JOIN admin_users u ON s.userId = u.id
        WHERE s.tokenHash = ? AND s.revokedAt IS NULL AND s.expiresAt > ?
        `,
        [tokenHash, nowIso]
    );
    if (!session) return next(new Error('Unauthorized'));
    if (!session.enabled) return next(new Error('User disabled'));
    if (session.mustChangePassword) return next(new Error('Must change password'));
    socket.adminUser = { id: session.userId, username: session.username, mustChangePassword: session.mustChangePassword ? 1 : 0 };
    return next();
});

io.on('connection', (socket) => {
    socket.join('admins');
    console.log('admin connected');
    socket.on('disconnect', () => {
        console.log('admin disconnected');
    });
});

app.use('/api', async (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    if (req.path === '/auth/login') return next();
    return requireAdminAuth(req, res, () => {
        if (req.adminUser?.mustChangePassword) {
            if (req.path !== '/auth/change-password' && req.path !== '/auth/logout' && req.path !== '/auth/me') {
                return res.status(403).json({ error: 'Must change password' });
            }
        }
        return next();
    });
});

app.get('/healthz', (req, res) => {
    res.json({
        ok: true,
        proxy: true,
        time: new Date().toISOString(),
        name: appPackageInfo.name,
        version: appPackageInfo.version
    });
});

app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Missing credentials' });
    const user = await db.get('SELECT * FROM admin_users WHERE username = ?', [username]);
    if (!user) return res.status(403).json({ error: 'Invalid credentials' });
    if (!user.enabled) return res.status(403).json({ error: 'User disabled' });
    if (!verifyPassword(password, user.passwordSalt, user.passwordHash)) return res.status(403).json({ error: 'Invalid credentials' });

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await db.run('INSERT INTO admin_sessions (userId, tokenHash, expiresAt) VALUES (?, ?, ?)', [user.id, tokenHash, expiresAt]);
    res.json({
        token,
        user: { id: user.id, username: user.username },
        mustChangePassword: user.mustChangePassword ? true : false
    });
});

app.get('/api/auth/me', async (req, res) => {
    res.json({ user: req.adminUser, mustChangePassword: !!req.adminUser.mustChangePassword });
});

app.post('/api/auth/logout', async (req, res) => {
    const nowIso = new Date().toISOString();
    await db.run('UPDATE admin_sessions SET revokedAt = ? WHERE id = ?', [nowIso, req.adminSessionId]);
    res.sendStatus(200);
});

app.post('/api/auth/change-password', async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword) return res.status(400).json({ error: 'Missing newPassword' });
    const user = await db.get('SELECT * FROM admin_users WHERE id = ?', [req.adminUser.id]);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!verifyPassword(currentPassword || '', user.passwordSalt, user.passwordHash)) return res.status(403).json({ error: 'Invalid credentials' });
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(newPassword, salt);
    await db.run('UPDATE admin_users SET passwordSalt = ?, passwordHash = ?, mustChangePassword = 0 WHERE id = ?', [salt, hash, user.id]);
    res.sendStatus(200);
});

app.get('/api/users', async (req, res) => {
    const users = await db.all('SELECT id, username, mustChangePassword, enabled, createdAt FROM admin_users ORDER BY id ASC');
    res.json(users);
});

app.post('/api/users', async (req, res) => {
    const { username, password, enabled } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Missing fields' });
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);
    await db.run(
        'INSERT INTO admin_users (username, passwordSalt, passwordHash, mustChangePassword, enabled) VALUES (?, ?, ?, ?, ?)',
        [username, salt, hash, 1, enabled === undefined ? 1 : (enabled ? 1 : 0)]
    );
    res.sendStatus(201);
});

app.put('/api/users/:id', async (req, res) => {
    const { id } = req.params;
    const { username, enabled } = req.body || {};
    if (!username) return res.status(400).json({ error: 'Missing username' });
    await db.run('UPDATE admin_users SET username = ?, enabled = ? WHERE id = ?', [username, enabled ? 1 : 0, id]);
    res.sendStatus(200);
});

app.post('/api/users/:id/reset-password', async (req, res) => {
    const { id } = req.params;
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: 'Missing password' });
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);
    await db.run('UPDATE admin_users SET passwordSalt = ?, passwordHash = ?, mustChangePassword = 1 WHERE id = ?', [salt, hash, id]);
    await db.run('UPDATE admin_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL', [new Date().toISOString(), id]);
    res.sendStatus(200);
});

app.delete('/api/users/:id', async (req, res) => {
    const { id } = req.params;
    if (Number(id) === Number(req.adminUser.id)) return res.status(400).json({ error: 'Cannot delete current user' });
    await db.run('UPDATE admin_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL', [new Date().toISOString(), id]);
    await db.run('DELETE FROM admin_users WHERE id = ?', [id]);
    res.sendStatus(200);
});

async function cleanupOrphanedModels() {
    await db.exec(`
        DELETE FROM managed_models
        WHERE id NOT IN (SELECT modelId FROM provider_models)
          AND id NOT IN (SELECT managedModelId FROM client_keys WHERE managedModelId IS NOT NULL)
          AND id NOT IN (SELECT defaultModelId FROM providers WHERE defaultModelId IS NOT NULL)
    `);
}

// Providers API
app.get('/api/providers', async (req, res) => {
    const providers = await db.all('SELECT * FROM providers WHERE deletedAt IS NULL ORDER BY position ASC, id ASC');
    const models = await db.all(
        `
        SELECT pm.providerId, m.id as modelId, m.name as modelName
        FROM provider_models pm
        JOIN managed_models m ON pm.modelId = m.id
        ORDER BY m.name ASC
        `
    );
    const modelsByProvider = new Map();
    for (const row of models) {
        if (!modelsByProvider.has(row.providerId)) modelsByProvider.set(row.providerId, []);
        modelsByProvider.get(row.providerId).push({ id: row.modelId, name: row.modelName });
    }
    const endpoints = await db.all('SELECT * FROM provider_endpoints ORDER BY position ASC, id ASC');
    const endpointsByProvider = new Map();
    for (const e of endpoints) {
        if (!endpointsByProvider.has(e.providerId)) endpointsByProvider.set(e.providerId, []);
        endpointsByProvider.get(e.providerId).push(e);
    }
    const apiKeys = await db.all('SELECT * FROM provider_api_keys ORDER BY position ASC, id ASC');
    const keysByProvider = new Map();
    for (const k of apiKeys) {
        if (!keysByProvider.has(k.providerId)) keysByProvider.set(k.providerId, []);
        keysByProvider.get(k.providerId).push({ id: k.id, apiKey: k.apiKey, weight: k.weight, position: k.position });
    }
    const enriched = providers.map((p) => ({
        ...p,
        models: modelsByProvider.get(p.id) || [],
        endpoints: endpointsByProvider.get(p.id) || [],
        apiKeys: keysByProvider.get(p.id) || []
    }));
    res.json(enriched);
});

app.put('/api/providers/reorder', async (req, res) => {
    const { orderedIds } = req.body || {};
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds is required' });
    for (let i = 0; i < orderedIds.length; i++) {
        await db.run('UPDATE providers SET position = ? WHERE id = ?', [i, orderedIds[i]]);
    }
    res.sendStatus(200);
});

app.put('/api/models/reorder', async (req, res) => {
    const { orderedIds } = req.body || {};
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds is required' });
    for (let i = 0; i < orderedIds.length; i++) {
        await db.run('UPDATE managed_models SET position = ? WHERE id = ?', [i, orderedIds[i]]);
    }
    res.sendStatus(200);
});

app.post('/api/providers', async (req, res) => {
    const { name, slug, type, baseUrl, apiKey, keyStrategy } = req.body;
    if (!slug) {
        return res.status(400).json({ error: 'Slug is required.' });
    }
    if (!/^[a-zA-Z0-9]+$/.test(slug)) {
        return res.status(400).json({ error: 'Slug must contain only letters and numbers.' });
    }
    const dup = await db.get('SELECT id FROM providers WHERE slug = ?', [slug]);
    if (dup) {
        return res.status(400).json({ error: `Slug '${slug}' is already in use.` });
    }
    const result = await db.run(
        'INSERT INTO providers (name, slug, type, baseUrl, apiKey) VALUES (?, ?, ?, ?, ?)',
        [name, slug, type, baseUrl || '', apiKey]
    );
    const providerId = result.lastID;
    if (baseUrl) {
        await db.run(
            'INSERT OR IGNORE INTO provider_endpoints (providerId, protocol, baseUrl, position) VALUES (?, ?, ?, 0)',
            [providerId, type, baseUrl]
        );
    }
    if (apiKey) {
        await db.run(
            'INSERT INTO provider_api_keys (providerId, apiKey, weight, position) VALUES (?, ?, 1, 0)',
            [providerId, apiKey]
        );
    }
    res.status(201).json({ id: providerId });
});

app.put('/api/providers/:id', async (req, res) => {
    const { id } = req.params;
    const { name, slug, type, baseUrl, apiKey, keyStrategy } = req.body;
    if (slug) {
        if (!/^[a-zA-Z0-9]+$/.test(slug)) {
            return res.status(400).json({ error: 'Slug must contain only letters and numbers.' });
        }
        const dup = await db.get('SELECT id FROM providers WHERE slug = ? AND id != ?', [slug, id]);
        if (dup) {
            return res.status(400).json({ error: `Slug '${slug}' is already in use.` });
        }
    }
    await db.run(
        'UPDATE providers SET name = ?, slug = COALESCE(?, slug), type = ?, baseUrl = ?, apiKey = ?, keyStrategy = ? WHERE id = ?',
        [name, slug || null, type, baseUrl || '', apiKey, keyStrategy || 'sticky', id]
    );
    res.sendStatus(200);
});

app.put('/api/providers/:id/activate', async (req, res) => {
    const { id } = req.params;
    await db.run('UPDATE providers SET active = 0');
    await db.run('UPDATE providers SET active = 1 WHERE id = ?', [id]);
    res.sendStatus(200);
});

app.get('/api/providers/:id/models', async (req, res) => {
    const { id } = req.params;
    const provider = await db.get('SELECT * FROM providers WHERE id = ?', [id]);
    if (!provider) return res.status(404).json({ error: 'Provider not found' });
    const models = await db.all(
        `
        SELECT m.id, m.name, m.position, m.createdAt
        FROM provider_models pm
        JOIN managed_models m ON pm.modelId = m.id
        WHERE pm.providerId = ?
        ORDER BY m.position ASC, m.id ASC
        `,
        [id]
    );
    res.json({ providerId: Number(id), defaultModelId: provider.defaultModelId || null, models });
});

app.post('/api/providers/:id/models', async (req, res) => {
    const { id } = req.params;
    const { name } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Missing model name' });
    const provider = await db.get('SELECT * FROM providers WHERE id = ?', [id]);
    if (!provider) return res.status(404).json({ error: 'Provider not found' });

    const lastPos = await db.get('SELECT COALESCE(MAX(position), -1) + 1 as nextPos FROM managed_models');
    const r = await db.run('INSERT INTO managed_models (name, position) VALUES (?, ?)', [name, lastPos.nextPos]);
    const modelId = r.lastID;
    await db.run('INSERT INTO provider_models (providerId, modelId) VALUES (?, ?)', [id, modelId]);
    res.status(201).json({ modelId });
});

app.put('/api/providers/:id/models/:modelId/activate', async (req, res) => {
    const { id, modelId } = req.params;
    const provider = await db.get('SELECT * FROM providers WHERE id = ?', [id]);
    if (!provider) return res.status(404).json({ error: 'Provider not found' });
    const link = await db.get('SELECT * FROM provider_models WHERE providerId = ? AND modelId = ?', [id, modelId]);
    if (!link) {
        await db.run('INSERT OR IGNORE INTO provider_models (providerId, modelId) VALUES (?, ?)', [id, modelId]);
    }
    await db.run('UPDATE providers SET defaultModelId = ? WHERE id = ?', [modelId, id]);
    res.sendStatus(200);
});

app.delete('/api/providers/:id/models/:modelId', async (req, res) => {
    const { id, modelId } = req.params;
    const provider = await db.get('SELECT id, name, defaultModelId FROM providers WHERE id = ?', [id]);
    if (!provider) return res.status(404).json({ error: 'Provider not found' });

    const allApps = await db.all('SELECT id, name, providerId FROM client_keys WHERE managedModelId = ?', [modelId]);
    const allDefaultProviders = await db.all('SELECT id, name FROM providers WHERE defaultModelId = ? AND id != ?', [modelId, id]);
    const usingAsDefault = provider.defaultModelId && Number(provider.defaultModelId) === Number(modelId);
    const blocked = usingAsDefault || allApps.length || allDefaultProviders.length;
    if (blocked) {
        const modelRow = await db.get('SELECT name FROM managed_models WHERE id = ?', [modelId]);
        const parts = [`无法删除模型：${modelRow?.name || modelId}`];
        if (usingAsDefault) parts.push(`- 厂商管理：${provider.name}（默认模型）`);
        if (allDefaultProviders.length) parts.push(`- 其他厂商默认：${allDefaultProviders.map(p => p.name).join('、')}`);
        if (allApps.length) parts.push(`- 应用管理：${allApps.map(a => a.name).join('、')}`);
        return res.status(409).json({
            error: 'Model is in use',
            message: parts.join('\n'),
            inUse: {
                providerDefault: usingAsDefault ? { id: provider.id, name: provider.name } : null,
                otherProviders: allDefaultProviders,
                apps: allApps
            }
        });
    }

    await db.run('DELETE FROM provider_models WHERE providerId = ? AND modelId = ?', [id, modelId]);
    await cleanupOrphanedModels();
    res.sendStatus(200);
});

app.delete('/api/providers/:id', async (req, res) => {
    const { id } = req.params;
    await db.run('UPDATE client_keys SET providerId = NULL WHERE providerId = ?', [id]);
    await db.run('UPDATE providers SET active = 0, deletedAt = ? WHERE id = ?', [new Date().toISOString(), id]);
    res.sendStatus(200);
});

app.get('/api/providers/deleted', async (req, res) => {
    const providers = await db.all('SELECT * FROM providers WHERE deletedAt IS NOT NULL ORDER BY deletedAt DESC');
    const models = await db.all(
        `SELECT pm.providerId, m.id as modelId, m.name as modelName
         FROM provider_models pm JOIN managed_models m ON pm.modelId = m.id
         ORDER BY m.name ASC`
    );
    const modelsByProvider = new Map();
    for (const row of models) {
        if (!modelsByProvider.has(row.providerId)) modelsByProvider.set(row.providerId, []);
        modelsByProvider.get(row.providerId).push({ id: row.modelId, name: row.modelName });
    }
    const endpoints = await db.all('SELECT * FROM provider_endpoints ORDER BY position ASC, id ASC');
    const endpointsByProvider = new Map();
    for (const e of endpoints) {
        if (!endpointsByProvider.has(e.providerId)) endpointsByProvider.set(e.providerId, []);
        endpointsByProvider.get(e.providerId).push(e);
    }
    const enriched = providers.map((p) => ({
        ...p,
        models: modelsByProvider.get(p.id) || [],
        endpoints: endpointsByProvider.get(p.id) || []
    }));
    res.json(enriched);
});

app.post('/api/providers/:id/restore', async (req, res) => {
    const { id } = req.params;
    await db.run('UPDATE providers SET deletedAt = NULL WHERE id = ?', [id]);
    res.sendStatus(200);
});

app.delete('/api/providers/:id/permanent', async (req, res) => {
    const { id } = req.params;
    await db.run('DELETE FROM provider_endpoints WHERE providerId = ?', [id]);
    await db.run('DELETE FROM provider_models WHERE providerId = ?', [id]);
    await cleanupOrphanedModels();
    await db.run('DELETE FROM providers WHERE id = ?', [id]);
    res.sendStatus(200);
});

// Provider Endpoints CRUD
app.get('/api/providers/:id/endpoints', async (req, res) => {
    const { id } = req.params;
    const endpoints = await db.all(
        'SELECT * FROM provider_endpoints WHERE providerId = ? ORDER BY position ASC, id ASC',
        [id]
    );
    res.json(endpoints);
});

app.post('/api/providers/:id/endpoints', async (req, res) => {
    const { id } = req.params;
    const { protocol, baseUrl } = req.body;
    if (!protocol || !['openai', 'anthropic'].includes(protocol)) {
        return res.status(400).json({ error: '协议必须是 openai 或 anthropic' });
    }
    if (!baseUrl) {
        return res.status(400).json({ error: 'URL 不能为空' });
    }
    const existing = await db.get(
        'SELECT id FROM provider_endpoints WHERE providerId = ? AND protocol = ?',
        [id, protocol]
    );
    if (existing) {
        return res.status(409).json({ error: `该厂商已配置 ${protocol} 协议的端点` });
    }
    const pos = await db.get('SELECT COALESCE(MAX(position), -1) + 1 as nextPos FROM provider_endpoints WHERE providerId = ?', [id]);
    const result = await db.run(
        'INSERT INTO provider_endpoints (providerId, protocol, baseUrl, position) VALUES (?, ?, ?, ?)',
        [id, protocol, baseUrl, pos.nextPos]
    );
    res.status(201).json({ id: result.lastID });
});

app.put('/api/providers/:id/endpoints/:eid', async (req, res) => {
    const { id, eid } = req.params;
    const { protocol, baseUrl } = req.body;
    if (protocol && !['openai', 'anthropic'].includes(protocol)) {
        return res.status(400).json({ error: '协议必须是 openai 或 anthropic' });
    }
    if (protocol) {
        const dup = await db.get(
            'SELECT id FROM provider_endpoints WHERE providerId = ? AND protocol = ? AND id != ?',
            [id, protocol, eid]
        );
        if (dup) {
            return res.status(409).json({ error: `该厂商已配置 ${protocol} 协议的端点` });
        }
    }
    const sets = [];
    const vals = [];
    if (protocol !== undefined) { sets.push('protocol = ?'); vals.push(protocol); }
    if (baseUrl !== undefined) { sets.push('baseUrl = ?'); vals.push(baseUrl); }
    if (sets.length === 0) return res.status(400).json({ error: '没有需要更新的字段' });
    vals.push(eid);
    await db.run(`UPDATE provider_endpoints SET ${sets.join(', ')} WHERE id = ?`, vals);
    res.sendStatus(200);
});

app.delete('/api/providers/:id/endpoints/:eid', async (req, res) => {
    const { id, eid } = req.params;
    const count = await db.get('SELECT COUNT(*) as cnt FROM provider_endpoints WHERE providerId = ?', [id]);
    if (count.cnt <= 1) {
        return res.status(400).json({ error: '至少需保留一个端点' });
    }
    await db.run('DELETE FROM provider_endpoints WHERE id = ? AND providerId = ?', [eid, id]);
    res.sendStatus(200);
});

// Provider API Keys CRUD
app.get('/api/providers/:id/keys', async (req, res) => {
    const { id } = req.params;
    const keys = await db.all(
        'SELECT * FROM provider_api_keys WHERE providerId = ? ORDER BY position ASC, id ASC',
        [id]
    );
    res.json(keys.map(k => ({ ...k, apiKey: '***' })));
});

app.post('/api/providers/:id/keys', async (req, res) => {
    const { id } = req.params;
    const { apiKey, weight } = req.body;
    if (!apiKey) {
        return res.status(400).json({ error: 'API Key 不能为空' });
    }
    const pos = await db.get('SELECT COALESCE(MAX(position), -1) + 1 as nextPos FROM provider_api_keys WHERE providerId = ?', [id]);
    const result = await db.run(
        'INSERT INTO provider_api_keys (providerId, apiKey, weight, position) VALUES (?, ?, ?, ?)',
        [id, apiKey, weight || 1, pos.nextPos]
    );
    res.status(201).json({ id: result.lastID });
});

app.put('/api/providers/:id/keys/:kid', async (req, res) => {
    const { id, kid } = req.params;
    const { apiKey, weight } = req.body;
    const sets = [];
    const vals = [];
    if (apiKey !== undefined) { sets.push('apiKey = ?'); vals.push(apiKey); }
    if (weight !== undefined) { sets.push('weight = ?'); vals.push(weight); }
    if (sets.length === 0) return res.status(400).json({ error: '没有需要更新的字段' });
    vals.push(kid);
    await db.run(`UPDATE provider_api_keys SET ${sets.join(', ')} WHERE id = ? AND providerId = ?`, [...vals, id]);
    res.sendStatus(200);
});

app.delete('/api/providers/:id/keys/:kid', async (req, res) => {
    const { id, kid } = req.params;
    await db.run('DELETE FROM provider_api_keys WHERE id = ? AND providerId = ?', [kid, id]);
    res.sendStatus(200);
});

// 导出厂商配置
app.get('/api/providers/export', async (req, res) => {
    const providers = await db.all('SELECT * FROM providers WHERE deletedAt IS NULL ORDER BY id ASC');
    const models = await db.all(`
        SELECT pm.providerId, m.id as modelId, m.name as modelName
        FROM provider_models pm
        JOIN managed_models m ON pm.modelId = m.id
        ORDER BY pm.providerId ASC, m.name ASC
    `);

    const modelsByProvider = new Map();
    for (const row of models) {
        if (!modelsByProvider.has(row.providerId)) modelsByProvider.set(row.providerId, []);
        modelsByProvider.get(row.providerId).push({ id: row.modelId, name: row.modelName });
    }

    const endpoints = await db.all('SELECT * FROM provider_endpoints ORDER BY providerId ASC, position ASC, id ASC');
    const endpointsByProvider = new Map();
    for (const e of endpoints) {
        if (!endpointsByProvider.has(e.providerId)) endpointsByProvider.set(e.providerId, []);
        endpointsByProvider.get(e.providerId).push(e);
    }

    const apiKeys = await db.all('SELECT * FROM provider_api_keys ORDER BY providerId ASC, position ASC, id ASC');
    const apiKeysByProvider = new Map();
    for (const k of apiKeys) {
        if (!apiKeysByProvider.has(k.providerId)) apiKeysByProvider.set(k.providerId, []);
        apiKeysByProvider.get(k.providerId).push(k);
    }

    const exportData = providers.map((p) => ({
        name: p.name,
        slug: p.slug || '',
        type: p.type,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey || '',
        apiKeys: (apiKeysByProvider.get(p.id) || []).map(k => ({ apiKey: k.apiKey, weight: k.weight })),
        defaultModel: modelsByProvider.get(p.id)?.find(m => m.id === p.defaultModelId)?.name || null,
        models: modelsByProvider.get(p.id)?.map(m => m.name) || [],
        active: p.active === 1,
        keyStrategy: p.keyStrategy || 'sticky',
        endpoints: (endpointsByProvider.get(p.id) || []).map(e => ({ protocol: e.protocol, baseUrl: e.baseUrl }))
    }));

    res.json({
        version: '1.0',
        exportedAt: new Date().toISOString(),
        providers: exportData
    });
});

// 导入厂商配置
app.post('/api/providers/import', async (req, res) => {
    const { data, mergeStrategy } = req.body;
    if (!data || !data.providers) {
        return res.status(400).json({ error: 'Invalid data format' });
    }

    const results = [];
    const existingProviders = await db.all('SELECT id, name FROM providers');
    const existingNames = new Map(existingProviders.map(p => [p.name, p.id]));

    for (const p of data.providers) {
        const existingId = existingNames.get(p.name);

        if (existingId && mergeStrategy[p.name] === 'skip') {
            results.push({ name: p.name, action: 'skipped', reason: '已存在，用户选择跳过' });
            continue;
        }

        if (existingId && mergeStrategy[p.name] === 'overwrite') {
            // 更新现有厂商
            await db.run(
                'UPDATE providers SET type = ?, baseUrl = ?, slug = COALESCE(?, slug), apiKey = ?, keyStrategy = ?, active = ? WHERE id = ?',
                [p.type, p.baseUrl || '', p.slug || null, p.apiKey || null, p.keyStrategy || 'sticky', p.active ? 1 : 0, existingId]
            );
            // Sync API keys
            await db.run('DELETE FROM provider_api_keys WHERE providerId = ?', [existingId]);
            const keysToImport = (p.apiKeys && p.apiKeys.length > 0) ? p.apiKeys : (p.apiKey ? [{ apiKey: p.apiKey, weight: 1 }] : []);
            for (let ki = 0; ki < keysToImport.length; ki++) {
                await db.run('INSERT INTO provider_api_keys (providerId, apiKey, weight, position) VALUES (?, ?, ?, ?)',
                    [existingId, keysToImport[ki].apiKey, keysToImport[ki].weight || 1, ki]);
            }
            // Sync endpoints
            await db.run('DELETE FROM provider_endpoints WHERE providerId = ?', [existingId]);
            const seenEndpoints = new Set();
            const allEndpoints = [];
            if (p.baseUrl) allEndpoints.push({ protocol: p.type, baseUrl: p.baseUrl });
            for (const e of (p.endpoints || [])) {
                if (!allEndpoints.some(x => x.protocol === e.protocol)) allEndpoints.push(e);
            }
            for (const e of allEndpoints) {
                if (seenEndpoints.has(e.protocol)) continue;
                seenEndpoints.add(e.protocol);
                await db.run(
                    'INSERT INTO provider_endpoints (providerId, protocol, baseUrl, position) VALUES (?, ?, ?, ?)',
                    [existingId, e.protocol, e.baseUrl, seenEndpoints.size - 1]
                );
            }

            // 删除旧模型关联
            await db.run('DELETE FROM provider_models WHERE providerId = ?', [existingId]);
            await cleanupOrphanedModels();

            // 重新关联模型（全部创建新 managed_models 条目）
            let nextPos = (await db.get('SELECT COALESCE(MAX(position), -1) + 1 as pos FROM managed_models')).pos;
            const modelIds = new Map();
            for (const modelName of p.models || []) {
                const r = await db.run('INSERT INTO managed_models (name, position) VALUES (?, ?)', [modelName, nextPos++]);
                modelIds.set(modelName, r.lastID);
                await db.run('INSERT INTO provider_models (providerId, modelId) VALUES (?, ?)', [existingId, r.lastID]);
            }

            // 设置默认模型
            if (p.defaultModel && modelIds.has(p.defaultModel)) {
                await db.run('UPDATE providers SET defaultModelId = ? WHERE id = ?', [modelIds.get(p.defaultModel), existingId]);
            }

            results.push({ name: p.name, action: 'overwritten', id: existingId });
            continue;
        }

        // 创建新厂商
        const result = await db.run(
            'INSERT INTO providers (name, slug, type, baseUrl, apiKey, keyStrategy, active) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [p.name, p.slug || null, p.type, p.baseUrl || '', p.apiKey || null, p.keyStrategy || 'sticky', p.active ? 1 : 0]
        );
        const providerId = result.lastID;

        // 创建 API Keys
        const newKeysToImport = (p.apiKeys && p.apiKeys.length > 0) ? p.apiKeys : (p.apiKey ? [{ apiKey: p.apiKey, weight: 1 }] : []);
        for (let ki = 0; ki < newKeysToImport.length; ki++) {
            await db.run('INSERT INTO provider_api_keys (providerId, apiKey, weight, position) VALUES (?, ?, ?, ?)',
                [providerId, newKeysToImport[ki].apiKey, newKeysToImport[ki].weight || 1, ki]);
        }

        // 创建端点
        const seenEndpoints = new Set();
        const allEndpoints = [];
        if (p.baseUrl) allEndpoints.push({ protocol: p.type, baseUrl: p.baseUrl });
        for (const e of (p.endpoints || [])) {
            if (!allEndpoints.some(x => x.protocol === e.protocol)) allEndpoints.push(e);
        }
        for (const e of allEndpoints) {
            if (seenEndpoints.has(e.protocol)) continue;
            seenEndpoints.add(e.protocol);
            await db.run(
                'INSERT INTO provider_endpoints (providerId, protocol, baseUrl, position) VALUES (?, ?, ?, ?)',
                [providerId, e.protocol, e.baseUrl, seenEndpoints.size - 1]
            );
        }

        // 关联模型（全部创建新 managed_models 条目）
        let nextPos = (await db.get('SELECT COALESCE(MAX(position), -1) + 1 as pos FROM managed_models')).pos;
        const modelIds = new Map();
        for (const modelName of p.models || []) {
            const r = await db.run('INSERT INTO managed_models (name, position) VALUES (?, ?)', [modelName, nextPos++]);
            modelIds.set(modelName, r.lastID);
            await db.run('INSERT INTO provider_models (providerId, modelId) VALUES (?, ?)', [providerId, r.lastID]);
        }

        // 设置默认模型
        if (p.defaultModel && modelIds.has(p.defaultModel)) {
            await db.run('UPDATE providers SET defaultModelId = ? WHERE id = ?', [modelIds.get(p.defaultModel), providerId]);
        }

        results.push({ name: p.name, action: 'created', id: providerId });
    }

    res.json({ results });
});

// 导出全局配置（不包含管理员用户/密码）
app.get('/api/config/export', async (req, res) => {
    const includeSecrets = String(req.query.includeSecrets || '') === '1';
    const providers = await db.all(
        'SELECT id, name, slug, type, baseUrl, apiKey, keyStrategy, defaultModelId, active, deletedAt, createdAt, position FROM providers ORDER BY id ASC'
    );
    const providerApiKeys = await db.all(
        'SELECT * FROM provider_api_keys ORDER BY providerId ASC, position ASC, id ASC'
    );
    const managedModels = await db.all(
        'SELECT id, name, active, createdAt, position FROM managed_models ORDER BY id ASC'
    );
    const providerModels = await db.all(
        'SELECT providerId, modelId FROM provider_models ORDER BY providerId ASC, modelId ASC'
    );
    const apps = await db.all(
        'SELECT id, name, key, enabled, providerId, managedModelId, colorRgb, deletedAt FROM client_keys ORDER BY id ASC'
    );
    const modelRules = await db.all(
        'SELECT id, pattern, targetModel, priority, enabled FROM model_rules ORDER BY priority DESC, id ASC'
    );
    const providerEndpoints = await db.all(
        'SELECT id, providerId, protocol, baseUrl, position, createdAt FROM provider_endpoints ORDER BY id ASC'
    );
    const apiKeysByProvider = new Map();
    for (const k of providerApiKeys) {
        if (!apiKeysByProvider.has(k.providerId)) apiKeysByProvider.set(k.providerId, []);
        apiKeysByProvider.get(k.providerId).push(k);
    }

    const safeProviders = includeSecrets
        ? providers
        : providers.map((p) => ({ ...p, apiKey: '' }));
    const safeApiKeys = includeSecrets
        ? providerApiKeys
        : providerApiKeys.map((k) => ({ ...k, apiKey: '***' }));
    const safeApps = includeSecrets
        ? apps
        : apps.map((a) => ({ ...a, key: '' }));

    res.json({
        version: '1.0',
        includeSecrets,
        exportedAt: new Date().toISOString(),
        config: {
            providers: safeProviders,
            providerApiKeys: safeApiKeys,
            providerEndpoints,
            managedModels,
            providerModels,
            apps: safeApps,
            modelRules
        }
    });
});

// 导入全局配置（覆盖当前配置，不包含管理员用户/密码）
app.post('/api/config/import', async (req, res) => {
    const payload = req.body?.data?.config || req.body?.config;
    if (!payload || typeof payload !== 'object') {
        return res.status(400).json({ error: 'Invalid data format' });
    }

    const providers = Array.isArray(payload.providers) ? payload.providers : [];
    const providerEndpoints = Array.isArray(payload.providerEndpoints) ? payload.providerEndpoints : [];
    const managedModels = Array.isArray(payload.managedModels) ? payload.managedModels : [];
    const providerModels = Array.isArray(payload.providerModels) ? payload.providerModels : [];
    const apps = Array.isArray(payload.apps) ? payload.apps : [];
    const modelRules = Array.isArray(payload.modelRules) ? payload.modelRules : [];

    try {
        await db.exec('BEGIN TRANSACTION');

        // 清理旧配置（保留 admin_users/admin_sessions/conversation_logs/stats_events）
        await db.run('UPDATE providers SET defaultModelId = NULL');
        await db.run('DELETE FROM provider_endpoints');
        await db.run('DELETE FROM provider_models');
        await db.run('DELETE FROM client_keys');
        await db.run('DELETE FROM model_rules');
        await db.run('DELETE FROM providers');
        await db.run('DELETE FROM managed_models');

        for (const m of managedModels) {
            await db.run(
                'INSERT INTO managed_models (id, name, active, createdAt, position) VALUES (?, ?, ?, ?, ?)',
                [m.id, m.name, m.active ? 1 : 0, m.createdAt || null, m.position ?? 0]
            );
        }

        for (const p of providers) {
            await db.run(
                "INSERT INTO providers (id, name, slug, type, baseUrl, apiKey, keyStrategy, defaultModelId, active, deletedAt, createdAt, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [p.id, p.name, p.slug || null, p.type, p.baseUrl || '', p.apiKey || null, p.keyStrategy || 'sticky', p.defaultModelId || null, p.active ? 1 : 0, p.deletedAt || null, p.createdAt || null, p.position ?? 0]
            );
        }

        const providerApiKeys = Array.isArray(payload.providerApiKeys) ? payload.providerApiKeys : [];
        for (const k of providerApiKeys) {
            await db.run(
                'INSERT INTO provider_api_keys (providerId, apiKey, weight, position, createdAt) VALUES (?, ?, ?, ?, ?)',
                [k.providerId, k.apiKey, k.weight || 1, k.position ?? 0, k.createdAt || null]
            );
        }

        for (const e of providerEndpoints) {
            await db.run(
                'INSERT OR IGNORE INTO provider_endpoints (id, providerId, protocol, baseUrl, position, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
                [e.id, e.providerId, e.protocol, e.baseUrl, e.position ?? 0, e.createdAt || null]
            );
        }

        for (const pm of providerModels) {
            await db.run(
                'INSERT OR IGNORE INTO provider_models (providerId, modelId) VALUES (?, ?)',
                [pm.providerId, pm.modelId]
            );
        }

        for (const a of apps) {
            await db.run(
                'INSERT INTO client_keys (id, name, key, enabled, providerId, managedModelId, colorRgb, deletedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [a.id, a.name, a.key, a.enabled ? 1 : 0, a.providerId || null, a.managedModelId || null, a.colorRgb || null, a.deletedAt || null]
            );
        }

        for (const r of modelRules) {
            await db.run(
                'INSERT INTO model_rules (id, pattern, targetModel, priority, enabled) VALUES (?, ?, ?, ?, ?)',
                [r.id, r.pattern, r.targetModel, Number.isFinite(Number(r.priority)) ? Number(r.priority) : 0, r.enabled ? 1 : 0]
            );
        }

        // 保证最多一个 active provider
        const activeProviders = await db.all('SELECT id FROM providers WHERE active = 1 ORDER BY id ASC');
        if (activeProviders.length > 1) {
            const keepId = activeProviders[0].id;
            await db.run('UPDATE providers SET active = 0 WHERE id <> ?', [keepId]);
        }

        await db.exec('COMMIT');
        res.json({
            ok: true,
            counts: {
                providers: providers.length,
                providerEndpoints: providerEndpoints.length,
                managedModels: managedModels.length,
                providerModels: providerModels.length,
                apps: apps.length,
                modelRules: modelRules.length
            }
        });
    } catch (err) {
        await db.exec('ROLLBACK');
        res.status(500).json({ error: err.message || 'Import failed' });
    }
});

// Client Keys API (Now Apps API)
app.get('/api/keys', async (req, res) => {
    const keys = await db.all('SELECT * FROM client_keys WHERE deletedAt IS NULL');
    res.json(keys);
});

app.post('/api/keys', async (req, res) => {
    const { name, providerId, managedModelId } = req.body;
    const key = 'sk-' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    await db.run('INSERT INTO client_keys (name, key, providerId, managedModelId) VALUES (?, ?, ?, ?)', [name, key, providerId || null, managedModelId || null]);
    res.sendStatus(201);
});

app.put('/api/keys/:id', async (req, res) => {
    const { id } = req.params;
    const { name, providerId, managedModelId, colorRgb } = req.body;
    await db.run(
        'UPDATE client_keys SET name = ?, providerId = ?, managedModelId = ?, colorRgb = ? WHERE id = ?',
        [name, providerId || null, managedModelId || null, colorRgb || null, id]
    );
    res.sendStatus(200);
});

app.put('/api/keys/:id/toggle', async (req, res) => {
    const { id } = req.params;
    await db.run('UPDATE client_keys SET enabled = 1 - enabled WHERE id = ?', [id]);
    res.sendStatus(200);
});

app.delete('/api/keys/:id', async (req, res) => {
    const { id } = req.params;
    const keyId = parseInt(id, 10);
    // Update notification_configs: remove key from clientKeyIds arrays
    const configs = await db.all('SELECT id, clientKeyIds FROM notification_configs');
    for (const cfg of configs) {
        const ids = safeJsonParse(cfg.clientKeyIds, []);
        const filtered = ids.filter(kid => kid !== keyId);
        if (filtered.length === 0) {
            await db.run('DELETE FROM notification_configs WHERE id = ?', [cfg.id]);
        } else {
            await db.run('UPDATE notification_configs SET clientKeyIds = ? WHERE id = ?', [JSON.stringify(filtered), cfg.id]);
        }
    }
    await db.run('UPDATE client_keys SET deletedAt = ?, enabled = 0 WHERE id = ?', [new Date().toISOString(), keyId]);
    res.sendStatus(200);
});

// Key recycle bin
app.get('/api/keys/deleted', async (req, res) => {
    const keys = await db.all('SELECT * FROM client_keys WHERE deletedAt IS NOT NULL ORDER BY deletedAt DESC');
    res.json(keys);
});

app.post('/api/keys/:id/restore', async (req, res) => {
    const { id } = req.params;
    await db.run('UPDATE client_keys SET deletedAt = NULL WHERE id = ?', [id]);
    res.sendStatus(200);
});

app.delete('/api/keys/:id/permanent', async (req, res) => {
    const { id } = req.params;
    const keyId = parseInt(id, 10);
    // Update notification_configs: remove key from clientKeyIds arrays
    const configs = await db.all('SELECT id, clientKeyIds FROM notification_configs');
    for (const cfg of configs) {
        const ids = safeJsonParse(cfg.clientKeyIds, []);
        const filtered = ids.filter(kid => kid !== keyId);
        if (filtered.length === 0) {
            await db.run('DELETE FROM notification_configs WHERE id = ?', [cfg.id]);
        } else {
            await db.run('UPDATE notification_configs SET clientKeyIds = ? WHERE id = ?', [JSON.stringify(filtered), cfg.id]);
        }
    }
    await db.run('DELETE FROM notification_logs WHERE clientKeyId = ?', [keyId]);
    await db.run('DELETE FROM client_keys WHERE id = ?', [keyId]);
    res.sendStatus(200);
});

// Logs API
app.get('/api/logs', async (req, res) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize || 50)));
    const offset = (page - 1) * pageSize;

    const where = [];
    const params = [];
    if (req.query.clientKeyId) {
        where.push('l.clientKeyId = ?');
        params.push(Number(req.query.clientKeyId));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const totalRow = await db.get(`SELECT COUNT(*) as cnt FROM conversation_logs l ${whereSql}`, params);
    const total = totalRow?.cnt || 0;
    const totalPages = total ? Math.ceil(total / pageSize) : 1;

    const items = await db.all(
        `
        SELECT
            l.id, l.providerId, l.clientKeyId, l.model, l.actualModel, l.status,
            l.clientUrl, l.targetUrl, l.requestAt, l.responseAt, l.createdAt,
            l.clientUserAgent, l.proxyUserAgent, l.clientIp, l.httpMethod, l.requestPath,
            l.isStream, l.streamBroken, l.requestBytes, l.responseBytes, l.latencyMs,
            l.upstreamStatus, l.clientStatus, l.tokensIn, l.tokensOut, l.tokensTotal,
            l.ttfbMs, l.chunkCount, l.streamDurationMs, l.disconnectReason, l.clientApp,
            l.clientProtocol, l.needsConversion,
            substr(l.responseBody, 1, 200) as responseBody,
            p.name as providerName, p.type as providerType, ck.name as clientKeyName
        FROM conversation_logs l
        LEFT JOIN providers p ON l.providerId = p.id
        LEFT JOIN client_keys ck ON l.clientKeyId = ck.id
        ${whereSql}
        ORDER BY l.createdAt DESC
        LIMIT ? OFFSET ?
        `,
        [...params, pageSize, offset]
    );

    res.json({ items, page, pageSize, total, totalPages });
});

app.get('/api/logs/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'Invalid id' });
    const row = await db.get(
        `
        SELECT l.*, p.name as providerName, ck.name as clientKeyName
        FROM conversation_logs l
        LEFT JOIN providers p ON l.providerId = p.id
        LEFT JOIN client_keys ck ON l.clientKeyId = ck.id
        WHERE l.id = ?
        `,
        [id]
    );
    if (!row) return res.status(404).json({ error: 'Log not found' });
    res.json(row);
});

app.delete('/api/logs', async (req, res) => {
    console.log('[API] Request to clear all logs');
    try {
        const result = await db.run('DELETE FROM conversation_logs');
        console.log('[API] Logs cleared successfully. Rows affected:', result.changes);
        res.status(200).json({ message: 'Logs cleared', changes: result.changes });
    } catch (err) {
        console.error('[API] Error clearing logs:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/settings', async (req, res) => {
    const logRetentionDays = await getAppSettingInt(APP_SETTINGS_KEYS.LOG_RETENTION_DAYS, 0);
    const statsRetentionDays = await getAppSettingInt(APP_SETTINGS_KEYS.STATS_RETENTION_DAYS, 0);
    const upstreamTimeoutSeconds = await getUpstreamTimeoutSeconds();
    const upstreamHeadersBlocklist = await getUpstreamHeadersBlocklist();
    const streamChunkTimeoutSeconds = await getStreamChunkTimeoutSeconds();
    const streamRetryConfig = await getStreamRetryConfig();
    const notificationCooldownSeconds = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_COOLDOWN_SECONDS, 5);
    const notificationLogRetentionDays = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_LOG_RETENTION_DAYS, 7);
    const notificationToolUseTimeoutSeconds = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_TOOL_USE_TIMEOUT_SECONDS, 10);
    const notificationMute = await getNotificationMute();
    const adminTimezone = await getAppSettingString(APP_SETTINGS_KEYS.ADMIN_TIMEZONE, 'Asia/Shanghai');
    res.json({ logRetentionDays, statsRetentionDays, upstreamTimeoutSeconds, upstreamHeadersBlocklist, streamChunkTimeoutSeconds, streamRetryEnabled: streamRetryConfig.enabled, streamMaxRetries: streamRetryConfig.maxRetries, notificationCooldownSeconds, notificationLogRetentionDays, notificationToolUseTimeoutSeconds, notificationMute, adminTimezone });
});

app.put('/api/settings', async (req, res) => {
    const body = req.body || {};

    if (body.logRetentionDays !== undefined) {
        let v = Math.max(0, parseInt(body.logRetentionDays, 10));
        if (!Number.isFinite(v)) v = 0;
        await setAppSetting(APP_SETTINGS_KEYS.LOG_RETENTION_DAYS, v);
    }
    if (body.statsRetentionDays !== undefined) {
        let v = parseInt(body.statsRetentionDays, 10);
        if (!Number.isFinite(v)) v = 0;
        if (v !== 0 && v < 31) {
            return res.status(400).json({ error: '统计数据保留天数必须 ≥ 31 天，或设为 0（永不清除）' });
        }
        await setAppSetting(APP_SETTINGS_KEYS.STATS_RETENTION_DAYS, v);
    }
    if (body.upstreamTimeoutSeconds !== undefined) {
        let v = parseInt(body.upstreamTimeoutSeconds, 10);
        if (!Number.isFinite(v)) v = UPSTREAM_TIMEOUT_DEFAULT_SEC;
        v = Math.min(UPSTREAM_TIMEOUT_MAX_SEC, Math.max(UPSTREAM_TIMEOUT_MIN_SEC, v));
        await setAppSetting(APP_SETTINGS_KEYS.UPSTREAM_TIMEOUT_SECONDS, v);
    }
    if (body.upstreamHeadersBlocklist !== undefined) {
        let v = UPSTREAM_HEADERS_BLOCKLIST_DEFAULT;
        if (Array.isArray(body.upstreamHeadersBlocklist)) {
            v = body.upstreamHeadersBlocklist.filter(h => typeof h === 'string' && h.trim());
        }
        await setAppSetting(APP_SETTINGS_KEYS.UPSTREAM_HEADERS_BLOCKLIST, JSON.stringify(v));
    }

    // Streaming settings
    if (body.streamChunkTimeoutSeconds !== undefined) {
        let v = parseInt(body.streamChunkTimeoutSeconds, 10);
        if (!Number.isFinite(v)) v = STREAM_CHUNK_TIMEOUT_DEFAULT_SEC;
        v = Math.min(STREAM_CHUNK_TIMEOUT_MAX_SEC, Math.max(STREAM_CHUNK_TIMEOUT_MIN_SEC, v));
        await setAppSetting(APP_SETTINGS_KEYS.STREAM_CHUNK_TIMEOUT_SECONDS, v);
    }
    if (body.streamRetryEnabled !== undefined) {
        await setAppSetting(APP_SETTINGS_KEYS.STREAM_RETRY_ENABLED, body.streamRetryEnabled ? 1 : 0);
    }
    if (body.streamMaxRetries !== undefined) {
        let v = parseInt(body.streamMaxRetries, 10);
        if (!Number.isFinite(v)) v = 2;
        v = Math.max(0, Math.min(5, v));
        await setAppSetting(APP_SETTINGS_KEYS.STREAM_MAX_RETRIES, v);
    }

    // Notification settings
    if (body.notificationCooldownSeconds !== undefined) {
        let v = parseInt(body.notificationCooldownSeconds, 10);
        if (!Number.isFinite(v) || v < 1) v = 5;
        v = Math.min(300, v);
        await setAppSetting(APP_SETTINGS_KEYS.NOTIFICATION_COOLDOWN_SECONDS, v);
    }
    if (body.notificationLogRetentionDays !== undefined) {
        let v = parseInt(body.notificationLogRetentionDays, 10);
        if (!Number.isFinite(v) || v < 0) v = 7;
        v = Math.min(365, v);
        await setAppSetting(APP_SETTINGS_KEYS.NOTIFICATION_LOG_RETENTION_DAYS, v);
    }
    if (body.notificationToolUseTimeoutSeconds !== undefined) {
        let v = parseInt(body.notificationToolUseTimeoutSeconds, 10);
        if (!Number.isFinite(v) || v < 1) v = 10;
        v = Math.min(600, v);
        await setAppSetting(APP_SETTINGS_KEYS.NOTIFICATION_TOOL_USE_TIMEOUT_SECONDS, v);
    }

    // Notification mute
    if (body.notificationMute && typeof body.notificationMute === 'object') {
        const mute = {
            enabled: !!body.notificationMute.enabled,
            start: String(body.notificationMute.start || '00:00'),
            end: String(body.notificationMute.end || '00:00')
        };
        await setAppSetting(APP_SETTINGS_KEYS.NOTIFICATION_MUTE, JSON.stringify(mute));
    }
    if (body.adminTimezone !== undefined) {
        await setAppSetting(APP_SETTINGS_KEYS.ADMIN_TIMEZONE, String(body.adminTimezone));
    }

    await runRetentionPurge();

    // Reload all settings for response
    const logRetentionDays = await getAppSettingInt(APP_SETTINGS_KEYS.LOG_RETENTION_DAYS, 0);
    const statsRetentionDays = await getAppSettingInt(APP_SETTINGS_KEYS.STATS_RETENTION_DAYS, 0);
    const upstreamTimeoutSeconds = await getUpstreamTimeoutSeconds();
    const upstreamHeadersBlocklist = await getUpstreamHeadersBlocklist();
    const streamChunkTimeoutSeconds = await getStreamChunkTimeoutSeconds();
    const streamRetryConfig = await getStreamRetryConfig();
    const notificationCooldownSeconds = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_COOLDOWN_SECONDS, 5);
    const notificationLogRetentionDays = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_LOG_RETENTION_DAYS, 7);
    const notificationToolUseTimeoutSeconds = await getAppSettingInt(APP_SETTINGS_KEYS.NOTIFICATION_TOOL_USE_TIMEOUT_SECONDS, 10);
    const notificationMute = await getNotificationMute();
    const adminTimezone = await getAppSettingString(APP_SETTINGS_KEYS.ADMIN_TIMEZONE, 'Asia/Shanghai');
    res.json({ logRetentionDays, statsRetentionDays, upstreamTimeoutSeconds, upstreamHeadersBlocklist, streamChunkTimeoutSeconds, streamRetryEnabled: streamRetryConfig.enabled, streamMaxRetries: streamRetryConfig.maxRetries, notificationCooldownSeconds, notificationLogRetentionDays, notificationToolUseTimeoutSeconds, notificationMute, adminTimezone });
});

app.post('/api/stats/clear', async (req, res) => {
    const { range, appId, providerId, model, status } = req.body || {};
    let whereSql = '';
    const params = [];
    const clauses = [];
    if (range) {
        const { from, to } = normalizeStatsRange(range);
        if (from) {
            clauses.push('requestAt >= ?');
            params.push(from.toISOString());
        }
        if (to) {
            clauses.push('requestAt <= ?');
            params.push(to.toISOString());
        }
    }
    if (appId) { clauses.push('appId = ?'); params.push(Number(appId)); }
    if (providerId) { clauses.push('providerId = ?'); params.push(Number(providerId)); }
    if (model) { clauses.push('actualModel = ?'); params.push(model); }
    if (status) { clauses.push('status = ?'); params.push(status); }
    whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const r = await db.run(`DELETE FROM stats_events ${whereSql}`, params);
    res.json({ ok: true, changes: r.changes });
});

app.get('/api/stats/export', async (req, res) => {
    const { range, appId, providerId, model, status, format } = req.query;
    const { from, to } = normalizeStatsRange(range);
    const where = [];
    const params = [];
    if (from) { where.push('e.requestAt >= ?'); params.push(from.toISOString()); }
    if (to)   { where.push('e.requestAt <= ?'); params.push(to.toISOString()); }
    if (appId)      { where.push('e.appId = ?');      params.push(Number(appId)); }
    if (providerId) { where.push('e.providerId = ?'); params.push(Number(providerId)); }
    if (model)      { where.push('e.actualModel = ?'); params.push(model); }
    if (status)     { where.push('e.status = ?');      params.push(status); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const rows = await db.all(
        `SELECT e.id, e.requestAt, e.actualModel, e.status, e.latencyMs, e.tokensIn, e.tokensOut, e.tokensTotal,
                e.isStream, e.ttfbMs, e.chunkCount, e.responseBytes, e.streamBroken,
                e.clientProtocol, e.retryCount, e.upstreamStatus, e.clientStatus, e.errorMessage,
                COALESCE(p.name, 'unknown') as providerName,
                COALESCE(ck.name, 'unknown') as appName
         FROM stats_events e
         LEFT JOIN providers p ON e.providerId = p.id
         LEFT JOIN client_keys ck ON e.appId = ck.id
         ${whereSql}
         ORDER BY e.requestAt DESC
         LIMIT 50000`,
        params
    );

    const fmt = (format || 'csv').toLowerCase();
    if (fmt === 'json') {
        return res.json({ count: rows.length, rows });
    }

    const headers = ['id','requestAt','actualModel','status','latencyMs','tokensIn','tokensOut','tokensTotal',
                      'isStream','ttfbMs','chunkCount','responseBytes','streamBroken',
                      'clientProtocol','retryCount','upstreamStatus','clientStatus','errorMessage',
                      'providerName','appName'];
    const csvLines = [headers.join(',')];
    for (const r of rows) {
        csvLines.push(headers.map(h => {
            const v = r[h];
            if (v === null || v === undefined) return '';
            const s = String(v);
            if (s.includes(',') || s.includes('"') || s.includes('\n')) return '"' + s.replace(/"/g, '""') + '"';
            return s;
        }).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stats_export.csv"');
    res.send(csvLines.join('\n'));
});

app.get('/api/models/catalog', async (req, res) => {
    const models = await db.all(
        `
        SELECT DISTINCT m.id, m.name
        FROM managed_models m
        JOIN provider_models pm ON pm.modelId = m.id
        ORDER BY m.name ASC
        `
    );
    const providerLinks = await db.all(
        `
        SELECT pm.modelId, p.id as providerId, p.name as providerName, p.active as providerActive
        FROM provider_models pm
        JOIN providers p ON pm.providerId = p.id
        ORDER BY p.id ASC
        `
    );
    const byModel = new Map();
    for (const m of models) {
        byModel.set(m.id, { ...m, providers: [] });
    }
    for (const link of providerLinks) {
        const entry = byModel.get(link.modelId);
        if (entry) {
            entry.providers.push({ id: link.providerId, name: link.providerName, active: link.providerActive ? 1 : 0 });
        }
    }
    res.json(Array.from(byModel.values()));
});

app.get('/api/models', async (req, res) => {
    let providerId = req.query.providerId ? Number(req.query.providerId) : null;
    let provider;
    if (providerId) {
        provider = await db.get('SELECT * FROM providers WHERE id = ?', [providerId]);
    } else {
        provider = await db.get('SELECT * FROM providers WHERE active = 1');
        providerId = provider?.id || null;
    }
    if (!provider) return res.json({ providerId: null, defaultModelId: null, models: [] });
    const models = await db.all(
        `
        SELECT m.id, m.name, m.position, m.createdAt
        FROM provider_models pm
        JOIN managed_models m ON pm.modelId = m.id
        WHERE pm.providerId = ?
        ORDER BY m.position ASC, m.id ASC
        `,
        [provider.id]
    );
    res.json({ providerId: provider.id, defaultModelId: provider.defaultModelId || null, models });
});

app.post('/api/models', async (req, res) => {
    const { name, providerId: reqProviderId } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Missing model name' });
    let provider;
    if (reqProviderId) {
        provider = await db.get('SELECT * FROM providers WHERE id = ?', [reqProviderId]);
    } else {
        provider = await db.get('SELECT * FROM providers WHERE active = 1');
    }
    if (!provider) return res.status(400).json({ error: 'No active provider' });

    const lastPos = await db.get('SELECT COALESCE(MAX(position), -1) + 1 as nextPos FROM managed_models');
    const r = await db.run('INSERT INTO managed_models (name, position) VALUES (?, ?)', [name, lastPos.nextPos]);
    const modelId = r.lastID;
    await db.run('INSERT INTO provider_models (providerId, modelId) VALUES (?, ?)', [provider.id, modelId]);
    res.status(201).json({ modelId });
});

app.put('/api/models/:id/activate', async (req, res) => {
    let providerId = req.query.providerId ? Number(req.query.providerId) : null;
    let provider;
    if (providerId) {
        provider = await db.get('SELECT * FROM providers WHERE id = ?', [providerId]);
    } else {
        provider = await db.get('SELECT * FROM providers WHERE active = 1');
        providerId = provider?.id || null;
    }
    if (!provider) return res.status(400).json({ error: 'No provider specified or active' });
    const { id } = req.params;
    const link = await db.get('SELECT * FROM provider_models WHERE providerId = ? AND modelId = ?', [provider.id, id]);
    if (!link) {
        await db.run('INSERT OR IGNORE INTO provider_models (providerId, modelId) VALUES (?, ?)', [provider.id, id]);
    }
    await db.run('UPDATE providers SET defaultModelId = ? WHERE id = ?', [id, provider.id]);
    res.sendStatus(200);
});

app.delete('/api/models/:id', async (req, res) => {
    let providerId = req.query.providerId ? Number(req.query.providerId) : null;
    let provider;
    if (providerId) {
        provider = await db.get('SELECT * FROM providers WHERE id = ?', [providerId]);
    } else {
        provider = await db.get('SELECT * FROM providers WHERE active = 1');
        providerId = provider?.id || null;
    }
    if (!provider) return res.status(400).json({ error: 'No provider specified or active' });
    const { id } = req.params;

    // 检查所有引用（不限当前厂商）
    const allApps = await db.all('SELECT id, name, providerId FROM client_keys WHERE managedModelId = ?', [id]);
    const allDefaultProviders = await db.all('SELECT id, name FROM providers WHERE defaultModelId = ? AND id != ?', [id, provider.id]);
    const usingAsDefault = provider.defaultModelId && Number(provider.defaultModelId) === Number(id);
    const blocked = usingAsDefault || allApps.length || allDefaultProviders.length;
    if (blocked) {
        const modelRow = await db.get('SELECT name FROM managed_models WHERE id = ?', [id]);
        const parts = [`无法删除模型：${modelRow?.name || id}`];
        if (usingAsDefault) parts.push(`- 厂商管理：${provider.name}（默认模型）`);
        if (allDefaultProviders.length) parts.push(`- 其他厂商默认：${allDefaultProviders.map(p => p.name).join('、')}`);
        if (allApps.length) parts.push(`- 应用管理：${allApps.map(a => a.name).join('、')}`);
        return res.status(409).json({
            error: 'Model is in use',
            message: parts.join('\n'),
            inUse: {
                providerDefault: usingAsDefault ? { id: provider.id, name: provider.name } : null,
                otherProviders: allDefaultProviders,
                apps: allApps
            }
        });
    }

    await db.run('DELETE FROM provider_models WHERE providerId = ? AND modelId = ?', [provider.id, id]);
    await cleanupOrphanedModels();
    res.sendStatus(200);
});

app.put('/api/models/:id', async (req, res) => {
    const { id } = req.params;
    const { name } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Missing model name' });
    const model = await db.get('SELECT * FROM managed_models WHERE id = ?', [id]);
    if (!model) return res.status(404).json({ error: 'Model not found' });
    await db.run('UPDATE managed_models SET name = ? WHERE id = ?', [name, id]);
    res.sendStatus(200);
});

app.get('/api/model-rules', async (req, res) => {
    const rules = await db.all('SELECT * FROM model_rules ORDER BY priority DESC, id ASC');
    res.json(rules);
});

app.post('/api/model-rules', async (req, res) => {
    const { pattern, targetModel, priority } = req.body;
    await db.run(
        'INSERT INTO model_rules (pattern, targetModel, priority) VALUES (?, ?, ?)',
        [pattern, targetModel, Number.isFinite(Number(priority)) ? Number(priority) : 0]
    );
    res.sendStatus(201);
});

app.put('/api/model-rules/:id', async (req, res) => {
    const { id } = req.params;
    const { pattern, targetModel, priority, enabled } = req.body;
    await db.run(
        'UPDATE model_rules SET pattern = ?, targetModel = ?, priority = ?, enabled = ? WHERE id = ?',
        [
            pattern,
            targetModel,
            Number.isFinite(Number(priority)) ? Number(priority) : 0,
            enabled === undefined ? 1 : (enabled ? 1 : 0),
            id
        ]
    );
    res.sendStatus(200);
});

app.put('/api/model-rules/:id/toggle', async (req, res) => {
    const { id } = req.params;
    await db.run('UPDATE model_rules SET enabled = 1 - enabled WHERE id = ?', [id]);
    res.sendStatus(200);
});

app.delete('/api/model-rules/:id', async (req, res) => {
    const { id } = req.params;
    await db.run('DELETE FROM model_rules WHERE id = ?', [id]);
    res.sendStatus(200);
});

app.get('/api/stats', async (req, res) => {
    const { range, appId, providerId, model, status, isStream, clientProtocol, errorCategory } = req.query;
    const { range: normalizedRange, from, to } = normalizeStatsRange(range);

    const buildWhere = ({ includeProvider }) => {
        const where = [];
        const params = [];
        if (from) {
            where.push('e.requestAt >= ?');
            params.push(from.toISOString());
        }
        if (to) {
            where.push('e.requestAt <= ?');
            params.push(to.toISOString());
        }
        if (appId) {
            where.push('e.appId = ?');
            params.push(Number(appId));
        }
        if (includeProvider && providerId) {
            where.push('e.providerId = ?');
            params.push(Number(providerId));
        }
        if (model) {
            where.push('e.actualModel = ?');
            params.push(model);
        }
        if (status) {
            where.push('e.status = ?');
            params.push(status);
        }
        if (isStream !== undefined && isStream !== '' && isStream !== null) {
            where.push('e.isStream = ?');
            params.push(Number(isStream));
        }
        if (clientProtocol) {
            where.push('e.clientProtocol = ?');
            params.push(clientProtocol);
        }
        if (errorCategory) {
            if (errorCategory === 'timeout')       where.push("(e.errorMessage LIKE '%timeout%' OR e.errorMessage LIKE '%ETIMEDOUT%' OR e.errorMessage LIKE '%Chunk timeout%')");
            else if (errorCategory === 'auth')     where.push("(e.errorMessage LIKE '%Invalid API Key%' OR e.errorMessage LIKE '%Unauthorized%' OR e.status = 'error' AND e.upstreamStatus IN (401,403))");
            else if (errorCategory === 'network')  where.push("(e.errorMessage LIKE '%ECONNREFUSED%' OR e.errorMessage LIKE '%ENOTFOUND%' OR e.errorMessage LIKE '%EAI_AGAIN%' OR e.errorMessage LIKE '%socket hang up%')");
            else if (errorCategory === 'stream_broken') where.push('e.streamBroken = 1');
            else if (errorCategory === 'upstream_4xx')  where.push('e.upstreamStatus >= 400 AND e.upstreamStatus < 500');
            else if (errorCategory === 'upstream_5xx')  where.push('e.upstreamStatus >= 500');
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        return { where, params, whereSql };
    };

    const { whereSql, params } = buildWhere({ includeProvider: true });
    const { whereSql: heatmapWhereSql, params: heatmapParams } = buildWhere({ includeProvider: false });

    const summaryRow = await db.get(
        `
        SELECT
          COUNT(*) as requestCount,
          SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END) as errorCount,
          SUM(COALESCE(e.tokensTotal, 0)) as tokensTotal,
          SUM(COALESCE(e.tokensIn, 0)) as tokensInTotal,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOutTotal,
          AVG(CASE WHEN e.latencyMs IS NOT NULL THEN e.latencyMs ELSE NULL END) as avgLatencyMs,
          COUNT(DISTINCT date(e.requestAt, 'localtime')) as activeDays,
          SUM(CASE WHEN e.isStream = 1 THEN 1 ELSE 0 END) as streamCount,
          SUM(CASE WHEN e.isStream = 0 THEN 1 ELSE 0 END) as nonStreamCount,
          AVG(CASE WHEN e.isStream = 1 THEN e.ttfbMs ELSE NULL END) as ttfbAvgMs,
          SUM(COALESCE(e.responseBytes, 0)) as responseBytesTotal,
          SUM(CASE WHEN e.streamBroken = 1 THEN 1 ELSE 0 END) as streamBrokenCount
        FROM stats_events e
        ${whereSql}
        `,
        params
    );

    const timeseriesRows = await db.all(
        `
        SELECT
          date(e.requestAt, 'localtime') as day,
          COUNT(*) as requests,
          SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END) as errors,
          SUM(COALESCE(e.tokensTotal, 0)) as tokensTotal,
          SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
          AVG(CASE WHEN e.latencyMs IS NOT NULL THEN e.latencyMs ELSE NULL END) as avgLatencyMs,
          AVG(CASE WHEN e.isStream = 1 THEN e.ttfbMs ELSE NULL END) as ttfbAvgMs
        FROM stats_events e
        ${whereSql}
        GROUP BY day
        ORDER BY day
        `,
        params
    );

    const heatmapRows = await db.all(
        `
        SELECT
          date(e.requestAt, 'localtime') as day,
          COUNT(*) as value
        FROM stats_events e
        ${heatmapWhereSql}
        GROUP BY day
        ORDER BY day
        `,
        heatmapParams
    );

    const yearTo = new Date();
    const yearFrom = new Date(yearTo.getTime() - 365 * 24 * 60 * 60 * 1000);
    const formatLocalDay = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };
    const heatmapYearWhere = [];
    const heatmapYearParams = [];
    if (appId) {
        heatmapYearWhere.push('e.appId = ?');
        heatmapYearParams.push(Number(appId));
    }
    if (model) {
        heatmapYearWhere.push('e.actualModel = ?');
        heatmapYearParams.push(model);
    }
    if (status) {
        heatmapYearWhere.push('e.status = ?');
        heatmapYearParams.push(status);
    }
    heatmapYearWhere.push('e.requestAt >= ?');
    heatmapYearParams.push(yearFrom.toISOString());
    heatmapYearWhere.push('e.requestAt <= ?');
    heatmapYearParams.push(yearTo.toISOString());
    const yearWhereSql = heatmapYearWhere.length ? `WHERE ${heatmapYearWhere.join(' AND ')}` : '';

    const heatmapYearRows = await db.all(
        `
        SELECT
          date(e.requestAt, 'localtime') as day,
          COUNT(*) as value
        FROM stats_events e
        ${yearWhereSql}
        GROUP BY day
        ORDER BY day
        `,
        heatmapYearParams
    );

    const byModelRows = await db.all(
        `
        SELECT
          COALESCE(e.actualModel, e.requestedModel, 'unknown') as name,
          SUM(COALESCE(e.tokensTotal, 0)) as tokens,
          SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
          COUNT(*) as requests
        FROM stats_events e
        ${whereSql}
        GROUP BY name
        ORDER BY tokens DESC
        LIMIT 20
        `,
        params
    );

    const byProviderRows = await db.all(
        `
        SELECT
          COALESCE(p.name, 'unknown') as name,
          SUM(COALESCE(e.tokensTotal, 0)) as tokens,
          SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
          COUNT(*) as requests
        FROM stats_events e
        LEFT JOIN providers p ON e.providerId = p.id
        ${whereSql}
        GROUP BY name
        ORDER BY tokens DESC
        LIMIT 20
        `,
        params
    );

    const byAppRows = await db.all(
        `
        SELECT
          COALESCE(ck.name, 'unknown') as name,
          SUM(COALESCE(e.tokensTotal, 0)) as tokens,
          SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
          COUNT(*) as requests
        FROM stats_events e
        LEFT JOIN client_keys ck ON e.appId = ck.id
        ${whereSql}
        GROUP BY name
        ORDER BY tokens DESC
        LIMIT 20
        `,
        params
    );

    const byStatusRows = await db.all(
        `
        SELECT
          COALESCE(e.status, 'unknown') as name,
          COUNT(*) as requests
        FROM stats_events e
        ${whereSql}
        GROUP BY name
        ORDER BY requests DESC
        `,
        params
    );

    const byClientProtocolRows = await db.all(
        `
        SELECT
          COALESCE(e.clientProtocol, 'unknown') as name,
          SUM(COALESCE(e.tokensTotal, 0)) as tokens,
          SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
          COUNT(*) as requests
        FROM stats_events e
        ${whereSql}
        GROUP BY name
        ORDER BY requests DESC
        `,
        params
    );

    const byStreamTypeRows = await db.all(
        `
        SELECT
          CASE WHEN e.isStream = 1 THEN 'stream' WHEN e.isStream = 0 THEN 'non-stream' ELSE 'unknown' END as name,
          SUM(COALESCE(e.tokensTotal, 0)) as tokens,
          SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
          SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
          COUNT(*) as requests
        FROM stats_events e
        ${whereSql}
        GROUP BY name
        ORDER BY requests DESC
        `,
        params
    );

    const byErrorCategoryRows = await db.all(
        `
        SELECT
          CASE
            WHEN e.errorMessage LIKE '%timeout%' OR e.errorMessage LIKE '%ETIMEDOUT%' OR e.errorMessage LIKE '%Chunk timeout%' THEN 'timeout'
            WHEN e.errorMessage LIKE '%Invalid API Key%' OR e.errorMessage LIKE '%Unauthorized%' THEN 'auth'
            WHEN e.errorMessage LIKE '%ECONNREFUSED%' OR e.errorMessage LIKE '%ENOTFOUND%' OR e.errorMessage LIKE '%EAI_AGAIN%' OR e.errorMessage LIKE '%socket hang up%' THEN 'network'
            WHEN e.streamBroken = 1 THEN 'stream_broken'
            WHEN e.upstreamStatus >= 400 AND e.upstreamStatus < 500 THEN 'upstream_4xx'
            WHEN e.upstreamStatus >= 500 THEN 'upstream_5xx'
            ELSE 'other'
          END as name,
          COUNT(*) as requests,
          COALESCE(SUM(e.tokensTotal), 0) as tokens
        FROM stats_events e
        ${whereSql} ${whereSql ? 'AND' : 'WHERE'} e.status = 'error'
        GROUP BY name
        ORDER BY requests DESC
        `,
        params
    );

    const PERCENTILE_LIMIT = 100000;
    let latencyPercentiles = null;
    let ttfbPercentiles = null;

    const latencyCountRow = await db.get(
        `SELECT COUNT(*) as cnt FROM stats_events e ${whereSql ? whereSql + ' AND e.latencyMs IS NOT NULL' : 'WHERE e.latencyMs IS NOT NULL'}`,
        params
    );
    if (latencyCountRow?.cnt > 0 && latencyCountRow.cnt <= PERCENTILE_LIMIT) {
        const pWhere = whereSql ? whereSql + ' AND e.latencyMs IS NOT NULL' : 'WHERE e.latencyMs IS NOT NULL';
        const values = await db.all(
            `SELECT e.latencyMs FROM stats_events e ${pWhere} ORDER BY e.latencyMs`,
            params
        );
        if (values.length > 0) {
            const arr = values.map(r => r.latencyMs);
            const p = (arr, pct) => {
                const idx = (arr.length - 1) * pct / 100;
                const lo = Math.floor(idx);
                const hi = Math.ceil(idx);
                if (lo === hi) return arr[lo];
                return Math.round(arr[lo] + (arr[hi] - arr[lo]) * (idx - lo));
            };
            latencyPercentiles = { p50: p(arr, 50), p90: p(arr, 90), p99: p(arr, 99) };
        }
    }

    const ttfbCountRow = await db.get(
        `SELECT COUNT(*) as cnt FROM stats_events e ${whereSql ? whereSql + ' AND e.isStream = 1 AND e.ttfbMs IS NOT NULL' : 'WHERE e.isStream = 1 AND e.ttfbMs IS NOT NULL'}`,
        params
    );
    if (ttfbCountRow?.cnt > 0 && ttfbCountRow.cnt <= PERCENTILE_LIMIT) {
        const tWhere = whereSql ? whereSql + ' AND e.isStream = 1 AND e.ttfbMs IS NOT NULL' : 'WHERE e.isStream = 1 AND e.ttfbMs IS NOT NULL';
        const values = await db.all(
            `SELECT e.ttfbMs FROM stats_events e ${tWhere} ORDER BY e.ttfbMs`,
            params
        );
        if (values.length > 0) {
            const arr = values.map(r => r.ttfbMs);
            const p = (arr, pct) => {
                const idx = (arr.length - 1) * pct / 100;
                const lo = Math.floor(idx);
                const hi = Math.ceil(idx);
                if (lo === hi) return arr[lo];
                return Math.round(arr[lo] + (arr[hi] - arr[lo]) * (idx - lo));
            };
            ttfbPercentiles = { p50: p(arr, 50), p90: p(arr, 90), p99: p(arr, 99) };
        }
    }

    const topSlowRows = await db.all(
        `
        SELECT
          e.id,
          e.requestAt,
          e.latencyMs,
          e.status,
          e.requestedModel,
          e.actualModel,
          COALESCE(p.name, 'unknown') as providerName,
          COALESCE(ck.name, 'unknown') as appName
        FROM stats_events e
        LEFT JOIN providers p ON e.providerId = p.id
        LEFT JOIN client_keys ck ON e.appId = ck.id
        ${whereSql} ${whereSql ? 'AND' : 'WHERE'} e.latencyMs IS NOT NULL
        ORDER BY e.latencyMs DESC
        LIMIT 10
        `,
        params
    );

    const topErrorRows = await db.all(
        `
        SELECT
          e.id,
          e.requestAt,
          e.status,
          e.errorMessage,
          e.requestedModel,
          e.actualModel,
          COALESCE(p.name, 'unknown') as providerName,
          COALESCE(ck.name, 'unknown') as appName
        FROM stats_events e
        LEFT JOIN providers p ON e.providerId = p.id
        LEFT JOIN client_keys ck ON e.appId = ck.id
        ${whereSql} ${whereSql ? 'AND' : 'WHERE'} e.status = 'error'
        ORDER BY e.requestAt DESC
        LIMIT 10
        `,
        params
    );

    const sc = summaryRow?.streamCount || 0;
    const brk = summaryRow?.streamBrokenCount || 0;
    res.json({
        range: normalizedRange,
        summary: {
            requestCount: summaryRow?.requestCount || 0,
            errorCount: summaryRow?.errorCount || 0,
            tokensTotal: summaryRow?.tokensTotal || 0,
            tokensInTotal: summaryRow?.tokensInTotal || 0,
            tokensOutTotal: summaryRow?.tokensOutTotal || 0,
            avgLatencyMs: summaryRow?.avgLatencyMs ?? null,
            activeDays: summaryRow?.activeDays || 0,
            streamCount: sc,
            nonStreamCount: summaryRow?.nonStreamCount || 0,
            ttfbAvgMs: summaryRow?.ttfbAvgMs ?? null,
            responseBytesTotal: summaryRow?.responseBytesTotal || 0,
            streamBrokenCount: brk,
            streamBrokenRate: sc > 0 ? Math.round(brk / sc * 10000) / 10000 : 0
        },
        latencyPercentiles,
        ttfbPercentiles,
        heatmap: heatmapRows.map(r => [r.day, r.value]),
        heatmapYear: heatmapYearRows.map(r => [r.day, r.value]),
        heatmapYearRange: [formatLocalDay(yearFrom), formatLocalDay(yearTo)],
        timeseries: {
            days: timeseriesRows.map(r => r.day),
            requests: timeseriesRows.map(r => r.requests),
            errors: timeseriesRows.map(r => r.errors),
            tokensTotal: timeseriesRows.map(r => r.tokensTotal),
            tokensIn: timeseriesRows.map(r => r.tokensIn),
            tokensOut: timeseriesRows.map(r => r.tokensOut),
            avgLatencyMs: timeseriesRows.map(r => r.avgLatencyMs),
            ttfbAvgMs: timeseriesRows.map(r => r.ttfbAvgMs),
            errorRate: timeseriesRows.map(r => r.requests > 0 ? Math.round(r.errors / r.requests * 10000) / 10000 : 0)
        },
        distributions: {
            byModel: byModelRows,
            byProvider: byProviderRows,
            byApp: byAppRows,
            byStatus: byStatusRows,
            byClientProtocol: byClientProtocolRows,
            byStreamType: byStreamTypeRows,
            byErrorCategory: byErrorCategoryRows
        },
        top: {
            slow: topSlowRows,
            errors: topErrorRows
        }
    });
});

// Proxy Endpoint (Flexible routing starting with /proxy)
app.post(['/proxy', /^\/proxy\/.*/], async (req, res) => {
    // Detect client's expected format
    const isClientOpenAI = isClientProtocolOpenAI(req.url);
    const isClientAnthropic = isClientProtocolAnthropic(req.url);

    // Authenticate client key
    const requestAt = new Date().toISOString();
    const clientUserAgent = req.headers['user-agent'] ? String(req.headers['user-agent']) : null;
    const clientApp = detectClientApp(req.headers);
    const clientIp = getClientIp(req);
    const authHeader = req.headers['authorization']?.split(' ')[1] || req.headers['x-api-key'];
    if (!authHeader) {
        const responseAt = new Date().toISOString();
        const r = await db.run(
            `INSERT INTO conversation_logs (model, status, responseBody, requestAt, responseAt, clientStatus, clientUserAgent, clientIp, httpMethod, requestPath, clientApp) VALUES (?, 'error', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['unknown', '{"error":"Missing API Key"}', requestAt, responseAt, 401, clientUserAgent, clientIp, req.method, req.url, clientApp]
        );
        getNotifier()?.handleRequestCompleted(r.lastID);
        return res.status(401).json({ error: 'Missing API Key' });
    }

    const clientKeyData = await db.get('SELECT * FROM client_keys WHERE key = ?', [authHeader]);
    if (!clientKeyData) {
        const responseAt = new Date().toISOString();
        const r = await db.run(
            `INSERT INTO conversation_logs (model, status, responseBody, requestAt, responseAt, clientStatus, clientUserAgent, clientIp, httpMethod, requestPath, clientApp) VALUES (?, 'error', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['unknown', '{"error":"Invalid API Key"}', requestAt, responseAt, 403, clientUserAgent, clientIp, req.method, req.url, clientApp]
        );
        getNotifier()?.handleRequestCompleted(r.lastID);
        return res.status(403).json({ error: 'Invalid API Key' });
    }
    if (!clientKeyData.enabled) {
        const responseAt = new Date().toISOString();
        const r = await db.run(
            `INSERT INTO conversation_logs (model, status, responseBody, requestAt, responseAt, clientStatus, clientUserAgent, clientIp, httpMethod, requestPath, clientApp, clientKeyId) VALUES (?, 'error', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['unknown', '{"error":"API Key is disabled"}', requestAt, responseAt, 403, clientUserAgent, clientIp, req.method, req.url, clientApp, clientKeyData.id]
        );
        getNotifier()?.handleRequestCompleted(r.lastID);
        return res.status(403).json({ error: 'API Key is disabled' });
    }

    getNotifier()?.handleRequestStarted(clientKeyData.id);

    const upstreamTimeoutMs = (await getUpstreamTimeoutSeconds()) * 1000;

    const { model, messages, stream } = req.body;

    let provider;
    let actualModel = model;

    // ---- Slug-based provider routing: "slug/model-name" ----
    let slugResolved = false;
    if (!isMagicProxyModel(model) && model && model.includes('/')) {
        const idx = model.indexOf('/');
        const slug = model.substring(0, idx).trim();
        const restModel = model.substring(idx + 1).trim();
        if (slug && restModel) {
            const hinted = await db.get('SELECT * FROM providers WHERE slug = ? AND deletedAt IS NULL', [slug]);
            if (!hinted) {
                return res.status(400).json({
                    error: `Model '${model}' not found. Use 'llmpylon' or a model name formatted as 'slug/model-name'.`
                });
            }
            provider = hinted;
            actualModel = restModel;
            slugResolved = true;
            console.log(`[Proxy] Slug-routed to provider: ${provider.name}, model: ${actualModel}`);
        }
    }

    // Reject non-llmpylon models that aren't valid slug/model-name
    if (!isMagicProxyModel(model) && !slugResolved) {
        return res.status(400).json({
            error: `Model '${model}' not found. Use 'llmpylon' or a model name formatted as 'slug/model-name'.`
        });
    }

    // 1. Get Provider (App-specific or Global Default) — only if not slug-resolved
    if (!slugResolved) {
        if (clientKeyData.providerId) {
            provider = await db.get('SELECT * FROM providers WHERE id = ?', [clientKeyData.providerId]);
            if (provider) console.log(`[Proxy] Using App-specific provider: ${provider.name}`);
        }

        if (!provider) {
            provider = await db.get('SELECT * FROM providers WHERE active = 1');
            if (provider) console.log(`[Proxy] Using Global Default provider: ${provider.name}`);
        }
    }

    if (!provider) {
        return res.status(500).json({ error: 'No active provider configured' });
    }

    // Load API keys and select one
    const apiKeyRows = await db.all('SELECT * FROM provider_api_keys WHERE providerId = ? ORDER BY position ASC, id ASC', [provider.id]);
    const selectedKey = selectKey(apiKeyRows, clientKeyData.id, provider.keyStrategy || 'sticky');
    if (!selectedKey) {
        return res.status(500).json({ error: `Provider '${provider.name}' has no API Key configured.` });
    }

    // Model resolution — only for non-slug-resolved (llmpylon) path
    if (!slugResolved) {
        actualModel = model;
        if (!isMagicProxyModel(model)) {
            const rules = await db.all('SELECT id, pattern, targetModel, priority FROM model_rules WHERE enabled = 1 ORDER BY priority DESC, id ASC');
            const ruleResult = applyModelRules(model, rules);
            if (ruleResult.matched) {
                actualModel = ruleResult.actualModel;
                console.log(`[Proxy] Model Rule matched: '${ruleResult.rule.pattern}' -> '${ruleResult.rule.targetModel}' (requested='${model}')`);
            }
        } else {
        let managedModelName = null;

        if (clientKeyData.managedModelId) {
            const mm = await db.get('SELECT name FROM managed_models WHERE id = ?', [clientKeyData.managedModelId]);
            if (mm) {
                managedModelName = mm.name;
                console.log(`[Proxy] Model '${MAGIC_PROXY_MODEL_LOWER}' replaced with App-specific model: ${managedModelName}`);
            }
        }

        if (!managedModelName) {
            if (provider.defaultModelId) {
                const mm = await db.get('SELECT name FROM managed_models WHERE id = ?', [provider.defaultModelId]);
                if (mm) {
                    managedModelName = mm.name;
                    console.log(`[Proxy] Model '${MAGIC_PROXY_MODEL_LOWER}' replaced with Provider Default model: ${managedModelName}`);
                }
            }
            if (!managedModelName) {
                const mm = await db.get('SELECT name FROM managed_models WHERE active = 1');
                if (mm) {
                    managedModelName = mm.name;
                    console.log(`[Proxy] Model '${MAGIC_PROXY_MODEL_LOWER}' replaced with Legacy Global Default model: ${managedModelName}`);
                }
            }
        }

        if (managedModelName) {
            actualModel = managedModelName;
        } else {
            console.warn(`[Proxy] Model '${MAGIC_PROXY_MODEL_LOWER}' requested but no managed model is configured. Using client model string as-is.`);
        }
    }
    }

    console.log(`[Proxy] Final Route: Provider=${provider.name} (${provider.type}), Model=${actualModel}`);
    const mask = (key) => key ? `${key.substring(0, 6)}...${key.substring(key.length - 4)}` : 'null';
    console.log(`[Proxy] Client Key: ${mask(authHeader)}`);
    console.log(`[Proxy] Provider Key: ${mask(selectedKey.apiKey)} (${apiKeyRows.length > 1 ? apiKeyRows.length + ' keys, ' + (provider.keyStrategy || 'sticky') : 'single key'})`);

    // Extract path suffix after /proxy (no query string — easier endpoint aggregation)
    let pathSuffix = req.url.substring('/proxy'.length) || '/';
    const qIdx = pathSuffix.indexOf('?');
    if (qIdx >= 0) pathSuffix = pathSuffix.slice(0, qIdx);
    pathSuffix = pathSuffix || '/';
    if (!pathSuffix.startsWith('/')) pathSuffix = `/${pathSuffix}`;

    // Create log entry
    const clientUrl = req.url;
    const httpMethod = req.method;
    const requestPath = pathSuffix;
    const isStreamFlag = stream ? 1 : 0;
    const requestBodySerialized = JSON.stringify(req.body);
    const requestBytes = Buffer.byteLength(requestBodySerialized, 'utf8');

    // Record client request headers (mask sensitive values)
    const clientHeadersForLog = { ...req.headers };
    if (clientHeadersForLog['authorization']) {
        const auth = clientHeadersForLog['authorization'];
        clientHeadersForLog['authorization'] = auth.length > 10 ? `${auth.substring(0, 10)}...` : auth;
    }
    if (clientHeadersForLog['x-api-key']) {
        clientHeadersForLog['x-api-key'] = '***masked***';
    }
    const clientRequestHeaders = JSON.stringify(clientHeadersForLog);

    const clientProtocolStr = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : null;
    const logResult = await db.run(
        `INSERT INTO conversation_logs (
            providerId, clientKeyId, model, actualModel, requestBody, status, requestAt, clientUrl,
            clientUserAgent, clientIp, httpMethod, requestPath, isStream, requestBytes, clientRequestHeaders, clientApp, clientProtocol
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            provider.id,
            clientKeyData.id,
            model || 'unknown',
            actualModel,
            requestBodySerialized,
            'waiting',
            requestAt,
            clientUrl,
            clientUserAgent,
            clientIp,
            httpMethod,
            requestPath,
            isStreamFlag,
            requestBytes,
            clientRequestHeaders,
            clientApp,
            clientProtocolStr
        ]
        );
    const logId = logResult.lastID;

    // Notify frontend: waiting for response
    io.to('admins').emit('log_update', {
        id: logId,
        status: 'waiting',
        providerName: provider.name,
        providerType: provider.type,
        clientKeyId: clientKeyData.id,
        clientKeyName: clientKeyData.name,
        requestAt,
        clientUrl,
        actualModel,
        clientUserAgent,
        clientApp,
        clientIp,
        httpMethod,
        requestPath,
        isStream: isStreamFlag,
        requestBytes,
        clientProtocol: clientProtocolStr
    });

    // Resolve endpoint & conversion
    const clientProtocol = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : null;
    let effectiveBaseUrl = provider.baseUrl;
    let effectiveUrlProtocol = provider.type; // protocol for URL construction
    let needsResponseConversion = false;
    if (clientProtocol) {
        const endpoint = await db.get(
            'SELECT * FROM provider_endpoints WHERE providerId = ? AND protocol = ?',
            [provider.id, clientProtocol]
        );
        if (endpoint) {
            effectiveBaseUrl = endpoint.baseUrl;
            effectiveUrlProtocol = endpoint.protocol;
            console.log(`[Proxy] Matched endpoint for ${clientProtocol}: ${effectiveBaseUrl}`);
        } else {
            const primaryEndpoint = await db.get(
                'SELECT * FROM provider_endpoints WHERE providerId = ? AND protocol = ?',
                [provider.id, provider.type]
            );
            if (primaryEndpoint) {
                effectiveBaseUrl = primaryEndpoint.baseUrl;
            }
            needsResponseConversion = true;
            console.log(`[Proxy] No endpoint for ${clientProtocol}, will convert to ${provider.type} via ${effectiveBaseUrl}`);
        }
    }

    // Save protocol conversion info to log
    if (clientProtocolStr) {
        await db.run('UPDATE conversation_logs SET needsConversion = ? WHERE id = ?', [needsResponseConversion ? 1 : 0, logId]);
    }

    let targetUrl = '';
    if (stream) {
        let streamBytesTotal = 0;
        let proxyUserAgent = null;
        const requestAtMs = Date.now();
        try {
            // --- Build target body & headers (same for all retry attempts) ---
            let targetBody = { ...req.body, model: actualModel };
            let upstreamHeaders = {};

            if (provider.type === 'openai') {
                if (needsResponseConversion) {
                const converted = convertAnthropicMessagesToOpenAI(req.body.messages || []);
                validateOpenAIMessageOrder(converted.messages, '[Proxy NS Anthropic→OpenAI]');
                    validateOpenAIMessageOrder(converted.messages, '[Proxy S Anth→OpenAI]');
                    targetBody = {
                        model: actualModel,
                        messages: converted.messages,
                        max_tokens: req.body.max_tokens || 4096,
                        stream: true
                    };
                    if (converted.system) targetBody.system = converted.system;
                    const tools = convertAnthropicToolsToOpenAI(req.body.tools);
                    if (tools) targetBody.tools = tools;
                    if (req.body.tool_choice) targetBody.tool_choice = convertAnthropicToolChoiceToOpenAI(req.body.tool_choice);
                }
                targetUrl = buildTargetUrl(effectiveBaseUrl, pathSuffix, effectiveUrlProtocol, needsResponseConversion);
                upstreamHeaders = await buildUpstreamHeaders(req.headers, selectedKey.apiKey, true, effectiveUrlProtocol === 'anthropic');
                if (targetBody.stream) {
                    targetBody.stream_options = targetBody.stream_options || { include_usage: true };
                }
            } else if (provider.type === 'anthropic') {
                if (needsResponseConversion) {
                    const converted = convertOpenAIMessagesToAnthropic(req.body.messages || []);
                    targetBody = {
                        model: actualModel,
                        messages: converted.messages,
                        max_tokens: req.body.max_tokens || 4096,
                        stream: true
                    };
                    if (converted.system) targetBody.system = converted.system;
                    const tools = convertOpenAIToolsToAnthropic(req.body.tools);
                    if (tools) targetBody.tools = tools;
                    if (req.body.tool_choice) targetBody.tool_choice = convertOpenAIToolChoiceToAnthropic(req.body.tool_choice);
                }
                targetUrl = buildTargetUrl(effectiveBaseUrl, pathSuffix, effectiveUrlProtocol, needsResponseConversion);
                upstreamHeaders = await buildUpstreamHeaders(req.headers, selectedKey.apiKey, true, effectiveUrlProtocol === 'anthropic');
            } else {
                const msg = `不支持的厂商类型: ${provider.type}`;
                const responseAt = new Date().toISOString();
                const latencyMs = new Date(responseAt) - new Date(requestAt);
                const rb = Buffer.byteLength(msg, 'utf8');
                await db.run(
                    `UPDATE conversation_logs SET responseBody = ?, status = ?, responseAt = ?, targetUrl = ?, proxyUserAgent = ?, latencyMs = ?, upstreamStatus = ?, clientStatus = ?, responseBytes = ?, streamBroken = ?, tokensIn = ?, tokensOut = ?, tokensTotal = ?, disconnectReason = ? WHERE id = ?`,
                    [msg, 'error', responseAt, targetUrl, null, Number.isFinite(latencyMs) ? Math.round(latencyMs) : null, null, 400, rb, 0, 0, 0, 0, 'unsupported_type', logId]
                );
                io.to('admins').emit('log_update', {
                    id: logId,
                    status: 'error',
                    responseBody: msg,
                    responseAt,
                    targetUrl,
                    latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
                    clientStatus: 400,
                    responseBytes: rb,
                    streamBroken: 0,
                    tokensIn: 0,
                    tokensOut: 0,
                    tokensTotal: 0
                });
                getNotifier()?.handleRequestCompleted(logId);
                return res.status(400).json({ error: msg });
            }

            if (req.headers['user-agent']) {
                upstreamHeaders['User-Agent'] = req.headers['user-agent'];
            }

            proxyUserAgent = pickOutgoingUserAgent(upstreamHeaders);

            // --- Log proxy request headers (once, outside retry loop) ---
            const proxyHeadersForLog = { ...upstreamHeaders };
            if (proxyHeadersForLog['authorization']) {
                const auth = proxyHeadersForLog['authorization'];
                proxyHeadersForLog['authorization'] = auth.length > 10 ? `${auth.substring(0, 10)}...` : auth;
            }
            if (proxyHeadersForLog['x-api-key']) {
                proxyHeadersForLog['x-api-key'] = '***masked***';
            }
            await db.run('UPDATE conversation_logs SET proxyRequestHeaders = ? WHERE id = ?', [JSON.stringify(proxyHeadersForLog), logId]);
            await db.run('UPDATE conversation_logs SET proxyRequestBody = ? WHERE id = ?', [JSON.stringify(targetBody), logId]);

            // --- Streaming settings ---
            const chunkTimeoutMs = (await getStreamChunkTimeoutSeconds()) * 1000;
            const retryConfig = await getStreamRetryConfig();
            const maxAttempts = retryConfig.enabled ? 1 + retryConfig.maxRetries : 1;

            // --- Client disconnect tracking (persists across retries) ---
            let clientDisconnected = false;
            const onClientClose = () => {
                if (!res.writableEnded) {
                    clientDisconnected = true;
                }
            };
            res.on('close', onClientClose);

            try {
                let finalUpstream = null;
                let finalStatus = 'error';
                let finalResponseBody = '';
                let finalResponseAt = null;
                let finalUsage = { tokensIn: 0, tokensOut: 0, tokensTotal: 0 };
                let finalDisconnectReason = 'unknown';
                let sentBytesToClient = false;
                let lastError = null;
                let chunkCount = 0;
                let firstChunkAt = null;
                let rawResponseData = '';
                let retryCount = 0;

                for (let attempt = 0; attempt < maxAttempts; attempt++) {
                    retryCount = attempt;
                    if (clientDisconnected) {
                        finalDisconnectReason = 'client_disconnect';
                        break;
                    }

                    // Reset per-attempt state
                    streamBytesTotal = 0;
                    chunkCount = 0;
                    firstChunkAt = null;
                    rawResponseData = '';
                    let streamCompleted = false;
                    let chunkTimeoutTimer = null;
                    const sseConvertState = {};
                    let responseData = '';
                    let pendingChunkForLog = '';
                    let lastEmitTs = 0;

                    const emitPendingChunk = () => {
                        if (!pendingChunkForLog) return;
                        io.to('admins').emit('log_update', {
                            id: logId,
                            status: 'waiting',
                            targetUrl,
                            appendResponseChunk: true,
                            streamChunk: pendingChunkForLog
                        });
                        pendingChunkForLog = '';
                        lastEmitTs = Date.now();
                    };

                    try {
                        const upstream = await axiosInstance.post(targetUrl, targetBody, {
                            headers: upstreamHeaders,
                            responseType: 'stream',
                            validateStatus: () => true,
                            timeout: upstreamTimeoutMs
                        });

                        finalUpstream = upstream;

                        // --- Check for retryable status before reading body ---
                        if (!sentBytesToClient && STREAM_RETRYABLE_STATUS.has(upstream.status) && attempt < maxAttempts - 1) {
                            const retryDelay = Math.pow(2, attempt) * 1000;
                            console.log(`[Proxy] Stream retry: upstream status ${upstream.status}, attempt ${attempt + 1}/${maxAttempts}, waiting ${retryDelay}ms`);
                            // Consume the stream to free the connection
                            upstream.data.destroy();
                            await new Promise(r => setTimeout(r, retryDelay));
                            continue;
                        }

                        // --- Set response status & headers (only on first successful attempt) ---
                        if (!res.headersSent) {
                            res.status(upstream.status);
                            const passHeaders = [
                                'content-type',
                                'cache-control',
                                'connection',
                                'transfer-encoding',
                                'x-request-id',
                                'anthropic-request-id'
                            ];
                            for (const h of passHeaders) {
                                if (upstream.headers[h]) {
                                    res.setHeader(h, upstream.headers[h]);
                                }
                            }
                            res.setHeader('X-Accel-Buffering', 'no');
                            if (!res.getHeader('Cache-Control')) {
                                res.setHeader('Cache-Control', 'no-cache, no-transform');
                            }
                            res.flushHeaders();
                            if (req.socket && typeof req.socket.setNoDelay === 'function') {
                                req.socket.setNoDelay(true);
                            }
                        }

                        const sseBuffer = { data: '' };

                        // --- Write buffer for batching SSE writes ---
                        let writeBuffer = '';
                        let writeBufferTimer = null;
                        const WRITE_BUFFER_SIZE = 4096;
                        const flushWriteBuffer = () => {
                            if (writeBufferTimer) {
                                clearTimeout(writeBufferTimer);
                                writeBufferTimer = null;
                            }
                            if (!writeBuffer) return;
                            const data = writeBuffer;
                            writeBuffer = '';
                            streamBytesTotal += Buffer.byteLength(data, 'utf8');
                            responseData += data;
                            pendingChunkForLog += data;
                            sentBytesToClient = true;
                            res.write(data);
                            if (Date.now() - lastEmitTs > 180) emitPendingChunk();
                        };
                        const bufferWrite = (text) => {
                            writeBuffer += text;
                            if (writeBuffer.length >= WRITE_BUFFER_SIZE) {
                                flushWriteBuffer();
                            }
                        };

                        // --- Chunk timeout detector ---
                        let lastChunkAt = Date.now();
                        chunkTimeoutTimer = null;
                        if (chunkTimeoutMs > 0) {
                            chunkTimeoutTimer = setInterval(() => {
                                if (Date.now() - lastChunkAt > chunkTimeoutMs) {
                                    console.warn(`[Proxy] Stream chunk timeout (${chunkTimeoutMs}ms) for log ${logId}`);
                                    upstream.data.destroy(new Error('Chunk timeout'));
                                }
                            }, 10000);
                        }

                        await new Promise((resolve, reject) => {
                            const src = upstream.data;
                            let ended = false;

                            src.on('data', (chunk) => {
                                if (clientDisconnected) {
                                    src.destroy(new Error('Client disconnected'));
                                    return;
                                }

                                lastChunkAt = Date.now();
                                chunkCount++;

                                // --- TTFB: record first chunk arrival ---
                                if (!firstChunkAt) {
                                    firstChunkAt = Date.now();
                                }

                                let text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);

                                if (needsResponseConversion) {
                                    rawResponseData += text;
                                    sseBuffer.data += text;
                                    const parts = sseBuffer.data.split('\n\n');
                                    sseBuffer.data = parts.pop() || '';
                                    let converted = '';
                                    for (const part of parts) {
                                        const trimmed = part.trim();
                                        if (!trimmed) continue;
                                        if (provider.type === 'openai') {
                                            converted += convertOpenAIStreamToAnthropic(trimmed + '\n\n', sseConvertState);
                                        } else if (provider.type === 'anthropic') {
                                            converted += convertAnthropicStreamToOpenAI(trimmed + '\n\n', sseConvertState);
                                        }
                                    }
                                    if (!converted) return;
                                    text = converted;

                                    // --- Check for stream completion in converted output ---
                                    if (text.includes('data: [DONE]') || text.includes('"message_stop"')) {
                                        streamCompleted = true;
                                    }
                                } else {
                                    // --- Native protocol: detect completion markers ---
                                    if (effectiveUrlProtocol === 'openai' && text.includes('data: [DONE]')) {
                                        streamCompleted = true;
                                    } else if (effectiveUrlProtocol === 'anthropic' && text.includes('event: message_stop')) {
                                        streamCompleted = true;
                                    }
                                }

                                bufferWrite(text);
                                if (text.includes('"message_stop"') || text.includes('"content_block_stop"') || text.includes('"message_delta"') || text.includes('data: [DONE]') || text.includes('"content_block_start"')) {
                                    flushWriteBuffer();
                                }
                            });

                            src.on('end', () => {
                                ended = true;
                                if (needsResponseConversion && sseBuffer.data.trim()) {
                                    const flushed = provider.type === 'openai'
                                        ? convertOpenAIStreamToAnthropic(sseBuffer.data.trim() + '\n\n', sseConvertState)
                                        : convertAnthropicStreamToOpenAI(sseBuffer.data.trim() + '\n\n', sseConvertState);
                                    if (flushed) {
                                        bufferWrite(flushed);
                                        if (flushed.includes('data: [DONE]') || flushed.includes('"message_stop"')) {
                                            streamCompleted = true;
                                        }
                                    }
                                    sseBuffer.data = '';
                                }
                                flushWriteBuffer();
                                emitPendingChunk();
                                resolve();
                            });

                            src.on('error', (err) => {
                                if (ended) return;
                                flushWriteBuffer();
                                reject(err);
                            });

                            if (clientDisconnected) {
                                src.destroy(new Error('Client disconnected'));
                            }
                        });

                        // --- Clean up chunk timeout timer ---
                        if (chunkTimeoutTimer) {
                            clearInterval(chunkTimeoutTimer);
                            chunkTimeoutTimer = null;
                        }

                        if (!res.writableEnded) {
                            res.end();
                        }

                        // --- Determine disconnect reason ---
                        if (clientDisconnected) {
                            finalDisconnectReason = 'client_disconnect';
                        } else if (!streamCompleted && upstream.status >= 200 && upstream.status < 300) {
                            finalDisconnectReason = 'incomplete';
                        } else {
                            finalDisconnectReason = 'normal';
                        }

                        // --- Stream integrity check: mark incomplete streams as broken ---
                        const httpOk = upstream.status >= 200 && upstream.status < 300;
                        if (httpOk && !streamCompleted) {
                            finalStatus = 'error';
                            console.warn(`[Proxy] Incomplete stream (no termination event) for log ${logId}, provider=${provider.name}`);
                        } else {
                            finalStatus = httpOk ? 'completed' : 'error';
                        }

                        finalResponseBody = responseData;
                        finalResponseAt = new Date().toISOString();
                        finalUsage = mergeUsageMax(extractUsage(responseData), extractUsage(rawResponseData));

                        if (finalStatus === 'error') {
                            console.error(`[Proxy] Upstream error ${upstream.status} for ${targetUrl}: ${(responseData || '(empty)').substring(0, 2000)}`);
                        }

                        break; // Success (or non-retryable result), exit retry loop

                    } catch (streamErr) {
                        // --- Clean up chunk timeout timer on error ---
                        if (chunkTimeoutTimer) {
                            clearInterval(chunkTimeoutTimer);
                        }

                        lastError = streamErr;

                        // --- Determine error type ---
                        const isChunkTimeout = streamErr.message === 'Chunk timeout';
                        const isClientDisconnect = clientDisconnected || streamErr.message === 'Client disconnected';

                        if (isClientDisconnect) {
                            finalDisconnectReason = 'client_disconnect';
                            finalResponseBody = responseData;
                            finalResponseAt = new Date().toISOString();
                        finalUsage = mergeUsageMax(extractUsage(responseData), extractUsage(rawResponseData));
                            if (streamCompleted && finalUpstream && finalUpstream.status >= 200 && finalUpstream.status < 300) {
                                finalStatus = 'completed';
                            }
                            console.warn(`[Proxy] Client disconnected (log ${logId}): sent=${streamBytesTotal}bytes, chunks=${chunkCount}, completed=${streamCompleted}, lastSSE_len=${(responseData || '').length}, socketAlive=${req.socket ? !req.socket.destroyed : 'N/A'}, ua=${clientUserAgent || '?'}`);
                            break; // Don't retry on client disconnect
                        }

                        if (isChunkTimeout) {
                            finalDisconnectReason = 'chunk_timeout';
                            break; // Don't retry on chunk timeout
                        }

                        // --- Retryable? Only if no bytes sent to client yet ---
                        if (!sentBytesToClient && finalUpstream && STREAM_RETRYABLE_STATUS.has(finalUpstream.status) && attempt < maxAttempts - 1) {
                            const retryDelay = Math.pow(2, attempt) * 1000;
                            console.log(`[Proxy] Stream retry on error, attempt ${attempt + 1}/${maxAttempts}, waiting ${retryDelay}ms: ${streamErr.message}`);
                            await new Promise(r => setTimeout(r, retryDelay));
                            continue;
                        }

                        // --- Non-retryable error ---
                        finalDisconnectReason = 'upstream_error';
                        finalResponseAt = new Date().toISOString();
                        finalResponseBody = streamErr.message || 'Streaming proxy failed';
                        const upstreamStatus = streamErr.response?.status ?? (finalUpstream?.status ?? null);
                        const clientStatus = res.headersSent ? (res.statusCode || streamErr.response?.status || 500) : (streamErr.response?.status || 500);
                        finalUsage = extractUsage(streamErr.response?.data);
                        const errLatencyMs = new Date(finalResponseAt) - new Date(requestAt);

                        await db.run(
                            `UPDATE conversation_logs SET responseBody = ?, status = ?, responseAt = ?, targetUrl = ?, proxyUserAgent = ?, latencyMs = ?, upstreamStatus = ?, clientStatus = ?, responseBytes = ?, streamBroken = ?, tokensIn = ?, tokensOut = ?, tokensTotal = ?, ttfbMs = ?, chunkCount = ?, streamDurationMs = ?, disconnectReason = ? WHERE id = ?`,
                            [
                                finalResponseBody, 'error', finalResponseAt, targetUrl || streamErr.config?.url, proxyUserAgent,
                                Number.isFinite(errLatencyMs) ? Math.round(errLatencyMs) : null, upstreamStatus, clientStatus,
                                streamBytesTotal, 1, finalUsage.tokensIn, finalUsage.tokensOut, finalUsage.tokensTotal,
                                firstChunkAt ? firstChunkAt - requestAtMs : null, chunkCount,
                                firstChunkAt ? new Date(finalResponseAt) - firstChunkAt : null, finalDisconnectReason, logId
                            ]
                        );
                        const clientProtocol = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : 'unknown';
                        const ttfb = firstChunkAt ? firstChunkAt - requestAtMs : null;
                        const streamDur = firstChunkAt ? Math.round(new Date(finalResponseAt) - firstChunkAt) : null;
                        await db.run(
                            `INSERT INTO stats_events (appId, providerId, requestedModel, actualModel, status, requestAt, responseAt, latencyMs, tokensIn, tokensOut, tokensTotal, errorMessage, isStream, ttfbMs, streamDurationMs, chunkCount, responseBytes, streamBroken, clientProtocol, retryCount, upstreamStatus, clientStatus)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
                            [clientKeyData.id, provider.id, model || 'unknown', actualModel || null, 'error', requestAt, finalResponseAt,
                             Number.isFinite(errLatencyMs) ? Math.round(errLatencyMs) : null, finalUsage.tokensIn, finalUsage.tokensOut, finalUsage.tokensTotal,
                             streamErr.message || 'Streaming proxy failed', ttfb, streamDur, chunkCount, streamBytesTotal, clientProtocol, attempt, upstreamStatus, clientStatus]
                        );
                        if (rawResponseData) {
                            await db.run('UPDATE conversation_logs SET proxyResponseBody = ? WHERE id = ?', [rawResponseData, logId]);
                        }
                        io.to('admins').emit('log_update', {
                            id: logId, status: 'error', responseBody: finalResponseBody, responseAt: finalResponseAt,
                            targetUrl: targetUrl || streamErr.config?.url, proxyUserAgent: proxyUserAgent,
                            latencyMs: Number.isFinite(errLatencyMs) ? Math.round(errLatencyMs) : null,
                            upstreamStatus, clientStatus, responseBytes: streamBytesTotal, streamBroken: 1,
                            tokensIn: finalUsage.tokensIn, tokensOut: finalUsage.tokensOut, tokensTotal: finalUsage.tokensTotal,
                            ttfbMs: firstChunkAt ? firstChunkAt - requestAtMs : null,
                            chunkCount, streamDurationMs: firstChunkAt ? new Date(finalResponseAt) - firstChunkAt : null,
                            disconnectReason: finalDisconnectReason
                        });
                        getNotifier()?.handleRequestCompleted(logId);
                        if (!res.headersSent) {
                            return res.status(streamErr.response?.status || 500).json(streamErr.response?.data || { error: finalResponseBody });
                        }
                        if (!res.writableEnded) res.end();
                        return;
                    }
                }

                // --- Write final log (success / incomplete / client disconnect) ---
                if (!finalResponseAt) finalResponseAt = new Date().toISOString();
                const finalLatencyMs = new Date(finalResponseAt) - new Date(requestAt);
                const finalClientStatus = finalUpstream ? finalUpstream.status : 0;
                const streamBroken = (finalStatus === 'error' || finalDisconnectReason === 'incomplete') ? 1 : 0;

                await db.run(
                    `UPDATE conversation_logs SET responseBody = ?, status = ?, responseAt = ?, targetUrl = ?, proxyUserAgent = ?, latencyMs = ?, upstreamStatus = ?, clientStatus = ?, responseBytes = ?, streamBroken = ?, tokensIn = ?, tokensOut = ?, tokensTotal = ?, ttfbMs = ?, chunkCount = ?, streamDurationMs = ?, disconnectReason = ? WHERE id = ?`,
                    [
                        finalResponseBody, finalStatus, finalResponseAt, targetUrl, proxyUserAgent,
                        Number.isFinite(finalLatencyMs) ? Math.round(finalLatencyMs) : null,
                        finalUpstream ? finalUpstream.status : null, finalClientStatus, streamBytesTotal,
                        streamBroken, finalUsage.tokensIn, finalUsage.tokensOut, finalUsage.tokensTotal,
                        firstChunkAt ? firstChunkAt - requestAtMs : null, chunkCount,
                        firstChunkAt && finalResponseAt ? new Date(finalResponseAt) - firstChunkAt : null,
                        finalDisconnectReason, logId
                    ]
                );

                const clientProtocol = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : 'unknown';
                const ttfb = firstChunkAt ? firstChunkAt - requestAtMs : null;
                const streamDur = firstChunkAt && finalResponseAt ? Math.round(new Date(finalResponseAt) - firstChunkAt) : null;
                await db.run(
                    `INSERT INTO stats_events (appId, providerId, requestedModel, actualModel, status, requestAt, responseAt, latencyMs, tokensIn, tokensOut, tokensTotal, errorMessage, isStream, ttfbMs, streamDurationMs, chunkCount, responseBytes, streamBroken, clientProtocol, retryCount, upstreamStatus, clientStatus)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        clientKeyData.id, provider.id, model || 'unknown', actualModel || null, finalStatus,
                        requestAt, finalResponseAt, Number.isFinite(finalLatencyMs) ? Math.round(finalLatencyMs) : null,
                        finalUsage.tokensIn, finalUsage.tokensOut, finalUsage.tokensTotal,
                        finalStatus === 'error' ? `disconnectReason=${finalDisconnectReason}` : null,
                        ttfb, streamDur, chunkCount, streamBytesTotal,
                        streamBroken, clientProtocol, retryCount,
                        finalUpstream ? finalUpstream.status : null, finalClientStatus
                    ]
                );

                if (rawResponseData) {
                    await db.run('UPDATE conversation_logs SET proxyResponseBody = ? WHERE id = ?', [rawResponseData, logId]);
                }

                io.to('admins').emit('log_update', {
                    id: logId, status: finalStatus, responseBody: finalResponseBody, responseAt: finalResponseAt,
                    targetUrl, proxyUserAgent,
                    latencyMs: Number.isFinite(finalLatencyMs) ? Math.round(finalLatencyMs) : null,
                    upstreamStatus: finalUpstream ? finalUpstream.status : null,
                    clientStatus: finalClientStatus, responseBytes: streamBytesTotal,
                    streamBroken, tokensIn: finalUsage.tokensIn, tokensOut: finalUsage.tokensOut, tokensTotal: finalUsage.tokensTotal,
                    ttfbMs: firstChunkAt ? firstChunkAt - requestAtMs : null,
                    chunkCount, streamDurationMs: firstChunkAt && finalResponseAt ? new Date(finalResponseAt) - firstChunkAt : null,
                    disconnectReason: finalDisconnectReason
                });
                getNotifier()?.handleRequestCompleted(logId);
                return;

            } finally {
                res.removeListener('close', onClientClose);
            }
        } catch (error) {
            const responseAt = new Date().toISOString();
            const errorBody = error?.message || 'Streaming proxy failed';
            const latencyMs = new Date(responseAt) - new Date(requestAt);
            const cfgUa = pickOutgoingUserAgent(error.config?.headers);
            const upstreamStatus = error.response?.status ?? null;
            const clientStatus = res.headersSent ? (res.statusCode || error.response?.status || 500) : (error.response?.status || 500);
            const usage = extractUsage(error.response?.data);
            await db.run(
                `UPDATE conversation_logs SET responseBody = ?, status = ?, responseAt = ?, targetUrl = ?, proxyUserAgent = ?, latencyMs = ?, upstreamStatus = ?, clientStatus = ?, responseBytes = ?, streamBroken = ?, tokensIn = ?, tokensOut = ?, tokensTotal = ?, disconnectReason = ? WHERE id = ?`,
                [
                    errorBody,
                    'error',
                    responseAt,
                    targetUrl || error.config?.url,
                    cfgUa,
                    Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
                    upstreamStatus,
                    clientStatus,
                    streamBytesTotal,
                    1,
                    usage.tokensIn,
                    usage.tokensOut,
                    usage.tokensTotal,
                    'upstream_error',
                    logId
                ]
            );
            const clientProtocol = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : 'unknown';
            await db.run(
                `INSERT INTO stats_events (appId, providerId, requestedModel, actualModel, status, requestAt, responseAt, latencyMs, tokensIn, tokensOut, tokensTotal, errorMessage, isStream, ttfbMs, streamDurationMs, chunkCount, responseBytes, streamBroken, clientProtocol, retryCount, upstreamStatus, clientStatus)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, 1, ?, 0, ?, ?)`,
                [
                    clientKeyData.id,
                    provider.id,
                    model || 'unknown',
                    actualModel || null,
                    'error',
                    requestAt,
                    responseAt,
                    Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
                    usage.tokensIn,
                    usage.tokensOut,
                    usage.tokensTotal,
                    error?.message || 'Streaming proxy failed',
                    streamBytesTotal,
                    clientProtocol,
                    upstreamStatus,
                    clientStatus
                ]
            );
            io.to('admins').emit('log_update', {
                id: logId,
                status: 'error',
                responseBody: errorBody,
                responseAt,
                targetUrl: targetUrl || error.config?.url,
                proxyUserAgent: cfgUa,
                latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
                upstreamStatus,
                clientStatus,
                responseBytes: streamBytesTotal,
                streamBroken: 1,
                tokensIn: usage.tokensIn,
                tokensOut: usage.tokensOut,
                tokensTotal: usage.tokensTotal
            });
            getNotifier()?.handleRequestCompleted(logId);
            if (!res.headersSent) {
                return res.status(error.response?.status || 500).json(error.response?.data || { error: errorBody });
            }
            if (!res.writableEnded) res.end();
            return;
        }
    }

    try {
        let response;
        let proxyUserAgent = null;
        if (provider.type === 'openai') {
            // Target is OpenAI
            let targetBody = { ...req.body, model: actualModel };

            // Request conversion logic
            if (needsResponseConversion) {
                const converted = convertAnthropicMessagesToOpenAI(req.body.messages || []);
                targetBody = {
                    model: actualModel,
                    messages: converted.messages,
                    max_tokens: req.body.max_tokens || 4096,
                };
                const tools = convertAnthropicToolsToOpenAI(req.body.tools);
                if (tools) targetBody.tools = tools;
                if (req.body.tool_choice) targetBody.tool_choice = convertAnthropicToolChoiceToOpenAI(req.body.tool_choice);
            }

            // Construct final URL
            targetUrl = buildTargetUrl(effectiveBaseUrl, pathSuffix, effectiveUrlProtocol, needsResponseConversion);

            console.log(`[Proxy] Forwarding to OpenAI: ${targetUrl}`);
            // Use filtered headers from client, override auth
            const openaiHeaders = await buildUpstreamHeaders(req.headers, selectedKey.apiKey, false, effectiveUrlProtocol === 'anthropic');

            proxyUserAgent = pickOutgoingUserAgent(openaiHeaders);

            await db.run('UPDATE conversation_logs SET proxyRequestBody = ? WHERE id = ?', [JSON.stringify(targetBody), logId]);
            response = await axiosInstance.post(targetUrl, targetBody, {
                headers: openaiHeaders,
                timeout: upstreamTimeoutMs
            });

            // Response conversion logic
            if (needsResponseConversion) {
                const data = response.data;
                const choice = data.choices?.[0] || {};
                const msg = choice.message || {};
                const content = [];
                if (msg.content) {
                    content.push({ type: 'text', text: msg.content });
                }
                if (msg.tool_calls) {
                    for (const tc of msg.tool_calls) {
                        let parsedInput = {};
                        try { parsedInput = JSON.parse(tc.function?.arguments || '{}'); } catch {}
                        content.push({ type: 'tool_use', id: tc.id, name: tc.function?.name || '', input: parsedInput });
                    }
                }
                response.data = {
                    id: data.id,
                    type: 'message',
                    role: 'assistant',
                    content,
                    model: data.model,
                    stop_reason: choice.finish_reason === 'stop' ? 'end_turn'
                        : choice.finish_reason === 'tool_calls' ? 'tool_use'
                        : choice.finish_reason === 'length' ? 'max_tokens'
                        : choice.finish_reason === 'content_filter' ? 'refusal' : choice.finish_reason,
                    usage: data.usage ? {
                        input_tokens: data.usage.prompt_tokens,
                        output_tokens: data.usage.completion_tokens
                    } : undefined
                };
            }
        } else if (provider.type === 'anthropic') {
            // Target is Anthropic
            let targetBody = { ...req.body, model: actualModel };

            // Request conversion logic
            if (needsResponseConversion) {
                const converted = convertOpenAIMessagesToAnthropic(req.body.messages || []);
                targetBody = {
                    model: actualModel,
                    messages: converted.messages,
                    max_tokens: req.body.max_tokens || 4096,
                };
                if (converted.system) targetBody.system = converted.system;
                const tools = convertOpenAIToolsToAnthropic(req.body.tools);
                if (tools) targetBody.tools = tools;
                if (req.body.tool_choice) targetBody.tool_choice = convertOpenAIToolChoiceToAnthropic(req.body.tool_choice);
            }

            // Construct final URL
            targetUrl = buildTargetUrl(effectiveBaseUrl, pathSuffix, effectiveUrlProtocol, needsResponseConversion);

            console.log(`[Proxy] Forwarding to Anthropic: ${targetUrl}`);
            // Use filtered headers from client, override auth
            const anthropicHeaders = await buildUpstreamHeaders(req.headers, selectedKey.apiKey, false, effectiveUrlProtocol === 'anthropic');

            proxyUserAgent = pickOutgoingUserAgent(anthropicHeaders);

            // Record proxy request headers (mask sensitive values)
            const proxyHeadersForLog = { ...anthropicHeaders };
            if (proxyHeadersForLog['authorization']) {
                const auth = proxyHeadersForLog['authorization'];
                proxyHeadersForLog['authorization'] = auth.length > 10 ? `${auth.substring(0, 10)}...` : auth;
            }
            if (proxyHeadersForLog['x-api-key']) {
                proxyHeadersForLog['x-api-key'] = '***masked***';
            }
            const proxyRequestHeaders = JSON.stringify(proxyHeadersForLog);
            await db.run('UPDATE conversation_logs SET proxyRequestHeaders = ? WHERE id = ?', [proxyRequestHeaders, logId]);
            await db.run('UPDATE conversation_logs SET proxyRequestBody = ? WHERE id = ?', [JSON.stringify(targetBody), logId]);

            response = await axiosInstance.post(targetUrl, targetBody, {
                headers: anthropicHeaders,
                timeout: upstreamTimeoutMs
            });

            // Response conversion logic
            if (needsResponseConversion) {
                const data = response.data;
                const contentBlocks = data.content || [];
                let textContent = '';
                const toolCalls = [];
                for (const block of contentBlocks) {
                    if (block.type === 'text') textContent += block.text || '';
                    if (block.type === 'tool_use') {
                        toolCalls.push({
                            id: block.id,
                            type: 'function',
                            function: {
                                name: block.name || '',
                                arguments: JSON.stringify(block.input || {})
                            }
                        });
                    }
                }
                response.data = {
                    id: data.id,
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model: data.model,
                    choices: [{
                        message: { role: 'assistant', content: textContent || null },
                        finish_reason: data.stop_reason === 'end_turn' ? 'stop'
                            : data.stop_reason === 'tool_use' ? 'tool_calls'
                            : data.stop_reason === 'max_tokens' ? 'length'
                            : data.stop_reason === 'stop_sequence' ? 'stop'
                            : data.stop_reason === 'refusal' ? 'content_filter'
                            : data.stop_reason === 'pause_turn' ? 'stop' : (data.stop_reason || 'stop')
                    }],
                    usage: data.usage ? {
                        prompt_tokens: data.usage.input_tokens,
                        completion_tokens: data.usage.output_tokens,
                        total_tokens: data.usage.input_tokens + data.usage.output_tokens
                    } : undefined
                };
                if (toolCalls.length) {
                    response.data.choices[0].message.tool_calls = toolCalls;
                }
            }
        }

        // Update log
        const responseAt = new Date().toISOString();
        const responseData = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
        const latencyMs = new Date(responseAt) - new Date(requestAt);
        const usage = extractUsage(response.data);
        const responseBytes = Buffer.byteLength(responseData, 'utf8');
        const upstreamStatus = response.status;
        const clientStatus = response.status;
        await db.run(
            `UPDATE conversation_logs SET responseBody = ?, status = ?, responseAt = ?, targetUrl = ?, proxyUserAgent = ?, latencyMs = ?, upstreamStatus = ?, clientStatus = ?, responseBytes = ?, streamBroken = 0, tokensIn = ?, tokensOut = ?, tokensTotal = ? WHERE id = ?`,
            [
                responseData,
                'completed',
                responseAt,
                targetUrl,
                proxyUserAgent,
                Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
                upstreamStatus,
                clientStatus,
                responseBytes,
                usage.tokensIn,
                usage.tokensOut,
                usage.tokensTotal,
                logId
            ]
        );

        const clientProtocol = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : 'unknown';
        await db.run(
            `INSERT INTO stats_events (appId, providerId, requestedModel, actualModel, status, requestAt, responseAt, latencyMs, tokensIn, tokensOut, tokensTotal, errorMessage, isStream, ttfbMs, streamDurationMs, chunkCount, responseBytes, streamBroken, clientProtocol, retryCount, upstreamStatus, clientStatus)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, 0, ?, 0, ?, ?)`,
            [
                clientKeyData.id,
                provider.id,
                model || 'unknown',
                actualModel || null,
                'completed',
                requestAt,
                responseAt,
                Number.isFinite(latencyMs) ? latencyMs : null,
                usage.tokensIn,
                usage.tokensOut,
                usage.tokensTotal,
                null,
                responseBytes,
                clientProtocol,
                response.status,
                response.status
            ]
        );

        if (needsResponseConversion) {
            await db.run('UPDATE conversation_logs SET proxyResponseBody = ? WHERE id = ?', [responseData, logId]);
        }

        // Notify frontend: completed
        io.to('admins').emit('log_update', {
            id: logId,
            status: 'completed',
            responseBody: responseData,
            responseAt,
            targetUrl,
            proxyUserAgent,
            latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
            upstreamStatus,
            clientStatus,
            responseBytes,
            streamBroken: 0,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            tokensTotal: usage.tokensTotal
        });

        getNotifier()?.handleRequestCompleted(logId);
        res.json(response.data);

    } catch (error) {
        const responseAt = new Date().toISOString();
        console.error('Proxy Error Detail:', {
            url: error.config?.url,
            method: error.config?.method,
            headers: redactSensitiveHeaders(error.config?.headers),
            data: truncateForErrorLog(error.config?.data),
            response: truncateForErrorLog(error.response?.data),
            status: error.response?.status,
            message: error.message
        });
        const errorData = error.response?.data || { error: error.message };
        const errorBody = typeof errorData === 'string' ? errorData : JSON.stringify(errorData);
        const latencyMs = new Date(responseAt) - new Date(requestAt);
        const usage = extractUsage(error.response?.data);
        const responseBytes = Buffer.byteLength(errorBody, 'utf8');
        const cfgUa = pickOutgoingUserAgent(error.config?.headers);
        const upstreamStatus = error.response?.status ?? null;
        const clientStatus = error.response?.status || 500;
        await db.run(
            `UPDATE conversation_logs SET responseBody = ?, status = ?, responseAt = ?, targetUrl = ?, proxyUserAgent = ?, latencyMs = ?, upstreamStatus = ?, clientStatus = ?, responseBytes = ?, streamBroken = 0, tokensIn = ?, tokensOut = ?, tokensTotal = ? WHERE id = ?`,
            [
                errorBody,
                'error',
                responseAt,
                targetUrl || error.config?.url,
                cfgUa,
                Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
                upstreamStatus,
                clientStatus,
                responseBytes,
                usage.tokensIn,
                usage.tokensOut,
                usage.tokensTotal,
                logId
            ]
        );

        const clientProtocol = isClientOpenAI ? 'openai' : isClientAnthropic ? 'anthropic' : 'unknown';
        await db.run(
            `INSERT INTO stats_events (appId, providerId, requestedModel, actualModel, status, requestAt, responseAt, latencyMs, tokensIn, tokensOut, tokensTotal, errorMessage, isStream, ttfbMs, streamDurationMs, chunkCount, responseBytes, streamBroken, clientProtocol, retryCount, upstreamStatus, clientStatus)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, 0, ?, 0, ?, ?)`,
            [
                clientKeyData.id,
                provider.id,
                model || 'unknown',
                actualModel || null,
                'error',
                requestAt,
                responseAt,
                Number.isFinite(latencyMs) ? latencyMs : null,
                usage.tokensIn,
                usage.tokensOut,
                usage.tokensTotal,
                error.message || null,
                responseBytes,
                clientProtocol,
                upstreamStatus,
                clientStatus
            ]
        );

        io.to('admins').emit('log_update', {
            id: logId,
            status: 'error',
            responseBody: errorBody,
            responseAt,
            targetUrl: targetUrl || error.config?.url,
            proxyUserAgent: cfgUa,
            latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
            upstreamStatus,
            clientStatus,
            responseBytes,
            streamBroken: 0,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            tokensTotal: usage.tokensTotal
        });
        getNotifier()?.handleRequestCompleted(logId);
        res.status(error.response?.status || 500).json(errorData);
    }
});

// Notification configs CRUD
app.get('/api/notification-configs', async (req, res) => {
    const configs = await db.all('SELECT * FROM notification_configs ORDER BY id');
    const allKeys = await db.all('SELECT id, name FROM client_keys');
    const keyMap = {};
    for (const k of allKeys) keyMap[k.id] = k.name;
    res.json(configs.map(c => {
        const ids = safeJsonParse(c.clientKeyIds, []);
        return {
            ...c,
            clientKeyIds: ids,
            clientKeyNames: ids.map(id => keyMap[id] || ('App #' + id)).join(', '),
            headers: safeJsonParse(c.headers, {}),
            filterClientApps: safeJsonParse(c.filterClientApps, []),
            filterStatuses: safeJsonParse(c.filterStatuses, [])
        };
    }));
});

app.post('/api/notification-configs', async (req, res) => {
    const body = req.body || {};
    const clientKeyIds = Array.isArray(body.clientKeyIds) ? body.clientKeyIds.filter(id => Number.isFinite(id) && id > 0) : [];
    if (clientKeyIds.length === 0) {
        return res.status(400).json({ error: 'clientKeyIds is required (non-empty array of ids)' });
    }
    // Validate all keys exist
    for (const id of clientKeyIds) {
        const keyExists = await db.get('SELECT id FROM client_keys WHERE id = ?', [id]);
        if (!keyExists) return res.status(400).json({ error: 'Invalid clientKeyId: ' + id });
    }

    const result = await db.run(
        `INSERT INTO notification_configs (clientKeyId, name, notificationType, enabled, webhookUrl, httpMethod, headers, bodyTemplate, cooldownSeconds, toolUseTimeoutSeconds, errorSuppressSeconds, filterClientApps, filterStatuses, clientKeyIds)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            clientKeyIds[0],
            String(body.name || ''),
            String(body.notificationType || 'completion'),
            body.enabled ? 1 : 0,
            String(body.webhookUrl || ''),
            String(body.httpMethod || 'POST'),
            JSON.stringify(body.headers || {}),
            String(body.bodyTemplate || ''),
            parseInt(body.cooldownSeconds, 10) || 5,
            parseInt(body.toolUseTimeoutSeconds, 10) || 10,
            parseInt(body.errorSuppressSeconds, 10) || 60,
            JSON.stringify(body.filterClientApps || []),
            JSON.stringify(body.filterStatuses || []),
            JSON.stringify(clientKeyIds)
        ]
    );
    res.json({ id: result.lastID });
});

app.put('/api/notification-configs/:id', async (req, res) => {
    const configId = parseInt(req.params.id, 10);
    const existing = await db.get('SELECT * FROM notification_configs WHERE id = ?', [configId]);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const body = req.body || {};
    await db.run(
        `UPDATE notification_configs SET name = ?, notificationType = ?, enabled = ?, webhookUrl = ?, httpMethod = ?, headers = ?, bodyTemplate = ?, cooldownSeconds = ?, toolUseTimeoutSeconds = ?, errorSuppressSeconds = ?, filterClientApps = ?, filterStatuses = ?, clientKeyIds = ? WHERE id = ?`,
        [
            body.name !== undefined ? String(body.name) : existing.name,
            body.notificationType !== undefined ? String(body.notificationType) : existing.notificationType,
            body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
            body.webhookUrl !== undefined ? String(body.webhookUrl) : existing.webhookUrl,
            body.httpMethod !== undefined ? String(body.httpMethod) : existing.httpMethod,
            body.headers !== undefined ? JSON.stringify(body.headers) : existing.headers,
            body.bodyTemplate !== undefined ? String(body.bodyTemplate) : existing.bodyTemplate,
            body.cooldownSeconds !== undefined ? (parseInt(body.cooldownSeconds, 10) || 5) : existing.cooldownSeconds,
            body.toolUseTimeoutSeconds !== undefined ? (parseInt(body.toolUseTimeoutSeconds, 10) || 10) : (existing.toolUseTimeoutSeconds || 10),
            body.errorSuppressSeconds !== undefined ? (parseInt(body.errorSuppressSeconds, 10) || 60) : (existing.errorSuppressSeconds || 60),
            body.filterClientApps !== undefined ? JSON.stringify(body.filterClientApps) : existing.filterClientApps,
            body.filterStatuses !== undefined ? JSON.stringify(body.filterStatuses) : existing.filterStatuses,
            body.clientKeyIds !== undefined ? JSON.stringify(body.clientKeyIds) : existing.clientKeyIds,
            configId
        ]
    );
    const updated = await db.get('SELECT * FROM notification_configs WHERE id = ?', [configId]);
    res.json(updated);
});

app.delete('/api/notification-configs/:id', async (req, res) => {
    const configId = parseInt(req.params.id, 10);
    const existing = await db.get('SELECT * FROM notification_configs WHERE id = ?', [configId]);
    if (!existing) return res.status(404).json({ error: 'Not found' });
    await db.run('DELETE FROM notification_configs WHERE id = ?', [configId]);
    res.json({ ok: true });
});

// Notification logs API
app.get('/api/notification-logs', async (req, res) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize || 20)));
    const clientKeyId = req.query.clientKeyId ? parseInt(req.query.clientKeyId, 10) : null;
    const status = req.query.status || null;

    let whereSql = '';
    const params = [];
    if (Number.isFinite(clientKeyId)) {
        whereSql += ' AND nl.clientKeyId = ?';
        params.push(clientKeyId);
    }
    if (status && status !== 'all') {
        whereSql += ' AND nl.status = ?';
        params.push(status);
    }

    const countRow = await db.get(
        `SELECT COUNT(*) as cnt FROM notification_logs nl WHERE 1=1 ${whereSql}`,
        params
    );
    const total = countRow?.cnt || 0;

    const rows = await db.all(
        `SELECT nl.*, ck.name as clientKeyName
         FROM notification_logs nl
         LEFT JOIN client_keys ck ON ck.id = nl.clientKeyId
         WHERE 1=1 ${whereSql}
         ORDER BY nl.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, (page - 1) * pageSize]
    );

    res.json({ rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
});

app.get('/api/notification-logs/:id', async (req, res) => {
    const row = await db.get(
        `SELECT nl.*, ck.name as clientKeyName
         FROM notification_logs nl
         LEFT JOIN client_keys ck ON ck.id = nl.clientKeyId
         WHERE nl.id = ?`,
        [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(row);
});

app.delete('/api/notification-logs', async (req, res) => {
    const clientKeyId = req.query.clientKeyId ? parseInt(req.query.clientKeyId, 10) : null;
    let result;
    if (Number.isFinite(clientKeyId)) {
        result = await db.run('DELETE FROM notification_logs WHERE clientKeyId = ?', [clientKeyId]);
    } else {
        result = await db.run('DELETE FROM notification_logs');
    }
    res.json({ ok: true, deleted: result.changes });
});

// Client colors API
app.get('/api/client-colors', async (req, res) => {
    const rows = await db.all('SELECT clientApp, rgb FROM client_colors ORDER BY clientApp');
    const map = {};
    for (const r of rows) map[r.clientApp] = r.rgb;
    res.json(map);
});

app.put('/api/client-colors', async (req, res) => {
    const body = req.body || {};
    for (const [clientApp, rgb] of Object.entries(body)) {
        if (typeof rgb === 'string' && rgb.trim()) {
            await db.run(
                'INSERT INTO client_colors (clientApp, rgb) VALUES (?, ?) ON CONFLICT(clientApp) DO UPDATE SET rgb = excluded.rgb',
                [clientApp, rgb.trim()]
            );
        }
    }
    res.json({ ok: true });
});

// Provider usage cache
app.get('/api/providers/usage', async (req, res) => {
    try {
        const rows = await db.all('SELECT * FROM provider_usage_cache ORDER BY providerId, date');
        const result = {};
        for (const row of rows) {
            if (!result[row.providerId]) {
                result[row.providerId] = { daily: [], summary: null, updatedAt: null };
            }
            if (row.date === 'summary') {
                result[row.providerId].vendor = row.vendor;
                result[row.providerId].balance = row.balance;
                let vendorData = null;
                if (row.vendorDataJson && row.vendorDataJson !== '{}') {
                    try { vendorData = JSON.parse(row.vendorDataJson); } catch {}
                }
                result[row.providerId].vendorData = vendorData;
                result[row.providerId].summary = {
                    requests: row.requests,
                    tokensIn: row.tokensIn,
                    tokensOut: row.tokensOut,
                    models: JSON.parse(row.modelsJson || '[]')
                };
                result[row.providerId].updatedAt = row.updatedAt;
            } else {
                result[row.providerId].daily.push({
                    date: row.date,
                    requests: row.requests,
                    tokensIn: row.tokensIn,
                    tokensOut: row.tokensOut
                });
            }
        }
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/keys/usage', async (req, res) => {
    try {
        const appRows = await db.all(`
            SELECT
              e.appId,
              COALESCE(ck.name, 'unknown') as name,
              COUNT(*) as requests,
              SUM(COALESCE(e.tokensTotal, 0)) as tokensTotal,
              SUM(COALESCE(e.tokensIn, 0)) as tokensIn,
              SUM(COALESCE(e.tokensOut, 0)) as tokensOut,
              SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END) as errors,
              AVG(CASE WHEN e.latencyMs IS NOT NULL THEN e.latencyMs ELSE NULL END) as avgLatencyMs,
              date(MAX(e.requestAt)) as lastActiveDay,
              SUM(CASE WHEN date(e.requestAt, 'localtime') = date('now', 'localtime') THEN 1 ELSE 0 END) as todayCount
            FROM stats_events e
            LEFT JOIN client_keys ck ON e.appId = ck.id
            WHERE e.appId IS NOT NULL
            GROUP BY e.appId
            ORDER BY requests DESC
        `);

        const result = {};
        for (const row of appRows) {
            const { appId, ...data } = row;
            result[appId] = data;
        }
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Error for incorrect paths
app.post(['/v1', /^\/v1\/.*/], (req, res) => {
    res.status(404).json({
        error: "Incorrect API Path",
        message: `Please use the new proxy path: http://${req.hostname}:3000/proxy instead of /v1. Check the dashboard for configuration help.`
    });
});

const clientDistDir = path.join(__dirname, '../client/dist');
const clientIndexFile = path.join(clientDistDir, 'index.html');
if (fs.existsSync(clientIndexFile)) {
    app.use(express.static(clientDistDir));
    app.get(/^\/(?!api\/|proxy\/|socket\.io\/|healthz$).*/, (req, res) => {
        res.sendFile(clientIndexFile);
    });
}

async function start() {
    db = await setupDb();
    initNotifier(db);
    const usageCache = new UsageCache(db);
    usageCache.start();
    await runRetentionPurge().catch((e) => console.error('[Retention]', e));
    setInterval(() => {
        runRetentionPurge().catch((e) => console.error('[Retention]', e));
    }, 6 * 60 * 60 * 1000);
    const PORT = process.env.PORT || 3000;
    server.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);
    });
}

start();
