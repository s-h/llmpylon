const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const path = require('path');
const crypto = require('crypto');

async function setupDb() {
    const dbFile = process.env.DB_PATH
        ? path.resolve(process.env.DB_PATH)
        : path.join(__dirname, '../database.sqlite');
    const db = await open({
        filename: dbFile,
        driver: sqlite3.Database
    });

    // Create providers table
    await db.exec(`
        CREATE TABLE IF NOT EXISTS providers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            slug TEXT,
            type TEXT NOT NULL, -- 'openai' or 'anthropic'
            baseUrl TEXT NOT NULL,
            apiKey TEXT,
            defaultModelId INTEGER,
            active INTEGER DEFAULT 0 -- 0 or 1
        )
    `);

    // Create client_keys table
    await db.exec(`
        CREATE TABLE IF NOT EXISTS client_keys (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            key TEXT NOT NULL UNIQUE,
            enabled INTEGER DEFAULT 1, -- 0 or 1
            providerId INTEGER,
            managedModelId INTEGER,
            colorRgb TEXT,
            deletedAt DATETIME,
            FOREIGN KEY (providerId) REFERENCES providers(id),
            FOREIGN KEY (managedModelId) REFERENCES managed_models(id)
        )
    `);

    // Create conversation_logs table
    await db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            providerId INTEGER,
            clientKeyId INTEGER,
            model TEXT NOT NULL,
            actualModel TEXT,
            requestBody TEXT,
            responseBody TEXT,
            status TEXT DEFAULT 'waiting', -- 'waiting', 'completed', 'error'
            clientUrl TEXT,
            targetUrl TEXT,
            requestAt DATETIME,
            responseAt DATETIME,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (providerId) REFERENCES providers(id),
            FOREIGN KEY (clientKeyId) REFERENCES client_keys(id)
        )
    `);

    // Create managed_models table
    await db.exec(`
        CREATE TABLE IF NOT EXISTS managed_models (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            active INTEGER DEFAULT 0 -- 0 or 1
        )
    `);

    await db.exec(`
        CREATE TABLE IF NOT EXISTS provider_models (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            providerId INTEGER NOT NULL,
            modelId INTEGER NOT NULL,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(providerId, modelId),
            FOREIGN KEY (providerId) REFERENCES providers(id),
            FOREIGN KEY (modelId) REFERENCES managed_models(id)
        )
    `);

    await db.exec('CREATE INDEX IF NOT EXISTS idx_provider_models_providerId ON provider_models(providerId)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_provider_models_modelId ON provider_models(modelId)');

    await db.exec(`
        CREATE TABLE IF NOT EXISTS provider_endpoints (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            providerId INTEGER NOT NULL,
            protocol TEXT NOT NULL CHECK(protocol IN ('openai', 'anthropic')),
            baseUrl TEXT NOT NULL,
            position INTEGER DEFAULT 0,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(providerId, protocol),
            FOREIGN KEY (providerId) REFERENCES providers(id) ON DELETE CASCADE
        )
    `);
    await db.exec('CREATE INDEX IF NOT EXISTS idx_provider_endpoints_providerId ON provider_endpoints(providerId)');

    await db.exec(`
        CREATE TABLE IF NOT EXISTS provider_api_keys (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            providerId INTEGER NOT NULL,
            apiKey TEXT NOT NULL,
            weight INTEGER DEFAULT 1,
            position INTEGER DEFAULT 0,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (providerId) REFERENCES providers(id) ON DELETE CASCADE
        )
    `);
    await db.exec('CREATE INDEX IF NOT EXISTS idx_provider_api_keys_providerId ON provider_api_keys(providerId)');

    // Migration: add keyStrategy to providers
    const provCols2 = await db.all('PRAGMA table_info(providers)');
    const provColNames2 = provCols2.map(c => c.name);
    if (!provColNames2.includes('keyStrategy')) {
        await db.exec("ALTER TABLE providers ADD COLUMN keyStrategy TEXT DEFAULT 'sticky'");
    }

    // Migration: populate provider_api_keys from existing providers.apiKey
    const existingKeys = await db.all('SELECT COUNT(*) as cnt FROM provider_api_keys');
    if (!existingKeys[0]?.cnt) {
        const providersWithKey = await db.all('SELECT id, apiKey FROM providers WHERE apiKey IS NOT NULL AND apiKey != \'\'');
        for (const p of providersWithKey) {
            await db.run(
                'INSERT INTO provider_api_keys (providerId, apiKey, weight, position) VALUES (?, ?, 1, 0)',
                [p.id, p.apiKey]
            );
        }
    }

    await db.exec(`
        CREATE TABLE IF NOT EXISTS stats_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            appId INTEGER,
            providerId INTEGER,
            requestedModel TEXT,
            actualModel TEXT,
            status TEXT,
            requestAt DATETIME,
            responseAt DATETIME,
            latencyMs INTEGER,
            tokensIn INTEGER,
            tokensOut INTEGER,
            tokensTotal INTEGER,
            errorMessage TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (appId) REFERENCES client_keys(id),
            FOREIGN KEY (providerId) REFERENCES providers(id)
        )
    `);

    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_requestAt ON stats_events(requestAt)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_appId ON stats_events(appId)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_providerId ON stats_events(providerId)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_actualModel ON stats_events(actualModel)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_status ON stats_events(status)');

    await db.exec(`
        CREATE TABLE IF NOT EXISTS model_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pattern TEXT NOT NULL,
            targetModel TEXT NOT NULL,
            priority INTEGER DEFAULT 0,
            enabled INTEGER DEFAULT 1,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await db.exec('CREATE INDEX IF NOT EXISTS idx_model_rules_enabled_priority ON model_rules(enabled, priority, id)');

    await db.exec(`
        CREATE TABLE IF NOT EXISTS admin_users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            passwordSalt TEXT NOT NULL,
            passwordHash TEXT NOT NULL,
            mustChangePassword INTEGER DEFAULT 1,
            enabled INTEGER DEFAULT 1,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await db.exec(`
        CREATE TABLE IF NOT EXISTS admin_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            userId INTEGER NOT NULL,
            tokenHash TEXT NOT NULL UNIQUE,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            expiresAt DATETIME NOT NULL,
            revokedAt DATETIME,
            FOREIGN KEY (userId) REFERENCES admin_users(id)
        )
    `);

    await db.exec('CREATE INDEX IF NOT EXISTS idx_admin_sessions_tokenHash ON admin_sessions(tokenHash)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_admin_sessions_userId ON admin_sessions(userId)');

    // Migration: Add apiKey to providers if missing
    const providerCols = await db.all('PRAGMA table_info(providers)');
    if (!providerCols.some(c => c.name === 'apiKey')) {
        await db.exec('ALTER TABLE providers ADD COLUMN apiKey TEXT');
    }
    if (!providerCols.some(c => c.name === 'defaultModelId')) {
        await db.exec('ALTER TABLE providers ADD COLUMN defaultModelId INTEGER');
    }
    if (!providerCols.some(c => c.name === 'protocolConvert')) {
        await db.exec('ALTER TABLE providers ADD COLUMN protocolConvert INTEGER DEFAULT 0');
    }
    if (!providerCols.some(c => c.name === 'deletedAt')) {
        await db.exec('ALTER TABLE providers ADD COLUMN deletedAt DATETIME');
    }
    if (!providerCols.some(c => c.name === 'createdAt')) {
        await db.exec('ALTER TABLE providers ADD COLUMN createdAt DATETIME');
    }
    if (!providerCols.some(c => c.name === 'position')) {
        await db.exec('ALTER TABLE providers ADD COLUMN position INTEGER');
    }
    // Backfill provider position for existing rows
    const unpositionedProviders = await db.all('SELECT id FROM providers WHERE position IS NULL ORDER BY id ASC');
    for (let i = 0; i < unpositionedProviders.length; i++) {
        await db.run('UPDATE providers SET position = ? WHERE id = ?', [i, unpositionedProviders[i].id]);
    }

    // Migration: add slug to providers + auto-generate
    const slugCols = await db.all('PRAGMA table_info(providers)');
    const slugColNames = slugCols.map(c => c.name);
    if (!slugColNames.includes('slug')) {
        await db.exec('ALTER TABLE providers ADD COLUMN slug TEXT');
    }
    // Clean up existing slugs: only alphanumeric
    const allProviders = await db.all('SELECT id, name, slug FROM providers ORDER BY id');
    for (const p of allProviders) {
        let newSlug = (p.slug || p.name).toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!newSlug) newSlug = 'provider' + p.id;
        let suffix = '';
        while (await db.get('SELECT id FROM providers WHERE slug = ? AND id != ?', [newSlug + suffix, p.id])) {
            suffix = suffix ? (parseInt(suffix) + 1).toString() : '2';
        }
        if (newSlug + suffix !== p.slug) {
            await db.run('UPDATE providers SET slug = ? WHERE id = ?', [newSlug + suffix, p.id]);
        }
    }

    // Migration: populate provider_endpoints from existing providers.baseUrl
    const existingEndpoints = await db.all('SELECT COUNT(*) as cnt FROM provider_endpoints');
    if (!existingEndpoints[0]?.cnt) {
        const providersForEndpoints = await db.all('SELECT id, type, baseUrl FROM providers WHERE baseUrl IS NOT NULL AND baseUrl != \'\'');
        for (const p of providersForEndpoints) {
            await db.run(
                'INSERT OR IGNORE INTO provider_endpoints (providerId, protocol, baseUrl, position) VALUES (?, ?, ?, 0)',
                [p.id, p.type, p.baseUrl]
            );
        }
    }

    // Migration: managed_models columns
    const mmCols = await db.all('PRAGMA table_info(managed_models)');
    if (!mmCols.some(c => c.name === 'createdAt')) {
        await db.exec('ALTER TABLE managed_models ADD COLUMN createdAt DATETIME');
    }
    if (!mmCols.some(c => c.name === 'position')) {
        await db.exec('ALTER TABLE managed_models ADD COLUMN position INTEGER');
    }
    const unpositionedModels = await db.all('SELECT id FROM managed_models WHERE position IS NULL ORDER BY id ASC');
    for (let i = 0; i < unpositionedModels.length; i++) {
        await db.run('UPDATE managed_models SET position = ? WHERE id = ?', [i, unpositionedModels[i].id]);
    }

    // Migration for client_keys
    const keyCols = await db.all('PRAGMA table_info(client_keys)');
    const keyColNames = keyCols.map(c => c.name);
    if (!keyColNames.includes('providerId')) {
        await db.exec('ALTER TABLE client_keys ADD COLUMN providerId INTEGER');
    }
    if (!keyColNames.includes('managedModelId')) {
        await db.exec('ALTER TABLE client_keys ADD COLUMN managedModelId INTEGER');
    }
    if (!keyColNames.includes('colorRgb')) {
        await db.exec('ALTER TABLE client_keys ADD COLUMN colorRgb TEXT');
    }
    if (!keyColNames.includes('deletedAt')) {
        await db.exec('ALTER TABLE client_keys ADD COLUMN deletedAt DATETIME');
    }

    // Seed colors for keys without one (round-robin from 24-color pool)
    const KEY_COLOR_POOL = [
        '239,138,98','245,158,11','16,185,129','20,184,166','6,182,212','56,189,248',
        '59,130,246','99,102,241','139,92,246','168,85,247','217,70,239','236,72,153',
        '244,63,94','239,68,68','251,146,60','250,204,21','132,204,22','34,197,94',
        '45,212,191','129,140,248','192,132,252','244,114,182','251,113,133','148,163,184'
    ];
    const uncolored = await db.all('SELECT id FROM client_keys WHERE colorRgb IS NULL OR colorRgb = \'\' ORDER BY id');
    for (let i = 0; i < uncolored.length; i++) {
        await db.run('UPDATE client_keys SET colorRgb = ? WHERE id = ?',
            [KEY_COLOR_POOL[i % KEY_COLOR_POOL.length], uncolored[i].id]);
    }

    // Migration for conversation_logs
    const logCols = await db.all('PRAGMA table_info(conversation_logs)');
    const logColNames = logCols.map(c => c.name);

    if (!logColNames.includes('clientKeyId')) {
        await db.exec('ALTER TABLE conversation_logs ADD COLUMN clientKeyId INTEGER');
    }
    if (!logColNames.includes('requestAt')) {
        await db.exec('ALTER TABLE conversation_logs ADD COLUMN requestAt DATETIME');
    }
    if (!logColNames.includes('responseAt')) {
        await db.exec('ALTER TABLE conversation_logs ADD COLUMN responseAt DATETIME');
    }
    if (!logColNames.includes('clientUrl')) {
        await db.exec('ALTER TABLE conversation_logs ADD COLUMN clientUrl TEXT');
    }
    if (!logColNames.includes('targetUrl')) {
        await db.exec('ALTER TABLE conversation_logs ADD COLUMN targetUrl TEXT');
    }
    if (!logColNames.includes('actualModel')) {
        await db.exec('ALTER TABLE conversation_logs ADD COLUMN actualModel TEXT');
    }

    const logCols2 = await db.all('PRAGMA table_info(conversation_logs)');
    const lcn = logCols2.map((c) => c.name);
    const addLogCol = async (name, ddl) => {
        if (!lcn.includes(name)) {
            await db.exec(`ALTER TABLE conversation_logs ADD COLUMN ${name} ${ddl}`);
            lcn.push(name);
        }
    };
    await addLogCol('clientUserAgent', 'TEXT');
    await addLogCol('proxyUserAgent', 'TEXT');
    await addLogCol('clientIp', 'TEXT');
    await addLogCol('httpMethod', 'TEXT');
    await addLogCol('requestPath', 'TEXT');
    await addLogCol('isStream', 'INTEGER DEFAULT 0');
    await addLogCol('streamBroken', 'INTEGER DEFAULT 0');
    await addLogCol('requestBytes', 'INTEGER');
    await addLogCol('responseBytes', 'INTEGER');
    await addLogCol('latencyMs', 'INTEGER');
    await addLogCol('upstreamStatus', 'INTEGER');
    await addLogCol('clientStatus', 'INTEGER');
    await addLogCol('tokensIn', 'INTEGER');
    await addLogCol('tokensOut', 'INTEGER');
    await addLogCol('tokensTotal', 'INTEGER');
    await addLogCol('clientRequestHeaders', 'TEXT');
    await addLogCol('proxyRequestHeaders', 'TEXT');
    await addLogCol('proxyRequestBody', 'TEXT');
    await addLogCol('proxyResponseBody', 'TEXT');

    // Streaming enhancements
    await addLogCol('ttfbMs', 'INTEGER');
    await addLogCol('chunkCount', 'INTEGER');
    await addLogCol('streamDurationMs', 'INTEGER');
    await addLogCol('disconnectReason', 'TEXT');
    await addLogCol('clientApp', 'TEXT');
    await addLogCol('clientProtocol', 'TEXT');
    await addLogCol('needsConversion', 'INTEGER DEFAULT 0');

    // Indices for conversation_logs performance
    await db.exec('CREATE INDEX IF NOT EXISTS idx_conversation_logs_createdAt ON conversation_logs(createdAt)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_conversation_logs_clientKeyId ON conversation_logs(clientKeyId)');

    // Migration for stats_events
    const statsEvtCols = await db.all('PRAGMA table_info(stats_events)');
    const statsEvtColNames = statsEvtCols.map(c => c.name);
    const addStatsCol = async (name, ddl) => {
        if (!statsEvtColNames.includes(name)) {
            await db.exec(`ALTER TABLE stats_events ADD COLUMN ${name} ${ddl}`);
        }
    };
    await addStatsCol('isStream', 'INTEGER DEFAULT 0');
    await addStatsCol('ttfbMs', 'INTEGER');
    await addStatsCol('streamDurationMs', 'INTEGER');
    await addStatsCol('chunkCount', 'INTEGER');
    await addStatsCol('responseBytes', 'INTEGER');
    await addStatsCol('streamBroken', 'INTEGER DEFAULT 0');
    await addStatsCol('clientProtocol', 'TEXT');
    await addStatsCol('retryCount', 'INTEGER DEFAULT 0');
    await addStatsCol('upstreamStatus', 'INTEGER');
    await addStatsCol('clientStatus', 'INTEGER');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_isStream ON stats_events(isStream)');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_stats_events_clientProtocol ON stats_events(clientProtocol)');

    await db.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
        )
    `);
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('log_retention_days', '60')"
    );
    await db.run(
        "UPDATE app_settings SET value = '60' WHERE key = 'log_retention_days' AND value = '0'"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('stats_retention_days', '180')"
    );
    await db.run(
        "UPDATE app_settings SET value = '180' WHERE key = 'stats_retention_days' AND (value = '0' OR value = '31')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('upstream_timeout_seconds', '360')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('upstream_headers_blocklist', '[\"host\",\"content-length\",\"connection\",\"accept-encoding\"]')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('stream_chunk_timeout_seconds', '120')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('stream_retry_enabled', '1')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('stream_max_retries', '2')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('notification_cooldown_seconds', '5')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('notification_log_retention_days', '7')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('notification_tool_use_timeout_seconds', '10')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('notification_mute', '{\"enabled\":false,\"start\":\"00:00\",\"end\":\"00:00\"}')"
    );
    await db.run(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('admin_timezone', 'Asia/Shanghai')"
    );
    await db.run(
        "UPDATE app_settings SET value = 'Asia/Shanghai' WHERE key = 'admin_timezone' AND (value IS NULL OR value = '' OR value = '0')"
    );

    await db.exec(`
        CREATE TABLE IF NOT EXISTS notification_configs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clientKeyId INTEGER NOT NULL,
            name TEXT DEFAULT '',
            notificationType TEXT DEFAULT 'completion',
            enabled INTEGER DEFAULT 0,
            webhookUrl TEXT DEFAULT '',
            httpMethod TEXT DEFAULT 'POST',
            headers TEXT DEFAULT '{}',
            bodyTemplate TEXT DEFAULT '',
            cooldownSeconds INTEGER DEFAULT 5,
            toolUseTimeoutSeconds INTEGER DEFAULT 10,
            errorSuppressSeconds INTEGER DEFAULT 60,
            filterClientApps TEXT DEFAULT '[]',
            filterStatuses TEXT DEFAULT '[]',
            clientKeyIds TEXT DEFAULT '[]',
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(clientKeyId, notificationType),
            FOREIGN KEY (clientKeyId) REFERENCES client_keys(id)
        )
    `);

    // Migration: upgrade notification_configs to new schema with notificationType + toolUseTimeoutSeconds
    const notifCfgCols = await db.all('PRAGMA table_info(notification_configs)');
    const notifCfgColNames = notifCfgCols.map(c => c.name);

    // Migration: add errorSuppressSeconds to notification_configs
    if (!notifCfgColNames.includes('errorSuppressSeconds')) {
        await db.exec('ALTER TABLE notification_configs ADD COLUMN errorSuppressSeconds INTEGER DEFAULT 60');
    }

    if (!notifCfgColNames.includes('notificationType') || !notifCfgColNames.includes('toolUseTimeoutSeconds')) {
        await db.exec(`CREATE TABLE IF NOT EXISTS             notification_configs_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clientKeyId INTEGER NOT NULL,
            name TEXT DEFAULT '',
            notificationType TEXT DEFAULT 'completion',
            enabled INTEGER DEFAULT 0,
            webhookUrl TEXT DEFAULT '',
            httpMethod TEXT DEFAULT 'POST',
            headers TEXT DEFAULT '{}',
            bodyTemplate TEXT DEFAULT '',
            cooldownSeconds INTEGER DEFAULT 5,
            toolUseTimeoutSeconds INTEGER DEFAULT 10,
            errorSuppressSeconds INTEGER DEFAULT 60,
            filterClientApps TEXT DEFAULT '[]',
            filterStatuses TEXT DEFAULT '[]',
            clientKeyIds TEXT DEFAULT '[]',
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(clientKeyId, notificationType),
            FOREIGN KEY (clientKeyId) REFERENCES client_keys(id)
        )`);
        const oldRows = await db.all('SELECT * FROM notification_configs ORDER BY id');
        for (const r of oldRows) {
            await db.run(
                `INSERT OR IGNORE INTO notification_configs_new (id, clientKeyId, name, notificationType, enabled, webhookUrl, httpMethod, headers, bodyTemplate, cooldownSeconds, filterClientApps, filterStatuses, clientKeyIds, createdAt)
                 VALUES (?, ?, '', 'completion', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [r.id, r.clientKeyId, r.enabled, r.webhookUrl, r.httpMethod, r.headers, r.bodyTemplate, r.cooldownSeconds || 5, r.filterClientApps, r.filterStatuses, r.clientKeyIds || '[]', r.createdAt]
            );
        }
        await db.exec('DROP TABLE notification_configs');
        await db.exec('ALTER TABLE notification_configs_new RENAME TO notification_configs');
    }

    await db.exec(`
        CREATE TABLE IF NOT EXISTS notification_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clientKeyId INTEGER,
            status TEXT NOT NULL DEFAULT 'pending',
            webhookUrl TEXT,
            httpMethod TEXT,
            requestHeaders TEXT,
            requestBodyPreview TEXT,
            responseStatusCode INTEGER,
            responseBodyPreview TEXT,
            errorMessage TEXT,
            roundSummary TEXT,
            ruleName TEXT,
            notificationType TEXT,
            createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (clientKeyId) REFERENCES client_keys(id)
        )
    `);

    // Migration: add name to notification_configs
    if (!notifCfgColNames.includes('name')) {
        await db.exec("ALTER TABLE notification_configs ADD COLUMN name TEXT DEFAULT ''");
    }

    // Migration: add ruleName and notificationType to notification_logs
    const notifLogCols = await db.all('PRAGMA table_info(notification_logs)');
    const notifLogColNames = notifLogCols.map(c => c.name);
    if (!notifLogColNames.includes('ruleName')) {
        await db.exec('ALTER TABLE notification_logs ADD COLUMN ruleName TEXT');
    }
    if (!notifLogColNames.includes('notificationType')) {
        await db.exec('ALTER TABLE notification_logs ADD COLUMN notificationType TEXT');
    }

    await db.exec(`
        CREATE TABLE IF NOT EXISTS client_colors (
            clientApp TEXT PRIMARY KEY NOT NULL,
            rgb TEXT NOT NULL
        )
    `);

    const DEFAULT_CLIENT_COLORS = [
        ['Claude Code (CLI)',     '239, 138, 98'],
        ['Claude Code (VS Code)', '245, 158, 11'],
        ['OpenCode',              '16, 185, 129'],
        ['OpenClaw',              '20, 184, 166'],
        ['Codex CLI',             '6, 182, 212'],
        ['Cline',                 '56, 189, 248'],
        ['Roo Code',              '59, 130, 246'],
        ['Gemini CLI',            '99, 102, 241'],
        ['Qwen Code',             '139, 92, 246'],
        ['Cursor',                '168, 85, 247'],
        ['Windsurf',              '217, 70, 239'],
        ['Trae',                  '236, 72, 153'],
        ['GitHub Copilot',        '244, 63, 94'],
        ['Aider',                 '239, 68, 68'],
        ['VS Code',               '251, 146, 60'],
        ['JetBrains',             '250, 204, 21'],
        ['终端工具',              '132, 204, 22'],
        ['浏览器',                '34, 197, 94'],
        ['LangChain',             '45, 212, 191'],
        ['LlamaIndex',            '129, 140, 248'],
        ['Dify',                  '192, 132, 252'],
        ['Open WebUI',            '244, 114, 182'],
        ['LobeChat',              '251, 113, 133'],
        ['NextChat',              '148, 163, 184'],
    ];
    for (const [clientApp, rgb] of DEFAULT_CLIENT_COLORS) {
        await db.run(
            'INSERT OR IGNORE INTO client_colors (clientApp, rgb) VALUES (?, ?)',
            [clientApp, rgb]
        );
    }

    // Migration: add clientKeyIds column to notification_configs
    const notifCols = await db.all('PRAGMA table_info(notification_configs)');
    const notifColNames = notifCols.map(c => c.name);
    if (!notifColNames.includes('clientKeyIds')) {
        await db.exec('ALTER TABLE notification_configs ADD COLUMN clientKeyIds TEXT DEFAULT \'[]\'');
        await db.run('UPDATE notification_configs SET clientKeyIds = \'[\' || clientKeyId || \']\' WHERE clientKeyId IS NOT NULL AND (clientKeyIds IS NULL OR clientKeyIds = \'[]\')');
    }

    const adminUserCols = await db.all('PRAGMA table_info(admin_users)');
    const adminUserColNames = adminUserCols.map(c => c.name);
    if (!adminUserColNames.includes('mustChangePassword')) {
        await db.exec('ALTER TABLE admin_users ADD COLUMN mustChangePassword INTEGER DEFAULT 1');
    }
    if (!adminUserColNames.includes('enabled')) {
        await db.exec('ALTER TABLE admin_users ADD COLUMN enabled INTEGER DEFAULT 1');
    }

    const existingAdminCount = await db.get('SELECT COUNT(*) as cnt FROM admin_users');

    await db.exec(`
        CREATE TABLE IF NOT EXISTS provider_usage_cache (
            providerId INTEGER NOT NULL,
            date TEXT NOT NULL,
            vendor TEXT,
            balance TEXT,
            requests INTEGER DEFAULT 0,
            tokensIn INTEGER DEFAULT 0,
            tokensOut INTEGER DEFAULT 0,
            modelsJson TEXT DEFAULT '[]',
            vendorDataJson TEXT DEFAULT '{}',
            updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (providerId, date)
        )
    `);

    const pucColNames = await db.all("PRAGMA table_info('provider_usage_cache')");
    const pucColNamesSet = new Set(pucColNames.map(r => r.name));
    if (!pucColNamesSet.has('vendorDataJson')) {
        await db.exec('ALTER TABLE provider_usage_cache ADD COLUMN vendorDataJson TEXT DEFAULT \'{}\'');
    }

    if (!existingAdminCount || !existingAdminCount.cnt) {
        const password = 'llmpylon';
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.scryptSync(password, salt, 64).toString('hex');
        await db.run(
            'INSERT INTO admin_users (username, passwordSalt, passwordHash, mustChangePassword, enabled) VALUES (?, ?, ?, ?, ?)',
            ['llmpylon', salt, hash, 1, 1]
        );
    }

    const activeProvider = await db.get('SELECT id FROM providers WHERE active = 1');
    if (activeProvider) {
        const linksCount = await db.get('SELECT COUNT(*) as cnt FROM provider_models WHERE providerId = ?', [activeProvider.id]);
        if (!linksCount?.cnt) {
            await db.exec(
                `
                INSERT OR IGNORE INTO provider_models (providerId, modelId)
                SELECT ?, m.id FROM managed_models m
                `,
                [activeProvider.id]
            );
        }
        const providerHasDefault = await db.get('SELECT defaultModelId FROM providers WHERE id = ?', [activeProvider.id]);
        if (!providerHasDefault?.defaultModelId) {
            const legacyDefault = await db.get('SELECT id FROM managed_models WHERE active = 1');
            if (legacyDefault) {
                await db.run('UPDATE providers SET defaultModelId = ? WHERE id = ?', [legacyDefault.id, activeProvider.id]);
            }
        }
    }

    return db;
}

module.exports = setupDb;
