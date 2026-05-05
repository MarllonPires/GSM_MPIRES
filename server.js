const express = require('express');
const bodyParser = require('body-parser');
const crypto = require('crypto');
const { spawn, exec, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const Gamedig = require('gamedig');
const Rcon = require('rcon-srcds').default;

// Controle de logs (DEBUG=false reduz logs verbosos)
const DEBUG_MODE = process.env.DEBUG === 'true' || false;

// Função auxiliar para logs condicionais
function debugLog(...args) {
    if (DEBUG_MODE) {
        console.log(...args);
    }
}

// ========== Multi-jogos (drivers) ==========
const { getDriver, listDrivers } = require('./game-drivers/registry');

function getGameDriver(server) {
    return getDriver(server && server.gameId);
}

function isCapabilitySupported(server, capability) {
    const driver = getGameDriver(server);
    const caps = driver && driver.capabilities ? driver.capabilities : {};
    return !!caps[capability];
}

function rejectIfUnsupported(server, capability, res) {
    if (!isCapabilitySupported(server, capability)) {
        const driver = getGameDriver(server);
        const label = driver ? driver.label : (server?.gameId || 'humanitz');
        res.status(501).json({ success: false, message: `Recurso não suportado para este jogo (${label}).` });
        return true;
    }
    return false;
}

/** Config estruturada como JSON (.json) em vez de INI — Winrose, Enshrouded, ou driver.settingsFormat === 'json'. */
function driverUsesJsonSettings(driver) {
    if (!driver) return false;
    if (driver.settingsFormat === 'json') return true;
    return driver.id === 'winrose' || driver.id === 'enshrouded';
}

// Tentar importar biblioteca alternativa para Unreal Engine
let RconNode = null;
try {
    RconNode = require('rcon-node');
    debugLog('[RCON] ✅ Biblioteca rcon-node carregada (compatível com Unreal Engine)');
} catch (e) {
    debugLog('[RCON] ⚠️ Biblioteca rcon-node não disponível, usando apenas rcon-srcds');
}

// ========== Pastas de dados do painel (raiz só com código e config npm) ==========
const DATA_DIR = path.join(__dirname, 'data');
const LOGS_DIR = path.join(__dirname, 'logs');

function ensureProjectDataDirs() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.mkdirSync(LOGS_DIR, { recursive: true });
    } catch (_) {}
}

/** Migra ficheiros antigos da raiz do projecto para data/ e logs/. */
function migrateLegacyDataFilesToDataDir() {
    const files = [
        'users.json',
        'sessions.json',
        'servers.json',
        'backup-settings.json',
        'restart-settings.json',
        'zombie_stats.json',
    ];
    for (const name of files) {
        const oldP = path.join(__dirname, name);
        const newP = path.join(DATA_DIR, name);
        try {
            if (fs.existsSync(oldP) && !fs.existsSync(newP)) {
                fs.renameSync(oldP, newP);
                console.log(`[Data] Migrado ${name} -> data/`);
            }
        } catch (e) {
            console.warn(`[Data] Migração ${name}:`, e && e.message ? e.message : e);
        }
    }
    const oldLog = path.join(__dirname, 'stack_changes.log');
    const newLog = path.join(LOGS_DIR, 'stack_changes.log');
    try {
        if (fs.existsSync(oldLog) && !fs.existsSync(newLog)) {
            fs.renameSync(oldLog, newLog);
            console.log('[Data] Migrado stack_changes.log -> logs/');
        }
    } catch (_) {}
}

ensureProjectDataDirs();
migrateLegacyDataFilesToDataDir();

const app = express();
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());

// ========== Version / Build info ==========
const SERVER_STARTED_AT = new Date().toISOString();
let APP_VERSION = '0.0.0';
try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    if (pkg && pkg.version) APP_VERSION = String(pkg.version);
} catch (_) {}

function safeStatMtimeMs(p) {
    try {
        if (p && fs.existsSync(p)) return fs.statSync(p).mtimeMs || 0;
    } catch (_) {}
    return 0;
}

function getLatestDistMtimeMs() {
    try {
        const distPath = path.join(__dirname, 'dist');
        if (!fs.existsSync(distPath)) return 0;
        const assetsDir = path.join(distPath, 'assets');
        const candidates = [];
        candidates.push(path.join(distPath, 'index.html'));
        if (fs.existsSync(assetsDir)) {
            const files = fs.readdirSync(assetsDir);
            for (const f of files) {
                if (/\.(js|css)$/.test(f)) candidates.push(path.join(assetsDir, f));
            }
        }
        return Math.max(...candidates.map(safeStatMtimeMs), 0);
    } catch (_) {
        return 0;
    }
}

app.get('/api/version', (req, res) => {
    const serverJsMtimeMs = safeStatMtimeMs(__filename);
    const distMtimeMs = getLatestDistMtimeMs();
    const buildMtimeMs = Math.max(serverJsMtimeMs, distMtimeMs);
    return res.json({
        appVersion: APP_VERSION,
        serverStartedAt: SERVER_STARTED_AT,
        serverJsMtimeMs,
        distMtimeMs,
        buildMtimeMs,
        buildTimeIso: buildMtimeMs ? new Date(buildMtimeMs).toISOString() : null,
    });
});

// ========== Autenticação por usuário ==========
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const sessions = new Map(); // sessionId -> { userId, username }

function loadSessions() {
    try {
        if (fs.existsSync(SESSIONS_FILE)) {
            const data = fs.readFileSync(SESSIONS_FILE, 'utf8');
            const obj = JSON.parse(data);
            if (obj && typeof obj === 'object') {
                for (const [sid, s] of Object.entries(obj)) {
                    if (s && s.userId && s.username) sessions.set(sid, { userId: s.userId, username: s.username });
                }
            }
        }
    } catch (e) {
        console.error('[Auth] Erro ao carregar sessions.json:', e);
    }
}

function saveSessions() {
    try {
        const obj = {};
        sessions.forEach((s, sid) => { obj[sid] = s; });
        fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.error('[Auth] Erro ao salvar sessions.json:', e);
    }
}

function loadUsers() {
    try {
        if (fs.existsSync(USERS_FILE)) {
            const data = fs.readFileSync(USERS_FILE, 'utf8');
            const j = JSON.parse(data);
            return Array.isArray(j) ? j : (j.users || []);
        }
    } catch (e) {
        console.error('[Auth] Erro ao carregar users.json:', e);
    }
    return [];
}

function saveUsers(users) {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

function hashPassword(password) {
    return crypto.createHash('sha256').update(String(password)).digest('hex');
}

function findUserByUsername(username) {
    return loadUsers().find(u => (u.username || '').toLowerCase() === String(username).toLowerCase());
}

/** Contas principais (sem boundServerId): nomes devem permanecer únicos para registo. */
function findGlobalUserByUsername(username) {
    const n = String(username).toLowerCase().trim();
    return loadUsers().find((u) => !u.boundServerId && (u.username || '').toLowerCase() === n) || null;
}

/**
 * Resolve login quando o mesmo username existe em vários painéis (boundServerId).
 * Opcional: body.serverId = id do servidor para escolher a conta certa.
 */
function resolveLoginUser(username, plainPassword, serverIdHint) {
    const want = serverIdHint != null ? String(serverIdHint).trim() : '';
    const hash = hashPassword(plainPassword);
    const nameLower = String(username).toLowerCase().trim();
    const matches = loadUsers().filter(
        (u) => (u.username || '').toLowerCase() === nameLower && u.passwordHash === hash
    );
    if (matches.length === 0) {
        return { user: null, needsServerId: false, candidates: [] };
    }
    if (matches.length === 1) {
        return { user: matches[0], needsServerId: false, candidates: [] };
    }
    if (want) {
        const u = matches.find((m) => m.boundServerId === want);
        return u
            ? { user: u, needsServerId: false, candidates: [] }
            : { user: null, needsServerId: false, candidates: [] };
    }
    const globals = matches.filter((m) => !m.boundServerId);
    if (globals.length > 0) {
        return { user: globals[0], needsServerId: false, candidates: [] };
    }
    const panels = matches.filter((m) => m.boundServerId);
    if (panels.length > 1) {
        const all = loadAllServers();
        const candidates = panels.map((m) => {
            const s = all.find((x) => x.id === m.boundServerId);
            return { serverId: m.boundServerId, name: s ? s.name : m.boundServerId };
        });
        return { user: null, needsServerId: true, candidates };
    }
    return { user: panels[0] || null, needsServerId: false, candidates: [] };
}

function findUserById(id) {
    return loadUsers().find(u => u.id === id);
}

function ensureFirstUser() {
    const users = loadUsers();
    if (users.length === 0) {
        const adminPassword = process.env.ADMIN_PASSWORD || 'admin';
        const admin = { id: 'admin', username: 'admin', passwordHash: hashPassword(adminPassword) };
        users.push(admin);
        saveUsers(users);
        console.log('[Auth] Usuário inicial criado: admin / senha: ' + (process.env.ADMIN_PASSWORD ? '(env)' : 'admin'));
    }
}

function createSession(userId, username) {
    const sessionId = crypto.randomBytes(24).toString('hex');
    sessions.set(sessionId, { userId, username });
    saveSessions();
    return sessionId;
}

function getSession(sessionId) {
    if (!sessionId) return null;
    return sessions.get(sessionId) || null;
}

function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    const token = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7) : (req.body && req.body.token) || (req.query && req.query.token);
    const session = getSession(token);
    if (!session) {
        return res.status(401).json({ success: false, message: 'Não autenticado' });
    }
    req.userId = session.userId;
    req.username = session.username;
    next();
}

ensureFirstUser();
loadSessions();

app.post('/api/auth/login', (req, res) => {
    const { username, password, serverId } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Usuário e senha obrigatórios' });
    }
    const resolved = resolveLoginUser(username, password, serverId);
    if (resolved.needsServerId && resolved.candidates && resolved.candidates.length) {
        return res.status(400).json({
            success: false,
            needsServerId: true,
            message:
                'Este utilizador existe em mais de um servidor com a mesma palavra-passe. Indique o ID do servidor (campo opcional no login) ou use palavras-passe diferentes por painel.',
            candidates: resolved.candidates,
        });
    }
    const user = resolved.user;
    if (!user) {
        return res.status(401).json({ success: false, message: 'Usuário ou senha inválidos' });
    }
    const token = createSession(user.id, user.username);
    return res.json({ success: true, token, user: { id: user.id, username: user.username, boundServerId: user.boundServerId || null } });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
    const user = findUserById(req.userId);
    const payload = { id: req.userId, username: req.username };
    if (user && user.boundServerId) payload.boundServerId = user.boundServerId;
    return res.json({ success: true, user: payload });
});

app.post('/api/auth/logout', (req, res) => {
    const authHeader = req.headers.authorization;
    const token = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7) : (req.body && req.body.token);
    if (token) {
        sessions.delete(token);
        saveSessions();
    }
    return res.json({ success: true });
});

// Registrar novo usuário (apenas se permitido - ex.: primeiro usuário ou modo aberto)
app.post('/api/auth/register', (req, res) => {
    const users = loadUsers();
    const allowRegister = users.length === 0 || process.env.ALLOW_REGISTER === 'true';
    if (!allowRegister) {
        return res.status(403).json({ success: false, message: 'Registro desabilitado' });
    }
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Usuário e senha obrigatórios' });
    }
    if (findGlobalUserByUsername(username)) {
        return res.status(400).json({ success: false, message: 'Usuário já existe' });
    }
    const id = 'user_' + Date.now();
    const newUser = { id, username: String(username).trim(), passwordHash: hashPassword(password) };
    users.push(newUser);
    saveUsers(users);
    const token = createSession(newUser.id, newUser.username);
    return res.json({ success: true, token, user: { id: newUser.id, username: newUser.username } });
});

// ========== Rotas de múltiplos servidores (exigem autenticação) ==========
app.get('/api/servers', requireAuth, (req, res) => {
    try {
        const servers = loadServersForUser(req.userId);
        const withStatus = servers.map(s => {
            const running = isServerActuallyRunning(s);
            const driver = getGameDriver(s);
            return {
                ...s,
                gameId: s.gameId || 'humanitz',
                gameLabel: driver ? driver.label : 'HumanitZ',
                capabilities: driver ? (driver.capabilities || {}) : {},
                status: running ? 'ONLINE' : 'OFFLINE'
            };
        });
        return res.json(withStatus);
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/games', requireAuth, (req, res) => {
    try {
        return res.json({ games: listDrivers() });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/servers', requireAuth, (req, res) => {
    try {
        const { name, folderName, gameId, installDir, gamePort, rconPort, rconHost, panelUsername, panelPassword } = req.body || {};
        if (!name || !folderName) {
            return res.status(400).json({ success: false, message: 'name e folderName são obrigatórios' });
        }
        const normalizedGameId = gameId ? String(gameId).toLowerCase() : 'humanitz';
        const selectedDriver = getDriver(normalizedGameId);
        if (!selectedDriver || String(selectedDriver.id).toLowerCase() !== normalizedGameId) {
            return res.status(400).json({ success: false, message: 'gameId inválido. Use um dos jogos em /api/games.' });
        }
        const allServers = loadAllServers();
        const userServers = allServers.filter(s => s.userId === req.userId);
        const nameNorm = String(name).trim().toLowerCase();
        const folderNorm = String(folderName).trim().toLowerCase();
        if (userServers.some((s) => String(s.name || '').trim().toLowerCase() === nameNorm)) {
            return res.status(400).json({
                success: false,
                message: 'Já existe um servidor seu com este nome. Altere o nome ou edite o existente.',
            });
        }
        if (userServers.some((s) => String(s.folderName || '').trim().toLowerCase() === folderNorm)) {
            return res.status(400).json({
                success: false,
                message: 'Já existe um servidor com esta pasta (folderName). Cada servidor precisa de um folderName único.',
            });
        }
        const installTrim = installDir != null ? String(installDir).trim() : '';
        if (installTrim && (normalizedGameId === 'winrose' || normalizedGameId === 'enshrouded')) {
            const dirNorm = path.normalize(installTrim).toLowerCase().replace(/\\/g, '/');
            const dupInstall = userServers.some((s) => {
                if (String(s.gameId || '').toLowerCase() !== normalizedGameId) return false;
                const d = s.installDir != null ? String(s.installDir).trim() : '';
                if (!d) return false;
                return path.normalize(d).toLowerCase().replace(/\\/g, '/') === dirNorm;
            });
            if (dupInstall) {
                return res.status(400).json({
                    success: false,
                    message: 'Já existe um servidor deste jogo com a mesma pasta de instalação (installDir). Use outro caminho ou edite o servidor existente.',
                });
            }
        }
        const id = (folderName.replace(/\s+/g, '_') + '_' + Date.now()).replace(/[^a-zA-Z0-9_-]/g, '');
        if (allServers.some(s => s.id === id)) {
            return res.status(400).json({ success: false, message: 'ID já existe' });
        }
        const gamePortNum = gamePort != null ? parseInt(gamePort, 10) : 7777;
        const rconPortNum = rconPort != null ? parseInt(rconPort, 10) : 27015 + userServers.length;
        const server = {
            id,
            userId: req.userId,
            name,
            folderName,
            gameId: normalizedGameId,
            ...(installDir ? { installDir: String(installDir).trim() } : {}),
            gamePort: isNaN(gamePortNum) ? 7777 : gamePortNum,
            rconPort: isNaN(rconPortNum) ? 27015 : rconPortNum
        };
        if (rconHost !== undefined && rconHost !== null && String(rconHost).trim() !== '') server.rconHost = String(rconHost).trim();
        allServers.push(server);
        saveAllServers(allServers);
        // HumanitZ usa pasta do projeto (server/<folderName>). Winrose pode ficar fora (installDir absoluto).
        if (normalizedGameId === 'humanitz') {
            const baseDir = path.join(__dirname, 'server', server.folderName);
            if (!fs.existsSync(baseDir)) {
                fs.mkdirSync(baseDir, { recursive: true });
            }
        }
        if (panelUsername && panelPassword && String(panelUsername).trim()) {
            const users = loadUsers();
            const uname = String(panelUsername).trim();
            if (findGlobalUserByUsername(uname)) {
                return res.status(400).json({
                    success: false,
                    message: 'Este nome já pertence à conta principal do painel. Escolha outro para o utilizador do servidor.',
                });
            }
            const panelId = 'panel_' + server.id;
            users.push({
                id: panelId,
                username: uname,
                passwordHash: hashPassword(panelPassword),
                boundServerId: server.id
            });
            saveUsers(users);
        }
        return res.json(server);
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/servers/:id', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const running = isServerActuallyRunning(server);
    return res.json({ ...server, status: running ? 'ONLINE' : 'OFFLINE' });
});

app.put('/api/servers/:id', requireAuth, (req, res) => {
    try {
        const server = getServerByIdForUser(req.params.id, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        const user = findUserById(req.userId);
        const canEdit = server.userId === req.userId || !(user && user.boundServerId);
        if (!canEdit) return res.status(403).json({ success: false, message: 'Apenas o dono do servidor pode editar' });
        if (isProcessRunningForServer(server.id)) {
            return res.status(400).json({ success: false, message: 'Pare o servidor antes de editar' });
        }
        const allServers = loadAllServers();
        const idx = allServers.findIndex(s => s.id === req.params.id);
        if (idx === -1) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        const { name, folderName, gamePort, rconPort, rconHost } = req.body || {};
        const others = allServers.filter((s) => s.userId === req.userId && s.id !== req.params.id);
        if (name != null) {
            const nn = String(name).trim().toLowerCase();
            if (others.some((s) => String(s.name || '').trim().toLowerCase() === nn)) {
                return res.status(400).json({ success: false, message: 'Já existe outro servidor seu com este nome.' });
            }
            allServers[idx].name = name;
        }
        if (folderName != null) {
            const fn = String(folderName).trim().toLowerCase();
            if (others.some((s) => String(s.folderName || '').trim().toLowerCase() === fn)) {
                return res.status(400).json({ success: false, message: 'Já existe outro servidor seu com este folderName.' });
            }
            allServers[idx].folderName = folderName;
        }
        if (gamePort != null) allServers[idx].gamePort = parseInt(gamePort, 10) || 7777;
        if (rconPort != null) allServers[idx].rconPort = parseInt(rconPort, 10) || 27015;
        if (rconHost !== undefined) allServers[idx].rconHost = rconHost === null || rconHost === '' ? undefined : String(rconHost).trim();
        saveAllServers(allServers);
        return res.json(allServers[idx]);
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

app.delete('/api/servers/:id', requireAuth, (req, res) => {
    try {
        const server = getServerByIdForUser(req.params.id, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        const user = findUserById(req.userId);
        const canDelete = server.userId === req.userId || !(user && user.boundServerId);
        if (!canDelete) return res.status(403).json({ success: false, message: 'Apenas o dono do servidor pode remover' });
        if (isProcessRunningForServer(server.id)) {
            return res.status(400).json({ success: false, message: 'Pare o servidor antes de remover' });
        }
        const allServers = loadAllServers().filter(s => s.id !== req.params.id);
        saveAllServers(allServers);
        serverProcesses.delete(req.params.id);
        serverProcessStartTime.delete(req.params.id);
        const users = loadUsers().filter(u => u.boundServerId !== req.params.id);
        if (users.length !== loadUsers().length) saveUsers(users);
        return res.json({ success: true });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// Usuário do painel (acesso apenas a este servidor)
app.get('/api/servers/:id/panel-user', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const users = loadUsers();
    const panelUser = users.find(u => u.boundServerId === server.id);
    if (!panelUser) return res.json({ success: true, username: null });
    return res.json({ success: true, username: panelUser.username });
});

app.post('/api/servers/:id/panel-user', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const user = findUserById(req.userId);
    const canManagePanel = server.userId === req.userId || !(user && user.boundServerId);
    if (!canManagePanel) return res.status(403).json({ success: false, message: 'Apenas o dono pode criar/editar o usuário do painel' });
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'username e password são obrigatórios' });
    }
    const uname = String(username).trim();
    const users = loadUsers();
    const panelId = 'panel_' + server.id;
    const existingPanel = users.find(u => u.id === panelId);
    // Mesmo username em vários painéis é permitido (ids distintos panel_<serverId>).
    // Mantém-se único o nome entre contas *globais* (sem boundServerId).
    const globalTaken = users.some(
        (u) => !u.boundServerId && (u.username || '').toLowerCase() === uname.toLowerCase()
    );
    if (globalTaken) {
        return res.status(400).json({
            success: false,
            message: 'Este nome já pertence à conta principal do painel. Use outro para o utilizador do servidor.',
        });
    }
    if (existingPanel) {
        existingPanel.username = uname;
        existingPanel.passwordHash = hashPassword(password);
    } else {
        users.push({
            id: panelId,
            username: uname,
            passwordHash: hashPassword(password),
            boundServerId: server.id
        });
    }
    saveUsers(users);
    return res.json({ success: true, message: 'Usuário do painel criado/atualizado. Este usuário só acessa este servidor.', username: uname });
});

// Helper: verificar se processo está rodando para um serverId (apenas processos iniciados pelo painel)
function isProcessRunningForServer(serverId) {
    const p = serverProcesses.get(serverId);
    if (!p) return false;
    try {
        process.kill(p.pid, 0);
        if (p.exitCode === null) return true;
    } catch (e) {
        serverProcesses.delete(serverId);
        serverProcessStartTime.delete(serverId);
    }
    return false;
}

// Helper: obter jogadores do arquivo para um servidor
function getPlayersFromFileForServer(server) {
    const paths = getPaths(server);
    if (!paths || !fs.existsSync(paths.playersFile)) {
        try {
            return getPlayersFromLogsForServer(server);
        } catch (e) {
            return [];
        }
    }
    try {
        const content = fs.readFileSync(paths.playersFile, 'utf8').trim();
        if (!content) return getPlayersFromLogsForServer(server);
        const lines = content.split('\n').filter(l => l.trim());
        const players = [];
        const seen = new Set();
        for (const line of lines) {
            const match = line.match(/^(.+?)\s+NetID\((.+?)\)/) || line.match(/^(.+?)(?:\s+NetID\((.+?)\))?$/);
            if (match) {
                const name = (match[1] || '').trim();
                const netId = (match[2] || '').trim();
                if (netId && seen.has(netId)) continue;
                if (netId) seen.add(netId);
                if (name) players.push({ name, netId });
            } else if (line.trim()) {
                const name = line.trim();
                if (name && !/player|connected|disconnected/i.test(name)) players.push({ name, netId: '' });
            }
        }
        return players.length ? players : getPlayersFromLogsForServer(server);
    } catch (e) {
        return getPlayersFromLogsForServer(server);
    }
}

function getPlayersFromLogsForServer(server) {
    const paths = getPaths(server);
    if (!paths || !fs.existsSync(paths.log)) return [];
    try {
        const content = fs.readFileSync(paths.log, 'utf8');
        const lines = content.split('\n').slice(-2000);
        const connected = new Map();
        const joinTimes = new Map();
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            const connectedMatch = line.match(/LogKaiHelper:\s*Player Connected\s+(.+?)\s+NetID\((.+?)\)/) || line.match(/Player Connected\s+(.+?)\s+NetID\((.+?)\)/);
            const disconnectedMatch = line.match(/LogKaiHelper:\s*Player Disconnected\s+(.+?)\s+NetID\((.+?)\)/) || line.match(/Player Disconnected\s+(.+?)\s+NetID\((.+?)\)/);
            const joinMatch = line.match(/LogNet:\s*Join succeeded:\s*(.+?)(?:\s|$)/);
            if (connectedMatch) {
                const name = connectedMatch[1].trim();
                const netId = connectedMatch[2].trim();
                if (!connected.has(netId)) {
                    connected.set(netId, name);
                    joinTimes.set(netId, Date.now());
                }
            } else if (joinMatch) {
                const name = joinMatch[1].trim();
                let netId = '';
                for (let j = i; j < Math.min(i + 5, lines.length); j++) {
                    const m = lines[j].match(/NetID\((.+?)\)/);
                    if (m) { netId = m[1].trim(); break; }
                }
                const key = netId || name;
                if (!connected.has(key)) {
                    connected.set(key, name);
                    joinTimes.set(key, Date.now());
                }
            } else if (disconnectedMatch) {
                const netId = disconnectedMatch[2].trim();
                connected.delete(netId);
                joinTimes.delete(netId);
            }
        }
        const now = Date.now();
        return Array.from(connected.entries())
            .filter(([, _name]) => true)
            .map(([netId, name]) => ({ name, netId }));
    } catch (e) {
        return [];
    }
}

app.get('/api/servers/:id/status', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const processRunning = isServerActuallyRunning(server);
    const filePlayers = getPlayersFromFileForServer(server);
    return res.json({
        status: processRunning ? 'ONLINE' : 'OFFLINE',
        processRunning,
        players: filePlayers.map(p => ({ name: p.name })),
        maxPlayers: 16,
        serverName: processRunning ? server.name : '',
        queryWorking: false,
    });
});

app.post('/api/servers/:id/start', requireAuth, async (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (isProcessRunningForServer(server.id)) {
        return res.json({ success: false, message: 'Servidor já está em execução' });
    }
    try {
        const def = getGameDriver(server);
        const paths = getPaths(server);
        if (!paths || !paths.serverDir) {
            return res.status(500).json({ success: false, message: 'Caminhos do servidor inválidos.' });
        }
        if (def && typeof def.prepareStart === 'function') {
            try {
                def.prepareStart(server, __dirname);
            } catch (prepErr) {
                console.warn('[Servers] prepareStart:', prepErr && prepErr.message ? prepErr.message : prepErr);
            }
        }
        const spec = getStartCommandSpec(server, paths);
        const command = spec && spec.command ? spec.command : null;
        const args = spec && Array.isArray(spec.args) ? spec.args : [];
        const cwd = spec && spec.cwd ? spec.cwd : paths.serverDir;
        const verifyExe = spec && spec.verifyExe ? spec.verifyExe : null;

        if (!command) return res.status(500).json({ success: false, message: 'Não foi possível determinar como iniciar este jogo neste sistema.' });
        const exePathToVerify = verifyExe || ((command !== 'cmd.exe' && command !== 'powershell' && command !== 'powershell.exe') ? command : null);
        if (exePathToVerify) {
            try {
                if (!fs.existsSync(exePathToVerify)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Jogo não instalado ou executável não encontrado em: ' + exePathToVerify + '. Confirme a pasta de instalação (installDir) e use "Instalar" no painel.',
                    });
                }
            } catch (_) {}
        }

        const stdioMode = spec && spec.stdio ? spec.stdio : 'pipe';
        const proc = spawn(command, args, {
            detached: false,
            stdio: stdioMode,
            cwd,
            windowsHide: !!(spec && spec.windowsHide),
        });
        if (stdioMode === 'pipe') {
            proc.stdout.on('data', (data) => console.log(`[${server.id}] ${data}`));
            proc.stderr.on('data', (data) => console.error(`[${server.id}] ${data}`));
        }
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve(true), 800);
            proc.once('spawn', () => { clearTimeout(t); resolve(true); });
            proc.once('error', (err) => { clearTimeout(t); reject(err); });
        });
        proc.on('exit', (code) => {
            console.log(`[${server.id}] Process exited with code ${code}`);
            serverProcesses.delete(server.id);
            serverProcessStartTime.delete(server.id);
            serverMainPid.delete(server.id);
        });
        serverProcesses.set(server.id, proc);
        serverProcessStartTime.set(server.id, Date.now());

        // Alguns jogos (ex.: Winrose) são iniciados via .bat/.cmd, então o PID do child é do cmd.exe.
        // Detecta e guarda o PID do executável principal dentro da pasta do servidor para monitoramento.
        if (process.platform === 'win32') {
            try {
                const driver = getGameDriver(server);
                const paths2 = getPaths(server);
                // não bloquear a resposta; tenta por alguns segundos em background
                ensureServerMainPid(server, paths2, driver).catch(() => {});
            } catch (_) {}
        }
        return res.json({ success: true, message: 'Servidor iniciado' });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// Instalar jogo do zero via SteamCMD (não copia de outro servidor)
const STEAMCMD_PATH = process.env.STEAMCMD_PATH || (process.platform === 'win32' ? path.join(__dirname, 'steamcmd', 'steamcmd.exe') : 'steamcmd');

const installLogs = new Map();

// Copia pasta recursivamente (compatível com Node antigo)
function copyDirRecursive(src, dest, opts) {
    if (!fs.existsSync(src)) return;
    const options = opts || {};
    const excludeNames = Array.isArray(options.excludeNames) ? options.excludeNames : [];
    const baseName = path.basename(src);
    // RocksDB mantém "LOCK" aberto; nunca copie esse arquivo.
    if (baseName === 'LOCK') return;
    if (excludeNames.includes(baseName)) return;
    let stat;
    try {
        stat = fs.statSync(src);
    } catch (_) {
        return;
    }
    if (stat.isDirectory()) {
        try {
            fs.mkdirSync(dest, { recursive: true });
        } catch (_) {}
        let names = [];
        try {
            names = fs.readdirSync(src);
        } catch (_) {
            return;
        }
        for (const name of names) {
            copyDirRecursive(path.join(src, name), path.join(dest, name), options);
        }
    } else {
        try {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
        } catch (e) {
            // Alguns jogos (ex.: RocksDB) mantêm arquivos como LOCK abertos.
            // Em vez de abortar o backup inteiro, pulamos esse arquivo.
            const code = e && e.code ? String(e.code) : '';
            if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
                console.warn('[Backup] Arquivo em uso, ignorado:', src, '→', dest);
                return;
            }
            throw e;
        }
    }
}

// Backup da pasta Saved e config antes do update (SteamCMD validate apaga o que não está no depot)
function backupServerUserData(server) {
    const installDir = path.join(__dirname, 'server', server.folderName, 'HumanitZServer');
    const baseDir = path.join(__dirname, 'server', server.folderName);
    const backupDir = path.join(baseDir, '_update_backup_' + Date.now());
    fs.mkdirSync(backupDir, { recursive: true });
    const savedDir = path.join(installDir, 'Saved');
    if (fs.existsSync(savedDir)) {
        copyDirRecursive(savedDir, path.join(backupDir, 'Saved'));
    }
    ['GameServerSettings.ini', 'WelcomeMessage.txt', 'PlayerIDMapped.txt', 'PlayerConnectedLog.txt'].forEach((f) => {
        const src = path.join(installDir, f);
        if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(backupDir, f));
        }
    });
    return backupDir;
}

