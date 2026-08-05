import { createPool, Pool } from 'mysql2/promise';
import { IDatabase, User, Session, SubData, ConfigSet, GlobalConfig, Proxy, ProxyGroup, Rule, PaginatedResult, RefreshToken, UpstreamSource, APIAccessLog, WebAccessLog, SystemLog, PasskeyCredentials, OAuthProvider, UserOAuthBinding } from './interface';
import { nanoid } from 'nanoid';
import { randomUUID } from 'crypto';
import { getLocation } from '../ip-location';
import { encryptToken, decryptToken } from '../crypto';

/** Escape LIKE special characters to prevent wildcard injection */
function escapeLikePattern(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export default class MysqlDatabase implements IDatabase {
    private pool: Pool;
    private initialized: boolean = false;

    constructor() {
        if (!process.env.MYSQL_URL) {
            throw new Error('MYSQL_URL environment variable is required for MySQL database');
        }

        this.pool = createPool({
            uri: process.env.MYSQL_URL,
            waitForConnections: true,
            connectionLimit: 10,
            queueLimit: 0,
            multipleStatements: true, // Required for initTables script
            dateStrings: true, // Return dates as strings to handle BigInts/Dates uniformly if needed
            enableKeepAlive: true,
            keepAliveInitialDelay: 0
        });
    }

    private initializationPromise: Promise<void> | null = null;

    private async ensureInitialized() {
        if (this.initialized) return;

        if (!this.initializationPromise) {
            this.initializationPromise = this.initTables()
                .then(() => {
                    this.initialized = true;
                })
                .catch((err) => {
                    console.error('Failed to initialize MySQL tables:', err);
                    this.initializationPromise = null;
                });
        }

        await this.initializationPromise;
    }


    private async query<T extends any = any>(sql: string, params: any[] = []): Promise<[T, any]> {
        let lastError;
        for (let i = 0; i < 3; i++) {
            try {
                return await this.pool.query(sql, params) as any;
            } catch (error: any) {
                lastError = error;
                if (error.code === 'ECONNRESET' || error.code === 'PROTOCOL_CONNECTION_LOST' || error.code === 'EPIPE') {
                    // console.warn(`Retrying query due to ${error.code} (Attempt ${i + 1}/3)`);
                    await new Promise(resolve => setTimeout(resolve, 100)); // Small delay
                    continue;
                }
                throw error;
            }
        }
        throw lastError;
    }

    private async initTables() {
        // MySQL Schema Definition
        // Using CHAR(36) for UUIDs
        // Using JSON for JSONB
        // Using BIGINT for Timestamps
        // Using TINYINT(1) for Boolean
        const sql = `
            CREATE TABLE IF NOT EXISTS global_config (
                \`key\` VARCHAR(255) PRIMARY KEY,
                \`value\` LONGTEXT NOT NULL,
                updated_at BIGINT NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS users (
                id CHAR(36) PRIMARY KEY,
                username VARCHAR(255) UNIQUE NOT NULL,
                password VARCHAR(255) NOT NULL,
                role VARCHAR(50) NOT NULL,
                status VARCHAR(50) NOT NULL,
                max_subscriptions INTEGER,
                token_version VARCHAR(64) DEFAULT '',
                nickname VARCHAR(100),
                avatar TEXT,
                totp_secret TEXT,
                totp_enabled TINYINT(1) DEFAULT 0,
                created_at BIGINT NOT NULL,
                INDEX idx_users_username (username)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure totp_secret column exists (Migration)
            SELECT count(*) INTO @exist_totp_secret FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'totp_secret';
            SET @query = IF(@exist_totp_secret=0, 'ALTER TABLE users ADD COLUMN totp_secret TEXT', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure totp_enabled column exists (Migration)
            SELECT count(*) INTO @exist_totp_enabled FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'totp_enabled';
            SET @query = IF(@exist_totp_enabled=0, 'ALTER TABLE users ADD COLUMN totp_enabled TINYINT(1) DEFAULT 0', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            CREATE TABLE IF NOT EXISTS subscriptions (
                token VARCHAR(255) PRIMARY KEY,
                username VARCHAR(255) NOT NULL,
                user_id CHAR(36),
                remark VARCHAR(255),
                group_id VARCHAR(255),
                rule_id VARCHAR(255),
                custom_rules TEXT,
                selected_sources JSON,
                enabled TINYINT(1) DEFAULT 1,
                auto_disabled TINYINT(1) DEFAULT 0,
                created_at BIGINT NOT NULL,
                INDEX idx_subscriptions_username (username),
                INDEX idx_subscriptions_user_id (user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure user_id column exists (Migration)
            SELECT count(*) INTO @exist_sub_user_id FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'subscriptions' AND column_name = 'user_id';
            SET @query = IF(@exist_sub_user_id=0, 'ALTER TABLE subscriptions ADD COLUMN user_id CHAR(36)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure auto_disabled column exists (Migration)
            SELECT count(*) INTO @exist_auto_disabled FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'subscriptions' AND column_name = 'auto_disabled';
            SET @query = IF(@exist_auto_disabled=0, 'ALTER TABLE subscriptions ADD COLUMN auto_disabled TINYINT(1) DEFAULT 0', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Backfill user_id from username
            UPDATE subscriptions s SET s.user_id = (SELECT u.id FROM users u WHERE u.username = s.username) WHERE s.user_id IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.username = s.username);

            CREATE TABLE IF NOT EXISTS sessions (
                session_id VARCHAR(255) PRIMARY KEY,
                username VARCHAR(255) NOT NULL,
                role VARCHAR(50) NOT NULL,
                created_at BIGINT NOT NULL DEFAULT 0,
                expires_at BIGINT NOT NULL,
                user_id CHAR(36),
                token_version VARCHAR(64) DEFAULT '',
                nickname VARCHAR(100),
                avatar TEXT,
                ip VARCHAR(45),
                ip_location VARCHAR(255),
                ua TEXT,
                device_info VARCHAR(255),
                last_active BIGINT DEFAULT 0,
                INDEX idx_sessions_expires (expires_at),
                INDEX idx_sessions_user (user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
            
            -- Ensure ip_location column exists
            -- User request: Just add the column, don't rename old 'location'.
            
            SELECT count(*) INTO @exist FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sessions' AND column_name = 'ip_location';
            SET @query = IF(@exist=0, 'ALTER TABLE sessions ADD COLUMN ip_location VARCHAR(255)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure isp column exists
            SELECT count(*) INTO @exist_isp FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sessions' AND column_name = 'isp';
            SET @query = IF(@exist_isp=0, 'ALTER TABLE sessions ADD COLUMN isp VARCHAR(255)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure login_method column exists
            SELECT count(*) INTO @exist_login_method FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sessions' AND column_name = 'login_method';
            SET @query = IF(@exist_login_method=0, 'ALTER TABLE sessions ADD COLUMN login_method VARCHAR(50)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure client_id column exists in sessions
            SELECT count(*) INTO @exist_sess_cid FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sessions' AND column_name = 'client_id';
            SET @query = IF(@exist_sess_cid=0, 'ALTER TABLE sessions ADD COLUMN client_id VARCHAR(255)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Change token_version from INTEGER to VARCHAR for nanoid support
            ALTER TABLE users MODIFY COLUMN token_version VARCHAR(64) DEFAULT '';
            ALTER TABLE sessions MODIFY COLUMN token_version VARCHAR(64) DEFAULT '';

            CREATE TABLE IF NOT EXISTS refresh_tokens (
                id VARCHAR(255) PRIMARY KEY,
                user_id CHAR(36) NOT NULL,
                username VARCHAR(255) NOT NULL,
                token TEXT NOT NULL,
                ip VARCHAR(45),
                ua TEXT,
                device_info VARCHAR(255),
                client_id VARCHAR(255),
                login_method VARCHAR(50),
                created_at BIGINT NOT NULL,
                expires_at BIGINT NOT NULL,
                last_active BIGINT NOT NULL,
                INDEX idx_refresh_tokens_user (user_id),
                INDEX idx_refresh_tokens_token (token(255))
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure ip_location column exists in refresh_tokens
            SELECT count(*) INTO @exist_rt_loc FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'refresh_tokens' AND column_name = 'ip_location';
            SET @query = IF(@exist_rt_loc=0, 'ALTER TABLE refresh_tokens ADD COLUMN ip_location VARCHAR(255)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure isp column exists in refresh_tokens
            SELECT count(*) INTO @exist_rt_isp FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'refresh_tokens' AND column_name = 'isp';
            SET @query = IF(@exist_rt_isp=0, 'ALTER TABLE refresh_tokens ADD COLUMN isp VARCHAR(255)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure login_method column exists in refresh_tokens
            SELECT count(*) INTO @exist_rt_lm FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'refresh_tokens' AND column_name = 'login_method';
            SET @query = IF(@exist_rt_lm=0, 'ALTER TABLE refresh_tokens ADD COLUMN login_method VARCHAR(50)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure client_id column exists in refresh_tokens
            SELECT count(*) INTO @exist_rt_cid FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'refresh_tokens' AND column_name = 'client_id';
            SET @query = IF(@exist_rt_cid=0, 'ALTER TABLE refresh_tokens ADD COLUMN client_id VARCHAR(255)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            CREATE TABLE IF NOT EXISTS custom_config (
                id VARCHAR(255) PRIMARY KEY,
                user_id CHAR(36) NOT NULL,
                type VARCHAR(50) NOT NULL, -- 'group' or 'rule'
                name VARCHAR(255) NOT NULL,
                content TEXT,
                is_global TINYINT(1) DEFAULT 0,
                updated_at BIGINT NOT NULL,
                INDEX idx_config_user (user_id),
                INDEX idx_config_type (type)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS upstream_sources (
                name VARCHAR(255) PRIMARY KEY,
                url TEXT NOT NULL,
                cache_duration INTEGER DEFAULT 60,
                is_default TINYINT(1) DEFAULT 0,
                enabled TINYINT(1) DEFAULT 1,
                last_updated BIGINT,
                status VARCHAR(50),
                error TEXT,
                traffic_upload BIGINT DEFAULT 0,
                traffic_download BIGINT DEFAULT 0,
                traffic_total BIGINT DEFAULT 0,
                traffic_expire BIGINT DEFAULT 0
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure enabled column exists in upstream_sources
            SELECT count(*) INTO @exist_us_enabled FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'upstream_sources' AND column_name = 'enabled';
            SET @query = IF(@exist_us_enabled=0, 'ALTER TABLE upstream_sources ADD COLUMN enabled TINYINT(1) DEFAULT 1', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure type column exists in upstream_sources (for static sources)
            SELECT count(*) INTO @exist_us_type FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'upstream_sources' AND column_name = 'type';
            SET @query = IF(@exist_us_type=0, 'ALTER TABLE upstream_sources ADD COLUMN type VARCHAR(50) DEFAULT ''url''', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Make url column nullable for static sources
            ALTER TABLE upstream_sources MODIFY COLUMN url TEXT NULL;

            CREATE TABLE IF NOT EXISTS cache (
                \`key\` VARCHAR(255) PRIMARY KEY,
                value LONGTEXT NOT NULL,
                expires_at BIGINT NOT NULL,
                INDEX idx_cache_expires (expires_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS proxies (
                id VARCHAR(255) PRIMARY KEY,
                name VARCHAR(255),
                type VARCHAR(50),
                source VARCHAR(255),
                config JSON,
                created_at BIGINT,
                INDEX idx_proxies_source (source)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS proxy_groups (
                id VARCHAR(255) PRIMARY KEY,
                name VARCHAR(255),
                type VARCHAR(50),
                source VARCHAR(255),
                proxies JSON,
                config JSON,
                priority INTEGER DEFAULT 0,
                created_at BIGINT,
                INDEX idx_groups_source (source)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS rules (
                id VARCHAR(255) PRIMARY KEY,
                rule_text TEXT,
                priority INTEGER DEFAULT 0,
                source VARCHAR(255),
                created_at BIGINT,
                INDEX idx_rules_source (source)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS upstream_config (
                 \`key\` VARCHAR(255),
                 value JSON,
                 source VARCHAR(255),
                 PRIMARY KEY (\`key\`, source)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

             CREATE TABLE IF NOT EXISTS api_access_logs (
                id CHAR(36) PRIMARY KEY,
                token VARCHAR(255),
                username VARCHAR(255),
                user_id CHAR(36),
                nickname VARCHAR(255),
                ip VARCHAR(45),
                ua TEXT,
                status INTEGER,
                timestamp BIGINT,
                api_type VARCHAR(50),
                request_method VARCHAR(20),
                INDEX idx_api_logs_username (username),
                INDEX idx_api_logs_user_id (user_id),
                INDEX idx_api_logs_timestamp (timestamp)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure user_id column exists in api_access_logs
            SELECT count(*) INTO @exist_api_uid FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'api_access_logs' AND column_name = 'user_id';
            SET @query = IF(@exist_api_uid=0, 'ALTER TABLE api_access_logs ADD COLUMN user_id CHAR(36)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            CREATE TABLE IF NOT EXISTS web_access_logs (
                id CHAR(36) PRIMARY KEY,
                path VARCHAR(255),
                ip VARCHAR(45),
                ua TEXT,
                username VARCHAR(255),
                user_id CHAR(36),
                nickname VARCHAR(255),
                status INTEGER,
                timestamp BIGINT,
                INDEX idx_web_logs_username (username),
                INDEX idx_web_logs_user_id (user_id),
                INDEX idx_web_logs_timestamp (timestamp)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure user_id column exists in web_access_logs
            SELECT count(*) INTO @exist_web_uid FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'web_access_logs' AND column_name = 'user_id';
            SET @query = IF(@exist_web_uid=0, 'ALTER TABLE web_access_logs ADD COLUMN user_id CHAR(36)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            CREATE TABLE IF NOT EXISTS system_logs (
                id CHAR(36) PRIMARY KEY,
                category VARCHAR(50),
                message TEXT,
                details JSON,
                status VARCHAR(20),
                timestamp BIGINT,
                INDEX idx_sys_logs_category (category),
                INDEX idx_sys_logs_timestamp (timestamp)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            CREATE TABLE IF NOT EXISTS passkeys (
                id VARCHAR(255) PRIMARY KEY,
                user_id CHAR(36) NOT NULL,
                public_key TEXT NOT NULL,
                counter BIGINT NOT NULL DEFAULT 0,
                transports JSON,
                name VARCHAR(255),
                aaguid VARCHAR(36),
                created_at BIGINT NOT NULL,
                last_used BIGINT NOT NULL,
                INDEX idx_passkeys_user (user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

            -- Ensure aaguid column exists (Migration)
            SELECT count(*) INTO @exist_aaguid FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'passkeys' AND column_name = 'aaguid';
            SET @query = IF(@exist_aaguid=0, 'ALTER TABLE passkeys ADD COLUMN aaguid VARCHAR(36)', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            CREATE TABLE IF NOT EXISTS oauth_providers (
                id VARCHAR(255) PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                type VARCHAR(50) NOT NULL,
                icon VARCHAR(255),
                client_id VARCHAR(255) NOT NULL,
                client_secret VARCHAR(255) NOT NULL,
                authorization_url VARCHAR(512),
                token_url VARCHAR(512),
                user_info_url VARCHAR(512),
                scope VARCHAR(512),
                enabled BOOLEAN DEFAULT TRUE,
                force_consent BOOLEAN DEFAULT TRUE,
                allow_auto_create BOOLEAN DEFAULT FALSE,
                created_at BIGINT NOT NULL
            );

            -- Ensure force_consent column exists (Migration)
            SELECT count(*) INTO @exist_force_consent FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'oauth_providers' AND column_name = 'force_consent';
            SET @query = IF(@exist_force_consent=0, 'ALTER TABLE oauth_providers ADD COLUMN force_consent TINYINT(1) DEFAULT 1', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            -- Ensure allow_auto_create column exists (Migration)
            SELECT count(*) INTO @exist_allow_auto_create FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'oauth_providers' AND column_name = 'allow_auto_create';
            SET @query = IF(@exist_allow_auto_create=0, 'ALTER TABLE oauth_providers ADD COLUMN allow_auto_create TINYINT(1) DEFAULT 0', 'SELECT "Column already exists"');
            PREPARE stmt FROM @query;
            EXECUTE stmt;

            CREATE TABLE IF NOT EXISTS user_oauth_bindings (
                id VARCHAR(255) PRIMARY KEY,
                user_id CHAR(36) NOT NULL,
                provider_id VARCHAR(255) NOT NULL,
                provider_user_id VARCHAR(255) NOT NULL,
                provider_username VARCHAR(255),
                provider_avatar TEXT,
                access_token TEXT,
                refresh_token TEXT,
                token_expires_at BIGINT,
                created_at BIGINT NOT NULL,
                INDEX idx_oauth_bindings_user (user_id),
                UNIQUE INDEX idx_oauth_bindings_provider_user (provider_id, provider_user_id)
            );
        `;

        await this.pool.query(sql);
    }

    // User Operations
    async getUser(username: string): Promise<User | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM users WHERE username = ?', [username]);
        if (rows.length === 0) return null;

        const row = rows[0];
        return {
            id: row.id,
            username: row.username,
            password: row.password,
            role: row.role,
            status: row.status,
            maxSubscriptions: row.max_subscriptions,
            tokenVersion: row.token_version,
            nickname: row.nickname,
            avatar: row.avatar,
            totpSecret: row.totp_secret,
            totpEnabled: !!row.totp_enabled,
            createdAt: Number(row.created_at)
        };
    }

    async getUserById(id: string): Promise<User | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM users WHERE id = ?', [id]);
        if (rows.length === 0) return null;

        const row = rows[0];
        return {
            id: row.id,
            username: row.username,
            password: row.password,
            role: row.role,
            status: row.status,
            maxSubscriptions: row.max_subscriptions,
            tokenVersion: row.token_version,
            nickname: row.nickname,
            avatar: row.avatar,
            totpSecret: row.totp_secret,
            totpEnabled: !!row.totp_enabled,
            createdAt: Number(row.created_at)
        };
    }

    async setUser(username: string, data: User): Promise<void> {
        await this.ensureInitialized();

        // Check if user exists to decide on ID
        const existing = await this.getUser(username);
        const id = existing?.id || randomUUID();

        // MySQL UPSERT: INSERT ... ON DUPLICATE KEY UPDATE
        await this.pool.query(
            `INSERT INTO users (id, username, password, role, status, max_subscriptions, token_version, nickname, avatar, totp_secret, totp_enabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 password = VALUES(password),
                 role = VALUES(role),
                 status = VALUES(status),
                 max_subscriptions = VALUES(max_subscriptions),
                 token_version = VALUES(token_version),
                 nickname = VALUES(nickname),
                 avatar = VALUES(avatar),
                 totp_secret = VALUES(totp_secret),
                 totp_enabled = VALUES(totp_enabled)`,
            [id, username, data.password, data.role, data.status, data.maxSubscriptions, data.tokenVersion || '', data.nickname, data.avatar, data.totpSecret, data.totpEnabled || false, data.createdAt]
        );
    }

    async renameUser(oldUsername: string, newUsername: string): Promise<void> {
        const conn = await this.pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query('UPDATE users SET username = ? WHERE username = ?', [newUsername, oldUsername]);
            await conn.query('UPDATE subscriptions SET username = ? WHERE username = ?', [newUsername, oldUsername]);
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    async deleteUser(username: string): Promise<void> {
        await this.ensureInitialized();
        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();
            const [userRows] = await connection.query<any[]>('SELECT id FROM users WHERE username = ?', [username]);
            const userId = userRows[0]?.id;
            if (userId) {
                await connection.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
                await connection.query('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
                await connection.query('DELETE FROM passkeys WHERE user_id = ?', [userId]);
                await connection.query('DELETE FROM subscriptions WHERE user_id = ?', [userId]);
            }
            await connection.query('DELETE FROM users WHERE username = ?', [username]);
            await connection.commit();
        } catch (e) {
            await connection.rollback();
            throw e;
        } finally {
            connection.release();
        }
    }

    async getAllUsers(page: number = 1, limit: number = 20, search?: string): Promise<PaginatedResult<User & { username: string }>> {
        await this.ensureInitialized();
        const offset = (page - 1) * limit;

        let query = 'SELECT * FROM users';
        let params: any[] = [];

        if (search) {
            query += ' WHERE username LIKE ? OR nickname LIKE ?';
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
        }

        query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        // MySQL LIMIT requires integer
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);

        // Count query
        let countQuery = 'SELECT COUNT(*) as total FROM users';
        let countParams: any[] = [];

        if (search) {
            countQuery += ' WHERE username LIKE ? OR nickname LIKE ?';
            countParams.push(`%${search}%`, `%${search}%`);
        }

        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);

        return {
            data: rows.map(row => ({
                id: row.id,
                username: row.username,
                password: row.password,
                role: row.role,
                status: row.status,
                maxSubscriptions: row.max_subscriptions,
                tokenVersion: row.token_version,
                nickname: row.nickname,
                avatar: row.avatar,
                totpEnabled: row.totp_enabled === 1 || row.totp_enabled === true,
                createdAt: Number(row.created_at)
            })),
            total: countRows[0].total
        };
    }

    async userExists(username: string): Promise<boolean> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT 1 FROM users WHERE username = ?', [username]);
        return rows.length > 0;
    }



    async getSubscriptionsBySource(sourceName: string): Promise<Array<SubData & { token: string }>> {
        await this.ensureInitialized();
        // Check both:
        // 1. selected_sources contains sourceName (JSON array check)
        // 2. selected_sources is NULL or empty (implies ALL sources, so it includes this one)
        const [rows] = await this.pool.query<any[]>(
            `SELECT * FROM subscriptions WHERE 
             selected_sources IS NULL 
             OR selected_sources = '[]'
             OR JSON_CONTAINS(selected_sources, ?)`,
            [JSON.stringify(sourceName)]
        );

        return rows.map(row => ({
            token: row.token,
            username: row.username,
            userId: row.user_id || undefined,
            remark: row.remark,
            groupId: row.group_id,
            ruleId: row.rule_id,
            customRules: row.custom_rules,
            selectedSources: typeof row.selected_sources === 'string' ? JSON.parse(row.selected_sources) : row.selected_sources,
            enabled: !!row.enabled,
            autoDisabled: !!row.auto_disabled,
            createdAt: Number(row.created_at)
        }));
    }

    // Session Operations
    async createSession(sessionId: string, data: Session, ttl: number): Promise<void> {
        await this.ensureInitialized();
        const expiresAt = Date.now() + (ttl * 1000);

        let location = data.ipLocation;
        let isp = data.isp;

        if (!location && data.ip) {
            // New Session: try to get location
            const locInfo = await getLocation(data.ip).catch(() => ({ location: undefined, isp: undefined }));
            location = locInfo.location;
            isp = locInfo.isp;
        }

        await this.pool.query(
            `INSERT INTO sessions (session_id, role, created_at, expires_at, user_id, token_version, nickname, avatar, ip, ip_location, isp, ua, device_info, client_id, last_active, login_method)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                role = VALUES(role),
                expires_at = VALUES(expires_at),
                token_version = VALUES(token_version),
                nickname = VALUES(nickname),
                avatar = VALUES(avatar),
                client_id = VALUES(client_id),
                last_active = VALUES(last_active),
                login_method = VALUES(login_method)`,
            [sessionId, data.role, Date.now(), expiresAt, data.userId, data.tokenVersion || '', data.nickname, data.avatar, data.ip, location, isp, data.ua, data.deviceInfo, data.clientId, data.lastActive || Date.now(), data.loginMethod]
        );
    }

    async getSession(sessionId: string, currentIp?: string): Promise<Session | null> {
        if (!sessionId) return null;
        await this.ensureInitialized();

        // Lazy cleanup
        if (Math.random() < 0.1) {
            this.cleanupExpiredSessions();
        }

        const [rows] = await this.query<any[]>(`SELECT s.*, u.username as username FROM sessions s LEFT JOIN users u ON s.user_id = u.id WHERE s.session_id = ? AND s.expires_at > ?`, [sessionId, Date.now()]);
        if (rows.length === 0) return null;

        const row = rows[0];
        const lastActive = Number(row.last_active);
        const storedIp = row.ip;
        const storedLocation = row.ip_location;
        const storedIsp = row.isp;

        // If IP Changed, update immediately (reset last_active too because it's an activity)
        // Also update if location is missing but we have an IP
        if (currentIp && (currentIp !== storedIp || !storedLocation)) {
            // Fetch new location if IP changed OR if we just want to backfill missing location
            let newLocation = storedLocation;
            let newIsp = storedIsp;

            if (currentIp !== storedIp || !storedLocation) {
                const locInfo = await getLocation(currentIp).catch(() => ({ location: undefined, isp: undefined }));
                newLocation = locInfo.location;
                newIsp = locInfo.isp;
            }

            await this.query('UPDATE sessions SET ip = ?, ip_location = ?, isp = ?, last_active = ?, expires_at = ? WHERE session_id = ?', [currentIp, newLocation, newIsp, Date.now(), Date.now() + 7 * 24 * 60 * 60 * 1000, sessionId]);

            // Update the row object for return
            row.ip = currentIp;
            row.ip_location = newLocation;
            row.isp = newIsp;
        }
        // Otherwise, optimize: Update last active only if more than 60 seconds have passed
        else if (Date.now() - lastActive > 60 * 1000) {
            await this.query('UPDATE sessions SET last_active = ?, expires_at = ? WHERE session_id = ?', [Date.now(), Date.now() + 7 * 24 * 60 * 60 * 1000, sessionId]);
        }

        return {
            userId: row.user_id,
            username: row.username,
            role: row.role,
            tokenVersion: row.token_version,
            nickname: row.nickname,
            avatar: row.avatar,
            ip: row.ip,
            ipLocation: row.ip_location,
            isp: row.isp,
            ua: row.ua,
            deviceInfo: row.device_info,
            clientId: row.client_id,
            lastActive: Number(row.last_active),
            loginMethod: row.login_method
        };
    }

    async deleteSession(sessionId: string): Promise<boolean> {
        const [result] = await this.pool.query<any>('DELETE FROM sessions WHERE session_id = ?', [sessionId]);
        return (result.affectedRows || 0) > 0;
    }

    async deleteUserSession(userId: string, sessionId: string): Promise<boolean> {
        const [result] = await this.pool.query<any>('DELETE FROM sessions WHERE session_id = ? AND user_id = ?', [sessionId, userId]);
        return (result.affectedRows || 0) > 0;
    }

    async getUserSessions(userId: string): Promise<Session[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>(`SELECT s.*, u.username as username FROM sessions s LEFT JOIN users u ON s.user_id = u.id WHERE s.user_id = ? AND s.expires_at > ? ORDER BY s.last_active DESC`, [userId, Date.now()]);

        return rows.map(row => ({
            sessionId: row.session_id, // Add sessionId to return type if needed by caller, but interface matches Session
            userId: row.user_id,
            username: row.username,
            role: row.role,
            tokenVersion: row.token_version,
            nickname: row.nickname,
            avatar: row.avatar,
            ip: row.ip,
            ipLocation: row.ip_location,
            isp: row.isp,
            ua: row.ua,
            deviceInfo: row.device_info,
            clientId: row.client_id,
            lastActive: Number(row.last_active),
            loginMethod: row.login_method
        }));
    }

    async getAllSessions(page: number = 1, limit: number = 20, search?: string): Promise<PaginatedResult<Session & { sessionId: string }>> {
        await this.ensureInitialized();
        const offset = (page - 1) * limit;

        let query = `SELECT s.*, u.username as username FROM sessions s LEFT JOIN users u ON s.user_id = u.id WHERE s.expires_at > ?`;
        let params: any[] = [Date.now()];

        if (search) {
            query += ' AND (u.username LIKE ? OR s.nickname LIKE ? OR s.ip LIKE ?)';
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
        }

        query += ' ORDER BY s.last_active DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);

        // Count
        let countQuery = 'SELECT COUNT(*) as total FROM sessions s LEFT JOIN users u ON s.user_id = u.id WHERE s.expires_at > ?';
        let countParams: any[] = [Date.now()];

        if (search) {
            countQuery += ' AND (u.username LIKE ? OR s.nickname LIKE ? OR s.ip LIKE ?)';
            countParams.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);

        return {
            data: rows.map(row => ({
                sessionId: row.session_id,
                userId: row.user_id,
                username: row.username,
                role: row.role,
                tokenVersion: row.token_version,
                nickname: row.nickname,
                avatar: row.avatar,
                ip: row.ip,
                ipLocation: row.ip_location,
                isp: row.isp,
                ua: row.ua,
                deviceInfo: row.device_info,
                lastActive: Number(row.last_active),
                loginMethod: row.login_method
            })),
            total: countRows[0].total
        };
    }

    async deleteAllUserSessions(userId: string): Promise<void> {
        await this.pool.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
    }

    async cleanupExpiredSessions(): Promise<number> {
        const [result] = await this.query<any>('DELETE FROM sessions WHERE expires_at < ?', [Date.now()]);
        return result.affectedRows;
    }

    // Refresh Tokens
    async createRefreshToken(token: RefreshToken): Promise<void> {
        await this.ensureInitialized();

        let location = token.ipLocation;
        let isp = token.isp;

        if (!location && token.ip) {
            const locInfo = await getLocation(token.ip).catch(() => ({ location: undefined, isp: undefined }));
            location = locInfo.location;
            isp = locInfo.isp;
        }

        await this.pool.query(
            `INSERT INTO refresh_tokens (id, user_id, token, ip, ip_location, isp, ua, device_info, client_id, login_method, created_at, expires_at, last_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [token.id, token.userId, token.token, token.ip, location, isp, token.ua, token.deviceInfo, token.clientId, token.loginMethod || null, token.createdAt, token.expiresAt, token.lastActive]
        );
    }

    async getRefreshToken(tokenString: string, currentIp?: string, currentUa?: string): Promise<RefreshToken | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>(`SELECT r.*, u.username as username FROM refresh_tokens r LEFT JOIN users u ON r.user_id = u.id WHERE r.token = ?`, [tokenString]);
        if (rows.length === 0) return null;

        const row = rows[0];

        // Update last active and optionally IP/UA
        const now = Date.now();
        let query = 'UPDATE refresh_tokens SET last_active = ?';
        const params: any[] = [now];

        if (currentIp && currentIp !== row.ip) {
            const locInfo = await getLocation(currentIp).catch(() => ({ location: undefined, isp: undefined }));
            query += ', ip = ?, ip_location = ?, isp = ?';
            params.push(currentIp, locInfo.location, locInfo.isp);
        }
        if (currentUa && currentUa !== row.ua) {
            query += ', ua = ?';
            params.push(currentUa);
        }

        query += ' WHERE id = ?';
        params.push(row.id);

        await this.pool.query(query, params);

        return {
            id: row.id,
            userId: row.user_id,
            username: row.username,
            token: row.token,
            ip: row.ip,
            ipLocation: row.ip_location,
            isp: row.isp,
            ua: row.ua,
            deviceInfo: row.device_info,
            clientId: row.client_id,
            loginMethod: row.login_method || undefined,
            createdAt: Number(row.created_at),
            expiresAt: Number(row.expires_at),
            lastActive: Number(row.last_active)
        };
    }

    async deleteRefreshToken(tokenString: string): Promise<boolean> {
        const [result] = await this.pool.query<any>('DELETE FROM refresh_tokens WHERE token = ?', [tokenString]);
        return (result.affectedRows || 0) > 0;
    }

    async deleteRefreshTokenById(id: string): Promise<boolean> {
        const [result] = await this.pool.query<any>('DELETE FROM refresh_tokens WHERE id = ?', [id]);
        return (result.affectedRows || 0) > 0;
    }

    async deleteUserRefreshToken(userId: string, tokenId: string): Promise<boolean> {
        const [result] = await this.pool.query<any>('DELETE FROM refresh_tokens WHERE id = ? AND user_id = ?', [tokenId, userId]);
        return (result.affectedRows || 0) > 0;
    }

    async deleteAllUserRefreshTokens(userId: string): Promise<void> {
        await this.pool.query('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
    }

    async getUserRefreshTokens(userId: string): Promise<RefreshToken[]> {
        await this.ensureInitialized();
        // Probabilistic cleanup
        if (Math.random() < 0.1) {
            await this.pool.query('DELETE FROM refresh_tokens WHERE expires_at < ?', [Date.now()]);
        }

        const [rows] = await this.pool.query<any[]>(`SELECT r.*, u.username as username FROM refresh_tokens r LEFT JOIN users u ON r.user_id = u.id WHERE r.user_id = ? ORDER BY r.last_active DESC`, [userId]);

        return rows.map(row => ({
            id: row.id,
            userId: row.user_id,
            username: row.username,
            token: row.token,
            ip: row.ip,
            ipLocation: row.ip_location,
            isp: row.isp,
            ua: row.ua,
            deviceInfo: row.device_info,
            clientId: row.client_id,
            loginMethod: row.login_method || undefined,
            createdAt: Number(row.created_at),
            expiresAt: Number(row.expires_at),
            lastActive: Number(row.last_active)
        }));
    }

    async getAllRefreshTokens(page: number = 1, limit: number = 20, search?: string): Promise<PaginatedResult<RefreshToken>> {
        await this.ensureInitialized();
        const offset = (page - 1) * limit;

        // Probabilistic cleanup
        if (Math.random() < 0.1) {
            await this.pool.query('DELETE FROM refresh_tokens WHERE expires_at < ?', [Date.now()]);
        }

        let query = `SELECT r.*, u.username as username FROM refresh_tokens r LEFT JOIN users u ON r.user_id = u.id`;
        let params: any[] = [];

        if (search) {
            query += ' WHERE u.username LIKE ? OR r.ip LIKE ?';
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
        }

        query += ' ORDER BY r.last_active DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);

        // Count
        let countQuery = 'SELECT COUNT(*) as total FROM refresh_tokens r LEFT JOIN users u ON r.user_id = u.id';
        let countParams: any[] = [];

        if (search) {
            countQuery += ' WHERE u.username LIKE ? OR r.ip LIKE ?';
            countParams.push(`%${search}%`, `%${search}%`);
        }

        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);

        return {
            data: rows.map(row => ({
                id: row.id,
                userId: row.user_id,
                username: row.username,
                token: row.token,
                ip: row.ip,
                ipLocation: row.ip_location,
                isp: row.isp,
                ua: row.ua,
                deviceInfo: row.device_info,
                clientId: row.client_id,
                loginMethod: row.login_method || undefined,
                createdAt: Number(row.created_at),
                expiresAt: Number(row.expires_at),
                lastActive: Number(row.last_active)
            })),
            total: countRows[0].total
        };
    }

    async cleanupExpiredRefreshTokens(): Promise<number> {
        const [result] = await this.pool.query<any>('DELETE FROM refresh_tokens WHERE expires_at < ?', [Date.now()]);
        return result.affectedRows;
    }

    // Subscription Operations
    async createSubscription(token: string, username: string, userId: string, data: SubData): Promise<void> {
        await this.ensureInitialized();

        await this.pool.query(
            `INSERT INTO subscriptions (token, username, user_id, remark, group_id, rule_id, custom_rules, selected_sources, enabled, auto_disabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [token, username, userId, data.remark, data.groupId, data.ruleId, data.customRules, JSON.stringify(data.selectedSources || []), data.enabled, data.autoDisabled || false, data.createdAt]
        );
    }

    async getSubscription(token: string): Promise<(SubData & { token: string }) | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM subscriptions WHERE token = ?', [token]);
        if (rows.length === 0) return null;

        const row = rows[0];
        return {
            token: row.token,
            username: row.username,
            userId: row.user_id || undefined,
            remark: row.remark,
            groupId: row.group_id,
            ruleId: row.rule_id,
            customRules: row.custom_rules,
            selectedSources: typeof row.selected_sources === 'string' ? JSON.parse(row.selected_sources) : row.selected_sources,
            enabled: !!row.enabled,
            autoDisabled: !!row.auto_disabled,
            createdAt: Number(row.created_at)
        };
    }

    async deleteSubscription(token: string, userId?: string): Promise<void> {
        if (userId) {
            await this.pool.query('DELETE FROM subscriptions WHERE token = ? AND user_id = ?', [token, userId]);
        } else {
            await this.pool.query('DELETE FROM subscriptions WHERE token = ?', [token]);
        }
    }

    async updateSubscription(token: string, data: SubData): Promise<void> {
        await this.pool.query(
            `UPDATE subscriptions SET
                remark = ?,
                group_id = ?,
                rule_id = ?,
                custom_rules = ?,
                selected_sources = ?,
                enabled = ?,
                auto_disabled = ?
             WHERE token = ?`,
            [data.remark, data.groupId, data.ruleId, data.customRules, JSON.stringify(data.selectedSources || []), data.enabled, data.autoDisabled || false, token]
        );
    }

    async getUserSubscriptions(userId: string): Promise<Array<SubData & { token: string }>> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC', [userId]);

        return rows.map(row => ({
            token: row.token,
            username: row.username,
            userId: row.user_id || undefined,
            remark: row.remark,
            groupId: row.group_id,
            ruleId: row.rule_id,
            customRules: row.custom_rules,
            selectedSources: typeof row.selected_sources === 'string' ? JSON.parse(row.selected_sources) : row.selected_sources,
            enabled: !!row.enabled,
            autoDisabled: !!row.auto_disabled,
            createdAt: Number(row.created_at)
        }));
    }

    async getAllSubscriptions(page: number = 1, limit: number = 10, search?: string): Promise<PaginatedResult<SubData & { token: string }>> {
        await this.ensureInitialized();
        const offset = (page - 1) * limit;
        let query = 'SELECT s.*, c.expires_at as cache_time FROM subscriptions s LEFT JOIN cache c ON c.`key` = CONCAT(\'cache:subscription:\', s.token)';
        let countQuery = 'SELECT COUNT(*) as count FROM subscriptions s';
        const params: any[] = [];
        const countParams: any[] = [];

        if (search) {
            // Search in username, remark, token
            const searchClause = ' WHERE s.username LIKE ? OR s.remark LIKE ? OR s.token LIKE ?';
            query += searchClause;
            countQuery += searchClause;
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
            countParams.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);
        const total = countRows[0].count;

        query += ' ORDER BY s.created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);

        const data = rows.map((row) => ({
            token: row.token,
            username: row.username,
            userId: row.user_id || undefined,
            remark: row.remark,
            groupId: row.group_id,
            ruleId: row.rule_id,
            customRules: row.custom_rules,
            selectedSources: typeof row.selected_sources === 'string' ? JSON.parse(row.selected_sources) : row.selected_sources,
            enabled: Boolean(row.enabled),
            autoDisabled: Boolean(row.auto_disabled),
            createdAt: Number(row.created_at),
            cacheTime: row.cache_time ? Number(row.cache_time) : undefined,
        }));

        return {
            data,
            total,
        };
    }

    async isSubscriptionOwner(userId: string, token: string): Promise<boolean> {
        const [rows] = await this.pool.query<any[]>('SELECT 1 FROM subscriptions WHERE token = ? AND user_id = ?', [token, userId]);
        return rows.length > 0;
    }

    // Config & Other Operations
    async getGlobalConfig(): Promise<GlobalConfig> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM global_config');

        const config: any = {};
        rows.forEach(row => {
            try {
                config[row.key] = JSON.parse(row.value);
            } catch {
                config[row.key] = row.value;
            }
        });

        return {
            maxUserSubscriptions: config.maxUserSubscriptions ?? 10,
            logRetentionDays: config.logRetentionDays ?? 30,
            ...config
        };
    }

    async setGlobalConfig(data: GlobalConfig): Promise<void> {
        await this.ensureInitialized();
        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();
            const now = Date.now();

            for (const [key, value] of Object.entries(data)) {
                if (value === undefined) continue;
                await connection.query(
                    `INSERT INTO global_config (\`key\`, \`value\`, updated_at) 
                     VALUES (?, ?, ?) 
                     ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`), updated_at = VALUES(updated_at)`,
                    [key, JSON.stringify(value), now]
                );
            }
            await connection.commit();
        } catch (e) {
            await connection.rollback();
            throw e;
        } finally {
            connection.release();
        }
    }

    // Custom Groups/Rules
    async getCustomGroups(userId: string): Promise<ConfigSet[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM custom_config WHERE (user_id = ? OR is_global = 1) AND type = "group" ORDER BY updated_at DESC', [userId]);
        return rows.map(this.mapConfigSet);
    }

    async getCustomGroup(id: string, userId: string): Promise<ConfigSet | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM custom_config WHERE id = ? AND (user_id = ? OR is_global = 1) AND type = "group"', [id, userId]);
        return rows.length > 0 ? this.mapConfigSet(rows[0]) : null;
    }

    async saveCustomGroup(id: string | null, userId: string, name: string, content: string, isGlobal: boolean = false): Promise<void> {
        await this.ensureInitialized();
        const realId = id || nanoid();
        await this.pool.query(
            `INSERT INTO custom_config (id, user_id, type, name, content, is_global, updated_at)
             VALUES (?, ?, "group", ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE name=VALUES(name), content=VALUES(content), is_global=VALUES(is_global), updated_at=VALUES(updated_at)`,
            [realId, userId, name, content, isGlobal, Date.now()]
        );
    }

    async deleteCustomGroup(id: string, userId: string): Promise<void> {
        await this.pool.query('DELETE FROM custom_config WHERE id = ? AND user_id = ? AND type = "group"', [id, userId]);
    }

    async getCustomRules(userId: string): Promise<ConfigSet[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM custom_config WHERE (user_id = ? OR is_global = 1) AND type = "rule" ORDER BY updated_at DESC', [userId]);
        return rows.map(this.mapConfigSet);
    }

    async getCustomRule(id: string, userId: string): Promise<ConfigSet | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM custom_config WHERE id = ? AND (user_id = ? OR is_global = 1) AND type = "rule"', [id, userId]);
        return rows.length > 0 ? this.mapConfigSet(rows[0]) : null;
    }

    async saveCustomRule(id: string | null, userId: string, name: string, content: string, isGlobal: boolean = false): Promise<void> {
        await this.ensureInitialized();
        const realId = id || nanoid();
        await this.pool.query(
            `INSERT INTO custom_config (id, user_id, type, name, content, is_global, updated_at)
              VALUES (?, ?, "rule", ?, ?, ?, ?)
              ON DUPLICATE KEY UPDATE name=VALUES(name), content=VALUES(content), is_global=VALUES(is_global), updated_at=VALUES(updated_at)`,
            [realId, userId, name, content, isGlobal, Date.now()]
        );
    }

    async deleteCustomRule(id: string, userId: string): Promise<void> {
        await this.pool.query('DELETE FROM custom_config WHERE id = ? AND user_id = ? AND type = "rule"', [id, userId]);
    }

    async getAllCustomGroups(): Promise<ConfigSet[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT t1.*, t2.username FROM custom_config t1 JOIN users t2 ON t1.user_id = t2.id WHERE t1.type = "group" ORDER BY t1.updated_at DESC');
        return rows.map(row => ({ ...this.mapConfigSet(row), username: row.username }));
    }

    async getAllCustomRules(): Promise<ConfigSet[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT t1.*, t2.username FROM custom_config t1 JOIN users t2 ON t1.user_id = t2.id WHERE t1.type = "rule" ORDER BY t1.updated_at DESC');
        return rows.map(row => ({ ...this.mapConfigSet(row), username: row.username }));
    }

    private mapConfigSet(row: any): ConfigSet {
        return {
            id: row.id,
            name: row.name,
            content: row.content,
            updatedAt: Number(row.updated_at),
            userId: row.user_id,
            isGlobal: !!row.is_global
        };
    }

    // Upstream Sources
    async getUpstreamSources(): Promise<UpstreamSource[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM upstream_sources ORDER BY name ASC');
        return rows.map(this.mapUpstreamSource);
    }

    async getUpstreamSource(name: string): Promise<UpstreamSource | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM upstream_sources WHERE name = ?', [name]);
        return rows.length > 0 ? this.mapUpstreamSource(rows[0]) : null;
    }

    async getUpstreamSourceByName(name: string): Promise<UpstreamSource | null> {
        return this.getUpstreamSource(name);
    }

    async createUpstreamSource(source: UpstreamSource): Promise<void> {
        await this.ensureInitialized();
        await this.pool.query(
            `INSERT INTO upstream_sources (name, type, url, cache_duration, is_default, last_updated, status, error, traffic_upload, traffic_download, traffic_total, traffic_expire)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [source.name, source.type || 'url', source.url || null, source.cacheDuration || 60, source.isDefault, source.lastUpdated || 0, source.status || 'pending', source.error, 0, 0, 0, 0]
        );
    }

    async updateUpstreamSource(name: string, source: Partial<UpstreamSource>): Promise<void> {
        const updates: string[] = [];
        const params: any[] = [];

        if (source.url !== undefined) { updates.push('url = ?'); params.push(source.url); }
        if (source.type !== undefined) { updates.push('type = ?'); params.push(source.type); }
        if (source.cacheDuration !== undefined) { updates.push('cache_duration = ?'); params.push(source.cacheDuration); }
        if (source.isDefault !== undefined) { updates.push('is_default = ?'); params.push(source.isDefault); }
        if (source.enabled !== undefined) { updates.push('enabled = ?'); params.push(source.enabled); }
        if (source.lastUpdated !== undefined) { updates.push('last_updated = ?'); params.push(source.lastUpdated); }
        if (source.status !== undefined) { updates.push('status = ?'); params.push(source.status); }
        if (source.error !== undefined) { updates.push('error = ?'); params.push(source.error); }

        if (source.traffic) {
            updates.push('traffic_upload = ?'); params.push(source.traffic.upload);
            updates.push('traffic_download = ?'); params.push(source.traffic.download);
            updates.push('traffic_total = ?'); params.push(source.traffic.total);
            updates.push('traffic_expire = ?'); params.push(source.traffic.expire);
        }

        if (updates.length > 0) {
            params.push(name);
            await this.pool.query(`UPDATE upstream_sources SET ${updates.join(', ')} WHERE name = ?`, params);
        }
    }

    async deleteUpstreamSource(name: string): Promise<void> {
        await this.pool.query('DELETE FROM upstream_sources WHERE name = ?', [name]);
    }

    async setDefaultUpstreamSource(name: string): Promise<void> {
        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();
            await connection.query('UPDATE upstream_sources SET is_default = 0');
            await connection.query('UPDATE upstream_sources SET is_default = 1 WHERE name = ?', [name]);
            await connection.commit();
        } catch (e) {
            await connection.rollback();
            throw e;
        } finally {
            connection.release();
        }
    }

    private mapUpstreamSource(row: any): UpstreamSource {
        return {
            name: row.name,
            type: row.type || 'url',
            url: row.url,
            cacheDuration: row.cache_duration,
            isDefault: !!row.is_default,
            enabled: row.enabled === undefined ? true : !!row.enabled,
            lastUpdated: Number(row.last_updated),
            status: row.status,
            error: row.error,
            traffic: {
                upload: Number(row.traffic_upload),
                download: Number(row.traffic_download),
                total: Number(row.traffic_total),
                expire: Number(row.traffic_expire)
            }
        };
    }

    // Cache
    async getCache(key: string): Promise<string | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT value FROM cache WHERE `key` = ? AND expires_at > ?', [key, Date.now()]);
        return rows.length > 0 ? rows[0].value : null;
    }

    async setCache(key: string, value: string, ttl: number = 3600): Promise<void> {
        await this.ensureInitialized();
        const expiresAt = Date.now() + (ttl * 1000);
        await this.pool.query(
            'INSERT INTO cache (`key`, value, expires_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), expires_at = VALUES(expires_at)',
            [key, value, expiresAt]
        );
    }

    async deleteCache(key: string): Promise<void> {
        await this.pool.query('DELETE FROM cache WHERE `key` = ?', [key]);
    }

    async clearAllSubscriptionCaches(): Promise<void> {
        await this.pool.query('DELETE FROM cache WHERE `key` LIKE "cache:subscription:%"');
    }

    async clearSubscriptionCache(token: string): Promise<void> {
        await this.pool.query('DELETE FROM cache WHERE `key` = ?', [`cache:subscription:${token}`]);
    }

    // Structured Data
    async saveProxies(proxies: Proxy[]): Promise<void> {
        await this.ensureInitialized();
        if (proxies.length === 0) return;

        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();

            const CHUNK_SIZE = 1000;
            for (let i = 0; i < proxies.length; i += CHUNK_SIZE) {
                const chunk = proxies.slice(i, i + CHUNK_SIZE);
                const values: any[] = [];
                const placeholders: string[] = [];

                for (const p of chunk) {
                    placeholders.push('(?, ?, ?, ?, ?, ?)');
                    values.push(p.id, p.name, p.type, p.source, JSON.stringify(p.config), p.createdAt);
                }

                const sql = `
                    INSERT INTO proxies (id, name, type, source, config, created_at) 
                    VALUES ${placeholders.join(', ')} 
                    ON DUPLICATE KEY UPDATE 
                        name=VALUES(name), 
                        type=VALUES(type), 
                        config=VALUES(config), 
                        created_at=VALUES(created_at)
                `;

                await connection.query(sql, values);
            }

            await connection.commit();
        } catch (e) {
            await connection.rollback();
            throw e;
        } finally {
            connection.release();
        }
    }

    async getProxies(source?: string | string[]): Promise<Proxy[]> {
        await this.ensureInitialized();
        let query = 'SELECT * FROM proxies';
        let params: any[] = [];
        if (source) {
            if (Array.isArray(source)) {
                query += ` WHERE source IN (${source.map(() => '?').join(',')})`;
                params.push(...source);
            } else {
                query += ' WHERE source = ?';
                params.push(source);
            }
        }
        const [rows] = await this.pool.query<any[]>(query, params);
        return rows.map(row => ({
            id: row.id,
            name: row.name,
            type: row.type,
            source: row.source,
            config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
            createdAt: Number(row.created_at)
        }));
    }

    async clearProxies(source: string): Promise<void> {
        await this.pool.query('DELETE FROM proxies WHERE source = ?', [source]);
    }

    async deleteProxy(id: string): Promise<void> {
        await this.pool.query('DELETE FROM proxies WHERE id = ?', [id]);
    }

    async saveProxyGroups(groups: ProxyGroup[]): Promise<void> {
        await this.ensureInitialized();
        if (groups.length === 0) return;

        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();

            const CHUNK_SIZE = 1000;
            for (let i = 0; i < groups.length; i += CHUNK_SIZE) {
                const chunk = groups.slice(i, i + CHUNK_SIZE);
                const values: any[] = [];
                const placeholders: string[] = [];

                for (const g of chunk) {
                    placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?)');
                    values.push(g.id, g.name, g.type, g.source, JSON.stringify(g.proxies), JSON.stringify(g.config), g.priority, g.createdAt);
                }

                const sql = `
                    INSERT INTO proxy_groups (id, name, type, source, proxies, config, priority, created_at) 
                    VALUES ${placeholders.join(', ')} 
                    ON DUPLICATE KEY UPDATE 
                        name=VALUES(name), 
                        type=VALUES(type), 
                        proxies=VALUES(proxies), 
                        config=VALUES(config), 
                        priority=VALUES(priority), 
                        created_at=VALUES(created_at)
                `;

                await connection.query(sql, values);
            }

            await connection.commit();
        } catch (e) {
            await connection.rollback();
            throw e;
        } finally {
            connection.release();
        }
    }

    async getProxyGroups(source?: string | string[]): Promise<ProxyGroup[]> {
        await this.ensureInitialized();
        let query = 'SELECT * FROM proxy_groups';
        let params: any[] = [];
        if (source) {
            if (Array.isArray(source)) {
                query += ` WHERE source IN (${source.map(() => '?').join(',')})`;
                params.push(...source);
            } else {
                query += ' WHERE source = ?';
                params.push(source);
            }
        }
        query += ' ORDER BY priority DESC'; // Higher priority first
        const [rows] = await this.pool.query<any[]>(query, params);
        return rows.map(row => ({
            id: row.id,
            name: row.name,
            type: row.type,
            source: row.source,
            proxies: typeof row.proxies === 'string' ? JSON.parse(row.proxies) : row.proxies,
            config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
            priority: row.priority,
            createdAt: Number(row.created_at)
        }));
    }

    async clearProxyGroups(source: string): Promise<void> {
        await this.pool.query('DELETE FROM proxy_groups WHERE source = ?', [source]);
    }

    async deleteProxyGroup(id: string): Promise<void> {
        await this.pool.query('DELETE FROM proxy_groups WHERE id = ?', [id]);
    }

    async saveRules(rules: Rule[]): Promise<void> {
        await this.ensureInitialized();
        if (rules.length === 0) return;

        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();

            // Batch insert in chunks to avoid packet size limits
            const CHUNK_SIZE = 1000;
            for (let i = 0; i < rules.length; i += CHUNK_SIZE) {
                const chunk = rules.slice(i, i + CHUNK_SIZE);
                const values: any[] = [];
                const placeholders: string[] = [];

                for (const r of chunk) {
                    placeholders.push('(?, ?, ?, ?, ?)');
                    values.push(r.id, r.ruleText, r.priority, r.source, r.createdAt);
                }

                const sql = `
                    INSERT INTO rules (id, rule_text, priority, source, created_at) 
                    VALUES ${placeholders.join(', ')} 
                    ON DUPLICATE KEY UPDATE 
                        rule_text=VALUES(rule_text), 
                        priority=VALUES(priority), 
                        created_at=VALUES(created_at)
                `;

                await connection.query(sql, values);
            }

            await connection.commit();
        } catch (e) {
            await connection.rollback();
            throw e;
        } finally {
            connection.release();
        }
    }

    async getRules(source?: string | string[]): Promise<Rule[]> {
        await this.ensureInitialized();
        let query = 'SELECT * FROM rules';
        let params: any[] = [];
        if (source) {
            if (Array.isArray(source)) {
                query += ` WHERE source IN (${source.map(() => '?').join(',')})`;
                params.push(...source);
            } else {
                query += ' WHERE source = ?';
                params.push(source);
            }
        }
        query += ' ORDER BY priority DESC';
        const [rows] = await this.pool.query<any[]>(query, params);
        return rows.map(row => ({
            id: row.id,
            ruleText: row.rule_text,
            priority: row.priority,
            source: row.source,
            createdAt: Number(row.created_at)
        }));
    }

    async clearRules(source: string): Promise<void> {
        await this.pool.query('DELETE FROM rules WHERE source = ?', [source]);
    }

    async deleteRule(id: string): Promise<void> {
        await this.pool.query('DELETE FROM rules WHERE id = ?', [id]);
    }

    async saveUpstreamConfigItem(key: string, value: any, source: string = 'global'): Promise<void> {
        await this.ensureInitialized();
        await this.pool.query(
            'INSERT INTO upstream_config (`key`, value, source) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)',
            [key, JSON.stringify(value), source]
        );
    }

    async getUpstreamConfigItem(key: string): Promise<any> {
        await this.ensureInitialized();
        // Priority: global > others (simplified for now, just get first)
        const [rows] = await this.pool.query<any[]>('SELECT value FROM upstream_config WHERE `key` = ?', [key]);
        if (rows.length > 0) {
            return typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value;
        }
        return null;
    }

    async getAllUpstreamConfig(): Promise<Record<string, any>> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM upstream_config');
        const config: any = {};
        rows.forEach(row => {
            const key = row.source === 'global' ? row.key : `${row.key}@${row.source}`;
            config[key] = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
        });
        return config;
    }

    async getUpstreamConfig(sources?: string[]): Promise<Record<string, any>> {
        await this.ensureInitialized();
        // Select global + specified sources
        let query = 'SELECT * FROM upstream_config WHERE source = "global"';
        const params: any[] = [];

        if (sources && sources.length > 0) {
            query += ' OR source IN (?)';
            params.push(sources);
        }

        // Note: mysql2 handles array param for IN clause
        const [rows] = await this.pool.query<any[]>(query, params);

        const config: any = {};
        rows.forEach(row => {
            // For merging, we normally want latest or priority.
            // Here we just return them, maybe overwriting if collision?
            // Implementation details depend on usage.
            config[row.key] = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
        });
        return config;
    }

    // Logs
    async createAPIAccessLog(log: Omit<APIAccessLog, 'id'>): Promise<void> {
        await this.ensureInitialized();
        this.pool.query(
            'INSERT INTO api_access_logs (id, token, username, user_id, nickname, ip, ua, status, timestamp, api_type, request_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [randomUUID(), log.token, log.username, log.userId || null, log.nickname, log.ip, log.ua, log.status, log.timestamp, log.apiType, log.requestMethod]
        ).catch(e => console.error('Log error', e));
    }

    async getAPIAccessLogs(limit: number, offset: number, search?: string, userId?: string): Promise<PaginatedResult<APIAccessLog>> {
        await this.ensureInitialized();
        let query = `
            SELECT l.id, l.token, COALESCE(u.username, l.username) as username, l.user_id,
                l.ip, l.ua, l.status, l.timestamp, l.api_type, l.request_method,
                u.nickname, s.remark as sub_remark
            FROM api_access_logs l
            LEFT JOIN users u ON l.user_id = u.id
            LEFT JOIN subscriptions s ON l.token = s.token
        `;
        let countQuery = `
            SELECT COUNT(*) as total
            FROM api_access_logs l
            LEFT JOIN users u ON l.user_id = u.id
            LEFT JOIN subscriptions s ON l.token = s.token
        `;

        const params: any[] = [];
        const countParams: any[] = [];
        const conditions: string[] = [];
        const countConditions: string[] = [];

        if (userId) {
            conditions.push('l.user_id = ?');
            countConditions.push('l.user_id = ?');
            params.push(userId);
            countParams.push(userId);
        }

        if (search) {
            conditions.push('(u.username LIKE ? OR l.username LIKE ? OR l.ip LIKE ? OR l.token LIKE ? OR u.nickname LIKE ? OR s.remark LIKE ?)');
            countConditions.push('(u.username LIKE ? OR l.username LIKE ? OR l.ip LIKE ? OR l.token LIKE ? OR u.nickname LIKE ? OR s.remark LIKE ?)');
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
            countParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
        }

        if (conditions.length > 0) {
            query += ' WHERE ' + conditions.join(' AND ');
            countQuery += ' WHERE ' + countConditions.join(' AND ');
        }

        query += ' ORDER BY l.timestamp DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);
        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);

        return {
            data: rows.map(row => ({
                id: row.id,
                token: row.token,
                username: row.username,
                userId: row.user_id || undefined,
                nickname: row.nickname,
                subRemark: row.sub_remark || undefined,
                ip: row.ip,
                ua: row.ua,
                status: row.status,
                timestamp: Number(row.timestamp),
                apiType: row.api_type,
                requestMethod: row.request_method
            })),
            total: countRows[0].total
        };
    }

    async createWebAccessLog(log: Omit<WebAccessLog, 'id'>): Promise<void> {
        await this.ensureInitialized();
        this.pool.query(
            'INSERT INTO web_access_logs (id, path, ip, ua, username, user_id, nickname, status, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [randomUUID(), log.path, log.ip, log.ua, log.username, log.userId || null, log.nickname, log.status, log.timestamp]
        ).catch(e => console.error('Log error', e));
    }

    async getWebAccessLogs(limit: number, offset: number, search?: string, userId?: string): Promise<PaginatedResult<WebAccessLog>> {
        await this.ensureInitialized();
        let query = `SELECT l.id, l.path, l.ip, l.ua, COALESCE(u.username, l.username) as username, l.user_id, l.status, l.timestamp, u.nickname
            FROM web_access_logs l LEFT JOIN users u ON l.user_id = u.id`;
        let countQuery = 'SELECT COUNT(*) as total FROM web_access_logs l LEFT JOIN users u ON l.user_id = u.id';

        const params: any[] = [];
        const countParams: any[] = [];
        const conditions: string[] = [];
        const countConditions: string[] = [];

        if (userId) {
            conditions.push('user_id = ?');
            countConditions.push('user_id = ?');
            params.push(userId);
            countParams.push(userId);
        }

        if (search) {
            conditions.push('(u.username LIKE ? OR l.username LIKE ? OR l.ip LIKE ? OR l.path LIKE ?)');
            countConditions.push('(u.username LIKE ? OR l.username LIKE ? OR l.ip LIKE ? OR l.path LIKE ?)');
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
            countParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
        }

        if (conditions.length > 0) {
            query += ' WHERE ' + conditions.join(' AND ');
            countQuery += ' WHERE ' + countConditions.join(' AND ');
        }

        query += ' ORDER BY l.timestamp DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);
        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);

        return {
            data: rows.map(row => ({
                id: row.id,
                path: row.path,
                ip: row.ip,
                ua: row.ua,
                username: row.username,
                userId: row.user_id || undefined,
                nickname: row.nickname,
                status: row.status,
                timestamp: Number(row.timestamp)
            })),
            total: countRows[0].total
        };
    }

    async createSystemLog(log: Omit<SystemLog, 'id'>): Promise<void> {
        await this.ensureInitialized();
        this.pool.query(
            'INSERT INTO system_logs (id, category, message, details, status, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
            [randomUUID(), log.category, log.message, JSON.stringify(log.details), log.status, log.timestamp]
        ).catch(e => console.error('Log error', e));
    }

    async getSystemLogs(limit: number, offset: number, search?: string): Promise<PaginatedResult<SystemLog>> {
        await this.ensureInitialized();
        let query = 'SELECT * FROM system_logs';
        let countQuery = 'SELECT COUNT(*) as total FROM system_logs';

        const params: any[] = [];
        const countParams: any[] = [];

        if (search) {
            const searchClause = ' WHERE message LIKE ? OR category LIKE ?';
            query += searchClause;
            countQuery += searchClause;
            params.push(`%${escapeLikePattern(search)}%`, `%${escapeLikePattern(search)}%`);
            countParams.push(`%${search}%`, `%${search}%`);
        }
        query += ' ORDER BY timestamp DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const [rows] = await this.pool.query<any[]>(query, params);
        const [countRows] = await this.pool.query<any[]>(countQuery, countParams);

        return {
            data: rows.map(row => ({
                id: row.id,
                category: row.category,
                message: row.message,
                details: typeof row.details === 'string' ? JSON.parse(row.details) : row.details,
                status: row.status,
                timestamp: Number(row.timestamp)
            })),
            total: countRows[0].total
        };
    }

    async cleanupLogs(retentionDays: number, logTypes: string[] = ['api', 'web', 'system']): Promise<void> {
        const threshold = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
        const promises = [];

        if (logTypes.includes('api')) {
            promises.push(this.pool.query('DELETE FROM api_access_logs WHERE timestamp < ?', [threshold]));
        }
        if (logTypes.includes('web')) {
            promises.push(this.pool.query('DELETE FROM web_access_logs WHERE timestamp < ?', [threshold]));
        }
        if (logTypes.includes('system')) {
            promises.push(this.pool.query('DELETE FROM system_logs WHERE timestamp < ?', [threshold]));
        }

        await Promise.all(promises);
    }

    async cleanupQrCache(): Promise<void> {
        await this.pool.query('DELETE FROM cache WHERE `key` LIKE \'qr:%\' AND expires_at < ?', [Date.now()]);
    }

    async cleanupDeviceCache(): Promise<void> {
        await this.pool.query('DELETE FROM cache WHERE `key` LIKE \'device:%\' AND expires_at < ?', [Date.now()]);
    }

    async deleteAllLogs(): Promise<void> {
        await Promise.all([
            this.pool.query('TRUNCATE TABLE api_access_logs'),
            this.pool.query('TRUNCATE TABLE web_access_logs'),
            this.pool.query('TRUNCATE TABLE system_logs')
        ]);
    }

    // Passkey operations
    async addPasskey(passkey: PasskeyCredentials): Promise<void> {
        await this.ensureInitialized();
        await this.pool.query(
            `INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, aaguid, created_at, last_used)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                passkey.id,
                passkey.userId,
                passkey.publicKey,
                passkey.counter,
                JSON.stringify(passkey.transports),
                passkey.name,
                passkey.aaguid,
                passkey.createdAt,
                passkey.lastUsed
            ]
        );
    }

    async getPasskey(id: string): Promise<PasskeyCredentials | null> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM passkeys WHERE id = ?', [id]);
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
            id: row.id,
            userId: row.user_id,
            publicKey: row.public_key,
            counter: Number(row.counter),
            transports: typeof row.transports === 'string' ? JSON.parse(row.transports) : row.transports || [],
            name: row.name,
            createdAt: Number(row.created_at),
            lastUsed: Number(row.last_used)
        };
    }

    async getUserPasskeys(userId: string): Promise<PasskeyCredentials[]> {
        await this.ensureInitialized();
        const [rows] = await this.pool.query<any[]>('SELECT * FROM passkeys WHERE user_id = ? ORDER BY last_used DESC', [userId]);
        return rows.map(row => ({
            id: row.id,
            userId: row.user_id,
            publicKey: row.public_key,
            counter: Number(row.counter),
            transports: typeof row.transports === 'string' ? JSON.parse(row.transports) : row.transports || [],
            name: row.name,
            aaguid: row.aaguid,
            createdAt: Number(row.created_at),
            lastUsed: Number(row.last_used)
        }));
    }

    async deletePasskey(id: string, userId: string): Promise<void> {
        await this.pool.query('DELETE FROM passkeys WHERE id = ? AND user_id = ?', [id, userId]);
    }

    async updatePasskeyCounter(id: string, counter: number): Promise<void> {
        await this.pool.query('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?', [counter, Date.now(), id]);
    }

    async cleanupExpiredPasskeyCache(): Promise<number> {
        // Delete passkey challenges older than 5 minutes
        const threshold = Date.now() - (5 * 60 * 1000);
        const [result] = await this.pool.query<any>(
            "DELETE FROM cache WHERE `key` LIKE 'passkey:%' AND expires_at < ?",
            [threshold]
        );
        return result.affectedRows || 0;
    }

    // OAuth Provider operations
    async getOAuthProviders(): Promise<OAuthProvider[]> {
        const [rows] = await this.pool.query<any[]>('SELECT * FROM oauth_providers ORDER BY created_at ASC');
        return rows.map(row => ({
            id: row.id,
            name: row.name,
            type: row.type,
            icon: row.icon,
            clientId: row.client_id,
            clientSecret: row.client_secret,
            authorizationUrl: row.authorization_url,
            tokenUrl: row.token_url,
            userInfoUrl: row.user_info_url,
            scope: row.scope,
            enabled: row.enabled,
            forceConsent: row.force_consent,
            allowAutoCreate: row.allow_auto_create,
            createdAt: row.created_at
        }));
    }

    async getOAuthProvider(id: string): Promise<OAuthProvider | null> {
        const [rows] = await this.pool.query<any[]>('SELECT * FROM oauth_providers WHERE id = ?', [id]);
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
            id: row.id,
            name: row.name,
            type: row.type,
            icon: row.icon,
            clientId: row.client_id,
            clientSecret: row.client_secret,
            authorizationUrl: row.authorization_url,
            tokenUrl: row.token_url,
            userInfoUrl: row.user_info_url,
            scope: row.scope,
            enabled: row.enabled,
            forceConsent: row.force_consent,
            allowAutoCreate: row.allow_auto_create,
            createdAt: row.created_at
        };
    }

    async setOAuthProvider(id: string, data: OAuthProvider): Promise<void> {
        await this.pool.query(
            `INSERT INTO oauth_providers (id, name, type, icon, client_id, client_secret, authorization_url, token_url, user_info_url, scope, enabled, force_consent, allow_auto_create, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 name = VALUES(name), type = VALUES(type), icon = VALUES(icon),
                 client_id = VALUES(client_id), client_secret = VALUES(client_secret),
                 authorization_url = VALUES(authorization_url), token_url = VALUES(token_url),
                 user_info_url = VALUES(user_info_url), scope = VALUES(scope), enabled = VALUES(enabled),
                 force_consent = VALUES(force_consent), allow_auto_create = VALUES(allow_auto_create)`,
            [id, data.name, data.type, data.icon, data.clientId, data.clientSecret,
             data.authorizationUrl, data.tokenUrl, data.userInfoUrl, data.scope, data.enabled, data.forceConsent ?? true, data.allowAutoCreate ?? false, data.createdAt]
        );
    }

    async deleteOAuthProvider(id: string): Promise<void> {
        await this.pool.query('DELETE FROM user_oauth_bindings WHERE provider_id = ?', [id]);
        await this.pool.query('DELETE FROM oauth_providers WHERE id = ?', [id]);
    }

    // User OAuth Binding operations
    async getUserOAuthBindings(userId: string): Promise<UserOAuthBinding[]> {
        const [rows] = await this.pool.query<any[]>('SELECT * FROM user_oauth_bindings WHERE user_id = ?', [userId]);
        return rows.map(row => ({
            id: row.id,
            userId: row.user_id,
            providerId: row.provider_id,
            providerUserId: row.provider_user_id,
            providerUsername: row.provider_username,
            providerAvatar: row.provider_avatar,
            accessToken: row.access_token ? decryptToken(row.access_token) : row.access_token,
            refreshToken: row.refresh_token ? decryptToken(row.refresh_token) : row.refresh_token,
            tokenExpiresAt: row.token_expires_at ? parseInt(row.token_expires_at) : undefined,
            createdAt: row.created_at
        }));
    }

    async getOAuthBinding(providerId: string, providerUserId: string): Promise<UserOAuthBinding | null> {
        const [rows] = await this.pool.query<any[]>(
            'SELECT * FROM user_oauth_bindings WHERE provider_id = ? AND provider_user_id = ?',
            [providerId, providerUserId]
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
            id: row.id,
            userId: row.user_id,
            providerId: row.provider_id,
            providerUserId: row.provider_user_id,
            providerUsername: row.provider_username,
            providerAvatar: row.provider_avatar,
            accessToken: row.access_token ? decryptToken(row.access_token) : row.access_token,
            refreshToken: row.refresh_token ? decryptToken(row.refresh_token) : row.refresh_token,
            tokenExpiresAt: row.token_expires_at ? parseInt(row.token_expires_at) : undefined,
            createdAt: row.created_at
        };
    }

    async getOAuthBindingById(id: string): Promise<UserOAuthBinding | null> {
        const [rows] = await this.pool.query<any[]>('SELECT * FROM user_oauth_bindings WHERE id = ?', [id]);
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
            id: row.id,
            userId: row.user_id,
            providerId: row.provider_id,
            providerUserId: row.provider_user_id,
            providerUsername: row.provider_username,
            providerAvatar: row.provider_avatar,
            accessToken: row.access_token ? decryptToken(row.access_token) : row.access_token,
            refreshToken: row.refresh_token ? decryptToken(row.refresh_token) : row.refresh_token,
            tokenExpiresAt: row.token_expires_at ? parseInt(row.token_expires_at) : undefined,
            createdAt: row.created_at
        };
    }

    async setOAuthBinding(id: string, data: UserOAuthBinding): Promise<void> {
        const encryptedAccessToken = data.accessToken ? (encryptToken(data.accessToken) ?? data.accessToken) : data.accessToken;
        const encryptedRefreshToken = data.refreshToken ? (encryptToken(data.refreshToken) ?? data.refreshToken) : data.refreshToken;

        await this.pool.query(
            `INSERT INTO user_oauth_bindings (id, user_id, provider_id, provider_user_id, provider_username, provider_avatar, access_token, refresh_token, token_expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 user_id = VALUES(user_id), provider_id = VALUES(provider_id),
                 provider_user_id = VALUES(provider_user_id), provider_username = VALUES(provider_username),
                 provider_avatar = VALUES(provider_avatar), access_token = VALUES(access_token),
                 refresh_token = VALUES(refresh_token), token_expires_at = VALUES(token_expires_at)`,
            [id, data.userId, data.providerId, data.providerUserId, data.providerUsername,
             data.providerAvatar, encryptedAccessToken, encryptedRefreshToken, data.tokenExpiresAt, data.createdAt]
        );
    }

    async deleteOAuthBinding(id: string): Promise<void> {
        await this.pool.query('DELETE FROM user_oauth_bindings WHERE id = ?', [id]);
    }
}