// Restaura Saved e config após update
function restoreServerUserData(server, backupDir) {
    const installDir = path.join(__dirname, 'server', server.folderName, 'HumanitZServer');
    if (!fs.existsSync(backupDir)) return;
    const savedBackup = path.join(backupDir, 'Saved');
    if (fs.existsSync(savedBackup)) {
        copyDirRecursive(savedBackup, path.join(installDir, 'Saved'));
    }
    ['GameServerSettings.ini', 'WelcomeMessage.txt', 'PlayerIDMapped.txt', 'PlayerConnectedLog.txt'].forEach((f) => {
        const src = path.join(backupDir, f);
        if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(installDir, f));
        }
    });
}

// Lê o buildid do appmanifest (Steam) na pasta do servidor.
function getServerBuildId(server) {
    const def = getGameDriver(server);
    const paths = getPaths(server);
    const baseDir = paths?.serverRoot || path.join(__dirname, 'server', server.folderName);
    const candidates = [
        paths?.steamInstallRoot ? path.join(paths.steamInstallRoot, 'steamapps', `appmanifest_${def.appId}.acf`) : null,
        path.join(baseDir, 'steamapps', `appmanifest_${def.appId}.acf`),
        path.join(baseDir, 'HumanitZServer', 'steamapps', `appmanifest_${def.appId}.acf`),
        paths?.serverDir ? path.join(paths.serverDir, 'steamapps', `appmanifest_${def.appId}.acf`) : null,
    ].filter(Boolean);
    for (const manifestPath of candidates) {
        try {
            if (fs.existsSync(manifestPath)) {
                const content = fs.readFileSync(manifestPath, 'utf8');
                const m = content.match(/"buildid"\s*"(\d+)"/);
                if (m) return m[1];
            }
        } catch (_) {}
    }
    return null;
}

app.get('/api/servers/:id/install-log', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const entry = installLogs.get(server.id);
    if (!entry) return res.json({ status: 'idle', log: '', previousVersion: null, newVersion: null });
    const { status, log, exitCode, previousVersion, newVersion } = entry;
    return res.json({ status: status || 'idle', log: log || '', exitCode, previousVersion: previousVersion ?? null, newVersion: newVersion ?? null });
});

app.post('/api/servers/:id/install', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (isProcessRunningForServer(server.id)) {
        return res.status(400).json({ success: false, message: 'Pare o servidor antes de instalar o jogo' });
    }
    const def = getGameDriver(server);
    const paths = getPaths(server);
    const installDir =
        paths && paths.steamInstallRoot
            ? paths.steamInstallRoot
            : paths?.serverDir || (def.getInstallDir ? def.getInstallDir(server, __dirname) : null);
    if (!installDir) return res.status(500).json({ success: false, message: 'Pasta de instalação inválida.' });
    fs.mkdirSync(installDir, { recursive: true });
    const args = typeof def.getSteamCmdArgs === 'function'
        ? def.getSteamCmdArgs({ installDir })
        : [
            '+@sSteamCmdForcePlatformType', 'windows',
            '+force_install_dir', installDir,
            '+login', 'anonymous',
            '+app_update', def.appId,
            ...(def.beta ? ['-beta', def.beta] : []),
            'validate',
            '+quit'
        ];
    console.log('[Servers] Install requested for', server.name, `(${def.label})`, '→', installDir, '| SteamCMD:', STEAMCMD_PATH);
    if (process.platform === 'win32' && !fs.existsSync(STEAMCMD_PATH)) {
        return res.status(500).json({
            success: false,
            message: 'SteamCMD não encontrado em: ' + STEAMCMD_PATH + '. Execute install.bat primeiro ou defina STEAMCMD_PATH.',
        });
    }
    installLogs.set(server.id, { status: 'running', log: 'Iniciando SteamCMD...\n' });
    try {
        const steamcmdDir = path.dirname(STEAMCMD_PATH);
        const useShell = process.platform === 'win32';
        const spawnOptions = {
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: useShell,
            cwd: steamcmdDir,
        };
        if (process.platform === 'win32') {
            spawnOptions.env = { ...process.env, PATH: steamcmdDir + path.delimiter + (process.env.PATH || '') };
        }
        const child = spawn(STEAMCMD_PATH, args, spawnOptions);
        let stdout = '';
        let stderr = '';
        const appendLog = (text) => {
            const entry = installLogs.get(server.id);
            if (entry && entry.status === 'running') {
                entry.log += text;
                installLogs.set(server.id, entry);
            }
        };
        child.stdout.on('data', (d) => {
            const s = d.toString();
            stdout += s;
            appendLog(s);
        });
        child.stderr.on('data', (d) => {
            const s = d.toString();
            stderr += s;
            appendLog(s);
        });
        child.on('close', (code) => {
            const entry = installLogs.get(server.id);
            if (entry) {
                entry.status = code === 0 ? 'success' : 'error';
                entry.exitCode = code;
                entry.log += `\n--- Processo finalizado com código ${code} ---`;
                if (code === 0) {
                    entry.log += '\nInstalação concluída com sucesso.';
                } else {
                    entry.log += '\nVerifique as mensagens acima para detalhes.';
                }
                installLogs.set(server.id, entry);
            }
            if (code === 0) {
                console.log(`[Servers] SteamCMD instalou o jogo para ${server.name} em ${installDir}`);
            } else {
                console.error(`[Servers] SteamCMD saiu com código ${code}`, stderr || stdout);
            }
        });
        res.json({ success: true, message: 'Instalação iniciada. Acompanhe o progresso no modal.' });
    } catch (e) {
        console.error('[Servers] Erro ao iniciar SteamCMD:', e);
        installLogs.set(server.id, { status: 'error', log: (installLogs.get(server.id)?.log || '') + '\nErro: ' + e.message, exitCode: -1 });
        res.status(500).json({ success: false, message: 'Erro ao executar SteamCMD. Instale o SteamCMD e configure STEAMCMD_PATH se necessário. ' + e.message });
    }
});

// Atualizar jogo via SteamCMD (mesmo comando app_update; servidor deve estar parado)
app.post('/api/servers/:id/update', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (isProcessRunningForServer(server.id)) {
        return res.status(400).json({ success: false, message: 'Pare o servidor antes de atualizar o jogo' });
    }
    const def = getGameDriver(server);
    const paths = getPaths(server);
    const installDir =
        paths && paths.steamInstallRoot
            ? paths.steamInstallRoot
            : paths?.serverDir || (def.getInstallDir ? def.getInstallDir(server, __dirname) : null);
    if (!installDir) return res.status(500).json({ success: false, message: 'Pasta de instalação inválida.' });
    if (!fs.existsSync(installDir)) {
        return res.status(400).json({ success: false, message: 'Instale o jogo primeiro (botão Instalar jogo). Depois use Atualizar para atualizar.' });
    }
    const args = typeof def.getSteamCmdArgs === 'function'
        ? def.getSteamCmdArgs({ installDir })
        : [
            '+@sSteamCmdForcePlatformType', 'windows',
            '+force_install_dir', installDir,
            '+login', 'anonymous',
            '+app_update', def.appId,
            ...(def.beta ? ['-beta', def.beta] : []),
            'validate',
            '+quit'
        ];
    console.log('[Servers] Update requested for', server.name, `(${def.label})`, '→', installDir, '| SteamCMD:', STEAMCMD_PATH);
    if (process.platform === 'win32' && !fs.existsSync(STEAMCMD_PATH)) {
        return res.status(500).json({
            success: false,
            message: 'SteamCMD não encontrado em: ' + STEAMCMD_PATH + '. Execute install.bat primeiro ou defina STEAMCMD_PATH.',
        });
    }
    const previousVersion = getServerBuildId(server);
    installLogs.set(server.id, { status: 'running', log: 'Preparando atualização...\n', previousVersion: previousVersion || null });
    try {
        const appendLog = (text) => {
            const entry = installLogs.get(server.id);
            if (entry && entry.status === 'running') {
                entry.log += text;
                installLogs.set(server.id, entry);
            }
        };
        let backupDir = null;
        if (def.id === 'humanitz') {
            const backupSettings = getBackupSettingsForServer(server.id);
            if (backupSettings.destinationPath) {
                appendLog('Fazendo backup de segurança na pasta configurada antes de atualizar...\n');
                try {
                    const fullBackupPath = runFullBackup(server, backupSettings.destinationPath);
                    if (fullBackupPath) appendLog('Backup de segurança salvo em: ' + fullBackupPath + '\n');
                } catch (backupErr) {
                    appendLog('Aviso: backup de segurança falhou (' + backupErr.message + '). Continuando atualização.\n');
                    console.warn('[Servers] Backup antes do update falhou:', backupErr);
                }
            } else {
                appendLog('Dica: configure uma pasta em Backup para salvar um backup antes de cada atualização.\n');
            }
            backupDir = backupServerUserData(server);
            appendLog('Backup temporário (para restaurar após update) concluído. Iniciando SteamCMD...\n');
        } else {
            appendLog(`Nota: backup/restore automático é específico do HumanitZ. Continuando atualização de ${def.label}...\n`);
        }
        const steamcmdDir = path.dirname(STEAMCMD_PATH);
        const useShell = process.platform === 'win32';
        const spawnOptions = {
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: useShell,
            cwd: steamcmdDir,
        };
        if (process.platform === 'win32') {
            spawnOptions.env = { ...process.env, PATH: steamcmdDir + path.delimiter + (process.env.PATH || '') };
        }
        const child = spawn(STEAMCMD_PATH, args, spawnOptions);
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
            const s = d.toString();
            stdout += s;
            appendLog(s);
        });
        child.stderr.on('data', (d) => {
            const s = d.toString();
            stderr += s;
            appendLog(s);
        });
        child.on('close', (code) => {
            const entry = installLogs.get(server.id);
            if (entry) {
                entry.status = code === 0 ? 'success' : 'error';
                entry.exitCode = code;
                entry.log += `\n--- Processo finalizado com código ${code} ---`;
                if (code === 0) {
                    try {
                        if (backupDir) {
                            restoreServerUserData(server, backupDir);
                            entry.log += '\nSaved e config restaurados. Atualização concluída com sucesso.';
                        } else {
                            entry.log += '\nAtualização concluída com sucesso.';
                        }
                    } catch (restoreErr) {
                        entry.log += '\n⚠️ Atualização concluída mas falha ao restaurar Saved: ' + restoreErr.message;
                        console.error('[Servers] Erro ao restaurar backup após update:', restoreErr);
                    }
                    const newVersion = getServerBuildId(server);
                    entry.newVersion = newVersion || null;
                } else {
                    entry.log += '\nVerifique as mensagens acima para detalhes.';
                }
                installLogs.set(server.id, entry);
            }
            if (code === 0) {
                console.log(`[Servers] SteamCMD atualizou o jogo para ${server.name} em ${installDir}`);
            } else {
                console.error(`[Servers] SteamCMD (update) saiu com código ${code}`, stderr || stdout);
            }
        });
        res.json({ success: true, message: 'Atualização iniciada. Acompanhe o progresso no modal.', previousVersion: previousVersion || null });
    } catch (e) {
        console.error('[Servers] Erro ao iniciar SteamCMD (update):', e);
        installLogs.set(server.id, { status: 'error', log: (installLogs.get(server.id)?.log || '') + '\nErro: ' + e.message, exitCode: -1 });
        res.status(500).json({ success: false, message: 'Erro ao executar SteamCMD. ' + e.message });
    }
});

// ========== Backup (progresso do jogo) ==========
app.get('/api/servers/:id/backup-settings', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'backup', res)) return;
    const settings = getBackupSettingsForServer(server.id);
    return res.json(settings);
});

app.post('/api/servers/:id/backup-settings', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'backup', res)) return;
    const { enabled, intervalHours, destinationPath } = req.body || {};
    setBackupSettingsForServer(server.id, {
        enabled: enabled !== undefined ? !!enabled : undefined,
        intervalHours: intervalHours != null ? Math.max(0.25, Number(intervalHours)) : undefined,
        destinationPath: destinationPath !== undefined ? String(destinationPath).trim() : undefined,
    });
    const settings = getBackupSettingsForServer(server.id);
    return res.json(settings);
});

app.post('/api/servers/:id/backup-now', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'backup', res)) return;
    const settings = getBackupSettingsForServer(server.id);
    if (!settings.destinationPath) {
        return res.status(400).json({ success: false, message: 'Configure a pasta de destino em Backup antes de executar.' });
    }
    try {
        const backupDir = runFullBackup(server, settings.destinationPath);
        if (!backupDir) {
            return res.status(400).json({ success: false, message: 'Pasta do servidor não encontrada ou vazia.' });
        }
        const updated = loadBackupSettings();
        if (updated[server.id]) {
            updated[server.id].lastBackupAt = Date.now();
            saveBackupSettings(updated);
        }
        return res.json({ success: true, message: 'Backup concluído.', path: backupDir });
    } catch (e) {
        console.error('[Backup] Erro ao executar backup manual:', e);
        const msg = e && e.message ? String(e.message) : 'Erro ao criar backup.';
        if (msg.toLowerCase().includes('pare o servidor')) {
            return res.status(400).json({ success: false, message: msg });
        }
        return res.status(500).json({ success: false, message: msg });
    }
});

app.get('/api/servers/:id/backup-list', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'backup', res)) return;
    const settings = getBackupSettingsForServer(server.id);
    if (!settings.destinationPath) {
        return res.json({ backups: [] });
    }
    const destRoot = resolveBackupDestinationRoot(settings.destinationPath);
    const baseDir = resolveServerBackupBaseDir(server, settings.destinationPath);
    const safeName = sanitizePathPart(server.name || server.id);
    const legacyPrefix = safeName + '_';
    const backups = [];
    try {
        // Novo formato: <destRoot>/<gameId>/<serverKey>/<timestamp>/
        if (fs.existsSync(baseDir)) {
            const entries = fs.readdirSync(baseDir, { withFileTypes: true });
            for (const e of entries) {
                if (!e.isDirectory()) continue;
                const fullPath = path.join(baseDir, e.name);
                const hasSaved = fs.existsSync(path.join(fullPath, 'Saved'));
                if (!hasSaved) continue;
                const stat = fs.statSync(fullPath);
                backups.push({
                    name: e.name,
                    path: fullPath,
                    date: stat.mtime ? stat.mtime.getTime() : 0,
                    dateFormatted: stat.mtime ? stat.mtime.toLocaleString('pt-BR') : e.name,
                });
            }
        }

        // Compatibilidade: backups antigos no root (safeName_timestamp)
        if (fs.existsSync(destRoot)) {
            const entries = fs.readdirSync(destRoot, { withFileTypes: true });
            for (const e of entries) {
                if (!e.isDirectory() || !e.name.startsWith(legacyPrefix)) continue;
                const fullPath = path.join(destRoot, e.name);
                const hasSaved = fs.existsSync(path.join(fullPath, 'Saved'));
                if (!hasSaved) continue;
                const stat = fs.statSync(fullPath);
                backups.push({
                    name: e.name,
                    path: fullPath,
                    date: stat.mtime ? stat.mtime.getTime() : 0,
                    dateFormatted: stat.mtime ? stat.mtime.toLocaleString('pt-BR') : e.name,
                });
            }
        }
        backups.sort((a, b) => (b.date - a.date));
    } catch (err) {
        console.error('[Backup] Erro ao listar backups:', err);
    }
    return res.json({ backups });
});

app.post('/api/servers/:id/restore-backup', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'backup', res)) return;
    if (isProcessRunningForServer(server.id)) {
        return res.status(400).json({ success: false, message: 'Pare o servidor antes de restaurar o backup.' });
    }
    const settings = getBackupSettingsForServer(server.id);
    const destRoot = resolveBackupDestinationRoot(settings.destinationPath);
    const baseDir = resolveServerBackupBaseDir(server, settings.destinationPath);
    let backupPath = (req.body && req.body.backupPath) ? String(req.body.backupPath).trim() : '';
    if (!backupPath) {
        return res.status(400).json({ success: false, message: 'backupPath é obrigatório.' });
    }
    const resolvedBackup = path.resolve(backupPath);
    if (!isPathWithin(destRoot, resolvedBackup)) {
        return res.status(400).json({ success: false, message: 'Caminho do backup inválido.' });
    }
    // Restringe restauração ao backup deste servidor (novo formato) ou ao padrão antigo (compatibilidade)
    const legacySafeName = sanitizePathPart(server.name || server.id);
    const legacyPrefix = legacySafeName + '_';
    const legacyOk = isPathWithin(destRoot, resolvedBackup) && path.basename(resolvedBackup).startsWith(legacyPrefix) && path.dirname(resolvedBackup) === path.resolve(destRoot);
    const newOk = isPathWithin(baseDir, resolvedBackup);
    if (!newOk && !legacyOk) {
        return res.status(400).json({ success: false, message: 'Este backup não pertence a este servidor.' });
    }
    if (!fs.existsSync(resolvedBackup) || !fs.statSync(resolvedBackup).isDirectory()) {
        return res.status(400).json({ success: false, message: 'Pasta de backup não encontrada.' });
    }
    const paths = getPaths(server);
    if (!paths || !fs.existsSync(paths.serverDir)) {
        return res.status(400).json({ success: false, message: 'Pasta do servidor não encontrada.' });
    }
    try {
        const savedBackup = path.join(resolvedBackup, 'Saved');
        if (fs.existsSync(savedBackup)) {
            const spec = buildBackupSpec(server, paths);
            if (!spec.savedDir) {
                return res.status(500).json({ success: false, message: 'Caminhos de restore inválidos para este jogo.' });
            }
            copyDirRecursive(savedBackup, spec.savedDir);
        }
        const spec = buildBackupSpec(server, paths);
        (spec.extra || []).forEach((f) => {
            try {
                const from = path.join(resolvedBackup, f.name);
                if (!fs.existsSync(from)) return;
                const to = f.restoreTo || (paths && paths.serverDir ? path.join(paths.serverDir, f.name) : null);
                if (!to) return;
                fs.mkdirSync(path.dirname(to), { recursive: true });
                fs.copyFileSync(from, to);
            } catch (_) {}
        });
        console.log('[Backup] Restauração concluída para', server.name, 'a partir de', resolvedBackup);
        return res.json({ success: true, message: 'Backup restaurado com sucesso.' });
    } catch (e) {
        console.error('[Backup] Erro ao restaurar:', e);
        return res.status(500).json({ success: false, message: e.message || 'Erro ao restaurar backup.' });
    }
});

app.get('/api/servers/:id/restart-settings', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'restart', res)) return;
    const settings = getRestartSettingsForServer(server.id);
    return res.json(settings);
});

app.post('/api/servers/:id/restart-settings', requireAuth, (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'restart', res)) return;
    const { enabled, intervalHours } = req.body || {};
    setRestartSettingsForServer(server.id, {
        enabled: enabled !== undefined ? !!enabled : undefined,
        intervalHours: intervalHours != null ? Math.max(1, Number(intervalHours)) : undefined,
    });
    const settings = getRestartSettingsForServer(server.id);
    return res.json(settings);
});
console.log('[Restart] Rotas GET/POST /api/servers/:id/restart-settings registradas.');

// No Windows, encerra processos do jogo cujo executável está na pasta deste servidor (usa só PowerShell; WMIC foi removido no Windows 11)
function killGameProcessesOnWindows(serverRoot, nameHint) {
    if (process.platform !== 'win32') return;
    const baseDir = path.resolve(serverRoot);
    try {
        const ps = [
            '$base = $env:HUMANITZ_SERVER_ROOT',
            'if (-not $base) { exit 0 }',
            '$base = $base.ToLower().Replace([char]47, [char]92).TrimEnd([char]92)',
            '$hint = $env:GAME_PROC_HINT; if (-not $hint) { $hint = "" }',
            'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $hint -eq "" -or $_.Name -match $hint } | ForEach-Object {',
            '  $path = $_.ExecutablePath; if (-not $path) { $path = ($_.CommandLine -split " ")[0] }',
            '  if (-not $path) { return }',
            '  $p = $path.ToLower().Replace([char]47, [char]92)',
            '  if ($p.StartsWith($base) -and ($p.Length -eq $base.Length -or $p[$base.Length] -eq [char]92)) { Write-Output $_.ProcessId }',
            '}',
        ].join('; ');
        const result = execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps.replace(/"/g, '\\"')}"`, {
            encoding: 'utf8',
            timeout: 10000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, HUMANITZ_SERVER_ROOT: baseDir, GAME_PROC_HINT: nameHint || '' },
        });
        const pids = (result || '')
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map((s) => parseInt(s, 10))
            .filter((n) => !isNaN(n) && n > 0);
        pids.forEach((pid) => {
            try {
                execSync(`taskkill /F /PID ${pid} /T`, { timeout: 3000, windowsHide: true });
            } catch (_) {}
        });
    } catch (_) {}
}

app.post('/api/servers/:id/stop', requireAuth, async (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    try {
        const paths = getPaths(server);
        try {
            if (fs.existsSync(paths.serverDir)) {
                const backupDir = path.join(paths.backupBaseDir, server.folderName + '_' + Date.now());
                if (!fs.existsSync(paths.backupBaseDir)) fs.mkdirSync(paths.backupBaseDir, { recursive: true });
                fs.mkdirSync(backupDir, { recursive: true });
                ['GameServerSettings.ini', 'F_ConnectedPlayers.txt', 'PlayerConnectedLog.txt'].forEach(f => {
                    const src = path.join(paths.serverDir, f);
                    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, f));
                });
            }
        } catch (backupErr) {
            console.error('Backup error:', backupErr);
        }
        const proc = serverProcesses.get(server.id);
        if (proc) {
            try { proc.kill('SIGTERM'); } catch (e) {}
            if (process.platform === 'win32' && proc.pid) {
                try { execSync(`taskkill /F /PID ${proc.pid} /T`, { timeout: 3000, windowsHide: true }); } catch (_) {}
            }
            serverProcesses.delete(server.id);
            serverProcessStartTime.delete(server.id);
        }
        if (process.platform === 'win32') {
            const def = getGameDriver(server);
            killGameProcessesOnWindows(paths.serverRoot, def && def.processNameHint);
        }
        await new Promise(r => setTimeout(r, 1000));
        return res.json({ success: true, message: 'Servidor parado com sucesso' });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// Rotas da API devem vir ANTES dos arquivos estáticos
// (arquivos estáticos serão servidos depois se não houver rota correspondente)

const SERVER_PATH = path.join(__dirname, "server", "HumanitZServer.exe");
const GAME_SERVER_SETTINGS_PATH = path.join(__dirname, "server", "HumanitZServer", "GameServerSettings.ini");
const PLAYERS_FILE_PATH = path.join(__dirname, "server", "HumanitZServer", "F_ConnectedPlayers.txt");
const PLAYER_LOG_PATH = path.join(__dirname, "server", "HumanitZServer", "PlayerConnectedLog.txt");
const LOG_PATH = path.join(__dirname, "server", "HumanitZServer", "Saved", "Logs", "HumanitZServer.log");
const WELCOME_MESSAGE_PATH = path.join(__dirname, "server", "HumanitZServer", "WelcomeMessage.txt");
const GAME_INI_PATH = path.join(__dirname, "server", "HumanitZServer", "Saved", "Config", "WindowsServer", "Game.ini");
const STACK_CHANGES_LOG = path.join(LOGS_DIR, "stack_changes.log");

function getGameServerSettingsPath(server) {
    return server ? getPaths(server).gameServerSettings : GAME_SERVER_SETTINGS_PATH;
}
function getGameIniPath(server) {
    return server ? getPaths(server).gameIni : GAME_INI_PATH;
}
function getLogPath(server) {
    return server ? getPaths(server).log : LOG_PATH;
}
function getWelcomeMessagePath(server) {
    return server ? getPaths(server).welcomeMessage : WELCOME_MESSAGE_PATH;
}

// ========== Múltiplos servidores ==========
const SERVERS_FILE = path.join(DATA_DIR, 'servers.json');

function loadAllServers() {
    try {
        if (fs.existsSync(SERVERS_FILE)) {
            const data = fs.readFileSync(SERVERS_FILE, 'utf8');
            const list = JSON.parse(data);
            const arr = Array.isArray(list) ? list : [];
            const firstUserId = loadUsers()[0] ? loadUsers()[0].id : 'admin';
            let changed = false;
            arr.forEach(s => {
                if (s.userId == null) {
                    s.userId = firstUserId;
                    changed = true;
                }
                if (s.gameId == null || String(s.gameId).trim() === '') {
                    s.gameId = 'humanitz';
                    changed = true;
                }
            });
            if (changed) saveAllServers(arr);
            return arr;
        }
    } catch (e) {
        console.error('[Servers] Erro ao carregar servers.json:', e);
    }
    return [];
}

function saveAllServers(servers) {
    try {
        fs.writeFileSync(SERVERS_FILE, JSON.stringify(servers, null, 2), 'utf8');
    } catch (e) {
        console.error('[Servers] Erro ao salvar servers.json:', e);
        throw e;
    }
}

// ========== Backup agendado (progresso do jogo) ==========
const BACKUP_SETTINGS_FILE = path.join(DATA_DIR, 'backup-settings.json');

function sanitizePathPart(input) {
    return String(input || '')
        .trim()
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/\s+/g, ' ')
        .slice(0, 120) || 'unknown';
}

function resolveBackupDestinationRoot(destinationPath) {
    const dest = typeof destinationPath === 'string' ? destinationPath.trim() : '';
    return path.resolve(path.isAbsolute(dest) ? dest : path.join(__dirname, dest || 'backups'));
}

// Estrutura: <destRoot>/<gameId>/<serverName_serverId>/<timestamp>/
function resolveServerBackupBaseDir(server, destinationPath) {
    const destRoot = resolveBackupDestinationRoot(destinationPath);
    const gameId = sanitizePathPart(server && server.gameId ? server.gameId : 'unknown');
    const serverKey = sanitizePathPart(server && (server.name || server.id)) + '_' + sanitizePathPart(server && server.id ? server.id : 'unknown');
    return path.join(destRoot, gameId, serverKey);
}

function isPathWithin(parentDir, childPath) {
    const parent = path.resolve(parentDir);
    const child = path.resolve(childPath);
    if (child === parent) return true;
    return child.startsWith(parent + path.sep);
}

function buildBackupSpec(server, paths) {
    const driver = getGameDriver(server);

    // Driver hook (preferencial): permite novos jogos sem editar server.js
    if (driver && typeof driver.getBackupSpec === 'function') {
        try {
            const spec = driver.getBackupSpec(server, paths, __dirname);
            if (spec && spec.savedDir) return spec;
        } catch (e) {
            console.error('[Backup] Driver getBackupSpec falhou:', driver.id, e);
        }
    }

    // Fallback genérico: <serverDir>/Saved + alguns arquivos comuns, se existirem
    const extra = [];
    const add = (src, name, restoreTo) => {
        if (!src) return;
        try {
            if (fs.existsSync(src)) extra.push({ src, name, restoreTo });
        } catch (_) {}
    };
    const serverDir = paths && paths.serverDir ? paths.serverDir : null;
    const savedDir = serverDir ? path.join(serverDir, 'Saved') : null;
    if (serverDir) {
        ['GameServerSettings.ini', 'WelcomeMessage.txt', 'PlayerIDMapped.txt', 'PlayerConnectedLog.txt'].forEach((f) => {
            add(path.join(serverDir, f), f, path.join(serverDir, f));
        });
    }
    return { savedDir, extra, requiresStopped: false, excludeNames: [] };
}

function getStartCommandSpec(server, paths) {
    const def = getGameDriver(server);
    // Prefer driver-provided start command (Winrose, etc.)
    if (def && typeof def.getStartCommand === 'function') {
        try {
            const spec = def.getStartCommand(server, __dirname);
            if (spec && spec.command) {
                return {
                    command: spec.command,
                    args: Array.isArray(spec.args) ? spec.args : [],
                    cwd: spec.cwd || (paths && paths.serverDir) || undefined,
                    verifyExe: spec.verifyExe || null,
                    windowsHide: spec.windowsHide === true,
                    stdio: spec.stdio,
                };
            }
        } catch (_) {}
    }

    // Fallback for HumanitZ
    const rconPort = server && server.rconPort ? server.rconPort : 27015;
    const args = (def && def.id === 'humanitz')
        ? ['-log', '-port=' + (server.gamePort || 7777), 'queryport=' + rconPort]
        : [];
    return {
        command: paths && paths.serverExe,
        args,
        cwd: paths && paths.serverDir,
        verifyExe: paths && paths.serverExe ? paths.serverExe : null,
        windowsHide: false,
        stdio: undefined,
    };
}

async function ensureServerMainPid(server, paths, driver, attempts = 12, delayMs = 500) {
    if (process.platform !== 'win32') return null;
    if (!paths || !paths.serverRoot) return null;
    const preferred = driver && driver.exeName ? driver.exeName : null;
    for (let i = 0; i < attempts; i++) {
        const pid = findGameServerPidOnWindows(paths.serverRoot, driver && driver.processNameHint, preferred);
        if (pid) {
            serverMainPid.set(server.id, pid);
            return pid;
        }
        await new Promise(r => setTimeout(r, delayMs));
    }
    return null;
}

function loadBackupSettings() {
    try {
        if (fs.existsSync(BACKUP_SETTINGS_FILE)) {
            const data = fs.readFileSync(BACKUP_SETTINGS_FILE, 'utf8');
            const obj = JSON.parse(data);
            return typeof obj === 'object' && obj !== null ? obj : {};
        }
    } catch (e) {
        console.error('[Backup] Erro ao carregar backup-settings.json:', e);
    }
    return {};
}

function saveBackupSettings(settings) {
    try {
        fs.writeFileSync(BACKUP_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    } catch (e) {
        console.error('[Backup] Erro ao salvar backup-settings.json:', e);
        throw e;
    }
}

function getBackupSettingsForServer(serverId) {
    const all = loadBackupSettings();
    const s = all[serverId] || {};
    return {
        enabled: !!s.enabled,
        intervalHours: typeof s.intervalHours === 'number' && s.intervalHours > 0 ? s.intervalHours : 24,
        destinationPath: typeof s.destinationPath === 'string' ? s.destinationPath.trim() : '',
        lastBackupAt: s.lastBackupAt || null,
    };
}

function setBackupSettingsForServer(serverId, { enabled, intervalHours, destinationPath }) {
    const all = loadBackupSettings();
    const current = all[serverId] || {};
    all[serverId] = {
        ...current,
        ...(enabled !== undefined && { enabled: !!enabled }),
        ...(intervalHours !== undefined && { intervalHours: typeof intervalHours === 'number' && intervalHours > 0 ? intervalHours : 24 }),
        ...(destinationPath !== undefined && { destinationPath: typeof destinationPath === 'string' ? destinationPath.trim() : (current.destinationPath || '') }),
    };
    saveBackupSettings(all);
}

// Executa backup completo (Saved + config) para a pasta de destino. Retorna caminho da pasta criada ou null.
function runFullBackup(server, destinationPath) {
    const paths = getPaths(server);
    if (!paths || !fs.existsSync(paths.serverDir)) return null;
    const baseDir = resolveServerBackupBaseDir(server, destinationPath);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupDir = path.join(baseDir, timestamp);
    fs.mkdirSync(backupDir, { recursive: true });
    const spec = buildBackupSpec(server, paths);
    if (spec && spec.requiresStopped && isServerActuallyRunning(server)) {
        throw new Error('Pare o servidor antes de executar o backup deste jogo.');
    }
    if (spec.savedDir && fs.existsSync(spec.savedDir)) {
        copyDirRecursive(spec.savedDir, path.join(backupDir, 'Saved'), { excludeNames: spec.excludeNames || ['LOCK'] });
    }
    (spec.extra || []).forEach(({ src, name }) => {
        try {
            fs.copyFileSync(src, path.join(backupDir, name));
        } catch (_) {}
    });
    return backupDir;
}

// Verifica e executa backups agendados (rodar a cada 1 minuto)
function runScheduledBackups() {
    const settings = loadBackupSettings();
    const servers = loadAllServers();
    const now = Date.now();
    for (const server of servers) {
        const s = settings[server.id];
        if (!s || !s.enabled || !s.destinationPath) continue;
        const intervalMs = (s.intervalHours || 24) * 60 * 60 * 1000;
        const last = s.lastBackupAt || 0;
        if (now - last >= intervalMs) {
            try {
                // Alguns jogos (ex.: Winrose / RocksDB) precisam estar parados para backup consistente
                const paths = getPaths(server);
                const spec = buildBackupSpec(server, paths);
                if (spec && spec.requiresStopped && isServerActuallyRunning(server)) {
                    console.log('[Backup] Ignorando backup agendado (servidor em execução):', server.name);
                    continue;
                }
                runFullBackup(server, s.destinationPath);
                const updated = loadBackupSettings();
                if (updated[server.id]) {
                    updated[server.id].lastBackupAt = now;
                    saveBackupSettings(updated);
                }
                console.log('[Backup] Backup agendado concluído para', server.name);
            } catch (e) {
                console.error('[Backup] Erro ao fazer backup agendado para', server.name, e);
            }
        }
    }
}
setInterval(runScheduledBackups, 60 * 1000);

// ========== Reinício automático por servidor ==========
const RESTART_SETTINGS_FILE = path.join(DATA_DIR, 'restart-settings.json');

function loadRestartSettings() {
    try {
        if (fs.existsSync(RESTART_SETTINGS_FILE)) {
            const data = fs.readFileSync(RESTART_SETTINGS_FILE, 'utf8');
            const obj = JSON.parse(data);
            return typeof obj === 'object' && obj !== null ? obj : {};
        }
    } catch (e) {
        console.error('[Restart] Erro ao carregar restart-settings.json:', e);
    }
    return {};
}

function saveRestartSettings(settings) {
    try {
        fs.writeFileSync(RESTART_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    } catch (e) {
        console.error('[Restart] Erro ao salvar restart-settings.json:', e);
        throw e;
    }
}

function getRestartSettingsForServer(serverId) {
    const all = loadRestartSettings();
    const s = all[serverId] || {};
    return {
        enabled: !!s.enabled,
        intervalHours: typeof s.intervalHours === 'number' && s.intervalHours > 0 ? s.intervalHours : 24,
        lastRestartAt: s.lastRestartAt || null,
    };
}

function setRestartSettingsForServer(serverId, { enabled, intervalHours }) {
    const all = loadRestartSettings();
    const current = all[serverId] || {};
    all[serverId] = {
        ...current,
        ...(enabled !== undefined && { enabled: !!enabled }),
        ...(intervalHours !== undefined && { intervalHours: typeof intervalHours === 'number' && intervalHours > 0 ? intervalHours : 24 }),
        ...(enabled === true && current.lastRestartAt == null && { lastRestartAt: Date.now() }),
    };
    saveRestartSettings(all);
}

async function runScheduledRestarts() {
    const settings = loadRestartSettings();
    const servers = loadAllServers();
    const now = Date.now();
    for (const server of servers) {
        const s = settings[server.id];
        if (!s || !s.enabled || !s.intervalHours) continue;
        if (!isProcessRunningForServer(server.id)) continue;
        const intervalMs = s.intervalHours * 60 * 60 * 1000;
        const last = s.lastRestartAt || 0;
        if (now - last < intervalMs) continue;
        try {
            const paths = getPaths(server);
            const proc = serverProcesses.get(server.id);
            if (proc) {
                try { proc.kill('SIGTERM'); } catch (e) {}
                if (process.platform === 'win32' && proc.pid) {
                    try { execSync(`taskkill /F /PID ${proc.pid} /T`, { timeout: 3000, windowsHide: true }); } catch (_) {}
                }
                serverProcesses.delete(server.id);
                serverProcessStartTime.delete(server.id);
            }
            if (process.platform === 'win32') {
                const def = getGameDriver(server);
                killGameProcessesOnWindows(paths.serverRoot, def && def.processNameHint);
            }
            await new Promise(r => setTimeout(r, 3000));
            const restartDriver = getGameDriver(server);
            if (restartDriver && typeof restartDriver.prepareStart === 'function') {
                try {
                    restartDriver.prepareStart(server, __dirname);
                } catch (_) {}
            }
            const spec = getStartCommandSpec(server, paths);
            if (!spec || !spec.command) {
                console.error('[Restart] Não foi possível determinar como iniciar', server.name);
                continue;
            }
            const verifyRestart = spec && spec.verifyExe ? spec.verifyExe : null;
            const exeRestartCheck = verifyRestart || ((spec.command !== 'cmd.exe' && spec.command !== 'powershell' && spec.command !== 'powershell.exe') ? spec.command : null);
            if (exeRestartCheck && !fs.existsSync(exeRestartCheck)) {
                console.error('[Restart] Executável não encontrado para', server.name, '→', exeRestartCheck);
                continue;
            }
            const stdioModeR = spec && spec.stdio ? spec.stdio : 'pipe';
            const child = spawn(spec.command, Array.isArray(spec.args) ? spec.args : [], {
                detached: false,
                stdio: stdioModeR,
                cwd: spec.cwd || paths.serverDir,
                windowsHide: !!(spec && spec.windowsHide),
            });
            if (stdioModeR === 'pipe') {
                child.stdout.on('data', (data) => console.log(`[${server.id}] ${data}`));
                child.stderr.on('data', (data) => console.error(`[${server.id}] ${data}`));
            }
            child.on('exit', (code) => {
                console.log(`[${server.id}] Process exited with code ${code}`);
                serverProcesses.delete(server.id);
                serverProcessStartTime.delete(server.id);
                serverMainPid.delete(server.id);
            });
            serverProcesses.set(server.id, child);
            serverProcessStartTime.set(server.id, Date.now());

            if (process.platform === 'win32') {
                try {
                    const driver = getGameDriver(server);
                    ensureServerMainPid(server, paths, driver).catch(() => {});
                } catch (_) {}
            }
            const updated = loadRestartSettings();
            if (updated[server.id]) {
                updated[server.id].lastRestartAt = now;
                saveRestartSettings(updated);
            }
            console.log('[Restart] Reinício automático concluído para', server.name);
        } catch (e) {
            console.error('[Restart] Erro ao reiniciar', server.name, e);
        }
    }
}
setInterval(() => { runScheduledRestarts().catch(e => console.error('[Restart]', e)); }, 60 * 1000);

function loadServersForUser(userId) {
    const user = findUserById(userId);
    if (user && user.boundServerId) {
        const s = getServerById(user.boundServerId);
        return s ? [s] : [];
    }
    const all = loadAllServers();
    return all.filter(s => s.userId === userId);
}

function getServerById(serverId) {
    const all = loadAllServers();
    return all.find(s => s.id === serverId) || null;
}

function getServerByIdForUser(serverId, userId) {
    const user = findUserById(userId);
    if (user && user.boundServerId) {
        if (serverId !== user.boundServerId) return null;
        return getServerById(serverId);
    }
    const all = loadAllServers();
    const s = all.find(x => x.id === serverId && x.userId === userId);
    return s || null;
}

function loadServers() {
    return loadAllServers();
}

function saveServers(servers) {
    saveAllServers(servers);
}

function getPaths(server) {
    if (!server) return null;
    const driver = getGameDriver(server);
    const base = driver && typeof driver.getPaths === 'function'
        ? driver.getPaths(server, __dirname)
        : null;
    if (!base) return null;
    return {
        ...base,
        stackChangesLog: path.join(LOGS_DIR, 'stack_changes.log'),
        backupBaseDir: path.join(__dirname, 'backups'),
    };
}

// Verifica se existe processo do jogo rodando na pasta do servidor (Windows). Usado para mostrar status correto ao abrir o painel.
function isGameServerProcessRunningOnWindows(serverRoot, nameHint) {
    if (process.platform !== 'win32') return false;
    const baseDir = path.resolve(serverRoot);
    try {
        const ps = [
            '$base = $env:HUMANITZ_SERVER_ROOT',
            'if (-not $base) { exit 1 }',
            '$base = $base.ToLower().Replace([char]47, [char]92).TrimEnd([char]92)',
            '$found = $false',
            '$hint = $env:GAME_PROC_HINT; if (-not $hint) { $hint = "" }',
            'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $hint -eq "" -or $_.Name -match $hint } | ForEach-Object {',
            '  $path = $_.ExecutablePath; if (-not $path) { $path = ($_.CommandLine -split " ")[0] }',
            '  if ($path) { $p = $path.ToLower().Replace([char]47, [char]92); if ($p.StartsWith($base) -and ($p.Length -eq $base.Length -or $p[$base.Length] -eq [char]92)) { $found = $true } }',
            '}',
            'if ($found) { exit 0 } else { exit 1 }',
        ].join('; ');
        execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps.replace(/"/g, '\\"')}"`, {
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, HUMANITZ_SERVER_ROOT: baseDir, GAME_PROC_HINT: nameHint || '' },
        });
        return true;
    } catch (e) {
        return false;
    }
}

// Retorna PID do processo principal do jogo dentro da pasta do servidor (Windows), ou null.
// Preferência: nome do executável do driver (ex.: WindroseServer.exe) e maior consumo de memória.
function findGameServerPidOnWindows(serverRoot, nameHint, preferredExeName) {
    if (process.platform !== 'win32') return null;
    const baseDir = path.resolve(serverRoot);
    try {
        const pref = preferredExeName ? String(preferredExeName) : '';
        const ps = [
            '$base = $env:HUMANITZ_SERVER_ROOT',
            'if (-not $base) { exit 0 }',
            '$base = $base.ToLower().Replace([char]47, [char]92).TrimEnd([char]92)',
            '$hint = $env:GAME_PROC_HINT; if (-not $hint) { $hint = "" }',
            '$pref = $env:GAME_PREF_EXE; if (-not $pref) { $pref = "" }',
            '$rows = @()',
            'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $hint -eq "" -or $_.Name -match $hint } | ForEach-Object {',
            '  $path = $_.ExecutablePath; if (-not $path) { $path = ($_.CommandLine -split " ")[0] }',
            '  if (-not $path) { return }',
            '  $p = $path.ToLower().Replace([char]47, [char]92)',
            '  if ($p.StartsWith($base) -and ($p.Length -eq $base.Length -or $p[$base.Length] -eq [char]92)) {',
            '    try { $gp = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue } catch { $gp = $null }',
            '    $ws = 0; $cpu = 0;',
            '    if ($gp) { $ws = [int64]$gp.WorkingSet64; $cpu = [double]$gp.CPU }',
            '    $rows += [pscustomobject]@{ pid = [int]$_.ProcessId; name = [string]$_.Name; ws = $ws; cpu = $cpu }',
            '  }',
            '}',
            'if ($rows.Count -eq 0) { exit 0 }',
            // Preferir executável exatamente igual ao do driver (se informado)
            'if ($pref -ne "") {',
            '  $m = $rows | Where-Object { $_.name -ieq $pref } | Sort-Object ws -Descending | Select-Object -First 1',
            '  if ($m) { $m.pid; exit 0 }',
            '}',
            // Caso contrário, escolher o maior WorkingSet (processo "principal")
            '($rows | Sort-Object ws -Descending | Select-Object -First 1).pid',
        ].join('; ');
        const result = execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps.replace(/"/g, '\\"')}"`, {
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, HUMANITZ_SERVER_ROOT: baseDir, GAME_PROC_HINT: nameHint || '', GAME_PREF_EXE: pref },
        });
        const pid = parseInt(String(result || '').trim(), 10);
        return Number.isFinite(pid) && pid > 0 ? pid : null;
    } catch (_) {
        return null;
    }
}

// Status real do servidor: processo iniciado pelo painel OU processo rodando na pasta do servidor (ex.: painel foi reiniciado).
function isServerActuallyRunning(server) {
    if (!server) return false;
    if (isProcessRunningForServer(server.id)) return true;
    const paths = getPaths(server);
    if (paths && process.platform === 'win32') {
        const driver = getGameDriver(server);
        return isGameServerProcessRunningOnWindows(paths.serverRoot, driver && driver.processNameHint);
    }
    return false;
}

// Processos por servidor (serverId -> { process })
let serverProcesses = new Map();
let serverProcessStartTime = new Map(); // serverId -> timestamp (ms) quando o processo foi iniciado
let serverMainPid = new Map(); // serverId -> PID do executável principal do jogo (quando start usa wrapper/bat)
let lastLogPositionMap = new Map();

let serverProcess = null;
let lastLogPosition = 0;

// Sistema de estatísticas de zumbis mortos
let zombieKillStats = new Map(); // Map<playerName, killCount>
let zombieKillStatsFile = path.join(DATA_DIR, 'zombie_stats.json');
let connectedPlayersCache = new Map(); // Cache de jogadores conectados via RCON
let lastPlayersUpdate = 0;
const PLAYERS_CACHE_TTL = 30000; // 30 segundos

// Carregar estatísticas salvas
function loadZombieStats() {
    try {
        if (fs.existsSync(zombieKillStatsFile)) {
            const data = fs.readFileSync(zombieKillStatsFile, 'utf8');
            const stats = JSON.parse(data);
            zombieKillStats = new Map(Object.entries(stats));
            console.log(`[Stats] Estatísticas de zumbis carregadas: ${zombieKillStats.size} jogadores`);
        }
    } catch (error) {
        console.error('[Stats] Erro ao carregar estatísticas:', error);
    }
}

// Salvar estatísticas
function saveZombieStats() {
    try {
        const stats = Object.fromEntries(zombieKillStats);
        fs.writeFileSync(zombieKillStatsFile, JSON.stringify(stats, null, 2));
    } catch (error) {
        console.error('[Stats] Erro ao salvar estatísticas:', error);
    }
}

// Parsear logs para encontrar mortes de zumbis
async function parseZombieKills(logContent) {
    try {
        if (!logContent || !logContent.trim()) {
            console.log('[parseZombieKills] ⚠️ Sem conteúdo de log para processar');
            return;
        }
        
        const lines = logContent.split('\n');
        let newKills = 0;
        const processedZombies = new Set(); // Evitar contar o mesmo zumbi múltiplas vezes
        let zombiesDetected = 0;
        
        console.log(`[parseZombieKills] 📊 Processando ${lines.length} linhas de log...`);
        
        // Processar linhas em contexto (para associar zumbis mortos com jogadores)
        for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        
        // Padrão 1: Zumbi sendo destruído (BP_PawnZombie_*_C_* being destroyed)
        // Tentar vários padrões possíveis
        let zombieDestroyedMatch = line.match(/BP_PawnZombie[^_]*_C_(\d+).*being destroyed/i);
        if (!zombieDestroyedMatch) {
            // Tentar padrão alternativo sem "being"
            zombieDestroyedMatch = line.match(/BP_PawnZombie[^_]*_C_(\d+).*destroyed/i);
        }
        if (!zombieDestroyedMatch) {
            // Tentar padrão mais simples
            zombieDestroyedMatch = line.match(/BP_PawnZombie[^_]*_C_(\d+)/i);
        }
        
        if (zombieDestroyedMatch) {
            zombiesDetected++;
            const zombieId = zombieDestroyedMatch[1];
            const zombieKey = `zombie_${zombieId}`;
            
            console.log(`[parseZombieKills] ✅ Zumbi #${zombiesDetected} detectado na linha ${i}: ID=${zombieId}, linha="${line.substring(0, 80)}..."`);
            
            // Evitar processar o mesmo zumbi múltiplas vezes
            if (processedZombies.has(zombieKey)) {
                console.log(`[parseZombieKills] ⚠️ Zumbi ${zombieId} já processado, pulando...`);
                continue;
            }
            
            // Procurar por jogadores próximos no log (linhas anteriores e posteriores)
            let playerFound = null;
            const contextRange = 20; // Aumentado para 20 linhas antes e depois
            
            // Primeiro, tentar obter lista de jogadores conectados via RCON (mais confiável)
            // NOTA: Não usar await dentro do loop para evitar problemas de performance
            // Usar cache que é atualizado periodicamente
            try {
                // Se há jogadores no cache, usar o primeiro (ou podemos melhorar isso)
                if (connectedPlayersCache.size > 0) {
                    // Pegar o primeiro jogador do cache
                    const firstPlayer = Array.from(connectedPlayersCache.values())[0];
                    playerFound = firstPlayer;
                    debugLog(`[parseZombieKills] Jogador encontrado via RCON cache: ${playerFound}`);
                } else {
                    // Fallback: tentar obter lista de jogadores conectados dos logs
                    const connectedPlayers = getPlayersFromLogs();
                    if (connectedPlayers && connectedPlayers.length > 0) {
                        playerFound = connectedPlayers[0]?.name || null;
                        if (playerFound) {
                            debugLog(`[parseZombieKills] Jogador encontrado via getPlayersFromLogs: ${playerFound}`);
                        }
                    }
                }
            } catch (e) {
                debugLog(`[parseZombieKills] Erro ao obter jogadores conectados: ${e.message}`);
            }
            
            // Se não encontrou via lista de jogadores, procurar no contexto do log
            if (!playerFound) {
                // Procurar em linhas anteriores (aumentar range)
                for (let j = Math.max(0, i - contextRange); j < i; j++) {
                    const contextLine = lines[j];
                    
                    // Padrões de jogador: "Player Connected", "Join succeeded", etc.
                    const playerConnectedMatch = contextLine.match(/LogKaiHelper:\s*Player Connected\s+(.+?)\s+NetID/i);
                    const joinMatch = contextLine.match(/LogNet:\s*Join succeeded:\s*(.+?)(?:\s|$)/);
                    const playerNameMatch = contextLine.match(/(?:Player|player):\s*([A-Za-z0-9_\-\[\]\.]+)/i);
                    
                    // Também tentar sem prefixo LogKaiHelper
                    const simpleConnectedMatch = !playerConnectedMatch ? contextLine.match(/Player Connected\s+(.+?)\s+NetID/i) : null;
                    
                    if (playerConnectedMatch) {
                        playerFound = playerConnectedMatch[1].trim();
                        console.log(`[parseZombieKills] Jogador encontrado (anterior, LogKaiHelper): ${playerFound}`);
                        break;
                    } else if (simpleConnectedMatch) {
                        playerFound = simpleConnectedMatch[1].trim();
                        console.log(`[parseZombieKills] Jogador encontrado (anterior, simples): ${playerFound}`);
                        break;
                    } else if (joinMatch) {
                        playerFound = joinMatch[1].trim();
                        console.log(`[parseZombieKills] Jogador encontrado (anterior, Join): ${playerFound}`);
                        break;
                    } else if (playerNameMatch) {
                        playerFound = playerNameMatch[1].trim();
                        console.log(`[parseZombieKills] Jogador encontrado (anterior, padrão): ${playerFound}`);
                        break;
                    }
                }
                
                // Se não encontrou nas linhas anteriores, procurar nas posteriores
                if (!playerFound) {
                    for (let j = i + 1; j < Math.min(lines.length, i + contextRange + 1); j++) {
                        const contextLine = lines[j];
                        
                        const playerConnectedMatch = contextLine.match(/LogKaiHelper:\s*Player Connected\s+(.+?)\s+NetID/i);
                        const joinMatch = contextLine.match(/LogNet:\s*Join succeeded:\s*(.+?)(?:\s|$)/);
                        const playerNameMatch = contextLine.match(/(?:Player|player):\s*([A-Za-z0-9_\-\[\]\.]+)/i);
                        const simpleConnectedMatch = !playerConnectedMatch ? contextLine.match(/Player Connected\s+(.+?)\s+NetID/i) : null;
                        
                        if (playerConnectedMatch) {
                            playerFound = playerConnectedMatch[1].trim();
                            console.log(`[parseZombieKills] Jogador encontrado (posterior, LogKaiHelper): ${playerFound}`);
                            break;
                        } else if (simpleConnectedMatch) {
                            playerFound = simpleConnectedMatch[1].trim();
                            console.log(`[parseZombieKills] Jogador encontrado (posterior, simples): ${playerFound}`);
                            break;
                        } else if (joinMatch) {
                            playerFound = joinMatch[1].trim();
                            console.log(`[parseZombieKills] Jogador encontrado (posterior, Join): ${playerFound}`);
                            break;
                        } else if (playerNameMatch) {
                            playerFound = playerNameMatch[1].trim();
                            console.log(`[parseZombieKills] Jogador encontrado (posterior, padrão): ${playerFound}`);
                            break;
                        }
                    }
                }
            }
            
            // Lista de palavras inválidas que não são nomes de jogadores
            const invalidPlayerNames = new Set([
                'actor', 'Actor', 'ACTOR',
                'ChildActor', 'childactor', 'CHILDACTOR',
                'Player', 'player', 'PLAYER',
                'Connected', 'connected', 'CONNECTED',
                'Disconnected', 'disconnected', 'DISCONNECTED',
                'NetID', 'netid', 'NETID',
                'Unknown', 'unknown', 'UNKNOWN',
                'Desconhecido', 'desconhecido', 'DESCONHECIDO'
            ]);
            
            // Validar se o nome do jogador é válido
            const isValidPlayerName = (name) => {
                if (!name || name.length === 0 || name.length >= 50) {
                    return false;
                }
                // Verificar se é uma palavra inválida
                if (invalidPlayerNames.has(name)) {
                    return false;
                }
                // Verificar se contém apenas palavras inválidas (ex: "ChildActor" contém "actor")
                const nameLower = name.toLowerCase();
                for (const invalid of invalidPlayerNames) {
                    if (nameLower === invalid.toLowerCase() || nameLower.includes(invalid.toLowerCase())) {
                        // Se o nome é exatamente uma palavra inválida ou contém uma palavra inválida como parte de outra palavra
                        // Mas permitir se for parte de um nome válido (ex: "ActorName" seria inválido, mas "PlayerName" seria válido se não estiver na lista)
                        if (nameLower === invalid.toLowerCase()) {
                            return false;
                        }
                    }
                }
                // Verificar se parece ser um nome de objeto/entidade do jogo (contém underscores, números, etc.)
                // Nomes de jogadores geralmente não começam com maiúsculas seguidas de números ou underscores
                if (/^[A-Z][a-z]*[A-Z]/.test(name) && name.includes('_')) {
                    return false; // Provavelmente um nome de objeto (ex: "ChildActor_GEN_VARIABLE")
                }
                return true;
            };
            
            // Se encontrou um jogador, atribuir a morte a ele
            // Se não encontrou, usar "Desconhecido" ou contar como morte geral
            if (playerFound && isValidPlayerName(playerFound)) {
                const currentKills = zombieKillStats.get(playerFound) || 0;
                zombieKillStats.set(playerFound, currentKills + 1);
                processedZombies.add(zombieKey);
                newKills++;
                console.log(`[Stats] ✅ Zumbi ${zombieId} morto por ${playerFound} (total: ${currentKills + 1})`);
            } else {
                // Contar como morte geral (sem jogador específico)
                const currentKills = zombieKillStats.get('Desconhecido') || 0;
                zombieKillStats.set('Desconhecido', currentKills + 1);
                processedZombies.add(zombieKey);
                newKills++;
                if (playerFound && !isValidPlayerName(playerFound)) {
                    console.log(`[Stats] ⚠️ Zumbi ${zombieId} morto (Desconhecido) - nome inválido detectado: "${playerFound}" (total: ${currentKills + 1})`);
                } else {
                    console.log(`[Stats] ⚠️ Zumbi ${zombieId} morto (Desconhecido) - nenhum jogador encontrado no contexto (total: ${currentKills + 1})`);
                }
            }
        }
        
        // Padrão 2: Eventos explícitos de morte de zumbi
        const killPattern = line.match(/(?:killed|kill|death|destroyed).*zombie|zombie.*(?:killed|kill|death|destroyed)/i);
        if (killPattern) {
            // Tentar extrair nome do jogador
            const playerMatch = line.match(/(?:Player|player|by|from)\s+([A-Za-z0-9_\-\[\]]+)/i);
            if (playerMatch) {
                const playerName = playerMatch[1].trim();
                // Validar nome do jogador (mesma validação do padrão 1)
                const invalidPlayerNames = new Set([
                    'actor', 'Actor', 'ACTOR',
                    'ChildActor', 'childactor', 'CHILDACTOR',
                    'Player', 'player', 'PLAYER',
                    'Connected', 'connected', 'CONNECTED',
                    'Disconnected', 'disconnected', 'DISCONNECTED',
                    'NetID', 'netid', 'NETID',
                    'Unknown', 'unknown', 'UNKNOWN',
                    'Desconhecido', 'desconhecido', 'DESCONHECIDO'
                ]);
                const isValid = playerName.length > 0 && 
                               playerName.length < 50 && 
                               !invalidPlayerNames.has(playerName) &&
                               !(/^[A-Z][a-z]*[A-Z]/.test(playerName) && playerName.includes('_'));
                
                if (isValid) {
                    const currentKills = zombieKillStats.get(playerName) || 0;
                    zombieKillStats.set(playerName, currentKills + 1);
                    newKills++;
                }
            }
        }
    }
    
    console.log(`[parseZombieKills] 📊 Resumo final:`);
    console.log(`   - Zumbis detectados no log: ${zombiesDetected}`);
    console.log(`   - Novos kills registrados: ${newKills}`);
    console.log(`   - Total de jogadores com kills: ${zombieKillStats.size}`);
    
    if (newKills > 0) {
        saveZombieStats();
        console.log(`[Stats] ✅ ${newKills} novas mortes de zumbis detectadas e salvas!`);
        console.log(`[Stats] Estatísticas atualizadas:`, Array.from(zombieKillStats.entries()));
    } else if (zombiesDetected > 0) {
        console.log(`[parseZombieKills] ⚠️ ${zombiesDetected} zumbis detectados mas nenhum kill registrado`);
        console.log(`[parseZombieKills] ⚠️ Possíveis causas: zumbis já processados ou erro na associação`);
    } else {
        console.log(`[parseZombieKills] ⚠️ NENHUM zumbi detectado no log!`);
        console.log(`[parseZombieKills] ⚠️ Verifique se os logs contêm padrões como "BP_PawnZombie" ou "Zombie"`);
        debugLog(`[parseZombieKills] Nenhuma nova morte de zumbi detectada`);
    }
    } catch (error) {
        console.error('[parseZombieKills] ❌ Erro ao processar zumbis:', error);
        console.error('[parseZombieKills] Stack trace:', error.stack);
        throw error; // Re-throw para que o endpoint possa capturar
    }
}

// Carregar estatísticas ao iniciar
loadZombieStats();

// ============================================
// SISTEMA DE MONITORAMENTO EM TEMPO REAL
// ============================================

let logWatcher = null;
let isProcessingLog = false;
/** Evita repetir a mesma mensagem enquanto o .log do dedicado ainda não existe. */
let logMonitorMissingLogged = false;

// Função para ler apenas novas linhas do log (incremental)
function readNewLogLines() {
    try {
        if (!fs.existsSync(LOG_PATH)) {
            return '';
        }
        
        const stats = fs.statSync(LOG_PATH);
        const fileSize = stats.size;
        
        // Se o arquivo foi truncado ou é menor que a última posição, resetar
        if (fileSize < lastLogPosition) {
            console.log('[LogMonitor] Arquivo de log foi truncado, resetando posição');
            lastLogPosition = 0;
        }
        
        // Se não há novas linhas, retornar vazio
        if (fileSize <= lastLogPosition) {
            return '';
        }
        
        // Ler apenas as novas linhas
        const newContent = fs.readFileSync(LOG_PATH, { 
            encoding: 'utf8',
            start: lastLogPosition,
            end: fileSize
        });
        
        // Atualizar posição
        lastLogPosition = fileSize;
        
        return newContent;
    } catch (error) {
        console.error('[LogMonitor] Erro ao ler novas linhas do log:', error);
        return '';
    }
}

// Função para processar novas linhas do log em tempo real
async function processNewLogLines() {
    // Evitar processamento simultâneo
    if (isProcessingLog) {
        return;
    }
    
    isProcessingLog = true;
    
    try {
        const newContent = readNewLogLines();
        
        if (newContent && newContent.trim()) {
            const lines = newContent.split('\n').filter(line => line.trim());
            
            if (lines.length > 0) {
                // Processar mortes de zumbis das novas linhas
                await parseZombieKills(newContent);
            }
        }
    } catch (error) {
        console.error('[LogMonitor] Erro ao processar novas linhas:', error);
    } finally {
        isProcessingLog = false;
    }
}

// Iniciar monitoramento em tempo real do arquivo de log
function startLogMonitoring() {
    if (logWatcher) {
        console.log('[LogMonitor] Monitoramento já está ativo');
        return;
    }
    
    if (!fs.existsSync(LOG_PATH)) {
        if (!logMonitorMissingLogged) {
            logMonitorMissingLogged = true;
            console.log(
                '[LogMonitor] Ainda sem ficheiro de log do dedicado (normal antes da 1ª instalação ou 1º arranque).'
            );
            console.log(`[LogMonitor] Caminho esperado: ${LOG_PATH}`);
            console.log('[LogMonitor] A re-verificar em 30s (mensagem não repetida).');
        }
        setTimeout(startLogMonitoring, 30000);
        return;
    }

    logMonitorMissingLogged = false;
    console.log('[LogMonitor] ✅ Iniciando monitoramento em tempo real do arquivo de log...');
    console.log(`[LogMonitor] 📁 Arquivo: ${LOG_PATH}`);
    
    // Usar fs.watchFile para monitorar mudanças no arquivo
    logWatcher = fs.watchFile(LOG_PATH, { interval: 1000 }, (curr, prev) => {
        // Verificar se o arquivo foi modificado
        if (curr.mtime > prev.mtime || curr.size > prev.size) {
            // Processar novas linhas
            processNewLogLines().catch(err => {
                console.error('[LogMonitor] Erro ao processar novas linhas:', err);
            });
        }
    });
    
    // Processar linhas iniciais que possam ter sido perdidas
    setTimeout(() => {
        processNewLogLines().catch(err => {
            console.error('[LogMonitor] Erro ao processar linhas iniciais:', err);
        });
    }, 2000);
    
    console.log('[LogMonitor] ✅ Monitoramento ativo - capturando mortes de zumbis em tempo real');
}

// Parar monitoramento
function stopLogMonitoring() {
    if (logWatcher) {
        fs.unwatchFile(LOG_PATH);
        logWatcher = null;
        console.log('[LogMonitor] ⏹️ Monitoramento parado');
    }
}

// Iniciar monitoramento automaticamente ao iniciar o servidor
// Aguardar um pouco para garantir que o servidor está pronto
setTimeout(() => {
    startLogMonitoring();
}, 3000);

// Função para parsear arquivo INI em objeto JSON
function parseINI(content) {
    const result = {};
    let currentSection = '';
    const lines = content.split('\n');
    
    for (let line of lines) {
        line = line.trim();
        
        // Ignorar linhas vazias e comentários
        if (!line || line.startsWith(';')) {
            continue;
        }
        
        // Seção
        if (line.startsWith('[') && line.endsWith(']')) {
            currentSection = line.slice(1, -1);
            result[currentSection] = {};
            continue;
        }
        
        // Chave=Valor
        const equalIndex = line.indexOf('=');
        if (equalIndex > 0 && currentSection) {
            const key = line.substring(0, equalIndex).trim();
            let value = line.substring(equalIndex + 1).trim();
            
            // Remover aspas se existirem
            if ((value.startsWith('"') && value.endsWith('"')) || 
                (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1);
            }
            
            // Converter booleanos e números
            if (value.toLowerCase() === 'true') {
                value = true;
            } else if (value.toLowerCase() === 'false') {
                value = false;
            } else if (value !== '' && !isNaN(value) && !isNaN(parseFloat(value))) {
                // Verificar se é um número inteiro ou decimal
                const numValue = parseFloat(value);
                value = numValue % 1 === 0 ? parseInt(value, 10) : numValue;
            }
            
            result[currentSection][key] = value;
        }
    }
    
    return result;
}

// Função para converter objeto JSON de volta para formato INI
function stringifyINI(obj, settingsPath) {
    const pathToRead = settingsPath || GAME_SERVER_SETTINGS_PATH;
    let result = '';
    const originalContent = fs.existsSync(pathToRead) 
        ? fs.readFileSync(pathToRead, 'utf8') 
        : '';
    
    // Manter comentários e estrutura original
    const lines = originalContent.split('\n');
    let currentSection = '';
    const processedKeys = new Set();
    
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        
        // Seção
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            currentSection = trimmed.slice(1, -1);
            result += line + '\n';
            continue;
        }
        
        // Comentário ou linha vazia
        if (!trimmed || trimmed.startsWith(';')) {
            result += line + '\n';
            continue;
        }
        
        // Chave=Valor
        const equalIndex = trimmed.indexOf('=');
        if (equalIndex > 0 && currentSection && obj[currentSection]) {
            const key = trimmed.substring(0, equalIndex).trim();
            const sectionObj = obj[currentSection];
            
            // Verificar se a chave existe (case-insensitive para compatibilidade)
            let foundKey = null;
            for (const objKey in sectionObj) {
                if (objKey.toLowerCase() === key.toLowerCase()) {
                    foundKey = objKey;
                    break;
                }
            }
            
            // Debug para OnDeath
            if (key === 'OnDeath') {
                console.log(`[stringifyINI] Procurando OnDeath: key="${key}", foundKey="${foundKey}", sectionObj keys:`, Object.keys(sectionObj));
            }
            
            if (foundKey !== null) {
                let value = sectionObj[foundKey];
                
                // Debug para OnDeath
                if (key === 'OnDeath') {
                    console.log(`[stringifyINI] OnDeath encontrado: valor=${value}, tipo=${typeof value}, foundKey=${foundKey}`);
                }
                
                // Formatar valor
                // IMPORTANTE: Verificar explicitamente se value não é undefined/null
                // porque 0 é falsy mas é um valor válido!
                if (value === null || value === undefined) {
                    // Manter valor original da linha se o novo valor for null/undefined
                    result += line + '\n';
                    processedKeys.add(`${currentSection}.${key}`);
                } else if (typeof value === 'boolean') {
                    value = value.toString();
                    result += `${key}=${value}\n`;
                    processedKeys.add(`${currentSection}.${key}`);
                } else if (typeof value === 'string') {
                    // Adicionar aspas se contém espaços ou está vazio
                    if (value.includes(' ') || value === '') {
                        value = `"${value}"`;
                    }
                    result += `${key}=${value}\n`;
                    processedKeys.add(`${currentSection}.${key}`);
                } else if (typeof value === 'number') {
                    // Números (incluindo 0) devem ser convertidos diretamente para string sem aspas
                    result += `${key}=${value}\n`;
                    processedKeys.add(`${currentSection}.${key}`);
                } else {
                    // Outros tipos
                    result += `${key}=${value}\n`;
                    processedKeys.add(`${currentSection}.${key}`);
                }
            } else {
                result += line + '\n';
            }
        } else {
            result += line + '\n';
        }
    }
    
    // Adicionar novas chaves que não existiam no arquivo original
    for (const section in obj) {
        for (const key in obj[section]) {
            if (!processedKeys.has(`${section}.${key}`)) {
                if (!result.includes(`[${section}]`)) {
                    result += `[${section}]\n`;
                }
                let value = obj[section][key];
                if (typeof value === 'boolean') {
                    value = value.toString();
                } else if (typeof value === 'string' && (value.includes(' ') || value === '')) {
                    value = `"${value}"`;
                } else {
                    value = value.toString();
                }
                result += `${key}=${value}\n`;
            }
        }
    }
    
    return result;
}

// Função para ler porta RCON do arquivo de configuração
function getRConPort(server) {
    const settingsPath = getGameServerSettingsPath(server);
    try {
        if (fs.existsSync(settingsPath)) {
            const content = fs.readFileSync(settingsPath, 'utf8');
            const lines = content.split('\n');
            
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.startsWith('RConPort=')) {
                    let portValue = trimmed.split('=')[1].trim();
                    portValue = portValue.replace(/^["']|["']$/g, '');
                    const port = parseInt(portValue);
                    if (!isNaN(port) && port > 0) {
                        if (server) return port;
                        debugLog(`Porta RCON lida do arquivo: ${port}`);
                        return port;
                    }
                }
            }
        }
    } catch (error) {
        console.error('Erro ao ler porta RCON:', error);
    }
    return server ? (server.rconPort || 27015) : 27015;
}

// Host/IP onde o servidor de jogo está rodando (para RCON). Se o processo do servidor está rodando nesta máquina, usa 127.0.0.1 para RCON funcionar; senão usa rconHost do servidor ou RCON_HOST.
function getRconHost(server) {
    if (server && isServerActuallyRunning(server)) return '127.0.0.1';
    if (server && server.rconHost && String(server.rconHost).trim()) return String(server.rconHost).trim();
    if (process.env.RCON_HOST && String(process.env.RCON_HOST).trim()) return String(process.env.RCON_HOST).trim();
    return '127.0.0.1';
}

// Função para verificar se RCON está habilitado
function isRCONEnabled(server) {
    const settingsPath = getGameServerSettingsPath(server);
    try {
        if (fs.existsSync(settingsPath)) {
            const content = fs.readFileSync(settingsPath, 'utf8');
            const lines = content.split('\n');
            
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.startsWith('RCONEnabled=')) {
                    const value = trimmed.split('=')[1].trim().toLowerCase();
                    return value === 'true' || value === '1';
                }
            }
        }
    } catch (error) {
        console.error('Erro ao verificar RCON:', error);
    }
    return false;
}

// Pool de conexões RCON para evitar múltiplas conexões simultâneas
let rconConnection = null;
let rconAuthenticated = false;
let rconInUse = false;
let rconLastError = null;
let rconErrorCount = 0;
const RCON_MAX_ERRORS = 3; // Desabilitar RCON após 3 erros consecutivos
const RCON_ERROR_RESET_TIME = 30000; // Resetar contador após 30 segundos

// Função para obter senha RCON do arquivo de configuração
function getRCONPassword(server) {
    const settingsPath = getGameServerSettingsPath(server);
    try {
        if (fs.existsSync(settingsPath)) {
            const content = fs.readFileSync(settingsPath, 'utf8');
            const lines = content.split('\n');
            
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.toLowerCase().startsWith('rconpass=')) {
                    let password = trimmed.substring(trimmed.indexOf('=') + 1).trim();
                    password = password.replace(/^["']|["']$/g, '');
                    password = password.trim();
                    const commentIndex = password.indexOf(';');
                    if (commentIndex !== -1) {
                        password = password.substring(0, commentIndex).trim();
                    }
                    
                    if (password) {
                        debugLog(`[getRCONPassword] ✅ Senha RCON encontrada: ${password.substring(0, 2)}** (${password.length} caracteres)`);
                        return password;
                    }
                }
            }
        } else if (!server) {
            debugLog(`[getRCONPassword] GameServerSettings.ini ainda não existe: ${settingsPath}`);
        }
    } catch (error) {
        console.error('[getRCONPassword] ❌ Erro ao ler senha RCON:', error);
    }
    return '';
}

// Função auxiliar para verificar se porta TCP está escutando
function checkTCPPortListening(port) {
    try {
        const { execSync } = require('child_process');
        if (process.platform === 'win32') {
            const result = execSync(`netstat -ano | findstr ":${port}" | findstr "LISTENING"`, { 
                encoding: 'utf8', 
                timeout: 1000,
                maxBuffer: 1024 * 1024 
            });
            return result.trim().length > 0;
        }
    } catch (error) {
        return false;
    }
    return false;
}

// Função auxiliar para criar pacote RCON (protocolo Source)
function createRCONPacket(id, type, body) {
    const bodyBuffer = Buffer.from(body, 'utf8');
    // Tamanho total do pacote: 4 (size) + 4 (id) + 4 (type) + body + 2 (null terminators)
    const packetSize = 4 + 4 + 4 + bodyBuffer.length + 2; // Total: 14 + bodyBuffer.length
    const packet = Buffer.alloc(packetSize);
    
    // Size field: tamanho do resto do pacote (sem os 4 bytes do próprio size)
    // Size = 4 (id) + 4 (type) + body.length + 2 (null terminators)
    const sizeField = 4 + 4 + bodyBuffer.length + 2;
    packet.writeInt32LE(sizeField, 0); // Size (sem incluir os 4 bytes do próprio size)
    packet.writeInt32LE(id, 4); // ID
    packet.writeInt32LE(type, 8); // Type
    bodyBuffer.copy(packet, 12); // Body (começa em offset 12)
    packet.writeUInt16LE(0, 12 + bodyBuffer.length); // Null terminators (2 bytes no final)
    
    return packet;
}

// Função auxiliar para ler pacote RCON
function parseRCONPacket(buffer) {
    if (buffer.length < 12) {
        return null; // Pacote incompleto (precisa de pelo menos size + id + type)
    }
    
    const size = buffer.readInt32LE(0); // Size field (sem incluir os 4 bytes do próprio size)
    const id = buffer.readInt32LE(4);
    const type = buffer.readInt32LE(8);
    
    // O tamanho total do pacote é: 4 (size) + size (resto)
    const totalPacketSize = 4 + size;
    
    if (buffer.length < totalPacketSize) {
        return null; // Pacote ainda incompleto
    }
    
    // Body vai de offset 12 até o final menos os 2 bytes de null terminators
    // size = 4 (id) + 4 (type) + body.length + 2 (null)
    // body.length = size - 4 - 4 - 2 = size - 10
    const bodyLength = size - 4 - 4 - 2; // size - id(4) - type(4) - null(2)
    const body = buffer.slice(12, 12 + bodyLength).toString('utf8').replace(/\0/g, '');
    
    return { size, id, type, body, totalSize: totalPacketSize };
}

// Função para executar comando RCON usando socket TCP raw (protocolo Source RCON)
async function executeRCONCommandRaw(command, retries = 1, server = null) {
    const rconPort = getRConPort(server);
    const rconHost = getRconHost(server);
    const rconPassword = getRCONPassword(server);
    
    if (!rconPassword) {
        throw new Error('Senha RCON não configurada');
    }
    
    // Não bloquear por detecção de processo: tentar conectar sempre. Se o servidor não estiver rodando, a conexão falhará (ECONNREFUSED/timeout).
    return new Promise((resolve, reject) => {
        const socket = new net.Socket();
        let requestId = Math.floor(Math.random() * 0x7FFFFFFF);
        let authenticated = false;
        let responseBuffer = Buffer.alloc(0);
        let commandResponse = '';
        
        const timeout = setTimeout(() => {
            socket.destroy();
            reject(new Error('Timeout na conexão RCON (15s)'));
        }, 15000);
        
        socket.setTimeout(15000);
        
        socket.on('connect', () => {
            debugLog(`[RCON Raw] ✅ Conectado na porta ${rconPort}, enviando autenticação...`);
            console.log(`[RCON] Conectado a ${rconHost}:${rconPort}, autenticando...`);
            debugLog(`[RCON Raw] Request ID: ${requestId}`);
            debugLog(`[RCON Raw] Senha sendo enviada: ${rconPassword.substring(0, 2)}** (${rconPassword.length} chars)`);
            
            // Enviar pacote de autenticação (type 3)
            const authPacket = createRCONPacket(requestId, 3, rconPassword);
            debugLog(`[RCON Raw] Tamanho do pacote de auth: ${authPacket.length} bytes`);
            socket.write(authPacket);
            debugLog(`[RCON Raw] Pacote de autenticação enviado`);
        });
        
        socket.on('data', (data) => {
            responseBuffer = Buffer.concat([responseBuffer, data]);
            
            while (responseBuffer.length >= 12) {
                const packet = parseRCONPacket(responseBuffer);
                if (!packet) {
                    break; // Aguardar mais dados
                }
                
                // Remover pacote processado do buffer
                const packetLength = packet.totalSize || (4 + packet.size);
                responseBuffer = responseBuffer.slice(packetLength);
                
                if (!authenticated) {
                    debugLog(`[RCON Raw] 📦 Pacote recebido - Type: ${packet.type}, ID: ${packet.id}, Body: ${packet.body ? packet.body.substring(0, 50) : '(vazio)'}`);
                    
                    // Resposta de autenticação (type 2 = auth response)
                    if (packet.type === 2) {
                        debugLog(`[RCON Raw] Resposta de autenticação recebida - ID esperado: ${requestId}, ID recebido: ${packet.id}`);
                        
                        if (packet.id === requestId) {
                            authenticated = true;
                            console.log(`[RCON] ✅ Autenticação bem-sucedida!`);
                            
                            // Enviar comando (type 2 = exec command)
                            requestId = Math.floor(Math.random() * 0x7FFFFFFF);
                            const cmdPacket = createRCONPacket(requestId, 2, command);
                            socket.write(cmdPacket);
                            debugLog(`[RCON Raw] Comando enviado: ${command} (Request ID: ${requestId})`);
                        } else if (packet.id === -1) {
                            console.log(`[RCON] ❌ Autenticação falhou - senha incorreta`);
                            socket.destroy();
                            clearTimeout(timeout);
                            reject(new Error('Autenticação RCON falhou - senha incorreta ou ID do pacote inválido'));
                        } else {
                            debugLog(`[RCON Raw] ⚠️ ID do pacote não corresponde - esperado: ${requestId}, recebido: ${packet.id}`);
                        }
                    } else {
                        debugLog(`[RCON Raw] ⚠️ Tipo de pacote inesperado durante autenticação: ${packet.type} (esperado: 2)`);
                    }
                } else {
                    // Resposta de comando
                    const bodyStr = packet.body ? packet.body.toString() : '';
                    const bodyLength = bodyStr ? bodyStr.length : 0;
                    console.log(`[RCON Raw] 📦 Resposta de comando - Type: ${packet.type}, ID: ${packet.id}, Body: "${bodyStr.substring(0, Math.min(100, bodyStr.length))}" (${bodyLength} chars)`);
                    
                    // Type 0 = resposta de comando (padrão Source RCON)
                    // Type 2 = algumas implementações usam type 2 como resposta
                    // IMPORTANTE: HumanitZ retorna ID 0 nas respostas de comando (não o requestId)
                    // Aceitar resposta se:
                    // 1. É tipo 0 ou 2 (resposta de comando)
                    // 2. E (ID corresponde ao requestId OU ID é 0 com body válido)
                    const isResponseType = (packet.type === 0 || packet.type === 2);
                    const hasValidBody = bodyStr && bodyStr.trim() && bodyStr !== 'None' && bodyStr !== 'null';
                    const isValidId = (packet.id === requestId) || (packet.id === 0 && hasValidBody);
                    
                    debugLog(`[RCON Raw] Verificando resposta - Type: ${packet.type}, ID: ${packet.id}, RequestID: ${requestId}, HasBody: ${hasValidBody}`);
                    
                    if (isResponseType && isValidId && hasValidBody) {
                        // Resposta válida - adicionar ao buffer
                        commandResponse += bodyStr;
                        debugLog(`[RCON Raw] ✅ Resposta recebida (ID: ${packet.id}): ${bodyStr.substring(0, Math.min(50, bodyStr.length))}...`);
                        
                        // Verificar se há mais pacotes (respostas podem vir em múltiplos pacotes)
                        // Se não há mais dados no buffer, finalizar
                        if (responseBuffer.length < 12) {
                            // Aguardar um pouco mais para ver se há mais dados chegando
                            debugLog(`[RCON Raw] Aguardando mais dados... (buffer: ${responseBuffer.length} bytes)`);
                            setTimeout(() => {
                                debugLog(`[RCON Raw] ✅ Resposta completa: ${commandResponse.length} caracteres`);
                                socket.destroy();
                                clearTimeout(timeout);
                                resolve(commandResponse.trim() || '');
                            }, 300); // 300ms deve ser suficiente
                        } else {
                            debugLog(`[RCON Raw] Mais dados no buffer (${responseBuffer.length} bytes), continuando...`);
                        }
                    } else if (isResponseType && packet.id === 0 && hasValidBody) {
                        // HumanitZ específico: aceitar ID 0 com body válido mesmo se não passou na validação acima
                        commandResponse += bodyStr;
                        debugLog(`[RCON Raw] ✅ Resposta aceita (HumanitZ - ID 0): ${bodyStr.substring(0, Math.min(50, bodyStr.length))}...`);
                        
                        // Verificar se há mais dados
                        if (responseBuffer.length < 12) {
                            setTimeout(() => {
                                debugLog(`[RCON Raw] ✅ Finalizando resposta (${commandResponse.length} chars)`);
                                socket.destroy();
                                clearTimeout(timeout);
                                resolve(commandResponse.trim() || '');
                            }, 300);
                        }
                    } else {
                        debugLog(`[RCON Raw] ⚠️ Pacote ignorado - Type: ${packet.type}, ID: ${packet.id}`);
                    }
                }
            }
        });
        
        socket.on('error', (error) => {
            console.error(`[RCON] ❌ Erro de conexão: ${error.message} (${error.code})`);
            clearTimeout(timeout);
            const portInfo = `Tentativa: ${rconHost}:${rconPort}`;
            if (error.code === 'ECONNREFUSED') {
                console.error(`[RCON] Conexão recusada em ${portInfo}. Possíveis causas: firewall no servidor ${rconHost} bloqueando a porta ${rconPort}, ou o jogo está escutando RCON só em 127.0.0.1 (não aceita conexões externas).`);
                let hint = '';
                if (rconHost === '127.0.0.1') {
                    hint = ' Se o jogo roda em outro PC (ex: 200.7.11.25), vá em Servidores → Editar neste servidor e preencha "Host do servidor de jogo" com o IP, ou defina RCON_HOST=200.7.11.25 e reinicie o painel.';
                }
                reject(new Error(`Conexão RCON recusada em ${portInfo}.${hint} Servidor do jogo está rodando? RCON habilitado e reiniciado após alterar o .ini?`));
            } else {
                reject(new Error(`Erro de conexão RCON: ${error.message} (${error.code}) - ${portInfo}`));
            }
        });
        
        socket.on('timeout', () => {
            console.error(`[RCON] ❌ Timeout na conexão RCON (15s)`);
            socket.destroy();
            clearTimeout(timeout);
            reject(new Error('Timeout na conexão RCON - servidor não respondeu a tempo'));
        });
        
        socket.on('close', () => {
            debugLog(`[RCON Raw] Conexão fechada - Autenticado: ${authenticated}, Resposta: ${commandResponse ? commandResponse.length + ' chars' : 'vazia'}`);
            clearTimeout(timeout);
            
            // Se já temos uma resposta, resolver com ela
            if (commandResponse && commandResponse.trim()) {
                debugLog(`[RCON Raw] ✅ Resolvendo com resposta recebida`);
                resolve(commandResponse.trim());
                return;
            }
            
            if (authenticated) {
                if (commandResponse) {
                    debugLog(`[RCON Raw] ✅ Resposta recebida`);
                    resolve(commandResponse.trim());
                } else {
                    debugLog(`[RCON Raw] ⚠️ Conexão fechada após autenticação mas sem resposta`);
                    // Alguns comandos podem não retornar resposta
                    resolve('');
                }
            } else {
                console.error(`[RCON] ❌ Conexão fechada antes da autenticação`);
                reject(new Error('Conexão RCON fechada antes da autenticação - verifique a senha e se o servidor foi reiniciado após habilitar RCON'));
            }
        });
        
        socket.connect(rconPort, rconHost);
    });
}

// Função para executar comando RCON usando biblioteca rcon-srcds (MELHORADA)
async function executeRCONCommand(command, retries = 2, server = null) {
    const rconPort = getRConPort(server);
    const rconPassword = getRCONPassword(server);
    
    if (!rconPassword) {
        throw new Error('Senha RCON não configurada');
    }
    
    // Não bloquear por detecção de processo nem por porta: tentar conectar sempre.
    // Se o servidor não estiver rodando ou a porta estiver fechada, a conexão falhará (ECONNREFUSED/timeout).
    
    // Se RCON teve muitos erros recentemente, pular tentativa
    if (rconErrorCount >= RCON_MAX_ERRORS) {
        const timeSinceLastError = Date.now() - (rconLastError || 0);
        if (timeSinceLastError < RCON_ERROR_RESET_TIME) {
            throw new Error('RCON temporariamente desabilitado devido a erros repetidos');
        } else {
            // Resetar contador após tempo de espera
            rconErrorCount = 0;
            rconLastError = null;
        }
    }
    
    // Aguardar se já estiver em uso (evitar múltiplas conexões simultâneas)
    const maxWaitTime = 3000; // Reduzido para 3 segundos
    const startWait = Date.now();
    let waitCount = 0;
    while (rconInUse && (Date.now() - startWait) < maxWaitTime) {
        await new Promise(resolve => setTimeout(resolve, 100));
        waitCount++;
        if (waitCount % 10 === 0) {
            console.log(`[RCON] Aguardando RCON ficar disponível... (${waitCount * 100}ms)`);
        }
    }
    
    if (rconInUse) {
        console.log(`[RCON] ⚠️ RCON ainda ocupado após ${maxWaitTime}ms, criando nova conexão...`);
        // Em vez de falhar, vamos criar uma nova conexão
        // Mas primeiro vamos tentar limpar a conexão antiga
        if (rconConnection) {
            try {
                rconConnection.disconnect();
            } catch (e) {
                // Ignorar erro
            }
            rconConnection = null;
            rconAuthenticated = false;
        }
        // Continuar mesmo assim - a função raw cria sua própria conexão
    }
    
    rconInUse = true;
    
    let attempt = 0;
    try {
        while (attempt <= retries) {
            try {
                debugLog(`[RCON] Executando comando: ${command} (tentativa ${attempt + 1}/${retries + 1})`);
                const cmdStartTime = Date.now();
                
                // USAR APENAS implementação raw TCP (mais compatível com HumanitZ e já está funcionando)
                // A biblioteca rcon-srcds não é compatível e causa timeout
                debugLog(`[RCON] Usando implementação raw TCP (protocolo Source RCON nativo)...`);
                const response = await Promise.race([
                    executeRCONCommandRaw(command, 0, server),
                    new Promise((_, reject) => 
                        setTimeout(() => reject(new Error('Timeout ao executar comando RCON raw (15s)')), 15000)
                    )
                ]);
                
                const cmdTime = Date.now() - cmdStartTime;
                debugLog(`[RCON] ✅ Comando executado via raw TCP em ${cmdTime}ms`);
                debugLog(`[RCON] Resposta (primeiros 200 chars): ${response ? response.substring(0, 200) : '(vazia)'}`);
                
                // Resetar contador de erros em caso de sucesso
                rconErrorCount = 0;
                rconLastError = null;
                
                return response;
            } catch (error) {
                attempt++;
                const errorMsg = error.message || error.toString();
                
                if (attempt <= retries) {
                    debugLog(`[RCON] Erro na tentativa ${attempt}/${retries + 1}: ${errorMsg}`);
                } else {
                    console.error(`[RCON] ❌ Erro após ${retries + 1} tentativas: ${errorMsg}`);
                }
                
                if (error.code) {
                    if (error.code === 'ECONNREFUSED') {
                        console.error('[RCON] ⚠️ Conexão recusada - Verifique se o servidor foi REINICIADO após habilitar RCON');
                    } else if (error.code === 'ETIMEDOUT') {
                        console.error('[RCON] ⚠️ Timeout - Servidor não respondeu a tempo');
                    } else if (error.code === 'EACCES') {
                        console.error('[RCON] ⚠️ Permissão negada - Verifique firewall');
                    } else {
                        debugLog(`[RCON] Código de erro: ${error.code}`);
                    }
                }
                
                // Verificar se é AggregateError e mostrar detalhes (apenas em modo debug)
                if (DEBUG_MODE && error.errors && Array.isArray(error.errors)) {
                    error.errors.forEach((err, idx) => {
                        debugLog(`[RCON]   Erro ${idx + 1}: ${err.message} (${err.code})`);
                    });
                }
                
                // Se erro de conexão ou autenticação, resetar conexão
                if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT' || 
                    error.message.includes('Timeout') || error.message.includes('authenticate') ||
                    error.message.includes('temporariamente desabilitado')) {
                    
                    if (rconConnection) {
                        try {
                            rconConnection.disconnect();
                        } catch (e) {
                            // Ignorar erro
                        }
                    }
                    rconConnection = null;
                    rconAuthenticated = false;
                    
                    // Se não for última tentativa, aguardar antes de tentar novamente
                    if (attempt <= retries) {
                        const waitTime = attempt * 1000; // Espera progressiva: 1s, 2s
                        debugLog(`[RCON] Aguardando ${waitTime}ms antes de tentar novamente...`);
                        await new Promise(resolve => setTimeout(resolve, waitTime));
                        continue; // Tentar novamente
                    }
                    
                    // Incrementar contador de erros apenas na última tentativa
                    rconErrorCount++;
                    rconLastError = Date.now();
                    
                    if (rconErrorCount >= RCON_MAX_ERRORS) {
                        console.log(`[RCON] ⚠️ RCON desabilitado temporariamente após ${rconErrorCount} erros. Tentando novamente em ${RCON_ERROR_RESET_TIME/1000} segundos.`);
                    }
                }
                
                // Se última tentativa, lançar erro
                if (attempt > retries) {
                    throw error;
                }
            }
        }
        
        throw new Error('Todas as tentativas de conexão RCON falharam');
    } finally {
        rconInUse = false;
    }
}

// Função para verificar se o servidor está realmente online via RCON
async function checkServerStatus() {
    const rconEnabled = isRCONEnabled();
    if (!rconEnabled) {
        return { online: false, players: [], maxPlayers: 0, name: '', map: 'N/A' };
    }
    
    // Verificar se o servidor está rodando antes de tentar RCON
    if (!isProcessRunning()) {
        return { online: false, players: [], maxPlayers: 0, name: '', map: 'N/A' };
    }
    
    // Se RCON teve muitos erros, retornar false imediatamente
    if (rconErrorCount >= RCON_MAX_ERRORS) {
        const timeSinceLastError = Date.now() - (rconLastError || 0);
        if (timeSinceLastError < RCON_ERROR_RESET_TIME) {
            // RCON desabilitado, não tentar
            return { online: false, players: [], maxPlayers: 0, name: '', map: 'N/A' };
        } else {
            // Resetar contador após tempo de espera
            rconErrorCount = 0;
            rconLastError = null;
            console.log('RCON reabilitado após período de espera');
        }
    }
    
    try {
        // Tentar comando "info" primeiro para verificar se servidor responde
        const infoResponse = await executeRCONCommand('info');
        
        // Tentar obter players
        let players = [];
        try {
            const playersResponse = await executeRCONCommand('Players');
            if (playersResponse) {
                // Parsear resposta de players (formato: Name SteamID)
                const lines = playersResponse.split('\n').filter(line => line.trim());
                players = lines.map(line => {
                    const parts = line.trim().split(/\s+/);
                    if (parts.length >= 2) {
                        return { name: parts[0] || 'Unknown', steamId: parts[1] || '' };
                    } else if (parts.length === 1 && parts[0]) {
                        return { name: parts[0], steamId: '' };
                    }
                    return null;
                }).filter(p => p !== null);
            }
        } catch (playersError) {
            console.log('RCON Players command failed:', playersError.message);
            // Continuar mesmo se Players falhar
        }
        
        return {
            online: true,
            players: players,
            maxPlayers: 16, // Padrão, pode ser lido do arquivo de config
            name: 'HumanitZ Server',
            map: 'N/A',
            info: infoResponse
        };
    } catch (error) {
        const errorMsg = error.message || error.toString();
        console.log('RCON check failed:', errorMsg);
        if (error.code) {
            console.log('Error code:', error.code);
            if (error.code === 'ECONNREFUSED') {
                console.log('⚠️ Servidor RCON não está escutando na porta TCP 27015');
                console.log('   Verifique se o servidor foi reiniciado após habilitar RCON');
            } else if (error.code === 'ETIMEDOUT') {
                console.log('⚠️ Timeout ao conectar no RCON');
            }
        }
        return { online: false, players: [], maxPlayers: 0, name: '', map: 'N/A' };
    }
}

// Função para ler players do arquivo
function getPlayersFromFile() {
    try {
        debugLog(`[getPlayersFromFile] Tentando ler arquivo: ${PLAYERS_FILE_PATH}`);
        
        if (fs.existsSync(PLAYERS_FILE_PATH)) {
            const content = fs.readFileSync(PLAYERS_FILE_PATH, 'utf8').trim();
            debugLog(`[getPlayersFromFile] Arquivo existe, tamanho: ${content.length} caracteres`);
            
            if (!content) {
                debugLog('[getPlayersFromFile] Arquivo vazio, tentando ler dos logs...');
                // Tentar ler dos logs se o arquivo estiver vazio
                return getPlayersFromLogs();
            }
            
            const lines = content.split('\n').filter(line => line.trim());
            debugLog(`[getPlayersFromFile] ${lines.length} linhas encontradas no arquivo`);
            
            const players = [];
            const seenNetIds = new Set();
            
            for (const line of lines) {
                // Formato: PlayerName NetID(...)
                // Tentar diferentes formatos
                let match = line.match(/^(.+?)\s+NetID\((.+?)\)/);
                if (!match) {
                    // Tentar formato sem NetID
                    match = line.match(/^(.+?)(?:\s+NetID\((.+?)\))?$/);
                }
                
                if (match) {
                    const name = match[1].trim();
                    const netId = match[2] ? match[2].trim() : '';
                    
                    // Evitar duplicatas
                    if (netId && seenNetIds.has(netId)) {
                        continue;
                    }
                    if (netId) {
                        seenNetIds.add(netId);
                    }
                    
                    if (name) {
                        players.push({ name: name, netId: netId });
                        debugLog(`[getPlayersFromFile] Player encontrado no arquivo: ${name} (${netId})`);
                    }
                } else if (line.trim()) {
                    // Se não conseguir fazer match, usar a linha inteira como nome
                    const name = line.trim();
                    if (name && !name.toLowerCase().includes('player') && !name.toLowerCase().includes('connected') && !name.toLowerCase().includes('disconnected')) {
                        players.push({ name: name, netId: '' });
                        debugLog(`[getPlayersFromFile] Player encontrado (sem NetID): ${name}`);
                    }
                }
            }
            
            if (players.length > 0) {
                debugLog(`[getPlayersFromFile] Retornando ${players.length} players do arquivo`);
                return players;
            } else {
                debugLog('[getPlayersFromFile] Nenhum player encontrado no arquivo, tentando logs...');
            }
        } else {
            debugLog('[getPlayersFromFile] Arquivo não existe, tentando ler dos logs...');
        }
        
        // Se não encontrou players no arquivo, tentar ler dos logs
        return getPlayersFromLogs();
    } catch (error) {
        console.error('[getPlayersFromFile] Erro ao ler arquivo de players:', error);
        // Tentar ler dos logs em caso de erro
        try {
            return getPlayersFromLogs();
        } catch (logError) {
            console.error('[getPlayersFromFile] Erro ao ler players dos logs:', logError);
        }
    }
    return [];
}

// Função auxiliar para ler players conectados dos logs
function getPlayersFromLogs() {
    try {
        if (!fs.existsSync(LOG_PATH)) {
            debugLog('[getPlayersFromLogs] Arquivo de log não existe:', LOG_PATH);
            return [];
        }
        
        // Ler as últimas 2000 linhas do log (aumentado para pegar mais contexto)
        const content = fs.readFileSync(LOG_PATH, 'utf8');
        const lines = content.split('\n').slice(-2000); // Últimas 2000 linhas
        
        debugLog(`[getPlayersFromLogs] Analisando ${lines.length} linhas do log`);
        
        const connectedPlayers = new Map(); // Usar Map para evitar duplicatas
        const joinTimes = new Map(); // Rastrear quando cada player entrou
        
        // Processar linhas de trás para frente para pegar o estado mais recente
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            
            // Procurar por diferentes padrões:
            // 1. "LogKaiHelper: Player Connected Name NetID(...)"
            // 2. "LogKaiHelper: Player Disconnected Name NetID(...)"
            // 3. "LogNet: Join succeeded: Name"
            
            let connectedMatch = line.match(/LogKaiHelper:\s*Player Connected\s+(.+?)\s+NetID\((.+?)\)/);
            let disconnectedMatch = line.match(/LogKaiHelper:\s*Player Disconnected\s+(.+?)\s+NetID\((.+?)\)/);
            let joinMatch = line.match(/LogNet:\s*Join succeeded:\s*(.+?)(?:\s|$)/);
            
            // Também tentar padrão sem "LogKaiHelper:"
            if (!connectedMatch) {
                connectedMatch = line.match(/Player Connected\s+(.+?)\s+NetID\((.+?)\)/);
            }
            if (!disconnectedMatch) {
                disconnectedMatch = line.match(/Player Disconnected\s+(.+?)\s+NetID\((.+?)\)/);
            }
            
            if (connectedMatch) {
                const name = connectedMatch[1].trim();
                const netId = connectedMatch[2].trim();
                
                debugLog(`[getPlayersFromLogs] Player Connected encontrado: ${name} (${netId})`);
                
                // Se ainda não foi desconectado, adicionar à lista
                if (!connectedPlayers.has(netId)) {
                    connectedPlayers.set(netId, name);
                    joinTimes.set(netId, Date.now());
                }
            } else if (joinMatch) {
                // "Join succeeded" indica que um player entrou com sucesso
                const name = joinMatch[1].trim();
                
                debugLog(`[getPlayersFromLogs] Join succeeded encontrado: ${name}`);
                
                // Tentar encontrar o NetID na mesma linha ou nas próximas linhas
                let netId = '';
                for (let j = i; j < Math.min(i + 5, lines.length); j++) {
                    const netIdMatch = lines[j].match(/NetID\((.+?)\)/);
                    if (netIdMatch) {
                        netId = netIdMatch[1].trim();
                        break;
                    }
                }
                
                // Se encontrou NetID, usar ele como chave, senão usar o nome
                const key = netId || name;
                if (!connectedPlayers.has(key)) {
                    connectedPlayers.set(key, name);
                    joinTimes.set(key, Date.now());
                }
            } else if (disconnectedMatch) {
                const netId = disconnectedMatch[2].trim();
                
                debugLog(`[getPlayersFromLogs] Player Disconnected encontrado: ${netId}`);
                
                // Remover da lista quando desconectar
                connectedPlayers.delete(netId);
                joinTimes.delete(netId);
            }
        }
        
        // Filtrar players que entraram há menos de 5 minutos (para evitar mostrar players que já saíram)
        const now = Date.now();
        const activePlayers = Array.from(connectedPlayers.entries())
            .filter(([netId, name]) => {
                const joinTime = joinTimes.get(netId) || 0;
                const timeSinceJoin = now - joinTime;
                // Se não temos tempo de join ou foi há menos de 5 minutos, considerar ativo
                return joinTime === 0 || timeSinceJoin < 5 * 60 * 1000;
            })
            .map(([netId, name]) => ({
                name: name,
                netId: netId
            }));
        
        debugLog(`[getPlayersFromLogs] Total de players encontrados: ${activePlayers.length}`);
        if (activePlayers.length > 0 && DEBUG_MODE) {
            console.log(`[getPlayersFromLogs] Players:`, activePlayers.map(p => p.name).join(', '));
        }
        
        return activePlayers;
    } catch (error) {
        console.error('[getPlayersFromLogs] Erro ao ler players dos logs:', error);
        return [];
    }
}

// Cache para detecção de processo (evitar executar tasklist repetidamente)
let processCheckCache = { result: false, timestamp: 0 };
const PROCESS_CHECK_CACHE_TIME = 5000; // Cache por 5 segundos (aumentado para reduzir chamadas)

// Função para verificar se algum processo do painel está rodando (usado por rotas legadas que não têm serverId)
function isProcessRunning() {
    for (const [id, p] of serverProcesses) {
        try {
            if (p && p.exitCode === null) {
                process.kill(p.pid, 0);
                return true;
            }
        } catch (e) {
            serverProcesses.delete(id);
            serverProcessStartTime.delete(id);
        }
    }
    return false;
}

// Função para atualizar cache de processo em background (não bloqueia)
function updateProcessCache() {
    const now = Date.now();
    if (now - processCheckCache.timestamp < PROCESS_CHECK_CACHE_TIME) {
        return; // Cache ainda válido
    }
    
    // Atualizar cache em background (não bloqueia)
    setImmediate(() => {
        try {
            const { execSync } = require('child_process');
            if (process.platform === 'win32') {
                try {
                    const result = execSync(`tasklist /FO CSV | findstr /I "HumanitZ"`, { encoding: 'utf8', timeout: 500, maxBuffer: 1024 * 1024 });
                    if (result.trim().length > 0 && (result.includes('HumanitZServer') || result.includes('HumanitZ'))) {
                        processCheckCache = { result: true, timestamp: Date.now() };
    } else {
                        processCheckCache = { result: false, timestamp: Date.now() };
                    }
                } catch (e) {
                    processCheckCache = { result: false, timestamp: Date.now() };
                }
            }
        } catch (error) {
            // Ignorar erro
        }
    });
}

// Endpoint para status do servidor. Exige autenticação e serverId válido.
app.get('/api/status', requireAuth, (req, res) => {
    const serverId = (req.query && req.query.serverId);
    if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
    const server = getServerByIdForUser(serverId, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    try {
        const processRunning = isServerActuallyRunning(server);
        let filePlayers = [];
        try {
            filePlayers = getPlayersFromFileForServer(server);
        } catch (e) {}
        return res.json({
            status: processRunning ? "ONLINE" : "OFFLINE",
            processRunning: processRunning,
            players: filePlayers.map(p => ({ name: p.name })),
            maxPlayers: 16,
            serverName: processRunning ? server.name : '',
            queryWorking: false
        });
    } catch (error) {
        return res.json({
            status: "OFFLINE",
            processRunning: false,
            players: [],
            maxPlayers: 0,
            serverName: ''
        });
    }
});

// Endpoint para players online - VERSÃO ULTRA RÁPIDA (por servidor)
app.get('/api/players', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'players', res)) return;
        const driver = getGameDriver(server);
        if (driver && driver.id === 'winrose') {
            const logPath = getLogPath(server);
            let count = 0;
            try {
                if (fs.existsSync(logPath)) {
                    const content = fs.readFileSync(logPath, 'utf8');
                    const m = content.match(/"CurrentPlayerCount"\\s*:\\s*(\\d+)/g);
                    if (m && m.length) {
                        const last = m[m.length - 1].match(/(\\d+)/);
                        if (last) count = parseInt(last[1], 10) || 0;
                    }
                }
            } catch (_) {}
            return res.json({ players: [], debug: { total: count, source: 'log(CurrentPlayerCount)' } });
        }
        const filePlayers = getPlayersFromFileForServer(server);
        const response = {
            players: filePlayers.map(p => ({ name: p.name || 'Jogador Desconhecido', netId: p.netId || '' })),
            debug: { total: filePlayers.length, source: 'file' }
        };
        return res.json(response);
    } catch (error) {
        console.error('[API Players] Erro:', error);
        return res.json({ players: [], error: error.message, debug: { total: 0, source: 'error' } });
    }
});

// Endpoint para iniciar servidor (legado com serverId no body/query). Exige autenticação.
app.post('/api/start', requireAuth, (req, res) => {
    const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
    if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
    const server = getServerByIdForUser(serverId, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const driver = getGameDriver(server);
    if (driver && driver.id !== 'humanitz') {
        return res.status(400).json({ success: false, message: 'Endpoint legado. Use /api/servers/:id/start para este jogo.' });
    }
    if (isProcessRunningForServer(serverId)) {
        return res.json({ success: false, message: 'Servidor já está em execução' });
    }
    try {
        const paths = getPaths(server);
        const serverExe = paths.serverExe;
        if (!fs.existsSync(serverExe)) {
            return res.status(400).json({ success: false, message: 'Jogo não instalado. Use "Instalar jogo" no servidor primeiro.' });
        }
        const rconPort = server.rconPort || 27015;
        const proc = spawn(serverExe, ['-log', '-port=' + (server.gamePort || 7777), 'queryport=' + rconPort], {
            detached: false,
            stdio: 'pipe',
            cwd: paths.serverDir,
        });
        proc.stdout.on('data', (data) => console.log(`Server: ${data}`));
        proc.stderr.on('data', (data) => console.error(`Server Error: ${data}`));
        proc.on('exit', (code) => {
            console.log(`Server process exited with code ${code}`);
            serverProcesses.delete(serverId);
            serverProcessStartTime.delete(serverId);
        });
        serverProcesses.set(serverId, proc);
        serverProcessStartTime.set(serverId, Date.now());
        lastLogPositionMap.set(serverId, 0);
        res.json({ success: true, message: 'Servidor iniciado' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Endpoint para parar servidor (legado). Exige autenticação e serverId válido.
app.post('/api/stop', requireAuth, async (req, res) => {
    const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
    if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
    const server = getServerByIdForUser(serverId, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const driver = getGameDriver(server);
    if (driver && driver.id !== 'humanitz') {
        return res.status(400).json({ success: false, message: 'Endpoint legado. Use /api/servers/:id/stop para este jogo.' });
    }
    try {
        const paths = getPaths(server);
        try {
            if (fs.existsSync(paths.serverDir)) {
                const backupDir = path.join(paths.backupBaseDir, server.folderName + '_' + Date.now());
                if (!fs.existsSync(paths.backupBaseDir)) fs.mkdirSync(paths.backupBaseDir, { recursive: true });
                fs.mkdirSync(backupDir, { recursive: true });
                ['GameServerSettings.ini', 'F_ConnectedPlayers.txt', 'PlayerConnectedLog.txt'].forEach(f => {
                    const src = path.join(paths.serverDir, f);
                    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, f));
                });
            }
        } catch (backupErr) {
            console.error('Backup error:', backupErr);
        }
        const proc = serverProcesses.get(serverId);
        if (proc) {
            try { proc.kill('SIGTERM'); } catch (e) {}
            if (process.platform === 'win32' && proc.pid) {
                try { execSync(`taskkill /F /PID ${proc.pid} /T`, { timeout: 3000, windowsHide: true }); } catch (_) {}
            }
            serverProcesses.delete(serverId);
            serverProcessStartTime.delete(serverId);
        }
        if (process.platform === 'win32') {
            const def = getGameDriver(server);
            killGameProcessesOnWindows(paths.serverRoot, def && def.processNameHint);
        }
        processCheckCache = { result: false, timestamp: Date.now() };
        await new Promise(r => setTimeout(r, 1000));
        res.json({ success: true, message: 'Servidor parado com sucesso' });
    } catch (error) {
        console.error('Erro ao parar servidor:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Endpoint para obter configurações estruturadas (DEVE VIR ANTES de /api/config)
app.get('/api/config/structured', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'config', res)) return;
        const driver = getGameDriver(server);
        const settingsPath = getGameServerSettingsPath(server);
        if (fs.existsSync(settingsPath)) {
            const content = fs.readFileSync(settingsPath, 'utf8');
            if (driverUsesJsonSettings(driver)) {
                const parsed = JSON.parse(content);
                res.json({ success: true, config: parsed });
            } else {
                const parsed = parseINI(content);
                res.json({ success: true, config: parsed });
            }
        } else {
            res.status(404).json({ success: false, message: 'Arquivo não encontrado' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Endpoint para salvar configurações estruturadas (DEVE VIR ANTES de /api/config)
app.post('/api/config/structured', requireAuth, (req, res) => {
    try {
        const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'config', res)) return;
        const driver = getGameDriver(server);
        const settingsPath = getGameServerSettingsPath(server);
        const { config } = req.body;
        if (!config) {
            return res.status(400).json({ success: false, message: 'Configuração não fornecida' });
        }

        const settingsDir = path.dirname(settingsPath);
        if (!fs.existsSync(settingsDir)) {
            fs.mkdirSync(settingsDir, { recursive: true });
        }

        if (fs.existsSync(settingsPath)) {
            const backupPath = settingsPath + '.backup.' + Date.now();
            fs.copyFileSync(settingsPath, backupPath);
        }

        if (driverUsesJsonSettings(driver)) {
            const jsonText = JSON.stringify(config, null, 2);
            fs.writeFileSync(settingsPath, jsonText, 'utf8');
            res.json({ success: true, message: 'Configuração salva com sucesso', path: settingsPath });
        } else {
            const iniContent = stringifyINI(config, settingsPath);
            fs.writeFileSync(settingsPath, iniContent, 'utf8');
            console.log('[Config Save] ✅ GameServerSettings.ini salvo em:', settingsPath, `(servidor: ${server.name}, folderName: ${server.folderName})`);
            res.json({ success: true, message: 'Configuração salva com sucesso', path: settingsPath });
        }
    } catch (error) {
        console.error('[Config Save] ❌ Erro ao salvar:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Endpoint para ler GameServerSettings.ini
app.get('/api/config', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'config', res)) return;
        const settingsPath = getGameServerSettingsPath(server);
        if (fs.existsSync(settingsPath)) {
            const content = fs.readFileSync(settingsPath, 'utf8');
            res.json({ success: true, content: content });
        } else {
            res.status(404).json({ success: false, message: 'Arquivo não encontrado' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Endpoint para salvar GameServerSettings.ini
app.post('/api/config', requireAuth, (req, res) => {
    try {
        const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'config', res)) return;
        const settingsPath = getGameServerSettingsPath(server);
        const { content } = req.body;
        if (!content) {
            return res.status(400).json({ success: false, message: 'Conteúdo não fornecido' });
        }
        
        if (fs.existsSync(settingsPath)) {
            const backupPath = settingsPath + '.backup.' + Date.now();
            fs.copyFileSync(settingsPath, backupPath);
        }
        
        fs.writeFileSync(settingsPath, content, 'utf8');
        res.json({ success: true, message: 'Configuração salva com sucesso' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Winrose: WorldDescription.json (auto-detect mais recente)
app.get('/api/winrose/world-description', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        const driver = getGameDriver(server);
        if (!driver || driver.id !== 'winrose') return res.status(400).json({ success: false, message: 'Endpoint apenas para Winrose.' });
        if (rejectIfUnsupported(server, 'config', res)) return;
        const worldPath = typeof driver.getWorldDescriptionPath === 'function' ? driver.getWorldDescriptionPath(server, __dirname) : null;
        if (!worldPath || !fs.existsSync(worldPath)) return res.status(404).json({ success: false, message: 'WorldDescription.json não encontrado (inicie o servidor ao menos 1 vez).' });
        const content = fs.readFileSync(worldPath, 'utf8');
        const parsed = JSON.parse(content);
        return res.json({ success: true, path: worldPath, config: parsed });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/winrose/world-description', requireAuth, (req, res) => {
    try {
        const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        const driver = getGameDriver(server);
        if (!driver || driver.id !== 'winrose') return res.status(400).json({ success: false, message: 'Endpoint apenas para Winrose.' });
        if (rejectIfUnsupported(server, 'config', res)) return;
        const worldPath = typeof driver.getWorldDescriptionPath === 'function' ? driver.getWorldDescriptionPath(server, __dirname) : null;
        if (!worldPath || !fs.existsSync(worldPath)) return res.status(404).json({ success: false, message: 'WorldDescription.json não encontrado (inicie o servidor ao menos 1 vez).' });
        const { config } = req.body || {};
        if (!config) return res.status(400).json({ success: false, message: 'Configuração não fornecida' });
        const backupPath = worldPath + '.backup.' + Date.now();
        try { fs.copyFileSync(worldPath, backupPath); } catch (_) {}
        fs.writeFileSync(worldPath, JSON.stringify(config, null, 2), 'utf8');
        return res.json({ success: true, message: 'WorldDescription.json salvo com sucesso', path: worldPath });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// Endpoint para logs — devolve a cauda do ficheiro (painel), para ver saída real do dedicado (HumanitZ, Enshrouded, etc.).
const LOG_TAIL_BYTES = 384 * 1024;
app.get('/api/logs', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, message: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'logs', res)) return;
        const logPath = getLogPath(server);
        const driver = getGameDriver(server);
        if (!fs.existsSync(logPath)) {
            return res.json({
                success: true,
                logs: `Ficheiro de log ainda não existe.\n\nCaminho esperado:\n${logPath}\n\n(Enshrouded: inicie o dedicado uma vez; o jogo cria a pasta logs/ e o ficheiro.)`,
                position: 0,
                logPath,
            });
        }
        const stats = fs.statSync(logPath);
        const fileSize = stats.size;
        if (fileSize === 0) {
            lastLogPositionMap.set(serverId, 0);
            return res.json({ success: true, logs: '(ficheiro de log vazio)', position: 0, logPath });
        }
        const startByte = Math.max(0, fileSize - LOG_TAIL_BYTES);
        const byteLen = fileSize - startByte;
        let newContent = '';
        try {
            const fd = fs.openSync(logPath, 'r');
            try {
                const buf = Buffer.allocUnsafe(byteLen);
                fs.readSync(fd, buf, 0, byteLen, startByte);
                newContent = buf.toString('utf8');
            } finally {
                fs.closeSync(fd);
            }
        } catch (readErr) {
            console.error('[Logs] Erro ao ler', logPath, readErr);
            newContent = '';
        }
        // Evitar carácter UTF-8 partido no início da cauda
        if (startByte > 0 && newContent.length > 0) {
            const c0 = newContent.charCodeAt(0);
            if (c0 >= 0xdc00 && c0 <= 0xdfff) {
                newContent = newContent.slice(1);
            }
        }
        lastLogPositionMap.set(serverId, fileSize);
        if (driver && driver.id === 'humanitz' && newContent) {
            parseZombieKills(newContent).catch(err => { console.error('[Logs] Erro ao parsear zumbis:', err); });
        }
        const header =
            startByte > 0
                ? `… (mostrando últimos ${Math.round(byteLen / 1024)} KB de ${Math.round(fileSize / 1024)} KB)\n\n`
                : '';
        return res.json({ success: true, logs: header + newContent, position: fileSize, logPath });
    } catch (error) {
        return res.json({ success: true, logs: '', position: 0, logPath: null });
    }
});

// Endpoint para resetar posição do log
app.post('/api/logs/reset', requireAuth, (req, res) => {
    const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
    if (serverId) lastLogPositionMap.set(serverId, 0);
    else lastLogPosition = 0;
    res.json({ success: true, message: 'Posição do log resetada' });
});

// Endpoint para estatísticas de zumbis mortos
app.get('/api/stats/zombies', async (req, res) => {
    try {
        // Atualizar cache de jogadores via RCON antes de retornar (sem bloquear)
        try {
            const now = Date.now();
            if (now - lastPlayersUpdate > PLAYERS_CACHE_TTL || connectedPlayersCache.size === 0) {
                const rconEnabled = isRCONEnabled();
                if (rconEnabled && isProcessRunning()) {
                    // Atualizar cache em background (não bloquear resposta)
                    executeRCONCommand('Players').then(playersResponse => {
                        if (playersResponse) {
                            connectedPlayersCache.clear();
                            const lines = playersResponse.split('\n').filter(line => line.trim());
                            for (const line of lines) {
                                const parts = line.trim().split(/\s+/);
                                if (parts.length >= 1 && parts[0]) {
                                    const playerName = parts[0].trim();
                                    if (playerName && playerName.length > 0 && playerName.length < 50) {
                                        connectedPlayersCache.set(playerName.toLowerCase(), playerName);
                                    }
                                }
                            }
                            lastPlayersUpdate = now;
                            console.log(`[Stats API] ✅ Jogadores atualizados via RCON: ${connectedPlayersCache.size} jogadores`);
                        }
                    }).catch(rconError => {
                        debugLog(`[Stats API] RCON não disponível para atualizar jogadores: ${rconError.message}`);
                    });
                }
            }
        } catch (rconError) {
            debugLog(`[Stats API] Erro ao tentar atualizar cache RCON: ${rconError.message}`);
        }
        
        console.log(`[Stats API] Total de jogadores com kills: ${zombieKillStats.size}`);
        console.log(`[Stats API] Estatísticas:`, Array.from(zombieKillStats.entries()));
        console.log(`[Stats API] Jogadores conectados (cache): ${connectedPlayersCache.size}`);
        
        // Converter Map para array de objetos ordenado por kills (maior para menor)
        const statsArray = Array.from(zombieKillStats.entries())
            .map(([playerName, kills]) => ({
                playerName,
                kills: parseInt(kills) || 0
            }))
            .sort((a, b) => b.kills - a.kills);
        
        const totalKills = Array.from(zombieKillStats.values())
            .reduce((sum, kills) => sum + (parseInt(kills) || 0), 0);
        
        console.log(`[Stats API] Retornando: ${statsArray.length} jogadores, ${totalKills} kills totais`);
        
        res.json({
            success: true,
            stats: statsArray,
            totalKills: totalKills,
            totalPlayers: statsArray.length,
            connectedPlayers: Array.from(connectedPlayersCache.values())
        });
    } catch (error) {
        console.error('[Stats API] Erro:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint de diagnóstico para verificar padrões no log
app.get('/api/stats/zombies/diagnose', async (req, res) => {
    try {
        if (!fs.existsSync(LOG_PATH)) {
            return res.status(404).json({
                success: false,
                error: 'Arquivo de log não encontrado'
            });
        }
        
        const logContent = fs.readFileSync(LOG_PATH, 'utf8');
        const lines = logContent.split('\n');
        
        // Procurar por vários padrões
        const patterns = {
            'BP_PawnZombie': [],
            'PawnZombie': [],
            'Zombie.*destroy': [],
            'Zombie.*kill': [],
            'Zombie.*death': [],
            'BP_PawnZombie.*_C_': []
        };
        
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            
            if (line.includes('BP_PawnZombie')) {
                patterns['BP_PawnZombie'].push({ line: i + 1, content: line.substring(0, 150) });
            }
            if (line.match(/PawnZombie/i)) {
                patterns['PawnZombie'].push({ line: i + 1, content: line.substring(0, 150) });
            }
            if (line.match(/Zombie.*destroy/i)) {
                patterns['Zombie.*destroy'].push({ line: i + 1, content: line.substring(0, 150) });
            }
            if (line.match(/Zombie.*kill/i)) {
                patterns['Zombie.*kill'].push({ line: i + 1, content: line.substring(0, 150) });
            }
            if (line.match(/Zombie.*death/i)) {
                patterns['Zombie.*death'].push({ line: i + 1, content: line.substring(0, 150) });
            }
            if (line.match(/BP_PawnZombie.*_C_/i)) {
                patterns['BP_PawnZombie.*_C_'].push({ line: i + 1, content: line.substring(0, 150) });
            }
        }
        
        // Limitar a 10 exemplos por padrão
        for (const key in patterns) {
            patterns[key] = patterns[key].slice(0, 10);
        }
        
        res.json({
            success: true,
            totalLines: lines.length,
            patterns: patterns,
            currentStats: {
                players: zombieKillStats.size,
                totalKills: Array.from(zombieKillStats.values()).reduce((sum, kills) => sum + (parseInt(kills) || 0), 0),
                stats: Array.from(zombieKillStats.entries())
            }
        });
    } catch (error) {
        console.error('[Diagnose] Erro:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint para resetar estatísticas de zumbis
app.post('/api/stats/zombies/reset', (req, res) => {
    try {
        zombieKillStats.clear();
        saveZombieStats();
        res.json({
            success: true,
            message: 'Estatísticas de zumbis resetadas'
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint para adicionar estatísticas de teste (para debug)
app.post('/api/stats/zombies/test', (req, res) => {
    try {
        const { playerName, kills } = req.body;
        
        if (!playerName) {
            return res.status(400).json({
                success: false,
                error: 'Nome do jogador não fornecido'
            });
        }
        
        const currentKills = zombieKillStats.get(playerName) || 0;
        const newKills = kills || 1;
        zombieKillStats.set(playerName, currentKills + newKills);
        saveZombieStats();
        
        console.log(`[Stats Test] Adicionado ${newKills} kills para ${playerName} (total: ${currentKills + newKills})`);
        
        res.json({
            success: true,
            message: `Adicionado ${newKills} kills para ${playerName}`,
            playerName: playerName,
            totalKills: currentKills + newKills
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint para processar logs antigos e detectar zumbis mortos
app.post('/api/stats/zombies/process-logs', async (req, res) => {
    try {
        console.log('[Stats] Processando logs antigos para detectar zumbis mortos...');
        
        if (!fs.existsSync(LOG_PATH)) {
            console.error(`[Stats] ❌ Arquivo de log não encontrado: ${LOG_PATH}`);
            return res.status(404).json({
                success: false,
                error: `Arquivo de log não encontrado: ${LOG_PATH}`
            });
        }
        
        console.log(`[Stats] 📁 Lendo arquivo de log: ${LOG_PATH}`);
        
        // Ler todo o arquivo de log com tratamento de erro
        let logContent;
        try {
            logContent = fs.readFileSync(LOG_PATH, 'utf8');
        } catch (readError) {
            console.error(`[Stats] ❌ Erro ao ler arquivo de log:`, readError);
            return res.status(500).json({
                success: false,
                error: `Erro ao ler arquivo de log: ${readError.message}`
            });
        }
        
        if (!logContent || !logContent.trim()) {
            console.log(`[Stats] ⚠️ Arquivo de log está vazio`);
            return res.json({
                success: true,
                message: 'Arquivo de log está vazio',
                beforeCount: zombieKillStats.size,
                afterCount: zombieKillStats.size,
                beforeTotal: Array.from(zombieKillStats.values()).reduce((sum, kills) => sum + (parseInt(kills) || 0), 0),
                afterTotal: Array.from(zombieKillStats.values()).reduce((sum, kills) => sum + (parseInt(kills) || 0), 0),
                newKills: 0
            });
        }
        
        const beforeCount = zombieKillStats.size;
        const beforeTotal = Array.from(zombieKillStats.values())
            .reduce((sum, kills) => sum + (parseInt(kills) || 0), 0);
        
        console.log(`[Stats] 📊 Estado ANTES do processamento:`);
        console.log(`   - Jogadores com kills: ${beforeCount}`);
        console.log(`   - Total de kills: ${beforeTotal}`);
        console.log(`   - Tamanho do log: ${logContent.length} caracteres, ${logContent.split('\n').length} linhas`);
        
        // Processar todo o conteúdo com tratamento de erro
        try {
            await parseZombieKills(logContent);
        } catch (parseError) {
            console.error(`[Stats] ❌ Erro ao processar zumbis:`, parseError);
            console.error(`[Stats] Stack trace:`, parseError.stack);
            return res.status(500).json({
                success: false,
                error: `Erro ao processar logs: ${parseError.message}`,
                stack: process.env.DEBUG === 'true' ? parseError.stack : undefined
            });
        }
        
        const afterCount = zombieKillStats.size;
        const afterTotal = Array.from(zombieKillStats.values())
            .reduce((sum, kills) => sum + (parseInt(kills) || 0), 0);
        
        const newKills = afterTotal - beforeTotal;
        
        console.log(`[Stats] 📊 Estado DEPOIS do processamento:`);
        console.log(`   - Jogadores com kills: ${afterCount}`);
        console.log(`   - Total de kills: ${afterTotal}`);
        console.log(`[Stats] ✅ Processamento concluído: ${newKills} novos kills detectados`);
        
        res.json({
            success: true,
            message: `Processados logs antigos`,
            beforeCount: beforeCount,
            afterCount: afterCount,
            beforeTotal: beforeTotal,
            afterTotal: afterTotal,
            newKills: newKills
        });
    } catch (error) {
        console.error('[Stats] ❌ Erro geral ao processar logs:', error);
        console.error('[Stats] Stack trace:', error.stack);
        res.status(500).json({
            success: false,
            error: error.message,
            stack: process.env.DEBUG === 'true' ? error.stack : undefined
        });
    }
});

// Endpoint para consulta Steam Query
app.get('/api/query', async (req, res) => {
    try {
        const serverInfo = await checkServerStatus();
        res.json({
            success: true,
            online: serverInfo.online,
            name: serverInfo.name,
            players: serverInfo.players,
            maxPlayers: serverInfo.maxPlayers,
            map: serverInfo.map || 'N/A',
            game: serverInfo.raw?.game || 'HumanitZ'
        });
    } catch (error) {
        res.json({
            success: false,
            online: false,
            message: error.message
        });
    }
});

// Endpoint para executar comando RCON
app.post('/api/rcon/command', requireAuth, async (req, res) => {
    console.log('[RCON Command] Endpoint chamado');
    try {
        const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
        if (!serverId) return res.status(400).json({ success: false, error: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, error: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'rcon', res)) return;
        const { command } = req.body;
        
        if (!command || typeof command !== 'string' || !command.trim()) {
            return res.status(400).json({ success: false, error: 'Comando não fornecido ou inválido' });
        }
        
        const commandStr = command.trim();
        console.log(`[RCON Command] Executando comando: ${commandStr} (servidor: ${server.name})`);
        
        try {
            const response = await executeRCONCommand(commandStr, 2, server);
            const finalResponse = response || '(sem resposta)';
            return res.json({
                success: true,
                command: commandStr,
                response: finalResponse,
                responseLength: finalResponse.length,
                timestamp: new Date().toISOString()
            });
        } catch (error) {
            let errorMessage = error.message || 'Erro ao executar comando RCON';
            let errorCode = 500;
            if (error.message.includes('Servidor não está rodando') || error.message.includes('não está rodando')) {
                errorMessage = 'Servidor do jogo não está rodando. Inicie o servidor antes de executar comandos RCON.';
                errorCode = 503;
            } else if (error.message.includes('Porta TCP') || error.message.includes('não está escutando')) {
                errorMessage = `Porta RCON ${getRConPort(server)} não está escutando. Reinicie o servidor após habilitar RCON.`;
                errorCode = 503;
            } else if (error.message.includes('Senha RCON não configurada')) {
                errorMessage = 'Senha RCON não configurada. Configure RCONPass no GameServerSettings.ini deste servidor.';
                errorCode = 400;
            } else if (error.message.includes('Timeout') || error.message.includes('timeout')) {
                errorMessage = 'Timeout ao executar comando RCON.';
                errorCode = 504;
            } else if (error.message.includes('ECONNREFUSED') || error.message.includes('Conexão recusada') || error.message.includes('Conexão RCON recusada')) {
                errorMessage = (error.message && error.message.includes('127.0.0.1')) ? error.message : `Conexão RCON recusada. Verifique: 1) Servidor do jogo está rodando? 2) No GameServerSettings.ini do servidor: RCONEnabled=True, RConPort=<porta>, RconPass=<senha>. 3) Reiniciou o servidor do jogo após alterar o .ini?`;
                errorCode = 503;
            }
            return res.status(errorCode).json({
                success: false,
                error: errorMessage,
                command: commandStr,
                details: DEBUG_MODE ? error.stack : undefined
            });
        }
    } catch (error) {
        console.error('[RCON Command] ❌ Erro no endpoint:', error);
        return res.status(500).json({ success: false, error: error.message || 'Erro interno do servidor' });
    }
});

// Endpoint para testar RCON
app.get('/api/rcon/test', requireAuth, async (req, res) => {
    const serverId = req.query.serverId;
    if (!serverId) return res.status(400).json({ success: false, error: 'serverId é obrigatório' });
    const server = getServerByIdForUser(serverId, req.userId);
    if (!server) return res.status(404).json({ success: false, error: 'Servidor não encontrado' });
    if (rejectIfUnsupported(server, 'rcon', res)) return;
    
    let responseSent = false;
    
    // Função auxiliar para enviar resposta apenas uma vez
    const sendResponse = (data, statusCode = 200) => {
        if (!responseSent && !res.headersSent) {
            responseSent = true;
            clearTimeout(timeout);
            if (statusCode !== 200) {
                return res.status(statusCode).json(data);
            }
            return res.json(data);
        }
    };
    
    // Timeout geral de 35 segundos para garantir resposta (aumentado para dar tempo aos testes)
    const timeout = setTimeout(() => {
        console.log('[Teste RCON] ⚠️ Timeout geral atingido (35s)');
        sendResponse({
            rconEnabled: false,
            rconPort: 0,
            rconPasswordConfigured: false,
            passwordLength: 0,
            serverRunning: false,
            rconErrorCount: 0,
            rconDisabled: false,
            tests: [{ test: 'Timeout', status: 'ERROR', message: 'O teste demorou mais de 35 segundos. O servidor pode estar lento ou o RCON não está respondendo.' }],
            timeout: true
        });
    }, 35000);
    
    try {
        console.log('[Teste RCON] Iniciando teste...');
        
        // Ler configurações do servidor
        const rconEnabled = isRCONEnabled(server);
        const rconPort = getRConPort(server);
        const rconHost = getRconHost(server);
        const rconPassword = getRCONPassword(server);
        
        console.log(`[Teste RCON] Configurações lidas: RCONEnabled=${rconEnabled}, Host=${rconHost}, Port=${rconPort}, Password=${rconPassword ? 'SIM' : 'NÃO'}`);
        
        const now = Date.now();
        try {
            const { execSync } = require('child_process');
            if (process.platform === 'win32') {
                try {
                    const result = execSync(`tasklist /FO CSV | findstr /I "HumanitZ"`, { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024 });
                    const hasProcess = result.trim().length > 0 && (result.includes('HumanitZServer') || result.includes('HumanitZ'));
                    processCheckCache = { result: hasProcess, timestamp: now };
                } catch (e) {
                    processCheckCache = { result: false, timestamp: now };
                }
            }
        } catch (error) {}
        
        const processRunning = isServerActuallyRunning(server);
        console.log(`[Teste RCON] Servidor rodando: ${processRunning ? 'SIM' : 'NÃO'}`);
        
        const testResult = {
            rconEnabled: rconEnabled,
            rconPort: rconPort,
            rconHost: rconHost,
            rconPasswordConfigured: !!rconPassword,
            passwordLength: rconPassword ? rconPassword.length : 0,
            serverRunning: processRunning,
            rconErrorCount: rconErrorCount,
            rconDisabled: rconErrorCount >= RCON_MAX_ERRORS,
            tests: []
        };
        
        if (!rconEnabled) {
            testResult.tests.push({ test: 'RCON Habilitado', status: 'FAIL', message: 'RCON não está habilitado no arquivo de configuração' });
            return sendResponse(testResult);
        }
        
        if (!rconPassword) {
            testResult.tests.push({ test: 'Senha RCON', status: 'FAIL', message: 'Senha RCON não configurada' });
            return sendResponse(testResult);
        }
        
        if (!processRunning) {
            testResult.tests.push({ test: 'Servidor Rodando', status: 'FAIL', message: 'Servidor não está rodando. Verifique se o processo HumanitZServer está em execução.' });
            return sendResponse(testResult);
        }
        
        // Teste 1: Verificar se porta TCP está escutando
        try {
            // Verificar primeiro se há TCP na porta
            const { execSync } = require('child_process');
            let tcpListening = false;
            try {
                const netstatResult = execSync(`netstat -an | findstr ":${rconPort}" | findstr "TCP" | findstr "LISTENING"`, { encoding: 'utf8', timeout: 1000 });
                tcpListening = netstatResult.trim().length > 0;
            } catch (e) {
                // Não encontrou TCP
            }
            
            if (!tcpListening) {
                // Verificar se está em UDP
                let udpListening = false;
                try {
                    const netstatUDP = execSync(`netstat -an | findstr ":${rconPort}" | findstr "UDP"`, { encoding: 'utf8', timeout: 1000 });
                    udpListening = netstatUDP.trim().length > 0;
                } catch (e) {
                    // Não encontrou UDP
                }
                
                if (udpListening) {
                    testResult.tests.push({ 
                        test: 'Porta TCP Escutando', 
                        status: 'FAIL', 
                        message: `Porta ${rconPort} está em UDP, mas RCON precisa de TCP. REINICIE o servidor após habilitar RCON no GameServerSettings.ini`
                    });
                } else {
                    testResult.tests.push({ 
                        test: 'Porta TCP Escutando', 
                        status: 'FAIL', 
                        message: `Porta ${rconPort} não está escutando. REINICIE o servidor após habilitar RCON no GameServerSettings.ini`
                    });
                }
            } else {
                // Tentar conectar via TCP
                const socket = new net.Socket();
                const portTest = await new Promise((resolve) => {
                    socket.setTimeout(2000);
                    socket.on('connect', () => {
                        socket.destroy();
                        resolve(true);
                    });
                    socket.on('timeout', () => {
                        socket.destroy();
                        resolve(false);
                    });
                    socket.on('error', () => {
                        resolve(false);
                    });
                    socket.connect(rconPort, rconHost);
                });
                testResult.tests.push({ 
                    test: 'Porta TCP Escutando', 
                    status: portTest ? 'PASS' : 'FAIL', 
                    message: portTest ? `Porta ${rconPort} TCP está escutando` : `Porta ${rconPort} TCP não responde`
                });
            }
        } catch (error) {
            testResult.tests.push({ test: 'Porta TCP Escutando', status: 'ERROR', message: error.message });
        }
        
        // Teste 2: Testar conexão TCP raw primeiro
        let tcpConnected = false;
        try {
            const testSocket = new net.Socket();
            const tcpTestPromise = new Promise((resolve) => {
                testSocket.setTimeout(5000);
                testSocket.once('connect', () => {
                    tcpConnected = true;
                    testSocket.destroy();
                    resolve(true);
                });
                testSocket.once('timeout', () => {
                    testSocket.destroy();
                    resolve(false);
                });
                testSocket.once('error', () => {
                    testSocket.destroy();
                    resolve(false);
                });
                testSocket.connect(rconPort, rconHost);
            });
            
            tcpConnected = await tcpTestPromise;
            if (tcpConnected) {
                console.log(`[Teste RCON] ✅ Conexão TCP estabelecida com sucesso`);
                testResult.tests.push({ 
                    test: 'Conexão TCP', 
                    status: 'PASS', 
                    message: 'Conexão TCP estabelecida com sucesso'
                });
            } else {
                console.log(`[Teste RCON] ⚠️ Não foi possível estabelecer conexão TCP`);
                testResult.tests.push({ 
                    test: 'Conexão TCP', 
                    status: 'FAIL', 
                    message: 'Não foi possível estabelecer conexão TCP (timeout ou erro)'
                });
            }
        } catch (tcpError) {
            console.error(`[Teste RCON] Erro ao testar TCP:`, tcpError);
            testResult.tests.push({ 
                test: 'Conexão TCP', 
                status: 'ERROR', 
                message: `Erro: ${tcpError.message}`
            });
        }
        
        // Teste 3: Tentar autenticar RCON (usando conexão separada, não o pool compartilhado)
        try {
            // Resetar contador de erros para teste
            const originalErrorCount = rconErrorCount;
            rconErrorCount = 0;
            
            // Aguardar até que o pool não esteja em uso (máximo 5 segundos)
            let waitCount = 0;
            const maxWait = 50; // 50 tentativas de 100ms = 5 segundos máximo
            while (rconInUse && waitCount < maxWait) {
                await new Promise(resolve => setTimeout(resolve, 100));
                waitCount++;
            }
            
            if (rconInUse) {
                console.log(`[Teste RCON] ⚠️ Pool RCON ainda em uso após espera, mas continuando com conexão separada...`);
            }
            
            // Criar promise com timeout para não travar (12 segundos)
            // USAR APENAS implementação raw TCP (mais compatível com HumanitZ e já está funcionando)
            // A biblioteca rcon-srcds não é compatível e causa timeout na autenticação
            const authTest = Promise.race([
                (async () => {
                    // Usar APENAS implementação raw TCP (protocolo Source RCON puro)
                    console.log(`[Teste RCON] Usando implementação raw TCP (protocolo Source RCON nativo)...`);
                    console.log(`[Teste RCON] NOTA: Bibliotecas rcon-srcds/rcon-node não são compatíveis e foram desabilitadas`);
                    const authStartTime = Date.now();
                    
                    const cmdResponse = await Promise.race([
                        executeRCONCommandRaw('info', 0, server),
                        new Promise((_, reject) => 
                            setTimeout(() => reject(new Error('Timeout na autenticação/execução raw TCP (15s)')), 15000)
                        )
                    ]);
                    
                    const authTime = Date.now() - authStartTime;
                    console.log(`[Teste RCON] ✅ Autenticação e comando executados com sucesso via raw TCP em ${authTime}ms!`);
                    console.log(`[Teste RCON] Resposta: ${cmdResponse ? cmdResponse.substring(0, 200) : '(vazia)'}`);
                    
                    return cmdResponse;
                })(),
                new Promise((_, reject) => 
                    setTimeout(() => reject(new Error('Timeout na autenticação/execução RCON (15 segundos)')), 15000)
                )
            ]);
            
            const response = await authTest;
            
            testResult.tests.push({ 
                test: 'Autenticação RCON', 
                status: 'PASS', 
                message: 'Autenticação bem-sucedida - RCON está funcionando corretamente!'
            });
            
            testResult.tests.push({ 
                test: 'Executar Comando', 
                status: 'PASS', 
                message: `Comando 'info' executado com sucesso. Resposta: ${response ? response.substring(0, 150) + '...' : '(vazia)'}`
            });
            
            // Restaurar contador de erros
            rconErrorCount = originalErrorCount;
        } catch (authError) {
            console.error(`[Teste RCON] ❌ Erro na autenticação:`, authError);
            const errorMsg = authError.message || authError.toString();
            let detailedMessage = `Erro: ${errorMsg}`;
            
            if (errorMsg.includes('Timeout')) {
                detailedMessage += '. O servidor pode estar lento ou sobrecarregado. ';
                detailedMessage += 'NOTA: A biblioteca rcon-srcds pode não ser totalmente compatível com o RCON do HumanitZ. ';
                detailedMessage += 'Tente usar o aplicativo oficial "HMZ RCON.exe" incluído no servidor para verificar se o RCON está funcionando.';
            } else if (errorMsg.includes('ECONNREFUSED')) {
                detailedMessage += '. Verifique se o servidor foi REINICIADO após habilitar RCON.';
            } else if (errorMsg.includes('authenticate') || errorMsg.includes('password')) {
                detailedMessage += `. Verifique se a senha está correta (${rconPassword.substring(0, 2)}**).`;
            }
            
            testResult.tests.push({ 
                test: 'Autenticação RCON', 
                status: 'FAIL', 
                message: detailedMessage
            });
        }
        
        return sendResponse(testResult);
    } catch (error) {
        console.error('Erro no teste RCON:', error);
        return sendResponse({ 
            success: false, 
            error: true,
            message: error.message,
            rconEnabled: false,
            rconPort: 0,
            rconPasswordConfigured: false,
            passwordLength: 0,
            serverRunning: false,
            rconErrorCount: 0,
            rconDisabled: false,
            tests: [{ test: 'Erro', status: 'ERROR', message: error.message }]
        }, 500);
    }
});

// Sistema de Chat simples (armazenado em memória)
let chatMessages = [];
const MAX_CHAT_MESSAGES = 100;

// Endpoint para matar processos RCON e liberar portas
app.post('/api/rcon/kill', async (req, res) => {
    try {
        const rconPort = getRConPort();
        const results = {
            success: true,
            port: rconPort,
            killedProcesses: [],
            errors: []
        };
        
        if (process.platform === 'win32') {
            try {
                const { execSync } = require('child_process');
                
                // Encontrar processos usando a porta RCON
                // Usar netstat para encontrar PIDs usando a porta
                try {
                    const netstatResult = execSync(`netstat -ano | findstr ":${rconPort}" | findstr "LISTENING"`, {
                        encoding: 'utf8',
                        timeout: 2000
                    });
                    
                    const pids = new Set();
                    const lines = netstatResult.split('\n').filter(l => l.trim());
                    for (const line of lines) {
                        const parts = line.trim().split(/\s+/);
                        if (parts.length > 0) {
                            const pid = parts[parts.length - 1];
                            if (pid && /^\d+$/.test(pid)) {
                                pids.add(pid);
                            }
                        }
                    }
                    
                    // Matar cada processo encontrado
                    for (const pid of pids) {
                        try {
                            // Verificar se é um processo relacionado ao HumanitZ ou Node.js
                            const processInfo = execSync(`tasklist /FO CSV /FI "PID eq ${pid}"`, {
                                encoding: 'utf8',
                                timeout: 1000
                            });
                            
                            if (processInfo.includes('HumanitZ') || processInfo.includes('node.exe') || processInfo.includes('HumanitZServer')) {
                                // Matar o processo
                                execSync(`taskkill /F /PID ${pid}`, {
                                    encoding: 'utf8',
                                    timeout: 2000
                                });
                                results.killedProcesses.push({
                                    pid: pid,
                                    name: processInfo.split('","')[0].replace(/"/g, '') || 'Unknown'
                                });
                            }
                        } catch (killError) {
                            results.errors.push(`Erro ao matar processo ${pid}: ${killError.message}`);
                        }
                    }
                    
                    // Fechar conexões RCON ativas no Node.js
                    if (rconConnection) {
                        try {
                            rconConnection.disconnect();
                            rconConnection = null;
                            rconAuthenticated = false;
                            results.killedProcesses.push({
                                pid: 'N/A',
                                name: 'RCON Connection (Node.js)'
                            });
                        } catch (e) {
                            // Ignorar erro
                        }
                    }
                    
                } catch (netstatError) {
                    // Se não encontrar processos na porta, tentar fechar conexões RCON mesmo assim
                    if (rconConnection) {
                        try {
                            rconConnection.disconnect();
                            rconConnection = null;
                            rconAuthenticated = false;
                            results.killedProcesses.push({
                                pid: 'N/A',
                                name: 'RCON Connection (Node.js)'
                            });
                        } catch (e) {
                            // Ignorar erro
                        }
                    }
                    results.errors.push(`Nenhum processo encontrado na porta ${rconPort} ou erro ao verificar: ${netstatError.message}`);
                }
            } catch (error) {
                results.success = false;
                results.errors.push(`Erro geral: ${error.message}`);
            }
        } else {
            // Para sistemas não-Windows, usar lsof ou fuser
            try {
                const { execSync } = require('child_process');
                try {
                    const lsofResult = execSync(`lsof -ti:${rconPort}`, {
                        encoding: 'utf8',
                        timeout: 2000
                    });
                    const pids = lsofResult.trim().split('\n').filter(p => p);
                    for (const pid of pids) {
                        try {
                            execSync(`kill -9 ${pid}`, {
                                encoding: 'utf8',
                                timeout: 1000
                            });
                            results.killedProcesses.push({ pid: pid, name: 'Process' });
                        } catch (e) {
                            results.errors.push(`Erro ao matar processo ${pid}: ${e.message}`);
                        }
                    }
                } catch (lsofError) {
                    results.errors.push(`Nenhum processo encontrado na porta ${rconPort}`);
                }
            } catch (error) {
                results.success = false;
                results.errors.push(`Erro: ${error.message}`);
            }
        }
        
        return res.json(results);
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Endpoint para monitoramento do sistema em tempo real
// Com serverId na query: retorna também CPU/memória/uptime do processo do servidor (exige auth)
app.get('/api/monitor', (req, res, next) => {
    // Se serverId informado, exige auth. Suporta token via query (?token=...) para facilitar debug no browser.
    if (req.query.serverId) {
        const token = req.query && req.query.token ? String(req.query.token).trim() : '';
        if (token && !req.headers.authorization) {
            req.headers.authorization = `Bearer ${token}`;
        }
        return requireAuth(req, res, next);
    }
    next();
}, async (req, res) => {
    try {
        const os = require('os');
        const process = require('process');
        let pidusage = null;
        let psList = null;
        try { pidusage = require('pidusage'); } catch (_) {}
        try {
            const m = require('ps-list');
            psList = (m && typeof m === 'function') ? m : (m && typeof m.default === 'function' ? m.default : null);
        } catch (_) {}
        const serverId = req.query.serverId;

        // Métricas do processo do servidor de jogo (quando serverId informado)
        let gameServer = null;
        let gameServerDebug = null;
        if (serverId) {
            const server = getServerByIdForUser(serverId, req.userId);
            if (!server) {
                return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
            }
            const proc = serverProcesses.get(serverId);
            const startTime = serverProcessStartTime.get(serverId);
            const driver = getGameDriver(server);
            const paths = getPaths(server);

            async function pickBestPid() {
                // 1) Se já temos pid principal salvo, usa ele
                const stored = serverMainPid.get(serverId);
                if (stored) return stored;

                // 2) Tenta via ps-list (mais robusto), filtrando por pasta do servidor
                if (psList && paths && paths.serverRoot) {
                    try {
                        const list = await psList();
                        const base = String(paths.serverRoot).toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
                        const prefExe = driver && driver.exeName ? String(driver.exeName).toLowerCase() : '';
                        const candidates = (list || []).filter((p) => {
                            const cmd = String(p.cmd || '').toLowerCase().replace(/\//g, '\\');
                            const name = String(p.name || '').toLowerCase();
                            // No Windows, alguns processos vêm com cmd vazio; se o nome bater, aceitar mesmo assim.
                            if (prefExe && name === prefExe) return true;
                            if (driver && driver.processNameHint) {
                                const hint = String(driver.processNameHint).toLowerCase();
                                if (hint && !name.includes(hint) && !cmd.includes(hint)) return false;
                            }
                            // Preferir match por pasta quando disponível
                            if (base && cmd) return cmd.includes(base);
                            // Fallback: se não temos cmd, mas passou pelo hint, ainda é candidato
                            return true;
                        });
                        if (candidates.length > 0) {
                            // Escolher maior memória via pidusage
                            let best = null;
                            let bestMem = -1;
                            const debugRows = [];
                            for (const c of candidates) {
                                const pid = Number(c.pid);
                                if (!pid || pid <= 0) continue;
                                if (pidusage) {
                                    try {
                                        const st = await pidusage(pid);
                                        const mem = Number(st && st.memory ? st.memory : 0);
                                        debugRows.push({ pid, name: c.name, memMB: mem ? Math.round((mem / 1024 / 1024) * 100) / 100 : 0, cpu: st && typeof st.cpu === 'number' ? st.cpu : null });
                                        if (mem > bestMem) { bestMem = mem; best = pid; }
                                    } catch (_) {}
                                } else {
                                    best = pid;
                                }
                            }
                            if (best) {
                                serverMainPid.set(serverId, best);
                                if (debugRows.length) {
                                    debugRows.sort((a, b) => (b.memMB || 0) - (a.memMB || 0));
                                    gameServerDebug = { pickedFrom: 'ps-list+pidusage', pickedPid: best, top: debugRows.slice(0, 5) };
                                }
                                return best;
                            }
                        }
                    } catch (_) {}
                }

                // 3) Fallback para o método PowerShell existente
                if (process.platform === 'win32' && paths && paths.serverRoot) {
                    const pid = findGameServerPidOnWindows(paths.serverRoot, driver && driver.processNameHint, driver && driver.exeName);
                    if (pid) {
                        serverMainPid.set(serverId, pid);
                        gameServerDebug = { pickedFrom: 'powershell', pickedPid: pid };
                        return pid;
                    }
                }

                // 4) Último fallback: pid do processo que o painel criou (pode ser wrapper)
                gameServerDebug = { pickedFrom: 'spawnPid', pickedPid: proc && proc.pid ? proc.pid : null };
                return proc && proc.pid ? proc.pid : null;
            }

            // Caso 1: processo iniciado pelo painel (tem startTime)
            if (proc && proc.pid != null && startTime != null) {
                try {
                    const uptimeSeconds = (Date.now() - startTime) / 1000;
                    const pidToMeasure = await pickBestPid();
                    let cpuPercent = 0;
                    let memoryMB = 0;
                    let processName = null;

                    if (pidusage && pidToMeasure) {
                        try {
                            const st = await pidusage(pidToMeasure);
                            const memBytes = Number(st && st.memory ? st.memory : 0);
                            const cpu = Number(st && st.cpu ? st.cpu : 0);
                            memoryMB = memBytes / 1024 / 1024;
                            cpuPercent = cpu;
                        } catch (_) {}
                    } else if (process.platform === 'win32' && pidToMeasure) {
                        // fallback antigo via PowerShell
                        try {
                            const { execSync } = require('child_process');
                            const psCommand = `powershell -NoProfile -Command "Get-Process -Id ${pidToMeasure} -ErrorAction SilentlyContinue | Select-Object ProcessName,CPU,WorkingSet64 | ConvertTo-Json"`;
                            const result = execSync(psCommand, { encoding: 'utf8', timeout: 2000, shell: true });
                            if (result && result.trim()) {
                                const data = JSON.parse(result.trim());
                                processName = data.ProcessName || null;
                                const cpuSeconds = parseFloat(data.CPU) || 0;
                                const workingSet = parseInt(data.WorkingSet64, 10) || 0;
                                memoryMB = workingSet / 1024 / 1024;
                                const cores = os.cpus().length || 1;
                                if (uptimeSeconds > 0 && cores > 0) {
                                    cpuPercent = Math.min(100, (cpuSeconds / uptimeSeconds) / cores * 100);
                                }
                            }
                        } catch (_) {}
                    }

                    gameServer = {
                        running: true,
                        cpuPercent: Math.round(cpuPercent * 10) / 10,
                        memoryMB: Math.round(memoryMB * 100) / 100,
                        uptimeSeconds,
                        uptimeFormatted: formatUptime(uptimeSeconds),
                        pid: pidToMeasure,
                        processName,
                    };
                } catch (e) {
                    gameServer = {
                        running: true,
                        cpuPercent: 0,
                        memoryMB: 0,
                        uptimeSeconds: (Date.now() - startTime) / 1000,
                        uptimeFormatted: formatUptime((Date.now() - startTime) / 1000),
                        pid: serverMainPid.get(serverId) || (proc ? proc.pid : null),
                        processName: null,
                    };
                }
            } else if (process.platform === 'win32' && paths && paths.serverRoot) {
                // Caso 2: processo não está no Map (painel reiniciado ou servidor iniciado fora)
                const pid = await pickBestPid();
                if (pid) {
                    try {
                        const { execSync } = require('child_process');

                        // CPU (segundos) + memória (bytes)
                        let cpuPercent = 0;
                        let memoryMB = 0;
                        let uptimeSeconds = 0;

                        // Descobrir uptime real do processo via CIM (CreationDate)
                        try {
                            const psUptime = `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"ProcessId=${pid}\\").CreationDate | ConvertTo-Json"`;
                            const createdRaw = execSync(psUptime, { encoding: 'utf8', timeout: 2000, shell: true });
                            const createdStr = createdRaw && createdRaw.trim() ? JSON.parse(createdRaw.trim()) : null;
                            if (createdStr) {
                                // Ex.: "20260417111530.123456-180"
                                const m = String(createdStr).match(/^(\d{14})/);
                                if (m) {
                                    const s = m[1];
                                    const yyyy = parseInt(s.slice(0, 4), 10);
                                    const MM = parseInt(s.slice(4, 6), 10) - 1;
                                    const dd = parseInt(s.slice(6, 8), 10);
                                    const hh = parseInt(s.slice(8, 10), 10);
                                    const mm = parseInt(s.slice(10, 12), 10);
                                    const ss = parseInt(s.slice(12, 14), 10);
                                    const createdAt = new Date(yyyy, MM, dd, hh, mm, ss).getTime();
                                    if (Number.isFinite(createdAt) && createdAt > 0) {
                                        uptimeSeconds = Math.max(0, (Date.now() - createdAt) / 1000);
                                    }
                                }
                            }
                        } catch (_) {}

                        // Get-Process para CPU e WorkingSet64
                        try {
                            const psCommand = `powershell -NoProfile -Command "Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object ProcessName,CPU, WorkingSet64 | ConvertTo-Json"`;
                            const result = execSync(psCommand, { encoding: 'utf8', timeout: 2000, shell: true });
                            if (result && result.trim()) {
                                const data = JSON.parse(result.trim());
                                const cpuSeconds = parseFloat(data.CPU) || 0;
                                const workingSet = parseInt(data.WorkingSet64, 10) || 0;
                                memoryMB = workingSet / 1024 / 1024;
                                const cores = os.cpus().length || 1;
                                if (uptimeSeconds > 0 && cores > 0) {
                                    cpuPercent = Math.min(100, (cpuSeconds / uptimeSeconds) / cores * 100);
                                }
                            }
                        } catch (_) {}

                        gameServer = {
                            running: true,
                            cpuPercent: Math.round(cpuPercent * 10) / 10,
                            memoryMB: Math.round(memoryMB * 100) / 100,
                            uptimeSeconds,
                            uptimeFormatted: formatUptime(uptimeSeconds),
                            pid,
                            processName: null,
                        };
                    } catch (_) {
                        gameServer = { running: true, cpuPercent: 0, memoryMB: 0, uptimeSeconds: 0, uptimeFormatted: '0s', pid, processName: null };
                    }
                } else {
                    gameServer = { running: false, cpuPercent: 0, memoryMB: 0, uptimeSeconds: 0, uptimeFormatted: '0s' };
                }
            } else {
                gameServer = { running: false, cpuPercent: 0, memoryMB: 0, uptimeSeconds: 0, uptimeFormatted: '0s' };
            }
        }

        // Informações do sistema
        const totalMemory = os.totalmem();
        const freeMemory = os.freemem();
        const usedMemory = totalMemory - freeMemory;
        const memoryUsagePercent = (usedMemory / totalMemory) * 100;
        
        // CPU Load Average (Windows não tem loadavg, usar alternativa)
        let cpuLoad = 0;
        try {
            if (process.platform === 'win32') {
                // Windows: usar performance counters ou estimativa baseada em tempo
                cpuLoad = os.loadavg()[0] || 0;
            } else {
                cpuLoad = os.loadavg()[0] || 0;
            }
        } catch (e) {
            cpuLoad = 0;
        }
        
        // Informações do processo Node.js
        const nodeMemoryUsage = process.memoryUsage();
        
        // Informações do processo do servidor HumanitZ
        let serverProcessInfo = null;
        if (isProcessRunning()) {
            try {
                if (process.platform === 'win32') {
                    const { execSync } = require('child_process');
                    // Usar PowerShell Get-Process como alternativa ao wmic (depreciado)
                    try {
                        const psCommand = `powershell -Command "Get-Process | Where-Object {$_.ProcessName -like '*HumanitZ*'} | Select-Object -First 1 Id,WorkingSet | ConvertTo-Json"`;
                        const result = execSync(psCommand, { 
                            encoding: 'utf8', 
                            timeout: 2000,
                            shell: true
                        });
                        if (result && result.trim()) {
                            const processData = JSON.parse(result.trim());
                            if (processData.Id && processData.WorkingSet) {
                                serverProcessInfo = {
                                    pid: processData.Id.toString(),
                                    memory: processData.WorkingSet, // Em bytes
                                    memoryMB: (processData.WorkingSet / 1024 / 1024).toFixed(2)
                                };
                            }
                        }
                    } catch (psError) {
                        // Fallback: usar tasklist se PowerShell falhar
                        try {
                            const tasklistResult = execSync(`tasklist /FO CSV /FI "IMAGENAME eq HumanitZServer.exe" /FI "IMAGENAME eq HumanitZServer-Win64-Shipping.exe"`, {
                                encoding: 'utf8',
                                timeout: 1000
                            });
                            const lines = tasklistResult.split('\n').filter(l => l.trim() && l.includes('HumanitZ'));
                            if (lines.length > 0) {
                                // Formato CSV: "Image Name","PID","Session Name","Session#","Mem Usage"
                                const parts = lines[0].split('","');
                                if (parts.length >= 3) {
                                    const pid = parts[1].replace(/"/g, '');
                                    const memUsage = parts[parts.length - 1].replace(/"/g, '').replace(/[^\d]/g, '');
                                    const memoryBytes = parseInt(memUsage) * 1024; // tasklist retorna em KB
                                    serverProcessInfo = {
                                        pid: pid,
                                        memory: memoryBytes,
                                        memoryMB: (memoryBytes / 1024 / 1024).toFixed(2)
                                    };
                                }
                            }
                        } catch (tasklistError) {
                            // Ignorar erro
                        }
                    }
                }
            } catch (e) {
                // Ignorar erro
            }
        }
        
        // Uptime do sistema
        const systemUptime = os.uptime();
        const nodeUptime = process.uptime();
        
        // Informações de disco (diretório do servidor)
        let diskInfo = null;
        try {
            const { execSync } = require('child_process');
            if (process.platform === 'win32') {
                const drive = path.parse(SERVER_PATH).root.replace('\\', '').replace(':', '');
                // Usar PowerShell Get-CimInstance como alternativa ao wmic (depreciado)
                try {
                    // Usar sintaxe correta com escape adequado para PowerShell
                    const psCommand = `powershell -Command "$disk = Get-CimInstance Win32_LogicalDisk | Where-Object {$_.DeviceID -eq '${drive}:'}; if ($disk) { @{Size=$disk.Size; FreeSpace=$disk.FreeSpace} | ConvertTo-Json }"`;
                    const result = execSync(psCommand, {
                        encoding: 'utf8',
                        timeout: 2000,
                        shell: true
                    });
                    if (result && result.trim() && !result.includes('CategoryInfo')) {
                        const diskData = JSON.parse(result.trim());
                        if (diskData.Size && diskData.FreeSpace !== undefined) {
                            const totalSize = parseInt(diskData.Size) || 0;
                            const freeSpace = parseInt(diskData.FreeSpace) || 0;
                            const usedSpace = totalSize - freeSpace;
                            diskInfo = {
                                total: totalSize,
                                free: freeSpace,
                                used: usedSpace,
                                usedPercent: totalSize > 0 ? ((usedSpace / totalSize) * 100).toFixed(2) : 0,
                                totalGB: (totalSize / 1024 / 1024 / 1024).toFixed(2),
                                freeGB: (freeSpace / 1024 / 1024 / 1024).toFixed(2),
                                usedGB: (usedSpace / 1024 / 1024 / 1024).toFixed(2)
                            };
                        }
                    }
                } catch (psError) {
                    // Fallback: tentar com Get-PSDrive (mais simples, mas menos preciso)
                    try {
                        const psDriveCommand = `powershell -Command "$drive = Get-PSDrive -PSProvider FileSystem | Where-Object {$_.Root -eq '${drive}:\\\\'} | Select-Object -First 1; if ($drive) { @{Used=$drive.Used; Free=$drive.Free} | ConvertTo-Json }"`;
                        const driveResult = execSync(psDriveCommand, {
                            encoding: 'utf8',
                            timeout: 2000,
                            shell: true
                        });
                        if (driveResult && driveResult.trim() && !driveResult.includes('CategoryInfo')) {
                            const driveData = JSON.parse(driveResult.trim());
                            if (driveData.Used !== undefined && driveData.Free !== undefined) {
                                const usedSpace = parseInt(driveData.Used) || 0;
                                const freeSpace = parseInt(driveData.Free) || 0;
                                const totalSize = usedSpace + freeSpace;
                                diskInfo = {
                                    total: totalSize,
                                    free: freeSpace,
                                    used: usedSpace,
                                    usedPercent: totalSize > 0 ? ((usedSpace / totalSize) * 100).toFixed(2) : 0,
                                    totalGB: (totalSize / 1024 / 1024 / 1024).toFixed(2),
                                    freeGB: (freeSpace / 1024 / 1024 / 1024).toFixed(2),
                                    usedGB: (usedSpace / 1024 / 1024 / 1024).toFixed(2)
                                };
                            }
                        }
                    } catch (psDriveError) {
                        // Ignorar erro - informações de disco não serão disponibilizadas
                    }
                }
            }
        } catch (e) {
            // Ignorar erro
        }
        
        // Status do servidor
        const serverStatus = isProcessRunning();
        const players = getPlayersFromFile();
        
        return res.json({
            success: true,
            timestamp: Date.now(),
            system: {
                platform: os.platform(),
                arch: os.arch(),
                hostname: os.hostname(),
                uptime: systemUptime,
                uptimeFormatted: formatUptime(systemUptime)
            },
            memory: {
                total: totalMemory,
                free: freeMemory,
                used: usedMemory,
                usagePercent: memoryUsagePercent.toFixed(2),
                totalGB: (totalMemory / 1024 / 1024 / 1024).toFixed(2),
                freeGB: (freeMemory / 1024 / 1024 / 1024).toFixed(2),
                usedGB: (usedMemory / 1024 / 1024 / 1024).toFixed(2)
            },
            cpu: {
                load: cpuLoad,
                cores: os.cpus().length,
                model: os.cpus()[0]?.model || 'Unknown'
            },
            node: {
                uptime: nodeUptime,
                uptimeFormatted: formatUptime(nodeUptime),
                memory: {
                    rss: nodeMemoryUsage.rss,
                    heapTotal: nodeMemoryUsage.heapTotal,
                    heapUsed: nodeMemoryUsage.heapUsed,
                    external: nodeMemoryUsage.external,
                    rssMB: (nodeMemoryUsage.rss / 1024 / 1024).toFixed(2),
                    heapTotalMB: (nodeMemoryUsage.heapTotal / 1024 / 1024).toFixed(2),
                    heapUsedMB: (nodeMemoryUsage.heapUsed / 1024 / 1024).toFixed(2)
                },
                version: process.version
            },
            server: {
                running: serverStatus,
                players: players.length,
                processInfo: serverProcessInfo
            },
            disk: diskInfo,
            gameServer: gameServer,
            gameServerDebug: gameServerDebug
        });
    } catch (error) {
        console.error('Erro ao obter métricas:', error);
        return res.json({
            success: false,
            error: error.message,
            timestamp: Date.now()
        });
    }
});

// Debug: lista processos candidatos do jogo (Windows) para diagnosticar PID errado
// Suporta token via query (?token=...) para facilitar teste no browser.
app.get('/api/servers/:id/process-candidates', (req, res, next) => {
    const token = req.query && req.query.token ? String(req.query.token).trim() : '';
    if (token && !req.headers.authorization) {
        req.headers.authorization = `Bearer ${token}`;
    }
    return requireAuth(req, res, next);
}, async (req, res) => {
    const server = getServerByIdForUser(req.params.id, req.userId);
    if (!server) return res.status(404).json({ success: false, message: 'Servidor não encontrado' });
    const driver = getGameDriver(server);
    const paths = getPaths(server);
    let pidusage = null;
    let psList = null;
    try { pidusage = require('pidusage'); } catch (_) {}
    try {
        const m = require('ps-list');
        psList = (m && typeof m === 'function') ? m : (m && typeof m.default === 'function' ? m.default : null);
    } catch (_) {}
    if (!psList) return res.status(500).json({ success: false, message: 'ps-list indisponível' });
    const list = await psList().catch(() => []);
    const base = paths && paths.serverRoot ? String(paths.serverRoot).toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '') : '';
    const prefExe = driver && driver.exeName ? String(driver.exeName).toLowerCase() : '';
    const hint = driver && driver.processNameHint ? String(driver.processNameHint).toLowerCase() : '';
    const candidates = (list || []).map((p) => {
        const name = String(p.name || '');
        const cmd = String(p.cmd || '');
        const nameL = name.toLowerCase();
        const cmdL = cmd.toLowerCase().replace(/\//g, '\\');
        const matchesExe = prefExe ? (nameL === prefExe) : false;
        const matchesHint = hint ? (nameL.includes(hint) || cmdL.includes(hint)) : true;
        const matchesBase = base ? (cmdL.includes(base)) : false;
        return { pid: Number(p.pid), ppid: Number(p.ppid || 0), name, cmd, matchesExe, matchesHint, matchesBase };
    }).filter((r) => r.pid > 0 && (r.matchesExe || r.matchesHint));

    const withUsage = [];
    for (const c of candidates) {
        let cpu = null;
        let memoryMB = null;
        if (pidusage) {
            try {
                const st = await pidusage(c.pid);
                cpu = typeof st.cpu === 'number' ? st.cpu : null;
                memoryMB = typeof st.memory === 'number' ? Math.round((st.memory / 1024 / 1024) * 100) / 100 : null;
            } catch (_) {}
        }
        withUsage.push({ ...c, cpu, memoryMB });
    }
    withUsage.sort((a, b) => (b.memoryMB || 0) - (a.memoryMB || 0));
    return res.json({
        success: true,
        serverId: server.id,
        serverRoot: base,
        preferredExe: driver && driver.exeName ? driver.exeName : null,
        processHint: driver && driver.processNameHint ? driver.processNameHint : null,
        storedMainPid: serverMainPid.get(server.id) || null,
        candidates: withUsage.slice(0, 25),
    });
});

// Função auxiliar para formatar uptime
function formatUptime(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    
    if (days > 0) {
        return `${days}d ${hours}h ${minutes}m`;
    } else if (hours > 0) {
        return `${hours}h ${minutes}m ${secs}s`;
    } else if (minutes > 0) {
        return `${minutes}m ${secs}s`;
    } else {
        return `${secs}s`;
    }
}

// Endpoint para obter mensagens do chat
app.get('/api/chat', (req, res) => {
    res.json({ success: true, messages: chatMessages });
});

// Endpoint para enviar mensagem no chat
app.post('/api/chat', async (req, res) => {
    try {
        const { message, username, player } = req.body;
        const playerName = username || player || 'Admin';
        const messageText = message;
        
        if (!messageText || !messageText.trim()) {
            return res.status(400).json({ success: false, message: 'Mensagem é obrigatória' });
        }
        
        // Tentar enviar mensagem via RCON usando comando "admin message"
        let rconSuccess = false;
        let rconError = null;
        
        try {
            // Formatar mensagem para RCON: "admin message <mensagem>"
            // Se houver nome do jogador, incluir na mensagem
            const rconMessage = playerName && playerName !== 'Admin' 
                ? `${playerName}: ${messageText.trim()}`
                : messageText.trim();
            
            const rconCommand = `admin message ${rconMessage}`;
            console.log(`[Chat] Enviando mensagem via RCON: ${rconCommand}`);
            
            const rconResponse = await executeRCONCommand(rconCommand);
            console.log(`[Chat] ✅ Mensagem enviada via RCON. Resposta: ${rconResponse}`);
            rconSuccess = true;
        } catch (error) {
            console.error(`[Chat] ❌ Erro ao enviar mensagem via RCON:`, error);
            rconError = error.message;
            // Continuar mesmo se RCON falhar - ainda vamos salvar a mensagem localmente
        }
        
        // Salvar mensagem localmente também
        const chatMessage = {
            id: Date.now(),
            player: playerName,
            message: messageText.trim(),
            timestamp: new Date().toISOString(),
            time: new Date().toLocaleTimeString('pt-BR'),
            sentViaRCON: rconSuccess
        };
        
        chatMessages.push(chatMessage);
        
        // Manter apenas as últimas mensagens
        if (chatMessages.length > MAX_CHAT_MESSAGES) {
            chatMessages = chatMessages.slice(-MAX_CHAT_MESSAGES);
        }
        
        if (rconSuccess) {
            res.json({ 
                success: true, 
                message: chatMessage,
                sentToGame: true
            });
        } else {
            // Retornar sucesso parcial - mensagem salva localmente mas não enviada ao jogo
            res.json({ 
                success: true, 
                message: chatMessage,
                sentToGame: false,
                error: rconError || 'Não foi possível enviar ao servidor do jogo. Verifique se o servidor está rodando e RCON está configurado.'
            });
        }
    } catch (error) {
        console.error('[Chat] Erro ao processar mensagem:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Endpoint para obter mensagem de boas-vindas
app.get('/api/welcome', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, error: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, error: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'welcome', res)) return;
        const welcomePath = getWelcomeMessagePath(server);
        if (fs.existsSync(welcomePath)) {
            const content = fs.readFileSync(welcomePath, 'utf8');
            res.json({ success: true, message: content });
        } else {
            res.json({ success: true, message: '' });
        }
    } catch (error) {
        console.error('[Welcome] Erro ao ler mensagem de boas-vindas:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint para salvar mensagem de boas-vindas
app.post('/api/welcome', requireAuth, (req, res) => {
    try {
        const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
        if (!serverId) return res.status(400).json({ success: false, error: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, error: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'welcome', res)) return;
        const welcomePath = getWelcomeMessagePath(server);
        const { message } = req.body;
        
        if (typeof message !== 'string') {
            return res.status(400).json({ success: false, error: 'Mensagem deve ser uma string' });
        }
        
        if (fs.existsSync(welcomePath)) {
            const backupPath = welcomePath + '.backup.' + Date.now();
            fs.copyFileSync(welcomePath, backupPath);
        }
        
        fs.writeFileSync(welcomePath, message, 'utf8');
        res.json({ success: true, message: 'Mensagem de boas-vindas salva com sucesso' });
    } catch (error) {
        console.error('[Welcome] Erro ao salvar mensagem de boas-vindas:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// SISTEMA DE GERENCIAMENTO DE STACK DE ITENS
// ============================================

// Função para criar backup do Game.ini
function createGameIniBackup(server) {
    try {
        const gameIniPath = getGameIniPath(server);
        if (fs.existsSync(gameIniPath)) {
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
            const backupPath = gameIniPath + '.bak_' + timestamp;
            fs.copyFileSync(gameIniPath, backupPath);
            return backupPath;
        }
    } catch (error) {
        console.error('[Stack] Erro ao criar backup:', error);
    }
    return null;
}

// Função para logar alterações
function logStackChange(action, details) {
    try {
        const timestamp = new Date().toISOString();
        const logEntry = `[${timestamp}] ${action}: ${JSON.stringify(details)}\n`;
        fs.appendFileSync(STACK_CHANGES_LOG, logEntry, 'utf8');
    } catch (error) {
        console.error('[Stack] Erro ao logar alteração:', error);
    }
}

// Função para validar ItemID (sem caracteres especiais)
function validateItemID(itemID) {
    if (!itemID || typeof itemID !== 'string') return false;
    // Permitir apenas letras, números, underscore e hífen
    return /^[A-Za-z0-9_-]+$/.test(itemID.trim());
}

// Função para validar MaxStackSize
function validateMaxStackSize(value) {
    const num = parseInt(value, 10);
    return !isNaN(num) && num > 0 && num <= 9999;
}

// Função para validar ItemStackMultiplier
function validateItemStackMultiplier(value) {
    const num = parseFloat(value);
    return !isNaN(num) && num > 0;
}

// Função para parsear Game.ini e extrair seção ItemSettings
function parseGameIni(server) {
    try {
        const gameIniPath = getGameIniPath(server);
        if (!fs.existsSync(gameIniPath)) {
            return {
                exists: false,
                content: '',
                lines: [],
                itemSettings: {
                    multiplier: null,
                    overrides: [],
                    startLine: -1,
                    endLine: -1,
                    lines: []
                }
            };
        }

        const content = fs.readFileSync(getGameIniPath(server), 'utf8');
        const lines = content.split('\n');
        
        let inItemSettings = false;
        let itemSettingsStart = -1;
        let itemSettingsEnd = -1;
        const itemSettingsLines = [];
        let multiplier = null;
        const overrides = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            
            // Detectar início da seção
            if (line === '[/Script/HumanitZ.ItemSettings]') {
                inItemSettings = true;
                itemSettingsStart = i;
                continue;
            }
            
            // Detectar fim da seção (próxima seção ou fim do arquivo)
            if (inItemSettings) {
                if (line.startsWith('[') && line !== '[/Script/HumanitZ.ItemSettings]') {
                    itemSettingsEnd = i;
                    inItemSettings = false;
                    break;
                }
                
                itemSettingsLines.push(line);
                
                // Extrair multiplicador
                const multiplierMatch = line.match(/^ItemStackMultiplier\s*=\s*(.+)$/i);
                if (multiplierMatch) {
                    multiplier = parseFloat(multiplierMatch[1]);
                }
                
                // Extrair overrides
                const overrideMatch = line.match(/^\+ItemStackOverrides\s*=\s*\(ItemID\s*=\s*"([^"]+)",\s*MaxStackSize\s*=\s*(\d+)\)/i);
                if (overrideMatch) {
                    overrides.push({
                        itemID: overrideMatch[1],
                        maxStackSize: parseInt(overrideMatch[2], 10)
                    });
                }
            }
        }

        // Se encontrou a seção mas não encontrou o fim, vai até o final
        if (inItemSettings && itemSettingsEnd === -1) {
            itemSettingsEnd = lines.length;
        }

        return {
            exists: true,
            content: content,
            lines: lines,
            itemSettings: {
                multiplier: multiplier,
                overrides: overrides,
                startLine: itemSettingsStart,
                endLine: itemSettingsEnd,
                lines: itemSettingsLines
            }
        };
    } catch (error) {
        console.error('[Stack] Erro ao parsear Game.ini:', error);
        throw error;
    }
}

// Função para salvar Game.ini com configurações de stack
function saveGameIniWithStack(multiplier, overrides, server) {
    try {
        createGameIniBackup(server);
        const parsed = parseGameIni(server);
        let newLines = [];
        
        if (!parsed.exists || parsed.itemSettings.startLine === -1) {
            // Arquivo não existe ou seção não existe - criar do zero ou adicionar seção
            if (parsed.exists) {
                newLines = parsed.lines;
                newLines.push(''); // Linha em branco antes da nova seção
            }
            
            // Adicionar seção
            newLines.push('[/Script/HumanitZ.ItemSettings]');
            if (multiplier !== null && multiplier !== undefined) {
                newLines.push(`ItemStackMultiplier=${multiplier}`);
            }
            
            // Adicionar overrides
            for (const override of overrides) {
                if (validateItemID(override.itemID) && validateMaxStackSize(override.maxStackSize)) {
                    let itemID = override.itemID;
                    // Se o ItemID não começa com "item_", adicionar prefixo
                    // O HumanitZ requer o prefixo "item_" para TODOS os itens no ItemStackOverrides
                    if (!itemID.startsWith('item_')) {
                        // Adicionar prefixo "item_" para todos os itens
                        itemID = `item_${itemID}`;
                    }
                    newLines.push(`+ItemStackOverrides=(ItemID="${itemID}",MaxStackSize=${override.maxStackSize})`);
                }
            }
        } else {
            // Seção existe - atualizar
            newLines = parsed.lines.slice(0, parsed.itemSettings.startLine);
            
            // Adicionar seção atualizada
            newLines.push('[/Script/HumanitZ.ItemSettings]');
            
            // Adicionar multiplicador
            if (multiplier !== null && multiplier !== undefined) {
                newLines.push(`ItemStackMultiplier=${multiplier}`);
            }
            
            // Adicionar overrides
            for (const override of overrides) {
                if (validateItemID(override.itemID) && validateMaxStackSize(override.maxStackSize)) {
                    let itemID = override.itemID;
                    // Se o ItemID não começa com "item_", adicionar prefixo
                    // O HumanitZ requer o prefixo "item_" para TODOS os itens no ItemStackOverrides
                    if (!itemID.startsWith('item_')) {
                        // Adicionar prefixo "item_" para todos os itens
                        itemID = `item_${itemID}`;
                    }
                    newLines.push(`+ItemStackOverrides=(ItemID="${itemID}",MaxStackSize=${override.maxStackSize})`);
                }
            }
            
            // Adicionar resto do arquivo
            if (parsed.itemSettings.endLine !== -1 && parsed.itemSettings.endLine < parsed.lines.length) {
                newLines.push(''); // Linha em branco após a seção
                newLines = newLines.concat(parsed.lines.slice(parsed.itemSettings.endLine));
            }
        }
        
        // Salvar arquivo
        const gameIniPath = getGameIniPath(server);
        const newContent = newLines.join('\n');
        fs.writeFileSync(gameIniPath, newContent, { encoding: 'utf8', flag: 'w' });
        
        // Logar alteração
        logStackChange('SAVE', { multiplier, overrides });
        
        console.log('[Stack] ✅ Game.ini salvo com sucesso');
        return true;
    } catch (error) {
        console.error('[Stack] Erro ao salvar Game.ini:', error);
        throw error;
    }
}

// Endpoint para obter configurações de stack
app.get('/api/stack', requireAuth, (req, res) => {
    try {
        const serverId = req.query.serverId;
        if (!serverId) return res.status(400).json({ success: false, error: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, error: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'stack', res)) return;
        const parsed = parseGameIni(server);
        res.json({
            success: true,
            multiplier: parsed.itemSettings.multiplier || null,
            overrides: parsed.itemSettings.overrides,
            fileExists: parsed.exists
        });
    } catch (error) {
        console.error('[Stack] Erro ao obter configurações:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint para salvar configurações de stack
app.post('/api/stack', requireAuth, (req, res) => {
    try {
        const serverId = (req.body && req.body.serverId) || (req.query && req.query.serverId);
        if (!serverId) return res.status(400).json({ success: false, error: 'serverId é obrigatório' });
        const server = getServerByIdForUser(serverId, req.userId);
        if (!server) return res.status(404).json({ success: false, error: 'Servidor não encontrado' });
        if (rejectIfUnsupported(server, 'stack', res)) return;
        const { multiplier, overrides } = req.body;
        
        // Validar multiplicador
        if (multiplier !== null && multiplier !== undefined) {
            if (!validateItemStackMultiplier(multiplier)) {
                return res.status(400).json({ 
                    success: false, 
                    error: 'ItemStackMultiplier deve ser um número positivo' 
                });
            }
        }
        
        // Validar overrides
        if (!Array.isArray(overrides)) {
            return res.status(400).json({ 
                success: false, 
                error: 'Overrides deve ser um array' 
            });
        }
        
        for (const override of overrides) {
            if (!validateItemID(override.itemID)) {
                return res.status(400).json({ 
                    success: false, 
                    error: `ItemID inválido: ${override.itemID}. Use apenas letras, números, underscore e hífen.` 
                });
            }
            
            if (!validateMaxStackSize(override.maxStackSize)) {
                return res.status(400).json({ 
                    success: false, 
                    error: `MaxStackSize inválido para ${override.itemID}: deve ser um número entre 1 e 9999` 
                });
            }
        }
        
        // Remover duplicatas (manter o último)
        const uniqueOverrides = [];
        const seen = new Set();
        for (let i = overrides.length - 1; i >= 0; i--) {
            const itemID = overrides[i].itemID.toLowerCase();
            if (!seen.has(itemID)) {
                seen.add(itemID);
                uniqueOverrides.unshift(overrides[i]);
            }
        }
        
        saveGameIniWithStack(multiplier, uniqueOverrides, server);
        
        res.json({ 
            success: true, 
            message: 'Configurações de stack salvas com sucesso',
            multiplier: multiplier,
            overrides: uniqueOverrides
        });
    } catch (error) {
        console.error('[Stack] Erro ao salvar configurações:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Servir arquivos estáticos APÓS todas as rotas da API
// Verificar se dist existe (produção) ou usar public (desenvolvimento)
const distPath = path.join(__dirname, 'dist');
const publicPath = path.join(__dirname, 'public');
const useDist = fs.existsSync(distPath) && fs.existsSync(path.join(distPath, 'index.html'));

if (useDist) {
    console.log('📦 Servindo arquivos de produção (dist/)');
    try {
        const distIndex = path.join(distPath, 'index.html');
        const srcServersView = path.join(__dirname, 'src', 'components', 'views', 'ServersView.tsx');
        if (fs.existsSync(distIndex) && fs.existsSync(srcServersView)) {
            const distM = fs.statSync(distIndex).mtimeMs;
            const srcM = fs.statSync(srcServersView).mtimeMs;
            if (srcM > distM + 2000) {
                console.warn('\n⚠️  [UI] O código em src/ é mais recente que dist/. O painel pode mostrar uma interface antiga.');
                console.warn('   Execute: npm run client:build   Depois reinicie o servidor e faça Ctrl+F5 no browser.\n');
            }
        }
    } catch (_) {}

    // Função para configurar MIME types
    const setMimeType = (res, filePath) => {
        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
            '.js': 'application/javascript',
            '.mjs': 'application/javascript',
            '.css': 'text/css',
            '.html': 'text/html',
            '.json': 'application/json',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.svg': 'image/svg+xml',
            '.webp': 'image/webp',
            '.woff': 'font/woff',
            '.woff2': 'font/woff2',
            '.ttf': 'font/ttf',
            '.eot': 'application/vnd.ms-fontobject'
        };
        if (mimeTypes[ext]) {
            res.setHeader('Content-Type', mimeTypes[ext]);
        }
    };

    // Imagens em public/game-cards e public/logos — não exigem novo client:build
    // (Vite copia public para dist só na compilação; ficheiros adicionados depois ficariam invisíveis só com dist/).
    const publicGameCardsDir = path.join(publicPath, 'game-cards');
    if (fs.existsSync(publicGameCardsDir)) {
        app.use('/game-cards', express.static(publicGameCardsDir, {
            setHeaders: (res, filePath) => {
                setMimeType(res, filePath);
                res.setHeader('Cache-Control', 'no-cache');
            },
            index: false,
            dotfiles: 'ignore'
        }));
    }
    const publicLogosDir = path.join(publicPath, 'logos');
    if (fs.existsSync(publicLogosDir)) {
        app.use('/logos', express.static(publicLogosDir, {
            setHeaders: (res, filePath) => {
                setMimeType(res, filePath);
                res.setHeader('Cache-Control', 'no-cache');
            },
            index: false,
            dotfiles: 'ignore'
        }));
    }
    
    // Servir ficheiros estáticos da pasta dist
    // IMPORTANTE: express.static deve vir ANTES de qualquer fallback
    app.use(express.static(distPath, {
        setHeaders: setMimeType,
        index: false,
        dotfiles: 'ignore'
    }));
    
    // Fallback para index.html APENAS para rotas que não são arquivos
    // IMPORTANTE: Usar app.use() em vez de app.get('*') para compatibilidade com Express 5.x
    app.use((req, res, next) => {
        // Se é rota da API, não deve chegar aqui
        if (req.path.startsWith('/api')) {
            return next();
        }
        
        // Se é um arquivo estático com extensão, express.static já deve ter servido
        // Se chegou aqui, o arquivo não existe ou é uma rota SPA
        if (req.path.match(/\.(js|mjs|css|png|jpg|jpeg|gif|svg|ico|webp|woff|woff2|ttf|eot|json)$/)) {
            return res.status(404).send('File not found');
        }
        
        // Para todas as outras rotas (SPA routing), servir index.html
        const indexPath = path.join(distPath, 'index.html');
        if (fs.existsSync(indexPath)) {
            res.setHeader('Content-Type', 'text/html');
            res.sendFile(indexPath, (err) => {
                if (err) {
                    // Ignorar erros de conexão abortada (ECONNABORTED) - são normais quando o cliente fecha a conexão
                    if (err.code === 'ECONNABORTED' || err.message === 'Request aborted') {
                        // Não fazer nada - conexão foi fechada pelo cliente
                        return;
                    }
                    // Ignorar erros quando a resposta já foi enviada
                    if (err.code === 'ECANCELED' || res.headersSent) {
                        return;
                    }
                    // Logar apenas erros reais
                    console.error('[Static] Erro ao servir index.html:', err);
                    if (!res.headersSent) {
                        res.status(500).send('Internal server error');
                    }
                }
            });
        } else {
            res.status(404).send('index.html not found');
        }
    });
} else {
    console.log('🔧 Servindo arquivos de desenvolvimento (public/)');
    // Desenvolvimento: servir arquivos do public
    app.use(express.static(publicPath, {
        setHeaders: (res, filePath) => {
            const ext = path.extname(filePath).toLowerCase();
            if (ext === '.js' || ext === '.mjs') {
                res.setHeader('Content-Type', 'application/javascript');
            }
        },
        index: false
    }));
    
    // Fallback para index.html
    // Usar app.use() em vez de app.get() para capturar todos os métodos HTTP
    app.use((req, res, next) => {
        if (req.path.startsWith('/api')) {
            return next();
        }
        if (req.path.match(/\.(js|mjs|css|png|jpg|jpeg|gif|svg|ico|webp|woff|woff2|ttf|eot|json)$/)) {
            const filePath = path.join(publicPath, req.path);
            if (!fs.existsSync(filePath)) {
                return res.status(404).send('File not found');
            }
            return next();
        }
        const indexPath = path.join(publicPath, 'index.html');
        if (fs.existsSync(indexPath)) {
            res.setHeader('Content-Type', 'text/html');
            res.sendFile(indexPath, (err) => {
                if (err) {
                    // Ignorar erros de conexão abortada (ECONNABORTED) - são normais quando o cliente fecha a conexão
                    if (err.code === 'ECONNABORTED' || err.message === 'Request aborted') {
                        // Não fazer nada - conexão foi fechada pelo cliente
                        return;
                    }
                    // Ignorar erros quando a resposta já foi enviada
                    if (err.code === 'ECANCELED' || res.headersSent) {
                        return;
                    }
                    // Logar apenas erros reais
                    console.error('[Static] Erro ao servir index.html:', err);
                    if (!res.headersSent) {
                        res.status(500).send('Internal server error');
                    }
                }
            });
        } else {
            if (!res.headersSent) {
                res.status(404).send('index.html not found');
            }
        }
    });
}

// Verificar se todas as rotas estão registradas
console.log('\n📋 Rotas registradas:');
console.log('   POST /api/rcon/command - Executar comando RCON');
console.log('   GET  /api/rcon/test - Testar RCON');
console.log('   POST /api/rcon/kill - Matar processos RCON');
console.log('   GET  /api/players - Listar players');
console.log('   GET  /api/status - Status do servidor');
console.log('   POST /api/server/start - Iniciar servidor');
console.log('   POST /api/server/stop - Parar servidor');
console.log('   POST /api/server/restart - Reiniciar servidor');
console.log('   POST /api/config - Salvar configurações');
console.log('   GET  /api/config - Carregar configurações\n');

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n╔════════════════════════════════════════╗`);
    console.log(`║   HumanitZ Web Panel                   ║`);
    console.log(`╚════════════════════════════════════════╝`);
    console.log(`\n✅ Servidor rodando em: http://localhost:${PORT}`);
    console.log(`📁 Caminho legado do .exe (referência): ${SERVER_PATH}`);

    const dedicadoInstalado =
        fs.existsSync(SERVER_PATH) || fs.existsSync(path.join(path.dirname(SERVER_PATH), 'HumanitZServer', 'HumanitZServer.exe'));
    const iniLegado = fs.existsSync(GAME_SERVER_SETTINGS_PATH);
    if (!dedicadoInstalado && !iniLegado) {
        console.log('\nℹ️  Servidor dedicado HumanitZ ainda não encontrado nesta máquina.');
        console.log('   • Instale com menu.bat → [5] (SteamCMD + app HumanitZ em C:\\humanitz\\server).');
        console.log('   • Depois do 1º arranque do dedicado, aparecem GameServerSettings.ini e logs.');
        console.log('   • RCON: edite GameServerSettings.ini (RCONEnabled=True, RConPort, RconPass) e reinicie o dedicado.\n');
    }

    const rconEnabled = isRCONEnabled();
    const rconPort = getRConPort();
    const rconPassword = getRCONPassword();
    console.log(`🔧 RCON (ficheiro: ${GAME_SERVER_SETTINGS_PATH})`);
    console.log(`   Habilitado: ${rconEnabled ? 'SIM' : 'NÃO'}${!iniLegado ? ' — .ini ainda não existe' : ''}`);
    console.log(`   Porta: ${rconPort}`);
    console.log(`   Senha: ${rconPassword ? 'Configurada (' + rconPassword.length + ' caracteres)' : 'NÃO CONFIGURADA'}`);
    console.log(`\n💡 Dica: Para ver logs detalhados, defina DEBUG=true\n`);
});

// Tratamento de erros do servidor
server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
        console.error(`\n❌ ERRO: Porta ${PORT} já está em uso!`);
        console.error(`   Tente encerrar o processo que está usando a porta ou use outra porta.`);
        console.error(`   Exemplo: PORT=3001 npm start`);
    } else {
        console.error(`\n❌ Erro ao iniciar servidor:`, error);
    }
    stopLogMonitoring();
    process.exit(1);
});

// Limpar recursos ao encerrar o servidor
process.on('SIGINT', () => {
    console.log('\n[LogMonitor] Encerrando monitoramento...');
    stopLogMonitoring();
    process.exit(0);
});

process.on('SIGTERM', () => {
    console.log('\n[LogMonitor] Encerrando monitoramento...');
    stopLogMonitoring();
    process.exit(0);
});
